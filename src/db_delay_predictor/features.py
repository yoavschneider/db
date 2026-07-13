from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable

import pandas as pd


REQUIRED_EVENT_COLUMNS = [
    "service_date",
    "train_id",
    "train_number",
    "train_type",
    "origin_station",
    "destination_station",
    "station_id",
    "station_name",
    "stop_sequence",
    "planned_arrival_time",
    "planned_departure_time",
    "cancelled",
]

REQUIRED_FUTURE_COLUMNS = [
    "service_date",
    "train_id",
    "train_number",
    "train_type",
    "origin_station",
    "destination_station",
    "station_id",
    "station_name",
    "stop_sequence",
    "planned_arrival_time",
    "planned_departure_time",
]


@dataclass(frozen=True)
class FeatureConfig:
    major_hubs: tuple[str, ...] = (
        "BERLIN_HBF",
        "MUENCHEN_HBF",
        "FRANKFURT_MAIN_HBF",
        "HAMBURG_HBF",
        "KOELN_HBF",
        "HANNOVER_HBF",
        "LEIPZIG_HBF",
        "DORTMUND_HBF",
        "NUERNBERG_HBF",
    )


def load_csv(path: str) -> pd.DataFrame:
    return pd.read_csv(path)


def prepare_training_frame(df: pd.DataFrame, config: FeatureConfig | None = None) -> pd.DataFrame:
    validate_columns(df, REQUIRED_EVENT_COLUMNS)
    frame = canonicalize(df)
    frame = add_targets(frame)
    frame = add_schedule_features(frame, config or FeatureConfig())
    frame = add_prior_history_features(frame)
    return frame


def prepare_prediction_frame(df: pd.DataFrame, config: FeatureConfig | None = None) -> pd.DataFrame:
    validate_columns(df, REQUIRED_FUTURE_COLUMNS)
    frame = canonicalize(df, include_actuals=False)
    frame = add_schedule_features(frame, config or FeatureConfig())
    return frame


def validate_columns(df: pd.DataFrame, required: Iterable[str]) -> None:
    missing = [column for column in required if column not in df.columns]
    if missing:
        raise ValueError(f"Missing required columns: {', '.join(missing)}")


def canonicalize(df: pd.DataFrame, include_actuals: bool = True) -> pd.DataFrame:
    frame = df.copy()
    frame["service_date"] = pd.to_datetime(frame["service_date"]).dt.date.astype("string")
    frame["planned_arrival_time"] = pd.to_datetime(frame["planned_arrival_time"], errors="coerce")
    frame["planned_departure_time"] = pd.to_datetime(frame["planned_departure_time"], errors="coerce")
    frame["event_time"] = frame["planned_arrival_time"].fillna(frame["planned_departure_time"])

    if include_actuals:
        for column in ["actual_arrival_time", "actual_departure_time"]:
            if column in frame.columns:
                frame[column] = pd.to_datetime(frame[column], errors="coerce")
            else:
                frame[column] = pd.NaT

    if "cancelled" in frame.columns:
        frame["cancelled"] = normalize_bool(frame["cancelled"])
    else:
        frame["cancelled"] = 0
    frame["route_key"] = (
        frame["origin_station"].fillna("unknown").astype(str)
        + " -> "
        + frame["destination_station"].fillna("unknown").astype(str)
    )
    frame["station_key"] = frame["station_id"].fillna(frame["station_name"]).astype(str)
    frame["train_number"] = frame["train_number"].astype(str)
    frame["train_type"] = frame["train_type"].astype(str)
    frame["stop_sequence"] = pd.to_numeric(frame["stop_sequence"], errors="coerce").fillna(0).astype(int)
    return frame


def normalize_bool(value: pd.Series) -> pd.Series:
    normalized = value.fillna(False)
    if normalized.dtype == bool:
        return normalized.astype(int)

    return normalized.astype(str).str.strip().str.lower().isin({"1", "true", "yes", "y"}).astype(int)


def add_targets(df: pd.DataFrame) -> pd.DataFrame:
    frame = df.copy()

    if "arrival_delay_min" not in frame.columns:
        frame["arrival_delay_min"] = minutes_between(
            frame["actual_arrival_time"],
            frame["planned_arrival_time"],
        )

    if "departure_delay_min" not in frame.columns:
        frame["departure_delay_min"] = minutes_between(
            frame["actual_departure_time"],
            frame["planned_departure_time"],
        )

    frame.loc[frame["cancelled"] == 1, ["arrival_delay_min", "departure_delay_min"]] = pd.NA
    delay_for_labels = frame["arrival_delay_min"].fillna(0)
    frame["delay_5"] = ((delay_for_labels >= 5) & (frame["cancelled"] == 0)).astype(int)
    frame["delay_15"] = ((delay_for_labels >= 15) & (frame["cancelled"] == 0)).astype(int)
    frame["delay_30"] = ((delay_for_labels >= 30) & (frame["cancelled"] == 0)).astype(int)
    return frame


def minutes_between(actual: pd.Series, planned: pd.Series) -> pd.Series:
    delta = actual - planned
    return delta.dt.total_seconds().div(60).round().astype("Int64")


def add_schedule_features(df: pd.DataFrame, config: FeatureConfig) -> pd.DataFrame:
    frame = df.copy()
    event_time = pd.to_datetime(frame["event_time"], errors="coerce")
    frame["hour_of_day"] = event_time.dt.hour.fillna(-1).astype(int)
    frame["day_of_week"] = event_time.dt.dayofweek.fillna(-1).astype(int)
    frame["month"] = event_time.dt.month.fillna(-1).astype(int)
    frame["is_weekend"] = frame["day_of_week"].isin([5, 6]).astype(int)
    frame["hour_bucket"] = frame["hour_of_day"].map(hour_bucket)
    frame["is_major_hub"] = frame["station_key"].isin(config.major_hubs).astype(int)

    dwell = frame["planned_departure_time"] - frame["planned_arrival_time"]
    frame["planned_dwell_min"] = dwell.dt.total_seconds().div(60).clip(lower=0).fillna(0).round(1)
    return frame


def hour_bucket(hour: int) -> str:
    if hour < 0:
        return "unknown"
    if hour < 6:
        return "night"
    if 6 <= hour < 10:
        return "morning_peak"
    if 10 <= hour < 16:
        return "midday"
    if 16 <= hour < 20:
        return "evening_peak"
    return "late"


def add_prior_history_features(df: pd.DataFrame) -> pd.DataFrame:
    frame = df.sort_values(["event_time", "train_id", "stop_sequence"]).copy()

    frame["prior_delay_train_mean"] = prior_group_mean(frame, ["train_number"], "arrival_delay_min")
    frame["prior_delay_route_mean"] = prior_group_mean(frame, ["route_key"], "arrival_delay_min")
    frame["prior_delay_station_mean"] = prior_group_mean(frame, ["station_key"], "arrival_delay_min")
    frame["prior_delay_route_station_mean"] = prior_group_mean(
        frame,
        ["route_key", "station_key"],
        "arrival_delay_min",
    )
    frame["prior_cancel_route_rate"] = prior_group_mean(frame, ["route_key"], "cancelled")

    return frame.sort_index()


def prior_group_mean(df: pd.DataFrame, group_cols: list[str], value_col: str) -> pd.Series:
    values = pd.to_numeric(df[value_col], errors="coerce")
    temp = df[group_cols].copy()
    temp["_value"] = values
    temp["_valid"] = values.notna().astype(int)
    temp["_value_filled"] = values.fillna(0)

    grouped = temp.groupby(group_cols, dropna=False, sort=False)
    cumulative_sum = grouped["_value_filled"].cumsum() - temp["_value_filled"]
    cumulative_count = grouped["_valid"].cumsum() - temp["_valid"]
    result = cumulative_sum / cumulative_count.replace(0, pd.NA)
    return result.astype("Float64")
