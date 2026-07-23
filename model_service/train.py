from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Callable, Optional

import lightgbm as lgb
import numpy as np
import pandas as pd

from model_service.features import (
    CATEGORICAL_COLUMNS,
    FEATURE_COLUMNS,
    SPIKE_THRESHOLD_MIN,
    add_rolling_history_features,
    add_schedule_features,
    canonicalize,
    load_history_raw,
)

CATEGORICAL_INDICES = [FEATURE_COLUMNS.index(col) for col in CATEGORICAL_COLUMNS]


def build_category_maps(table: pd.DataFrame) -> dict[str, dict[str, int]]:
    return {
        col: {value: code for code, value in enumerate(sorted(table[col].astype(str).unique()))}
        for col in CATEGORICAL_COLUMNS
    }


def encode_categoricals(frame: pd.DataFrame, category_maps: dict[str, dict[str, int]]) -> pd.DataFrame:
    encoded = frame[FEATURE_COLUMNS].copy()
    for col, mapping in category_maps.items():
        unknown_code = len(mapping)
        encoded[col] = encoded[col].astype(str).map(mapping).fillna(unknown_code).astype(int)
    return encoded


def matrix_for(frame: pd.DataFrame, category_maps: dict[str, dict[str, int]]) -> pd.DataFrame:
    # float32: at 55M rows x ~24 columns, float64 (the previous dtype) means two full
    # matrices (delay_x + the cancel-model matrix) alive at once cost ~35GB - the OOM
    # observed mid-run on "training cancellation model". LightGBM doesn't need float64
    # precision for these features, so this halves that peak.
    return encode_categoricals(frame, category_maps).astype(np.float32)


def chronological_split(frame: pd.DataFrame, valid_fraction: float = 0.2) -> tuple[pd.DataFrame, pd.DataFrame]:
    sorted_frame = frame.sort_values("event_time")
    split = max(int(len(sorted_frame) * (1 - valid_fraction)), 1)
    if split >= len(sorted_frame):
        return sorted_frame, sorted_frame.iloc[0:0]
    return sorted_frame.iloc[:split].copy(), sorted_frame.iloc[split:].copy()


def train_booster(x: pd.DataFrame, y: pd.Series, objective: str, alpha: Optional[float] = None) -> lgb.Booster:
    dataset = lgb.Dataset(x, label=y, categorical_feature=CATEGORICAL_INDICES, free_raw_data=False)
    params = {
        "objective": objective,
        "num_leaves": 31,
        "min_child_samples": 5,
        "verbose": -1,
    }
    if alpha is not None:
        params["alpha"] = alpha
    return lgb.train(params, dataset, num_boost_round=300)


def train_models(
    model_dir: str,
    mongo_uri: str,
    mongo_database: str,
    on_progress: Optional[Callable[[int, str], None]] = None,
) -> dict:
    def report(progress: int, message: str) -> None:
        if on_progress:
            on_progress(progress, message)

    report(5, "loading history")
    raw = load_history_raw(mongo_uri, mongo_database)
    report(10, f"loaded {len(raw)} rows; canonicalizing")
    canon = canonicalize(raw)
    del raw  # each stage below builds a full new multi-million-row copy; drop the prior one immediately
    report(15, "computing rolling history features (train/route/station delay stats)")
    rolled = add_rolling_history_features(canon, on_progress=lambda message: report(15, message))
    del canon
    report(22, "computing schedule features")
    table = add_schedule_features(rolled)
    del rolled
    report(25, "building category maps")
    category_maps = build_category_maps(table)
    train_frame, valid_frame = chronological_split(table)

    report(30, "training delay model")
    delay_train = train_frame[train_frame["cancelled"] == 0].dropna(subset=["arrival_delay_min"])
    delay_valid = valid_frame[valid_frame["cancelled"] == 0].dropna(subset=["arrival_delay_min"])
    delay_x = matrix_for(delay_train, category_maps)
    delay_y = delay_train["arrival_delay_min"]
    delay_booster = train_booster(delay_x, delay_y, "regression")

    # Worst-reasonable-delay (delayMinutesHigh) used to be mean + a std-dev spread, which badly
    # underestimates real delay distributions: they're right-skewed (long tail of big delays),
    # not the symmetric bell curve a std-dev band assumes. A quantile model trained directly on
    # "how bad is the 90th-percentile outcome" captures that tail instead of guessing it from
    # variance. p10 for the low bound too, so both ends come from the same real distribution.
    report(45, "training worst-case delay quantile models")
    p10_booster = train_booster(delay_x, delay_y, "quantile", alpha=0.1)
    p90_booster = train_booster(delay_x, delay_y, "quantile", alpha=0.9)

    report(60, "training cancellation model")
    cancel_booster = train_booster(matrix_for(train_frame, category_maps), train_frame["cancelled"], "binary")

    # "Probability of a spike" is its own model, not derived from the mean/quantile heads:
    # a route with one 159-min outlier in ninety trips and one with five 90-min outliers can
    # look identical on delayMinutesHigh (both p90 near the outlier), but the second is a much
    # more frequent risk - training directly on "was this specific trip > threshold" over many
    # historical rows captures that frequency the same way cancel_booster already does for
    # cancellations.
    report(70, "training spike probability model")
    spike_y = (delay_y > SPIKE_THRESHOLD_MIN).astype(int)
    spike_booster = train_booster(delay_x, spike_y, "binary")

    report(85, "evaluating")
    metrics = {
        "delay_minutes": evaluate_regression(delay_booster, delay_valid, category_maps),
        "delay_minutes_p90": evaluate_quantile(p90_booster, delay_valid, category_maps, alpha=0.9),
        "cancellation": evaluate_classification(cancel_booster, valid_frame, valid_frame["cancelled"], category_maps),
        "spike_probability": evaluate_classification(
            spike_booster, delay_valid, (delay_valid["arrival_delay_min"] > SPIKE_THRESHOLD_MIN).astype(int), category_maps
        ),
        "train_rows": len(train_frame),
        "valid_rows": len(valid_frame),
        "trained_at": datetime.now(UTC).isoformat(),
    }

    out_dir = Path(model_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    delay_booster.save_model(str(out_dir / "delay_minutes_model.txt"))
    p10_booster.save_model(str(out_dir / "delay_minutes_p10_model.txt"))
    p90_booster.save_model(str(out_dir / "delay_minutes_p90_model.txt"))
    cancel_booster.save_model(str(out_dir / "cancellation_model.txt"))
    spike_booster.save_model(str(out_dir / "spike_probability_model.txt"))
    (out_dir / "category_maps.json").write_text(json.dumps(category_maps, indent=2), encoding="utf-8")
    (out_dir / "metrics.json").write_text(json.dumps(metrics, indent=2), encoding="utf-8")
    report(100, "done")
    return metrics


def evaluate_regression(booster: lgb.Booster, valid_frame: pd.DataFrame, category_maps: dict) -> dict:
    if valid_frame.empty:
        return {"rows": 0}
    prediction = booster.predict(matrix_for(valid_frame, category_maps))
    return {
        "rows": len(valid_frame),
        "mae_min": round(float((prediction - valid_frame["arrival_delay_min"]).abs().mean()), 2),
        "mean_abs_delay_min": round(float(valid_frame["arrival_delay_min"].abs().mean()), 2),
    }


def evaluate_quantile(booster: lgb.Booster, valid_frame: pd.DataFrame, category_maps: dict, alpha: float) -> dict:
    """Coverage should land near `alpha` (e.g. ~90% of actual delays at/below the p90
    prediction) - far off that means the quantile head isn't tracking the real tail."""
    if valid_frame.empty:
        return {"rows": 0}
    prediction = booster.predict(matrix_for(valid_frame, category_maps))
    actual = valid_frame["arrival_delay_min"].to_numpy()
    diff = actual - prediction
    pinball = ((alpha * diff) * (diff >= 0) + ((alpha - 1) * diff) * (diff < 0)).mean()
    return {
        "rows": len(valid_frame),
        "coverage": round(float((actual <= prediction).mean()), 4),
        "pinball_loss": round(float(pinball), 3),
    }


def evaluate_classification(booster: lgb.Booster, valid_frame: pd.DataFrame, actual: pd.Series, category_maps: dict) -> dict:
    if valid_frame.empty:
        return {"rows": 0}
    prediction = booster.predict(matrix_for(valid_frame, category_maps))
    return {
        "rows": len(valid_frame),
        "base_rate": round(float(actual.mean()), 4),
        "brier_score": round(float(((prediction - actual) ** 2).mean()), 4),
    }


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Train the LightGBM delay/cancellation models from Mongo's train_stop_events.")
    parser.add_argument("--model-dir", default="model_service/models")
    parser.add_argument("--mongo-uri", default="mongodb://localhost:27017")
    parser.add_argument("--mongo-database", default="db_risk_factor")
    args = parser.parse_args()

    def _print_progress(progress: int, message: str) -> None:
        print(f"[{progress:3d}%] {message}", flush=True)

    metrics = train_models(
        args.model_dir,
        mongo_uri=args.mongo_uri,
        mongo_database=args.mongo_database,
        on_progress=_print_progress,
    )
    print(json.dumps(metrics, indent=2))
