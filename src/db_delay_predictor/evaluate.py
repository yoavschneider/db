from __future__ import annotations

import argparse
import json

import pandas as pd

from db_delay_predictor.features import load_csv, prepare_training_frame
from db_delay_predictor.model import CLASSIFICATION_TARGETS, EmpiricalRiskModel


def main() -> None:
    parser = argparse.ArgumentParser(description="Evaluate a saved DB risk model on labeled data.")
    parser.add_argument("--input", required=True, help="CSV file with train_stop_events rows.")
    parser.add_argument("--model", required=True, help="JSON model artifact.")
    args = parser.parse_args()

    frame = prepare_training_frame(load_csv(args.input))
    model = EmpiricalRiskModel.load(args.model)
    scored = model.predict_frame(frame)
    prediction_col = f"predicted_{model.target}"

    actual = pd.to_numeric(scored[model.target], errors="coerce")
    prediction = pd.to_numeric(scored[prediction_col], errors="coerce")
    valid = actual.notna() & prediction.notna()

    if model.target in CLASSIFICATION_TARGETS:
        binary_pred = (prediction[valid] >= 0.5).astype(int)
        metrics = {
            "rows": int(valid.sum()),
            "base_rate": round(float(actual[valid].mean()), 4),
            "brier_score": round(float(((prediction[valid] - actual[valid]) ** 2).mean()), 4),
            "accuracy_at_0_5": round(float((binary_pred == actual[valid]).mean()), 4),
        }
    else:
        metrics = {
            "rows": int(valid.sum()),
            "mae_min": round(float((prediction[valid] - actual[valid]).abs().mean()), 2),
        }

    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
