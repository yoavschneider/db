"""Compare logged predictions (Mongo `predictions` collection) against actual outcomes
in `train_stop_events`, so we can check how good the model really is over time.

Usage:
    python scripts/evaluate_predictions.py
"""

from __future__ import annotations

import os

from pymongo import MongoClient

MONGO_URI = os.getenv("MONGO_URI", "mongodb://localhost:27018")
MONGO_DATABASE = os.getenv("MONGO_DATABASE", "db_risk_factor")


def actual_key(train_number: str, station: str, service_date: str) -> tuple[str, str, str]:
    return (train_number, station, service_date)


def build_actuals_index(database) -> dict:
    actuals = {}
    for event in database.train_stop_events.find(
        {}, {"train_number": 1, "station_id": 1, "station_name": 1, "service_date": 1,
             "planned_arrival_time": 1, "actual_arrival_time": 1, "cancelled": 1}
    ):
        station = event.get("station_id") or event.get("station_name")
        cancelled = str(event.get("cancelled")).strip().lower() in {"1", "true", "yes", "y"}
        delay_min = None
        if not cancelled and event.get("actual_arrival_time") and event.get("planned_arrival_time"):
            from datetime import datetime

            fmt_candidates = ["%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"]
            planned = parse_first(event["planned_arrival_time"], fmt_candidates)
            actual = parse_first(event["actual_arrival_time"], fmt_candidates)
            if planned and actual:
                delay_min = (actual - planned).total_seconds() / 60

        key = actual_key(str(event.get("train_number")), str(station), str(event.get("service_date")))
        actuals[key] = {"delay_min": delay_min, "cancelled": cancelled}
    return actuals


def parse_first(value: str, formats: list[str]):
    from datetime import datetime

    for fmt in formats:
        try:
            return datetime.strptime(value, fmt)
        except (ValueError, TypeError):
            continue
    return None


def main() -> None:
    client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=5000)
    database = client[MONGO_DATABASE]
    actuals = build_actuals_index(database)

    delay_errors = []
    cancellation_errors = []
    matched = 0
    pending = 0

    for prediction in database.predictions.find({}):
        service_date = prediction["departureTime"].strftime("%Y-%m-%d")
        for leg in prediction.get("legs", []):
            key = actual_key(str(prediction["trainNumber"]), str(leg["to"]), service_date)
            actual = actuals.get(key)
            if actual is None:
                pending += 1
                continue

            matched += 1
            if actual["delay_min"] is not None:
                delay_errors.append(abs(leg["delayMinutes"] - actual["delay_min"]))
            cancellation_errors.append((leg["cancellationProbability"] - int(actual["cancelled"])) ** 2)

    print(f"Matched legs with a known outcome: {matched}")
    print(f"Legs still pending an outcome:     {pending}")
    if delay_errors:
        print(f"Delay MAE (min):                   {sum(delay_errors) / len(delay_errors):.2f}")
    if cancellation_errors:
        print(f"Cancellation Brier score:           {sum(cancellation_errors) / len(cancellation_errors):.4f}")


if __name__ == "__main__":
    main()
