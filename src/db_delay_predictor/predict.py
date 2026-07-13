from __future__ import annotations

import argparse

from db_delay_predictor.features import load_csv, prepare_prediction_frame
from db_delay_predictor.model import EmpiricalRiskModel


def main() -> None:
    parser = argparse.ArgumentParser(description="Predict DB delay/cancellation risk.")
    parser.add_argument("--input", required=True, help="CSV file with future timetable rows.")
    parser.add_argument("--model", required=True, help="JSON model artifact from train.py.")
    parser.add_argument("--output", required=True, help="CSV output path.")
    args = parser.parse_args()

    raw = load_csv(args.input)
    frame = prepare_prediction_frame(raw)
    model = EmpiricalRiskModel.load(args.model)
    scored = model.predict_frame(frame)

    output_columns = [
        "service_date",
        "train_id",
        "train_number",
        "train_type",
        "origin_station",
        "destination_station",
        "station_id",
        "station_name",
        "planned_arrival_time",
        f"predicted_{model.target}",
        "risk_explanation",
    ]
    if model.kind == "classification":
        output_columns.insert(-1, "risk_percent")

    scored[output_columns].to_csv(args.output, index=False)
    print(f"Wrote predictions to {args.output}")


if __name__ == "__main__":
    main()
