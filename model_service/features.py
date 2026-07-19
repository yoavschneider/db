"""Point-in-time-correct feature engineering, shared by training and serving.

Every historical aggregate here is computed with a strict "before this
moment" cutoff, so training and inference can share the exact same function
and there is no risk of using future information to predict the past.
"""

from __future__ import annotations

import pandas as pd
import holidays
from pymongo import MongoClient

DE_HOLIDAYS = holidays.Germany()

CATEGORICAL_COLUMNS = ["train_type", "route_key", "station_key", "hour_bucket", "season"]

HISTORY_NUMERIC_COLUMNS = [
    "train_delay_mean_7d", "train_delay_mean_30d", "train_delay_mean_90d",
    "route_delay_mean_7d", "route_delay_mean_30d", "route_delay_mean_90d",
    "station_delay_mean_7d", "station_delay_mean_30d", "station_delay_mean_90d",
    "train_delay_std_30d", "route_delay_std_30d", "station_delay_std_30d",
    "route_cancel_rate_30d",
]

SCHEDULE_NUMERIC_COLUMNS = [
    "hour_of_day", "day_of_week", "month", "is_weekend", "is_public_holiday", "stop_sequence",
]

FEATURE_COLUMNS = CATEGORICAL_COLUMNS + SCHEDULE_NUMERIC_COLUMNS + HISTORY_NUMERIC_COLUMNS

_WINDOWS = [("7d", pd.Timedelta(days=7)), ("30d", pd.Timedelta(days=30)), ("90d", pd.Timedelta(days=90))]
_GROUP_SPECS = [("train_number", "train"), ("route_key", "route"), ("station_key", "station")]


def load_history_raw(mongo_uri: str, mongo_database: str) -> pd.DataFrame:
    """train_stop_events rows from Mongo. Raises if Mongo is unreachable or empty -
    real data must be fetched (admin page's "Fetch data", or scripts/fetch_deutsche_bahn_data.py
    + scripts/import_mongo.py) before this will return anything."""
    client = MongoClient(mongo_uri, serverSelectionTimeoutMS=2000)
    client.admin.command("ping")
    docs = list(client[mongo_database]["train_stop_events"].find({}, {"_id": 0}))
    if not docs:
        raise RuntimeError("train_stop_events is empty; fetch real data first")
    return pd.DataFrame(docs)


def load_history(mongo_uri: str, mongo_database: str) -> pd.DataFrame:
    return canonicalize(load_history_raw(mongo_uri, mongo_database))


def canonicalize(df: pd.DataFrame) -> pd.DataFrame:
    frame = df.copy()
    frame["planned_arrival_time"] = pd.to_datetime(frame.get("planned_arrival_time"), errors="coerce")
    frame["planned_departure_time"] = pd.to_datetime(frame.get("planned_departure_time"), errors="coerce")
    frame["event_time"] = frame["planned_arrival_time"].fillna(frame["planned_departure_time"])

    frame["actual_arrival_time"] = pd.to_datetime(frame.get("actual_arrival_time"), errors="coerce")
    frame["arrival_delay_min"] = (
        (frame["actual_arrival_time"] - frame["planned_arrival_time"]).dt.total_seconds().div(60)
    )

    frame["cancelled"] = normalize_bool(frame.get("cancelled"))
    frame.loc[frame["cancelled"] == 1, "arrival_delay_min"] = pd.NA

    # .astype(str) on an object-dtype column leaves None/NaN entries as float NaN
    # instead of stringifying them, which later breaks sorted() in build_category_maps
    # ("'<' not supported between instances of 'float' and 'str'"); fillna first.
    frame["train_number"] = frame["train_number"].fillna("unknown").astype(str)
    frame["train_type"] = frame["train_type"].fillna("unknown").astype(str)
    frame["route_key"] = (
        frame["origin_station"].fillna("unknown").astype(str) + " -> " + frame["destination_station"].fillna("unknown").astype(str)
    )
    station_id = frame["station_id"] if "station_id" in frame.columns else frame["station_name"]
    frame["station_key"] = station_id.fillna(frame["station_name"]).fillna("unknown").astype(str)
    frame["stop_sequence"] = pd.to_numeric(frame.get("stop_sequence"), errors="coerce").fillna(0).astype(int)

    return frame.dropna(subset=["event_time"]).sort_values("event_time").reset_index(drop=True)


def normalize_bool(value: pd.Series | None) -> pd.Series:
    if value is None:
        return pd.Series(dtype=int)
    normalized = value.fillna(False)
    if normalized.dtype == bool:
        return normalized.astype(int)
    return normalized.astype(str).str.strip().str.lower().isin({"1", "true", "yes", "y"}).astype(int)


def hour_bucket(hour: int) -> str:
    if hour < 6:
        return "night"
    if hour < 10:
        return "morning_peak"
    if hour < 16:
        return "midday"
    if hour < 20:
        return "evening_peak"
    return "late"


def season_for_month(month: int) -> str:
    return ["winter", "winter", "spring", "spring", "spring", "summer", "summer", "summer", "autumn", "autumn", "autumn", "winter"][month - 1]


def schedule_scalar_features(event_time: pd.Timestamp) -> dict:
    hour = event_time.hour
    dow = event_time.dayofweek
    month = event_time.month
    return {
        "hour_of_day": hour,
        "day_of_week": dow,
        "month": month,
        "is_weekend": int(dow in (5, 6)),
        "is_public_holiday": int(event_time.date() in DE_HOLIDAYS),
        "hour_bucket": hour_bucket(hour),
        "season": season_for_month(month),
    }


def add_schedule_features(frame: pd.DataFrame) -> pd.DataFrame:
    frame = frame.copy()
    scalar = frame["event_time"].apply(schedule_scalar_features).apply(pd.Series)
    return pd.concat([frame, scalar], axis=1)


def _assign_rolling(indexed: pd.DataFrame, grouped, roll_result: pd.Series, row_ids: pd.Series) -> pd.Series:
    """Align a groupby().rolling() result back onto indexed's row order.

    event_time (the rolling index) commonly has duplicates (many trains scheduled at
    the same minute), so a plain label-based reassignment raises "cannot reindex on
    an axis with duplicate labels". Route the values through the always-unique row id
    instead of the timestamp.
    """
    values = roll_result.reset_index(level=0, drop=True)
    ordered_ids = grouped[row_ids.name].apply(lambda s: s).reset_index(level=0, drop=True)
    return pd.Series(values.values, index=ordered_ids.values).reindex(indexed[row_ids.name]).values


def add_rolling_history_features(frame: pd.DataFrame) -> pd.DataFrame:
    """Rolling per-group delay stats using only rows strictly before each row's event_time."""
    indexed = frame.reset_index(drop=True)
    indexed["_row_id"] = indexed.index
    indexed = indexed.set_index("event_time")
    for label, offset in _WINDOWS:
        for col, prefix in _GROUP_SPECS:
            grouped = indexed.groupby(col)
            roll = grouped["arrival_delay_min"].rolling(offset, min_periods=1, closed="left")
            indexed[f"{prefix}_delay_mean_{label}"] = _assign_rolling(indexed, grouped, roll.mean(), indexed["_row_id"])
            if label == "30d":
                indexed[f"{prefix}_delay_std_{label}"] = _assign_rolling(indexed, grouped, roll.std(), indexed["_row_id"])
    cancel_grouped = indexed.groupby("route_key")
    cancel_roll = cancel_grouped["cancelled"].rolling("30D", min_periods=1, closed="left")
    indexed["route_cancel_rate_30d"] = _assign_rolling(indexed, cancel_grouped, cancel_roll.mean(), indexed["_row_id"])
    return indexed.reset_index().drop(columns="_row_id")


def build_training_table(raw: pd.DataFrame) -> pd.DataFrame:
    frame = canonicalize(raw)
    frame = add_rolling_history_features(frame)
    frame = add_schedule_features(frame)
    return frame


def snapshot_features(
    history: pd.DataFrame,
    event_time: pd.Timestamp,
    train_number: str,
    train_type: str,
    route_key: str,
    station_key: str,
    stop_sequence: int = 0,
) -> dict:
    """Same aggregates as add_rolling_history_features, computed for one live query."""
    past = history[history["event_time"] < event_time]

    features: dict = {}
    for label, delta in _WINDOWS:
        window_df = past[past["event_time"] >= event_time - delta]
        for col, value, prefix in [
            ("train_number", train_number, "train"),
            ("route_key", route_key, "route"),
            ("station_key", station_key, "station"),
        ]:
            subset = window_df.loc[window_df[col] == value, "arrival_delay_min"]
            features[f"{prefix}_delay_mean_{label}"] = subset.mean() if len(subset) else None
            if label == "30d":
                features[f"{prefix}_delay_std_{label}"] = subset.std() if len(subset) > 1 else None
        if label == "30d":
            route_cancel = window_df.loc[window_df["route_key"] == route_key, "cancelled"]
            features["route_cancel_rate_30d"] = route_cancel.mean() if len(route_cancel) else None

    features.update(schedule_scalar_features(event_time))
    features["train_type"] = train_type
    features["route_key"] = route_key
    features["station_key"] = station_key
    features["stop_sequence"] = stop_sequence
    return features
