from __future__ import annotations

import argparse
import json
from pathlib import Path

import pandas as pd

from db_delay_predictor.features import load_csv, prepare_training_frame
from db_delay_predictor.model import CLASSIFICATION_TARGETS, EmpiricalRiskModel


def main() -> None:
    parser = argparse.ArgumentParser(description="Train DB delay/cancellation baseline model.")
    parser.add_argument("--input", required=True, help="CSV file with train_stop_events rows.")
    parser.add_argument("--target", required=True, help="Target column, for example delay_15.")
    parser.add_argument("--model-out", required=True, help="Path for the JSON model artifact.")
    parser.add_argument("--metrics-out", help="Optional JSON metrics output path.")
    args = parser.parse_args()

    raw = load_csv(args.input)
    frame = prepare_training_frame(raw)
    train_frame, valid_frame = time_split(frame)

    validation_model = EmpiricalRiskModel.fit(train_frame, args.target)
    final_model = EmpiricalRiskModel.fit(frame, args.target)
    final_model.save(args.model_out)

    metrics = evaluate(validation_model, valid_frame, args.target)
    metrics["train_rows"] = len(train_frame)
    metrics["validation_rows"] = len(valid_frame)
    metrics["target"] = args.target
    metrics["model_out"] = args.model_out
    metrics["model_rows"] = len(frame)

    if args.metrics_out:
        Path(args.metrics_out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.metrics_out).write_text(json.dumps(metrics, indent=2), encoding="utf-8")

    print(json.dumps(metrics, indent=2))


def time_split(frame: pd.DataFrame, validation_fraction: float = 0.25) -> tuple[pd.DataFrame, pd.DataFrame]:
    sorted_frame = frame.sort_values("event_time")
    split_index = max(int(len(sorted_frame) * (1 - validation_fraction)), 1)
    if split_index >= len(sorted_frame):
        return sorted_frame, sorted_frame
    return sorted_frame.iloc[:split_index].copy(), sorted_frame.iloc[split_index:].copy()


def evaluate(model: EmpiricalRiskModel, frame: pd.DataFrame, target: str) -> dict[str, float]:
    scored = model.predict_frame(frame)
    prediction_col = f"predicted_{target}"
    actual = pd.to_numeric(scored[target], errors="coerce")
    prediction = pd.to_numeric(scored[prediction_col], errors="coerce")
    valid = actual.notna() & prediction.notna()

    if not valid.any():
        return {"rows": 0}

    actual = actual[valid]
    prediction = prediction[valid]

    if target in CLASSIFICATION_TARGETS:
        binary_pred = (prediction >= 0.5).astype(int)
        return {
            "rows": int(valid.sum()),
            "base_rate": round(float(actual.mean()), 4),
            "brier_score": round(float(((prediction - actual) ** 2).mean()), 4),
            "accuracy_at_0_5": round(float((binary_pred == actual).mean()), 4),
            "mean_prediction": round(float(prediction.mean()), 4),
        }

    return {
        "rows": int(valid.sum()),
        "mae_min": round(float((prediction - actual).abs().mean()), 2),
        "mean_actual_min": round(float(actual.mean()), 2),
        "mean_prediction_min": round(float(prediction.mean()), 2),
    }


if __name__ == "__main__":
    main()
