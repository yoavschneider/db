from __future__ import annotations

import json
import logging
import os
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Optional

import lightgbm as lgb
import pandas as pd
import pyarrow.parquet as pq
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field
from pymongo import MongoClient
from pymongo.errors import BulkWriteError

from model_service.features import FEATURE_COLUMNS, load_history, snapshot_features
from model_service.train import train_models
from scripts.fetch_deutsche_bahn_data import HF_REPO, to_train_stop_events

MODEL_DIR = os.getenv("MODEL_DIR", "model_service/models")
MONGO_URI = os.getenv("MONGO_URI", "mongodb://localhost:27017")
MONGO_DATABASE = os.getenv("MONGO_DATABASE", "db_risk_factor")
DEFAULT_DELAY_SPREAD = 8.0

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("model_service")

app = FastAPI(title="DB delay/cancellation model service")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def predictions_collection():
    # ponytail: a fresh client per call avoids event-loop/fork issues; local Mongo
    # calls are cheap enough that connection pooling isn't worth the complexity yet.
    try:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=1000)
        client.admin.command("ping")
        return client[MONGO_DATABASE]["predictions"]
    except Exception as error:  # noqa: BLE001 - logging never blocks a prediction response
        logger.warning("Mongo unavailable, skipping prediction logging: %s", error)
        return None


class Leg(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    from_: str = Field(alias="from")
    to: str


class PredictRequest(BaseModel):
    trainNumber: str
    trainType: Optional[str] = "unknown"
    departureTime: Optional[str] = None
    legs: list[Leg]


class LegEstimate(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    from_: str = Field(alias="from")
    to: str
    delayMinutes: int
    delayMinutesLow: int
    delayMinutesHigh: int
    cancellationProbability: float
    explanation: str


class PredictResponse(BaseModel):
    legs: list[LegEstimate]


class TrainRequest(BaseModel):
    modelDir: Optional[str] = None


class ModelState:
    def __init__(self) -> None:
        self.history: Optional[pd.DataFrame] = None
        self.delay_booster: Optional[lgb.Booster] = None
        self.cancel_booster: Optional[lgb.Booster] = None
        self.category_maps: dict = {}

    @property
    def ready(self) -> bool:
        return self.delay_booster is not None and self.cancel_booster is not None and self.history is not None

    def load(self, model_dir: str) -> None:
        model_path = Path(model_dir)
        try:
            self.history = load_history(MONGO_URI, MONGO_DATABASE)
        except Exception as error:  # noqa: BLE001 - no real data fetched yet is a normal cold-start state
            logger.warning("No history loaded: %s", error)
            self.history = None
        delay_model_path = model_path / "delay_minutes_model.txt"
        cancel_model_path = model_path / "cancellation_model.txt"
        category_maps_path = model_path / "category_maps.json"
        if delay_model_path.exists() and cancel_model_path.exists() and category_maps_path.exists():
            self.delay_booster = lgb.Booster(model_file=str(delay_model_path))
            self.cancel_booster = lgb.Booster(model_file=str(cancel_model_path))
            self.category_maps = json.loads(category_maps_path.read_text(encoding="utf-8"))


state = ModelState()


# ponytail: single global dict per job is enough for a one-operator admin panel;
# add a lock/queue if concurrent requests for the same job ever become a real risk.
def _new_job_status() -> dict:
    return {"state": "idle", "progress": 0, "message": "", "logs": [], "error": None}


def _log(status: dict, progress: int, message: str) -> None:
    status["progress"] = progress
    status["message"] = message
    status["logs"].append({"time": datetime.now(UTC).isoformat(), "message": message})
    logger.info(message)


train_status = _new_job_status()
fetch_status = _new_job_status()


@app.on_event("startup")
def _startup() -> None:
    logger.info("loading model from %s", MODEL_DIR)
    state.load(MODEL_DIR)
    logger.info("model ready=%s", state.ready)


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "modelReady": state.ready}


def _run_training(model_dir: str) -> None:
    try:
        train_status.update(state="running", progress=0, error=None, logs=[])
        _log(train_status, 0, "starting training")
        metrics = train_models(
            model_dir,
            mongo_uri=MONGO_URI,
            mongo_database=MONGO_DATABASE,
            on_progress=lambda progress, message: _log(train_status, progress, message),
        )
        state.load(model_dir)
        train_status["state"] = "done"
        train_status["metrics"] = metrics
        _log(train_status, 100, "done")
    except Exception as error:  # noqa: BLE001 - surface any training failure to the admin UI
        train_status["state"] = "error"
        train_status["error"] = str(error)
        _log(train_status, train_status["progress"], f"error: {error}")


@app.post("/train")
def train(req: TrainRequest) -> dict:
    if train_status["state"] == "running":
        raise HTTPException(status_code=409, detail="Training already in progress")

    model_dir = req.modelDir or MODEL_DIR
    threading.Thread(target=_run_training, args=(model_dir,), daemon=True).start()
    return {"status": "started"}


@app.get("/train/status")
def training_status() -> dict:
    metrics_path = Path(MODEL_DIR) / "metrics.json"
    last_trained_at = None
    last_metrics = None
    if metrics_path.exists():
        last_metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
        last_trained_at = last_metrics.get("trained_at")
    return {**train_status, "lastTrainedAt": last_trained_at, "lastMetrics": last_metrics}


class FetchDataRequest(BaseModel):
    sinceDays: int = 90


def _months_for_days(since_days: int) -> list[str]:
    """The dataset only ships whole-month files, so covering the last N days
    means pulling every month that range touches."""
    end = datetime.now(UTC)
    cursor = (end - timedelta(days=since_days)).replace(day=1)
    months = []
    while cursor <= end:
        months.append(f"{cursor.year:04d}-{cursor.month:02d}")
        cursor = (cursor.replace(day=28) + timedelta(days=4)).replace(day=1)
    return months


# ponytail: recent months cover every German station (not just the ~100 biggest,
# per the dataset's own README), so `pd.read_parquet` on a whole month can still
# OOM even one month at a time. Reading in row-group-sized batches instead bounds
# peak memory to ~200k rows regardless of month size. Trade-off: to_train_stop_events's
# origin-station lookup only sees rows within the current batch, so a ride whose
# stops straddle a batch boundary can get a slightly wrong origin_station - acceptable
# for training features, not worth cross-batch bookkeeping here.
_RAW_PARQUET_COLUMNS = [
    "station_name", "eva", "train_number", "final_destination_station",
    "is_canceled", "train_type", "train_line_ride_id", "train_line_station_num",
    "arrival_planned_time", "arrival_change_time", "departure_planned_time", "departure_change_time",
]
_BATCH_SIZE = 200_000
_LOG_EVERY_ROWS = 1_000_000
_HF_RESOLVE_URL = "https://huggingface.co/datasets/{repo}/resolve/main/{filename}"


def _download_month(month: str, dest_dir: str, on_progress) -> Optional[str]:
    """Stream one month's parquet to disk, reporting progress every ~10%.
    Returns None if the month isn't published yet (404)."""
    import requests

    os.makedirs(dest_dir, exist_ok=True)
    filename = f"monthly_processed_data/data-{month}.parquet"
    url = _HF_RESOLVE_URL.format(repo=HF_REPO, filename=filename)
    dest_path = os.path.join(dest_dir, f"data-{month}.parquet")

    with requests.get(url, stream=True, timeout=30) as response:
        if response.status_code == 404:
            return None
        response.raise_for_status()
        total = int(response.headers.get("content-length", 0))
        downloaded = 0
        last_logged_pct = -10
        with open(dest_path, "wb") as file:
            for chunk in response.iter_content(chunk_size=8 * 1024 * 1024):
                file.write(chunk)
                downloaded += len(chunk)
                if not total:
                    continue
                pct = int(downloaded / total * 100)
                if pct - last_logged_pct >= 10:
                    on_progress(downloaded, total)
                    last_logged_pct = pct
    return dest_path


def _run_fetch(since_days: int) -> None:
    try:
        fetch_status.update(state="running", progress=0, error=None, logs=[], rows=None)
        months = _months_for_days(since_days)
        _log(fetch_status, 0, f"fetching last {since_days} days -> months {', '.join(months)}")

        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=5000)
        client.admin.command("ping")
        collection = client[MONGO_DATABASE]["train_stop_events"]
        collection.delete_many({})

        cutoff = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=since_days)
        total_steps = len(months) * 2
        step = 0
        total_rows = 0

        for month in months:
            _log(fetch_status, round(step / total_steps * 95), f"downloading {month}")

            def _log_download_progress(downloaded: int, total: int, month=month) -> None:
                mb_done, mb_total = downloaded / 1_000_000, total / 1_000_000
                pct = round(downloaded / total * 100)
                _log(fetch_status, round(step / total_steps * 95), f"downloading {month}: {mb_done:.0f}/{mb_total:.0f} MB ({pct}%)")

            path = _download_month(month, "tmp/deutsche-bahn-data", _log_download_progress)
            if path is None:
                # the current month's file isn't published until the month ends
                step += 2
                _log(fetch_status, round(step / total_steps * 95), f"skipping {month}: not published yet")
                continue
            step += 1

            _log(fetch_status, round(step / total_steps * 95), f"converting {month}")
            month_rows = 0
            rows_since_log = 0
            parquet_file = pq.ParquetFile(path)
            for batch in parquet_file.iter_batches(columns=_RAW_PARQUET_COLUMNS, batch_size=_BATCH_SIZE):
                raw = batch.to_pandas()
                if raw.empty:
                    continue
                converted = to_train_stop_events(raw)
                del raw
                converted = converted[pd.to_datetime(converted["planned_arrival_time"]) >= cutoff]
                # the source data has multiple realtime snapshots per (date, train, station,
                # stop); train_stop_events has a unique index on that key, so keep only the
                # latest snapshot per key to satisfy it.
                converted = converted.drop_duplicates(
                    subset=["service_date", "train_id", "station_id", "stop_sequence"], keep="last"
                )
                # .where(..., None) on a datetime64 column casts None back to NaT, which
                # pymongo can't encode; go through object dtype so None actually sticks.
                docs = converted.astype(object).where(pd.notna(converted), None).to_dict("records")
                del converted
                if docs:
                    try:
                        collection.insert_many(docs, ordered=False)
                    except BulkWriteError as error:
                        write_errors = error.details.get("writeErrors", [])
                        if any(e["code"] != 11000 for e in write_errors):
                            raise
                        _log(fetch_status, round(step / total_steps * 95), f"{month}: skipped {len(write_errors)} duplicate rows")
                month_rows += len(docs)
                rows_since_log += len(docs)
                if rows_since_log >= _LOG_EVERY_ROWS:
                    _log(fetch_status, round(step / total_steps * 95), f"{month}: {month_rows} rows so far")
                    rows_since_log = 0
            step += 1

            total_rows += month_rows
            try:
                os.remove(path)  # free disk before the next ~600MB month downloads
            except OSError:
                pass
            _log(fetch_status, round(step / total_steps * 95), f"loaded {month_rows} rows from {month}")

        if total_rows == 0:
            raise RuntimeError(f"None of the requested months ({', '.join(months)}) had data after filtering")

        fetch_status["state"] = "done"
        fetch_status["rows"] = total_rows
        _log(fetch_status, 100, f"done: {total_rows} rows loaded into train_stop_events")
    except Exception as error:  # noqa: BLE001 - surface any fetch failure to the admin UI
        fetch_status["state"] = "error"
        fetch_status["error"] = str(error)
        _log(fetch_status, fetch_status["progress"], f"error: {error}")


@app.post("/data/fetch")
def fetch_data(req: FetchDataRequest) -> dict:
    if fetch_status["state"] == "running":
        raise HTTPException(status_code=409, detail="Fetch already in progress")
    if req.sinceDays < 1:
        raise HTTPException(status_code=400, detail="sinceDays must be at least 1")

    threading.Thread(target=_run_fetch, args=(req.sinceDays,), daemon=True).start()
    return {"status": "started"}


@app.get("/data/status")
def data_status() -> dict:
    return fetch_status


@app.get("/calls")
def list_calls(limit: int = 100) -> dict:
    collection = predictions_collection()
    if collection is None:
        return {"calls": []}
    docs = list(collection.find().sort("predictedAt", -1).limit(limit))
    for doc in docs:
        doc["_id"] = str(doc["_id"])
    return {"calls": docs}


@app.get("/accuracy")
def accuracy() -> dict:
    collection = predictions_collection()
    if collection is None or state.history is None:
        return {"matchedLegs": 0, "totalCalls": 0}

    docs = list(collection.find())
    delay_errors = []
    cancel_correct = 0
    cancel_total = 0

    for doc in docs:
        departure_time = pd.Timestamp(doc["departureTime"])
        window = state.history[
            (state.history["event_time"] >= departure_time - pd.Timedelta(hours=6))
            & (state.history["event_time"] <= departure_time + pd.Timedelta(hours=6))
        ]
        for leg in doc.get("legs", []):
            candidates = window[
                (window["train_number"] == str(doc["trainNumber"])) & (window["station_name"] == leg["to"])
            ]
            if candidates.empty:
                continue
            actual = candidates.iloc[(candidates["event_time"] - departure_time).abs().argsort().iloc[0]]

            cancel_total += 1
            actual_cancelled = bool(actual["cancelled"])
            if actual_cancelled == (leg["cancellationProbability"] >= 0.5):
                cancel_correct += 1

            if not actual_cancelled and pd.notna(actual["arrival_delay_min"]):
                delay_errors.append(abs(leg["delayMinutes"] - actual["arrival_delay_min"]))

    return {
        "totalCalls": len(docs),
        "matchedLegs": cancel_total,
        "delayMaeMin": round(sum(delay_errors) / len(delay_errors), 2) if delay_errors else None,
        "cancellationAccuracy": round(cancel_correct / cancel_total, 4) if cancel_total else None,
    }


@app.post("/predict", response_model=PredictResponse)
def predict(req: PredictRequest) -> PredictResponse:
    started_at = datetime.now(UTC)
    if not state.ready:
        logger.warning("predict rejected for train %s: model not ready", req.trainNumber)
        raise HTTPException(status_code=503, detail="Model not trained yet. Call /train first.")

    event_time = pd.Timestamp(req.departureTime) if req.departureTime else pd.Timestamp.now()
    origin = req.legs[0].from_ if req.legs else ""
    destination = req.legs[-1].to if req.legs else ""
    route_key = f"{origin} -> {destination}"

    legs = []
    for leg in req.legs:
        features = snapshot_features(
            state.history,
            event_time=event_time,
            train_number=req.trainNumber,
            train_type=req.trainType or "unknown",
            route_key=route_key,
            station_key=leg.to,
        )
        legs.append(estimate_leg(leg, features))

    response = PredictResponse(legs=legs)
    log_prediction(req, event_time, response)
    elapsed_ms = (datetime.now(UTC) - started_at).total_seconds() * 1000
    logger.info("predict train=%s legs=%d took=%.0fms", req.trainNumber, len(response.legs), elapsed_ms)
    return response


def log_prediction(req: PredictRequest, event_time: pd.Timestamp, response: PredictResponse) -> None:
    collection = predictions_collection()
    if collection is None:
        return
    try:
        collection.insert_one(
            {
                "trainNumber": req.trainNumber,
                "trainType": req.trainType,
                "departureTime": event_time.to_pydatetime(),
                "predictedAt": datetime.now(UTC),
                "legs": [
                    {
                        "from": leg.from_,
                        "to": leg.to,
                        "delayMinutes": leg.delayMinutes,
                        "delayMinutesLow": leg.delayMinutesLow,
                        "delayMinutesHigh": leg.delayMinutesHigh,
                        "cancellationProbability": leg.cancellationProbability,
                    }
                    for leg in response.legs
                ],
            }
        )
    except Exception as error:  # noqa: BLE001 - logging never blocks a prediction response
        logger.warning("Failed to log prediction to Mongo: %s", error)


def estimate_leg(leg: Leg, features: dict) -> LegEstimate:
    row = encode_row(features)
    delay_point = max(float(state.delay_booster.predict(row)[0]), 0.0)
    cancellation_probability = float(state.cancel_booster.predict(row)[0])

    spread = features.get("route_delay_std_30d") or features.get("station_delay_std_30d") or DEFAULT_DELAY_SPREAD
    delay_low = max(round(delay_point - spread), 0)
    delay_high = round(delay_point + spread)

    return LegEstimate(
        from_=leg.from_,
        to=leg.to,
        delayMinutes=round(delay_point),
        delayMinutesLow=delay_low,
        delayMinutesHigh=delay_high,
        cancellationProbability=round(cancellation_probability, 4),
        explanation=explain(features),
    )


def encode_row(features: dict) -> pd.DataFrame:
    row = {}
    for col in FEATURE_COLUMNS:
        value = features.get(col)
        mapping = state.category_maps.get(col)
        if mapping is not None:
            row[col] = mapping.get(str(value), len(mapping))
        else:
            row[col] = float(value) if value is not None else float("nan")
    return pd.DataFrame([row], columns=FEATURE_COLUMNS)


def explain(features: dict) -> str:
    drivers = []
    if features.get("route_delay_mean_30d") is not None:
        drivers.append(f"route averaged {features['route_delay_mean_30d']:.1f} min delay over the last 30 days")
    if features.get("train_delay_mean_30d") is not None:
        drivers.append(f"this train averaged {features['train_delay_mean_30d']:.1f} min delay over the last 30 days")
    if features.get("route_cancel_rate_30d"):
        drivers.append(f"{features['route_cancel_rate_30d'] * 100:.0f}% cancellation rate on this route recently")
    if not drivers:
        drivers.append("no recent history for this train/route; using global baseline")
    return "; ".join(drivers)
