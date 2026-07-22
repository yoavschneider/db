"""Load the repository's sample data and saved models into MongoDB.

This script is run by the ``mongo-seed`` Docker Compose service. It is
idempotent: each run replaces the collections with the checked-in artifacts.
"""

from __future__ import annotations

import csv
import json
import os
from datetime import UTC, datetime
from pathlib import Path

from pymongo import ASCENDING, MongoClient, ReplaceOne


ROOT_DIR = Path(__file__).resolve().parents[1]
DATABASE_NAME = os.getenv("MONGO_DATABASE", "db_risk_factor")
MONGO_URI = os.getenv("MONGO_URI", "mongodb://localhost:27017")
# ponytail: env var keeps this a one-flag switch between the checked-in sample
# and a real CSV produced by scripts/fetch_deutsche_bahn_data.py.
TRAIN_STOP_EVENTS_CSV = os.getenv("TRAIN_STOP_EVENTS_CSV", str(ROOT_DIR / "data/sample/train_stop_events_sample.csv"))

DATETIME_FIELDS = {
    "service_date",
    "planned_arrival_time",
    "actual_arrival_time",
    "planned_departure_time",
    "actual_departure_time",
}
INTEGER_FIELDS = {"stop_sequence", "cancelled"}


def csv_documents(path: Path) -> list[dict[str, object]]:
    with path.open(newline="", encoding="utf-8") as source:
        documents = []
        for row in csv.DictReader(source):
            document: dict[str, object] = dict(row)
            for field in DATETIME_FIELDS & document.keys():
                value = str(document[field]).strip()
                document[field] = datetime.fromisoformat(value.replace("Z", "+00:00")) if value else None
            for field in INTEGER_FIELDS & document.keys():
                value = str(document[field]).strip()
                document[field] = int(value) if value else 0
            documents.append(document)
        return documents


def json_document(path: Path) -> dict[str, object]:
    return json.loads(path.read_text(encoding="utf-8"))


def replace_collection(database, name: str, documents: list[dict[str, object]], key_fields: tuple[str, ...]) -> None:
    # Upsert by key instead of delete_many+insert_many - a failed/slow run would
    # otherwise leave the collection empty while re-inserting.
    if not documents:
        return
    operations = [ReplaceOne({field: doc[field] for field in key_fields}, doc, upsert=True) for doc in documents]
    database[name].bulk_write(operations, ordered=False)


def main() -> None:
    client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=10_000)
    client.admin.command("ping")
    database = client[DATABASE_NAME]

    historical_events = csv_documents(Path(TRAIN_STOP_EVENTS_CSV))
    future_timetable = csv_documents(ROOT_DIR / "data/sample/future_timetable_sample.csv")
    stop_event_keys = ("service_date", "train_id", "station_id", "stop_sequence")
    replace_collection(database, "train_stop_events", historical_events, stop_event_keys)
    replace_collection(database, "future_timetable", future_timetable, stop_event_keys)

    models = []
    metrics = []
    for model_path in sorted((ROOT_DIR / "models").glob("*_model.json")):
        payload = json_document(model_path)
        # Store the model payload as JSON to preserve arbitrary learned lookup keys.
        models.append(
            {
                "target": payload["target"],
                "model_type": payload["model_type"],
                "kind": payload["kind"],
                "row_count": payload["row_count"],
                "source_file": model_path.name,
                "model_json": json.dumps(payload),
                "imported_at": datetime.now(UTC),
            }
        )
    for metrics_path in sorted((ROOT_DIR / "models").glob("*_metrics.json")):
        payload = json_document(metrics_path)
        metrics.append(
            {
                "target": payload["target"],
                "source_file": metrics_path.name,
                "metrics": payload,
                "imported_at": datetime.now(UTC),
            }
        )
    replace_collection(database, "models", models, ("target",))
    replace_collection(database, "model_metrics", metrics, ("target",))

    database.train_stop_events.create_index(
        [("service_date", ASCENDING), ("train_id", ASCENDING), ("station_id", ASCENDING), ("stop_sequence", ASCENDING)],
        unique=True,
        name="service_train_station_stop",
    )
    # Query-support indexes on train_stop_events (train_number/station/time combos) are
    # created by model_service on startup (see model_service/app.py:_ensure_indexes) so
    # they self-heal on every deploy instead of depending on this import having run.
    database.future_timetable.create_index(
        [("service_date", ASCENDING), ("train_id", ASCENDING), ("station_id", ASCENDING), ("stop_sequence", ASCENDING)],
        unique=True,
        name="future_service_train_station_stop",
    )
    database.models.create_index("target", unique=True)
    database.model_metrics.create_index("target", unique=True)

    print(
        "Loaded "
        f"{len(historical_events)} train-stop events, {len(future_timetable)} future timetable rows, "
        f"{len(models)} models, and {len(metrics)} metric documents into '{DATABASE_NAME}'."
    )


if __name__ == "__main__":
    main()
