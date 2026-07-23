"""Point-in-time-correct feature engineering, shared by training and serving.

Every historical aggregate here is computed with a strict "before this
moment" cutoff, so training and inference can share the exact same function
and there is no risk of using future information to predict the past.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Callable, Optional

import numpy as np
import pandas as pd
import holidays
from pymongo import MongoClient
from pymongoarrow.api import Schema, find_pandas_all

DE_HOLIDAYS = holidays.Germany()

CATEGORICAL_COLUMNS = ["train_type", "route_key", "station_key", "hour_bucket", "season"]

# A spike ("blows the estimate up") - not just "was late". Distinguishes a route that
# spiked once from one that spikes repeatedly via route_spike_rate_* below, which a
# bare max/mean can't: a single 159-min outlier and five 90-min outliers can share the
# same rolling max and a similar mean, but they are very different risk profiles.
SPIKE_THRESHOLD_MIN = 60.0

HISTORY_NUMERIC_COLUMNS = [
    "train_delay_mean_7d", "train_delay_mean_30d", "train_delay_mean_90d",
    "route_delay_mean_7d", "route_delay_mean_30d", "route_delay_mean_90d",
    "station_delay_mean_7d", "station_delay_mean_30d", "station_delay_mean_90d",
    "train_delay_std_30d", "route_delay_std_30d", "station_delay_std_30d",
    "train_delay_max_30d", "route_delay_max_30d", "station_delay_max_30d",
    "train_delay_max_90d", "route_delay_max_90d", "station_delay_max_90d",
    "route_cancel_rate_30d", "route_spike_rate_30d", "route_spike_rate_90d",
]

SCHEDULE_NUMERIC_COLUMNS = [
    "hour_of_day", "day_of_week", "month", "is_weekend", "is_public_holiday", "stop_sequence",
]

FEATURE_COLUMNS = CATEGORICAL_COLUMNS + SCHEDULE_NUMERIC_COLUMNS + HISTORY_NUMERIC_COLUMNS

_WINDOWS = [("7d", pd.Timedelta(days=7)), ("30d", pd.Timedelta(days=30)), ("90d", pd.Timedelta(days=90))]
_GROUP_SPECS = [("train_number", "train"), ("route_key", "route"), ("station_key", "station")]


_TRAINING_FIELDS = [
    "train_number", "train_type", "origin_station", "destination_station",
    "station_id", "station_name", "stop_sequence",
    "planned_arrival_time", "actual_arrival_time", "planned_departure_time", "cancelled",
]


_TRAINING_SCHEMA = Schema(
    {
        "train_number": str,
        "train_type": str,
        "origin_station": str,
        "destination_station": str,
        "station_id": str,
        "station_name": str,
        "stop_sequence": int,
        "planned_arrival_time": datetime,
        "actual_arrival_time": datetime,
        "planned_departure_time": datetime,
        "cancelled": int,
    }
)


def load_history_raw(mongo_uri: str, mongo_database: str) -> pd.DataFrame:
    """train_stop_events rows from Mongo. Raises if Mongo is unreachable or empty -
    real data must be fetched (admin page's "Fetch data", or scripts/fetch_deutsche_bahn_data.py
    + scripts/import_mongo.py) before this will return anything.

    Uses pymongoarrow's bulk BSON->Arrow->pandas conversion instead of pymongo's
    plain find() + list(docs) + pd.DataFrame(docs): building one Python dict per row
    (the plain approach) is fine for thousands of rows but becomes the dominant cost
    at multi-million-row scale (tens of minutes just constructing Python objects,
    observed directly on a 31.7M-row local training run). allow_invalid=True nulls
    out any field that doesn't match _TRAINING_SCHEMA's type instead of raising, so a
    stray malformed doc (e.g. a dev fixture using string-typed fields) degrades to a
    missing value rather than failing the whole load - canonicalize() already treats
    every one of these fields as nullable.
    """
    client = MongoClient(mongo_uri, serverSelectionTimeoutMS=2000)
    client.admin.command("ping")
    projection = {field: 1 for field in _TRAINING_FIELDS}
    frame = find_pandas_all(
        client[mongo_database]["train_stop_events"],
        {},
        schema=_TRAINING_SCHEMA,
        projection=projection,
        allow_invalid=True,
    )
    if frame.empty:
        raise RuntimeError("train_stop_events is empty; fetch real data first")
    return frame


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
    # category dtype (not object/str) before the groupby+rolling passes below: grouping by
    # int category codes instead of full Python string objects is both much lighter in
    # memory (millions of rows sharing a small set of interned categories) and faster to group.
    frame["train_number"] = frame["train_number"].fillna("unknown").astype(str).astype("category")
    frame["train_type"] = frame["train_type"].fillna("unknown").astype(str).astype("category")
    frame["route_key"] = (
        (frame["origin_station"].fillna("unknown").astype(str) + " -> " + frame["destination_station"].fillna("unknown").astype(str))
        .astype("category")
    )
    station_id = frame["station_id"] if "station_id" in frame.columns else frame["station_name"]
    frame["station_key"] = station_id.fillna(frame["station_name"]).fillna("unknown").astype(str).astype("category")
    # int16: stop sequences never approach 32k, so this is a 4x shrink over int64.
    frame["stop_sequence"] = pd.to_numeric(frame.get("stop_sequence"), errors="coerce").fillna(0).astype(np.int16)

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
    """Same fields as schedule_scalar_features (used for a single live prediction),
    computed for the whole training frame at once.

    Vectorized rather than event_time.apply(schedule_scalar_features).apply(pd.Series):
    the row-wise version calls a Python function once per row and then expands a
    Series of dicts into columns, which is fine for one prediction but was the
    dominant training cost at 31.7M rows (46+ minutes and still not done). hour_bucket
    and season only take 24 and 12 distinct inputs respectively, so mapping through a
    small dict is exact and orders of magnitude faster than a per-row callable.
    """
    frame = frame.copy()
    event_time = frame["event_time"]
    hour = event_time.dt.hour
    day_of_week = event_time.dt.dayofweek
    month = event_time.dt.month

    # int8: hour/day/month/bool flags all fit in 0-255, so this is a straight 8x
    # shrink over the default int64 dt-accessor dtype at multi-million-row scale.
    frame["hour_of_day"] = hour.astype(np.int8)
    frame["day_of_week"] = day_of_week.astype(np.int8)
    frame["month"] = month.astype(np.int8)
    frame["is_weekend"] = day_of_week.isin((5, 6)).astype(np.int8)
    frame["hour_bucket"] = hour.map({h: hour_bucket(h) for h in range(24)})
    frame["season"] = month.map({m: season_for_month(m) for m in range(1, 13)})

    unique_dates = event_time.dt.date.unique()
    holiday_by_date = {date: int(date in DE_HOLIDAYS) for date in unique_dates}
    frame["is_public_holiday"] = event_time.dt.date.map(holiday_by_date).astype(np.int8)
    return frame


def _group_order(indexed: pd.DataFrame, col: str) -> np.ndarray:
    """Row ids in the same (group, then original-within-group order) sequence that
    indexed.groupby(col).rolling(...) produces internally.

    groupby(sort=True) (the default) is a stable sort: groups come out in ascending
    key order, and rows within a group keep their original relative order. A plain
    stable sort by col alone reproduces that exact sequence without pandas' groupby
    ever running a Python-level callback per group - critical at multi-million-row
    scale, where a groupby().apply(lambda s: s) identity pass-through (the previous
    approach here) took minutes-to-hours purely from per-group Python call overhead,
    not from any real computation.
    """
    return indexed.sort_values(col, kind="stable")["_row_id"].to_numpy()


def _inverse_permutation(order: np.ndarray) -> np.ndarray:
    """inverse[j] = the position in `order` holding original row j - i.e. the numpy
    fancy-index permutation that maps a group-then-order-sequenced array straight back
    onto original row order.

    Computed ONCE per group column and reused for every stat (mean/std/max) rolled over
    that same grouping, in place of the previous approach of rebuilding a pandas Series
    and calling .reindex() once per stat: reindex has to construct a hash-map Index and
    do a lookup per row every single time it's called, which at multi-million-row scale
    dominated both runtime and peak memory once several stats per group were needed
    (mean/std/max across train, route, and station). A plain numpy permutation array
    does the identical realignment with none of that - just one O(n) fancy-index take.
    """
    inverse = np.empty(len(order), dtype=np.int64)
    inverse[order] = np.arange(len(order), dtype=np.int64)
    return inverse


def _assign_rolling(roll_result: pd.Series, inverse: np.ndarray) -> np.ndarray:
    """Realign a groupby().rolling() result (in group-then-original-order sequence) back
    onto the original frame's row order via the precomputed `inverse` permutation - see
    _inverse_permutation. Downcast to float32: delay-derived stats don't need float64
    precision, and this halves the memory of every rolling column at multi-million-row
    scale.
    """
    return roll_result.to_numpy()[inverse].astype(np.float32, copy=False)


def add_rolling_history_features(frame: pd.DataFrame, on_progress: Optional[Callable[[str], None]] = None) -> pd.DataFrame:
    """Rolling per-group delay stats using only rows strictly before each row's event_time."""

    def report(message: str) -> None:
        if on_progress:
            on_progress(message)

    indexed = frame.reset_index(drop=True)
    indexed["_row_id"] = indexed.index
    indexed = indexed.set_index("event_time")
    # One realignment permutation per group column, reused across every stat (mean/std/max)
    # computed on that grouping instead of rebuilt per (window, column, stat) triple.
    inverse_by_col = {col: _inverse_permutation(_group_order(indexed, col)) for col, _ in _GROUP_SPECS}
    for label, offset in _WINDOWS:
        for col, prefix in _GROUP_SPECS:
            grouped = indexed.groupby(col)
            roll = grouped["arrival_delay_min"].rolling(offset, min_periods=1, closed="left")
            indexed[f"{prefix}_delay_mean_{label}"] = _assign_rolling(roll.mean(), inverse_by_col[col])
            if label == "30d":
                indexed[f"{prefix}_delay_std_{label}"] = _assign_rolling(roll.std(), inverse_by_col[col])
            if label in ("30d", "90d"):
                indexed[f"{prefix}_delay_max_{label}"] = _assign_rolling(roll.max(), inverse_by_col[col])
        report(f"rolling history features: {label} window done")
    cancel_grouped = indexed.groupby("route_key")
    cancel_roll = cancel_grouped["cancelled"].rolling("30D", min_periods=1, closed="left")
    indexed["route_cancel_rate_30d"] = _assign_rolling(cancel_roll.mean(), inverse_by_col["route_key"])

    # How often this route spikes, not just whether it ever has - a route that blows past
    # SPIKE_THRESHOLD_MIN once a quarter and one that does it weekly share a similar rolling
    # max/mean but are very different risks; NaN (not 0) for cancelled rows so they're excluded
    # from the rate the same way they're excluded from delay_mean/std/max above.
    windows_by_label = dict(_WINDOWS)
    indexed["_is_spike"] = (indexed["arrival_delay_min"] > SPIKE_THRESHOLD_MIN).astype(float)
    indexed.loc[indexed["arrival_delay_min"].isna(), "_is_spike"] = float("nan")
    spike_grouped = indexed.groupby("route_key")
    for label in ("30d", "90d"):
        spike_roll = spike_grouped["_is_spike"].rolling(windows_by_label[label], min_periods=1, closed="left")
        indexed[f"route_spike_rate_{label}"] = _assign_rolling(spike_roll.mean(), inverse_by_col["route_key"])

    return indexed.reset_index().drop(columns=["_row_id", "_is_spike"])


def latest_event_time(mongo_uri: str, mongo_database: str) -> Optional[pd.Timestamp]:
    """The most recent planned_arrival_time actually ingested - used to anchor
    serving-time recency windows instead of wall-clock now (see snapshot_features)."""
    client = MongoClient(mongo_uri, serverSelectionTimeoutMS=2000)
    doc = client[mongo_database]["train_stop_events"].find_one(
        {}, {"_id": 0, "planned_arrival_time": 1}, sort=[("planned_arrival_time", -1)]
    )
    return pd.Timestamp(doc["planned_arrival_time"]) if doc else None


def history_stats(
    mongo_uri: str,
    mongo_database: str,
    history_anchor: pd.Timestamp,
    train_number: str,
    origin_station: str,
    destination_station: str,
    station_key: str,
) -> dict:
    """The train/route/station recency-window aggregates snapshot_features needs for
    one live prediction, computed server-side via $group instead of shipping every
    matching row to Python. A "does this train stop here" match is scoped to one
    train, but "does any train stop at this station" isn't - for a busy hub that can
    be tens of thousands of rows over 90 days, and pulling them all just to average
    a number is needless network+decode cost (and, with a single shared row cap
    across dimensions, risks that high-volume station rows crowd out the much
    smaller train/route matches the model actually weights most heavily)."""
    cutoff = history_anchor.to_pydatetime()
    widest = _WINDOWS[-1][1]
    identities = {
        "train": {"train_number": train_number},
        "route": {"origin_station": origin_station, "destination_station": destination_station},
        # station_key mirrors canonicalize()'s station_key column (station_id, falling
        # back to station_name) - matched by name here since a plain display name is
        # what serving actually has for a leg's stop.
        "station": {"station_name": station_key},
    }

    def query_one(identity: dict) -> dict:
        # A single $match scoped to the widest (90d) window, then bucket 7d/30d/90d
        # in one $group pass - 30d and 7d are subsets of it, so there's no need to
        # re-scan the collection per window. Plain aggregate(), not $facet: wrapping
        # these in one $facet measurably lost per-branch index selection and turned
        # into a multi-minute scan; separate calls (run concurrently below) kept the
        # fast, index-backed plan a standalone aggregate gets.
        window_start = (history_anchor - widest).to_pydatetime()
        bounds = {label: (history_anchor - delta).to_pydatetime() for label, delta in _WINDOWS}
        pipeline = [
            {
                "$match": {
                    "$and": [
                        {
                            "$or": [
                                {"planned_arrival_time": {"$gte": window_start, "$lt": cutoff}},
                                {"planned_departure_time": {"$gte": window_start, "$lt": cutoff}},
                            ]
                        },
                        identity,
                    ]
                }
            },
            {
                "$project": {
                    "cancelled": 1,
                    "event_time": {"$ifNull": ["$planned_arrival_time", "$planned_departure_time"]},
                    "delay": {
                        "$cond": [
                            {"$eq": ["$cancelled", 1]},
                            None,
                            {"$divide": [{"$subtract": ["$actual_arrival_time", "$planned_arrival_time"]}, 60000]},
                        ]
                    },
                }
            },
            {
                "$group": {
                    "_id": None,
                    **{
                        f"mean_{label}": {"$avg": {"$cond": [{"$gte": ["$event_time", bound]}, "$delay", None]}}
                        for label, bound in bounds.items()
                    },
                    "std_30d": {"$stdDevSamp": {"$cond": [{"$gte": ["$event_time", bounds["30d"]]}, "$delay", None]}},
                    "max_30d": {"$max": {"$cond": [{"$gte": ["$event_time", bounds["30d"]]}, "$delay", None]}},
                    "max_90d": {"$max": {"$cond": [{"$gte": ["$event_time", bounds["90d"]]}, "$delay", None]}},
                    "cancel_rate_30d": {
                        "$avg": {
                            "$cond": [
                                {"$gte": ["$event_time", bounds["30d"]]},
                                {"$cond": [{"$eq": ["$cancelled", 1]}, 1, 0]},
                                None,
                            ]
                        }
                    },
                    **{
                        f"spike_rate_{label}": {
                            "$avg": {
                                "$cond": [
                                    {"$and": [{"$gte": ["$event_time", bounds[label]]}, {"$ne": ["$delay", None]}]},
                                    {"$cond": [{"$gt": ["$delay", SPIKE_THRESHOLD_MIN]}, 1, 0]},
                                    None,
                                ]
                            }
                        }
                        for label in ("30d", "90d")
                    },
                }
            },
        ]
        client = MongoClient(mongo_uri, serverSelectionTimeoutMS=5000)
        rows = list(client[mongo_database]["train_stop_events"].aggregate(pipeline))
        return rows[0] if rows else {}

    with ThreadPoolExecutor(max_workers=len(identities)) as pool:
        futures = {prefix: pool.submit(query_one, identity) for prefix, identity in identities.items()}
        stats_by_dimension = {prefix: future.result() for prefix, future in futures.items()}

    features: dict = {}
    for label, _ in _WINDOWS:
        for prefix in identities:
            features[f"{prefix}_delay_mean_{label}"] = stats_by_dimension[prefix].get(f"mean_{label}")
            if label == "30d":
                features[f"{prefix}_delay_std_{label}"] = stats_by_dimension[prefix].get("std_30d")
            if label in ("30d", "90d"):
                features[f"{prefix}_delay_max_{label}"] = stats_by_dimension[prefix].get(f"max_{label}")
    features["route_cancel_rate_30d"] = stats_by_dimension["route"].get("cancel_rate_30d")
    features["route_spike_rate_30d"] = stats_by_dimension["route"].get("spike_rate_30d")
    features["route_spike_rate_90d"] = stats_by_dimension["route"].get("spike_rate_90d")
    return features


def query_arrival_window(
    mongo_uri: str,
    mongo_database: str,
    departure_time: pd.Timestamp,
    train_number: str,
    station_name: str,
    spread: pd.Timedelta = pd.Timedelta(hours=6),
) -> pd.DataFrame:
    """The +-spread slice of train_stop_events /accuracy needs to find the actual
    outcome for one logged prediction, queried directly instead of scanning a
    fully-loaded history frame."""
    window_start = (departure_time - spread).to_pydatetime()
    window_end = (departure_time + spread).to_pydatetime()
    time_filter = {
        "$or": [
            {"planned_arrival_time": {"$gte": window_start, "$lte": window_end}},
            {"planned_departure_time": {"$gte": window_start, "$lte": window_end}},
        ]
    }
    client = MongoClient(mongo_uri, serverSelectionTimeoutMS=2000)
    projection = {"_id": 0, **{field: 1 for field in _TRAINING_FIELDS}}
    query = {"$and": [time_filter, {"train_number": train_number, "station_name": station_name}]}
    docs = list(client[mongo_database]["train_stop_events"].find(query, projection))
    return canonicalize(pd.DataFrame(docs, columns=_TRAINING_FIELDS))


def snapshot_features(
    history_features: dict,
    event_time: pd.Timestamp,
    train_type: str,
    route_key: str,
    station_key: str,
    stop_sequence: int = 0,
) -> dict:
    """Merges history_stats' recency-window aggregates with the calendar/categorical
    fields for one live prediction. event_time drives the calendar features (actual
    departure time); history_stats is computed against history_anchor separately,
    since the source feed only publishes full months and a live departure time is
    normally weeks ahead of the newest ingested row."""
    features: dict = dict(history_features)
    features.update(schedule_scalar_features(event_time))
    features["train_type"] = train_type
    features["route_key"] = route_key
    features["station_key"] = station_key
    features["stop_sequence"] = stop_sequence
    return features
