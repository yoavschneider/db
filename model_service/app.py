from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
from datetime import UTC, datetime, timedelta
from itertools import zip_longest
from pathlib import Path
from typing import Optional

import lightgbm as lgb
import pandas as pd
import pyarrow.parquet as pq
import redis
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field
from pymongo import ASCENDING, DESCENDING, MongoClient, ReplaceOne
from pymongo.errors import BulkWriteError

from model_service.features import (
    FEATURE_COLUMNS,
    SPIKE_THRESHOLD_MIN,
    history_stats,
    latest_event_time,
    query_arrival_window,
    snapshot_features,
)
from scripts.fetch_deutsche_bahn_data import HF_REPO, to_train_stop_events

MODEL_DIR = os.getenv("MODEL_DIR", "model_service/models")
MONGO_URI = os.getenv("MONGO_URI", "mongodb://localhost:27017")
MONGO_DATABASE = os.getenv("MONGO_DATABASE", "db_risk_factor")
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")
PREDICT_CACHE_TTL_SECONDS = 60 * 60
PREDICT_CACHE_TTL_FAR_FUTURE_SECONDS = 60 * 60 * 24
PREDICT_CACHE_FAR_FUTURE_THRESHOLD = timedelta(days=7)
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


def cache_client():
    # ponytail: same fresh-client-per-call tradeoff as predictions_collection() -
    # cache is best-effort, so any connection error just falls back to a live predict.
    try:
        client = redis.from_url(REDIS_URL, socket_timeout=1)
        client.ping()
        return client
    except Exception as error:  # noqa: BLE001 - cache is never allowed to block a prediction
        logger.warning("Redis unavailable, skipping predict cache: %s", error)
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
    delayMinutes: Optional[int] = None
    delayMinutesLow: Optional[int] = None
    delayMinutesHigh: Optional[int] = None
    cancellationProbability: Optional[float] = None
    spikeProbability: Optional[float] = None
    explanation: str


class PredictResponse(BaseModel):
    legs: list[LegEstimate]


class TrainRequest(BaseModel):
    modelDir: Optional[str] = None


class ModelState:
    # ponytail: no in-process history frame anymore. Training loads its own copy
    # (train.py calls load_history_raw directly) and serving aggregates in Mongo per
    # request for just the stats a prediction needs (features.history_stats) -
    # neither needs the whole multi-GB dataset resident for the life of the process.
    def __init__(self) -> None:
        self.delay_booster: Optional[lgb.Booster] = None
        self.delay_p10_booster: Optional[lgb.Booster] = None
        self.delay_p90_booster: Optional[lgb.Booster] = None
        self.cancel_booster: Optional[lgb.Booster] = None
        self.spike_booster: Optional[lgb.Booster] = None
        self.category_maps: dict = {}

    @property
    def ready(self) -> bool:
        return self.delay_booster is not None and self.cancel_booster is not None

    def load(self, model_dir: str) -> None:
        model_path = Path(model_dir)
        delay_model_path = model_path / "delay_minutes_model.txt"
        cancel_model_path = model_path / "cancellation_model.txt"
        category_maps_path = model_path / "category_maps.json"
        if delay_model_path.exists() and cancel_model_path.exists() and category_maps_path.exists():
            self.delay_booster = lgb.Booster(model_file=str(delay_model_path))
            self.cancel_booster = lgb.Booster(model_file=str(cancel_model_path))
            self.category_maps = json.loads(category_maps_path.read_text(encoding="utf-8"))

            # ponytail: optional so model dirs trained before the quantile heads existed still
            # load - estimate_leg falls back to the old std-dev spread when these are None.
            p10_path = model_path / "delay_minutes_p10_model.txt"
            p90_path = model_path / "delay_minutes_p90_model.txt"
            if p10_path.exists() and p90_path.exists():
                self.delay_p10_booster = lgb.Booster(model_file=str(p10_path))
                self.delay_p90_booster = lgb.Booster(model_file=str(p90_path))

            # ponytail: optional for the same reason as p10/p90 - model dirs trained before
            # the spike head existed still load, estimate_leg just omits spikeProbability.
            spike_path = model_path / "spike_probability_model.txt"
            if spike_path.exists():
                self.spike_booster = lgb.Booster(model_file=str(spike_path))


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


def _ensure_indexes() -> None:
    # ponytail: idempotent - create_index no-ops if the index already exists, so this
    # is cheap on every restart and keeps the serving indexes from depending on someone
    # having re-run scripts/import_mongo.py against this database.
    client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=2000)
    collection = client[MONGO_DATABASE]["train_stop_events"]
    # _run_fetch's upsert dedups on this key (see scripts/import_mongo.py's matching
    # index) - created here too so a deploy that never ran that script still gets the
    # uniqueness guarantee instead of silently accumulating duplicate rows.
    collection.create_index(
        [("service_date", ASCENDING), ("train_id", ASCENDING), ("station_id", ASCENDING), ("stop_sequence", ASCENDING)],
        unique=True,
        name="service_train_station_stop",
    )
    collection.create_index(
        [("train_number", ASCENDING), ("station_name", ASCENDING), ("planned_arrival_time", ASCENDING)],
        name="train_station_arrival",
    )
    # Supports latest_event_time's sort-by-planned_arrival_time-alone lookup, which
    # can't use any of the compound indexes below since none has it as the lead key.
    collection.create_index([("planned_arrival_time", ASCENDING)], name="planned_arrival_time_only")
    for time_field in ("planned_arrival_time", "planned_departure_time"):
        collection.create_index(
            [("train_number", ASCENDING), (time_field, ASCENDING)], name=f"train_number_{time_field}"
        )
        collection.create_index(
            [("origin_station", ASCENDING), ("destination_station", ASCENDING), (time_field, ASCENDING)],
            name=f"origin_destination_{time_field}",
        )
        collection.create_index([("station_id", ASCENDING), (time_field, ASCENDING)], name=f"station_id_{time_field}")
        collection.create_index(
            [("station_name", ASCENDING), (time_field, ASCENDING)], name=f"station_name_{time_field}"
        )
    # Supports /calls' sort-by-predictedAt-descending + limit.
    client[MONGO_DATABASE]["predictions"].create_index([("predictedAt", DESCENDING)], name="predicted_at")


@app.on_event("startup")
def _startup() -> None:
    logger.info("loading model from %s", MODEL_DIR)
    state.load(MODEL_DIR)
    logger.info("model ready=%s", state.ready)
    try:
        _ensure_indexes()
        logger.info("train_stop_events indexes ensured")
    except Exception as error:  # noqa: BLE001 - missing indexes degrade query speed, not correctness
        logger.warning("failed to ensure train_stop_events indexes: %s", error)


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "modelReady": state.ready}


# ponytail: poller runs every 10 min; call it stale (probably down/misconfigured)
# once it's been silent for 3x that, rather than tracking its schedule exactly.
_POLLER_STALE_AFTER = timedelta(minutes=30)


@app.get("/poller/status")
def poller_status() -> dict:
    try:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=1000)
        doc = client[MONGO_DATABASE]["poller_status"].find_one({"_id": "db_timetables_poller"})
    except Exception as error:  # noqa: BLE001 - surface as "unknown", not a 500
        return {"state": "unknown", "error": str(error)}

    if doc is None:
        return {"state": "never_run"}

    last_run_at = doc["last_run_at"]
    stale = datetime.now(UTC).replace(tzinfo=None) - last_run_at > _POLLER_STALE_AFTER
    return {
        "state": "stale" if stale else ("ok" if doc.get("ok") else "errors"),
        "lastRunAt": last_run_at.isoformat(),
        "stationCount": doc.get("station_count"),
        "errors": doc.get("errors") or [],
    }


@app.get("/train-stop-events/status")
def train_stop_events_status() -> dict:
    try:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=2000)
        collection = client[MONGO_DATABASE]["train_stop_events"]
        count = collection.estimated_document_count()
        latest = list(
            collection.find({}, {"_id": 0}).sort("planned_arrival_time", DESCENDING).limit(10)
        )
        earliest = collection.find_one({}, {"_id": 0, "planned_arrival_time": 1}, sort=[("planned_arrival_time", ASCENDING)])
    except Exception as error:  # noqa: BLE001 - surface as "unknown", not a 500
        return {"state": "unknown", "error": str(error)}

    for doc in latest:
        for key, value in doc.items():
            if isinstance(value, datetime):
                doc[key] = value.isoformat()

    return {
        "count": count,
        "firstUpdatedAt": earliest["planned_arrival_time"].isoformat() if earliest and earliest.get("planned_arrival_time") else None,
        "lastUpdatedAt": latest[0]["planned_arrival_time"] if latest else None,
        "latest": latest,
    }


@app.post("/train")
def train(req: TrainRequest) -> dict:
    # ponytail: in-container training loads the full history (30M+ rows) and reliably
    # OOM-kills this container under the Docker VM's memory cap. Until that's fixed,
    # training only happens on the host via scripts/train_local.sh, which runs the same
    # model_service.train module as a CLI and copies the result in.
    raise HTTPException(
        status_code=400,
        detail="In-container training is disabled (it OOMs the container). Run scripts/train_local.sh instead.",
    )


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

            try:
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
                        # Upsert by the same key as the unique index (never delete_many
                        # first) so a re-fetch replaces/refreshes existing rows in place
                        # instead of leaving the collection briefly empty mid-fetch.
                        operations = [
                            ReplaceOne(
                                {
                                    "service_date": d["service_date"],
                                    "train_id": d["train_id"],
                                    "station_id": d["station_id"],
                                    "stop_sequence": d["stop_sequence"],
                                },
                                d,
                                upsert=True,
                            )
                            for d in docs
                        ]
                        try:
                            collection.bulk_write(operations, ordered=False)
                        except BulkWriteError as error:
                            write_errors = error.details.get("writeErrors", [])
                            raise RuntimeError(f"{month}: bulk upsert failed: {write_errors[:3]}") from error
                    month_rows += len(docs)
                    rows_since_log += len(docs)
                    if rows_since_log >= _LOG_EVERY_ROWS:
                        _log(fetch_status, round(step / total_steps * 95), f"{month}: {month_rows} rows so far")
                        rows_since_log = 0
            finally:
                try:
                    os.remove(path)  # free disk before the next ~600MB month downloads, even on error
                except OSError:
                    pass
            step += 1

            total_rows += month_rows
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


RISK_LINES_SORT_FIELDS = {"delay": "avgDelayMin", "cancel": "cancelRate"}
# Both rankings come out of one full-collection scan, so compute a deep-enough slice of
# each once and let every request slice into it.
RISK_LINES_CACHED_ROWS = 100
_risk_lines_computing = threading.Lock()


def _compute_risk_lines(min_events: int, cache_key: str) -> None:
    """Group train_stop_events by route and cache both rankings. Runs off the request
    path: this is a full-collection scan that takes minutes on the real dataset, which
    is well past the 100s the CDN in front of this service allows a response to take."""
    if not _risk_lines_computing.acquire(blocking=False):
        return  # already running - a second scan would just double the DB load
    try:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=2000)
        # $toDate/$toInt tolerate both the real fetch pipeline's native BSON
        # dates/ints and a seed fixture's string-typed fields for the same columns.
        pipeline = [
            {
                "$addFields": {
                    "route_key": {"$concat": ["$origin_station", " -> ", "$destination_station"]},
                    "cancelled_num": {"$convert": {"input": "$cancelled", "to": "int", "onError": 0, "onNull": 0}},
                    "delay_min": {
                        "$divide": [
                            {
                                "$subtract": [
                                    {"$convert": {"input": "$actual_arrival_time", "to": "date", "onError": None, "onNull": None}},
                                    {"$convert": {"input": "$planned_arrival_time", "to": "date", "onError": None, "onNull": None}},
                                ]
                            },
                            60000,
                        ]
                    },
                }
            },
            {
                "$group": {
                    "_id": "$route_key",
                    "events": {"$sum": 1},
                    "avgDelayMin": {"$avg": {"$cond": [{"$eq": ["$cancelled_num", 1]}, None, "$delay_min"]}},
                    "cancelRate": {"$avg": "$cancelled_num"},
                }
            },
            {"$match": {"events": {"$gte": min_events}}},
            {
                "$facet": {
                    sort_by: [{"$sort": {field: -1}}, {"$limit": RISK_LINES_CACHED_ROWS}]
                    for sort_by, field in RISK_LINES_SORT_FIELDS.items()
                }
            },
        ]
        facets = list(
            client[MONGO_DATABASE]["train_stop_events"].aggregate(pipeline, allowDiskUse=True)
        )
    except Exception as error:  # noqa: BLE001 - no real data fetched yet is a normal cold-start state
        logger.warning("risk/lines aggregation failed: %s", error)
        return
    finally:
        _risk_lines_computing.release()

    facets = facets[0] if facets else {}
    result = {
        sort_by: [
            {
                "route": row["_id"],
                "events": row["events"],
                "avgDelayMin": round(row["avgDelayMin"], 1) if row.get("avgDelayMin") is not None else None,
                "cancelRate": round(row["cancelRate"], 4) if row.get("cancelRate") is not None else None,
            }
            for row in facets.get(sort_by, [])
        ]
        for sort_by in RISK_LINES_SORT_FIELDS
    }

    cache = cache_client()
    if cache is not None:
        cache.setex(cache_key, 86400, json.dumps(result))
    else:
        logger.warning("risk/lines computed but no cache to store it in - it will recompute next request")


@app.get("/risk/lines")
def risk_lines(limit: int = 10, min_events: int = 5, sort_by: str = "delay") -> dict:
    """Highest-risk routes ranked by real historical delay/cancellation, from
    train_stop_events (not from logged prediction calls).

    sort_by picks which risk dimension ranks the list ("delay" or "cancel") - the two
    can disagree (a route with one huge outlier vs. one that cancels often), so callers
    ask for one or the other rather than getting a single blended ranking.

    Served entirely from cache; a miss kicks off the scan in the background and answers
    computing=true, because the scan outlives the request timeout (see
    _compute_risk_lines). Cached for a day - the underlying data only changes on a fetch."""
    if sort_by not in RISK_LINES_SORT_FIELDS:
        raise HTTPException(status_code=400, detail="sort_by must be 'delay' or 'cancel'")

    cache = cache_client()
    cache_key = f"risk_lines:v1:{min_events}"
    cached = cache.get(cache_key) if cache is not None else None
    if cached:
        return {"lines": json.loads(cached)[sort_by][:limit]}

    threading.Thread(target=_compute_risk_lines, args=(min_events, cache_key), daemon=True).start()
    return {"lines": [], "computing": True}


@app.get("/stats")
def stats() -> dict:
    """Lightweight totals for the landing page: how many trips are in the historical
    dataset and their accumulated delay. Cached for a day via Redis - this is a
    full-collection aggregation, and the underlying data only changes on a data fetch,
    not on every page view."""
    cache = cache_client()
    cache_key = "stats:v1"
    if cache is not None:
        cached = cache.get(cache_key)
        if cached:
            return json.loads(cached)

    try:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=2000)
        pipeline = [
            {
                "$addFields": {
                    "cancelled_num": {"$convert": {"input": "$cancelled", "to": "int", "onError": 0, "onNull": 0}},
                    "delay_min": {
                        "$divide": [
                            {
                                "$subtract": [
                                    {"$convert": {"input": "$actual_arrival_time", "to": "date", "onError": None, "onNull": None}},
                                    {"$convert": {"input": "$planned_arrival_time", "to": "date", "onError": None, "onNull": None}},
                                ]
                            },
                            60000,
                        ]
                    },
                }
            },
            {
                "$group": {
                    "_id": None,
                    "trips": {"$sum": 1},
                    "totalDelayMin": {
                        "$sum": {"$cond": [{"$eq": ["$cancelled_num", 1]}, 0, {"$ifNull": ["$delay_min", 0]}]}
                    },
                }
            },
        ]
        rows = list(client[MONGO_DATABASE]["train_stop_events"].aggregate(pipeline))
    except Exception as error:  # noqa: BLE001 - no real data fetched yet is a normal cold-start state
        logger.warning("stats aggregation failed: %s", error)
        return {"trips": 0, "totalDelayMinutes": 0}

    row = rows[0] if rows else {}
    result = {"trips": row.get("trips", 0), "totalDelayMinutes": round(row.get("totalDelayMin") or 0)}

    if cache is not None:
        cache.setex(cache_key, 86400, json.dumps(result))

    return result


@app.get("/stats/notable")
def notable_events(limit: int = 5, skip: int = 0) -> dict:
    """A handful of standout delays/cancellations from the last 7 days of data, for the
    landing page's rotating example widget. Anchored to the dataset's own latest event
    time rather than wall-clock now, same reasoning as /history: the imported dataset can
    lag behind real time. Cached for a day, same as /stats.

    skip lets the landing page page through the same ranked ordering instead of only ever
    seeing the single biggest entries - each facet is fetched skip+limit deep and the
    interleaved result is sliced, so the ordering stays stable across pages."""
    cache = cache_client()
    cache_key = f"stats:notable:v1:{skip}:{limit}"
    if cache is not None:
        cached = cache.get(cache_key)
        if cached:
            return json.loads(cached)

    try:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=2000)
        collection = client[MONGO_DATABASE]["train_stop_events"]
        latest = collection.find_one(sort=[("planned_arrival_time", DESCENDING)])
        if latest is None:
            return {"events": []}
        week_ago = latest["planned_arrival_time"] - timedelta(days=7)

        pipeline = [
            {
                "$match": {
                    "planned_arrival_time": {"$gte": week_ago},
                    "destination_station": {"$nin": [None, ""]},
                }
            },
            {
                "$addFields": {
                    "cancelled_num": {"$convert": {"input": "$cancelled", "to": "int", "onError": 0, "onNull": 0}},
                    "delay_min": {
                        "$divide": [
                            {
                                "$subtract": [
                                    {"$convert": {"input": "$actual_arrival_time", "to": "date", "onError": None, "onNull": None}},
                                    {"$convert": {"input": "$planned_arrival_time", "to": "date", "onError": None, "onNull": None}},
                                ]
                            },
                            60000,
                        ]
                    },
                }
            },
            {
                "$facet": {
                    "delays": [
                        {"$match": {"cancelled_num": 0, "delay_min": {"$ne": None}}},
                        {"$sort": {"delay_min": -1}},
                        {"$limit": skip + limit},
                    ],
                    "cancellations": [
                        {"$match": {"cancelled_num": 1}},
                        {"$sort": {"planned_arrival_time": -1}},
                        {"$limit": skip + limit},
                    ],
                }
            },
        ]
        result = list(collection.aggregate(pipeline))[0]
    except Exception as error:  # noqa: BLE001 - no real data fetched yet is a normal cold-start state
        logger.warning("stats/notable aggregation failed: %s", error)
        return {"events": []}

    def scheduled_time(row):
        departure = row.get("planned_departure_time")
        return (departure or row["planned_arrival_time"]).strftime("%H:%M")

    events = []
    for row in result["delays"]:
        events.append(
            {
                "trainNumber": row.get("train_number"),
                "trainType": row.get("train_type"),
                "origin": row.get("origin_station") or "",
                "destination": row.get("destination_station") or "",
                "scheduledTime": scheduled_time(row),
                "date": row["planned_arrival_time"].date().isoformat(),
                "delayMinutes": round(row["delay_min"]),
                "cancelled": False,
            }
        )
    for row in result["cancellations"]:
        events.append(
            {
                "trainNumber": row.get("train_number"),
                "trainType": row.get("train_type"),
                "origin": row.get("origin_station") or "",
                "destination": row.get("destination_station") or "",
                "scheduledTime": scheduled_time(row),
                "date": row["planned_arrival_time"].date().isoformat(),
                "delayMinutes": None,
                "cancelled": True,
            }
        )

    delays = [e for e in events if not e["cancelled"]]
    cancellations = [e for e in events if e["cancelled"]]
    interleaved = [e for pair in zip_longest(delays, cancellations) for e in pair if e is not None]
    events = interleaved[skip : skip + limit]
    response = {"events": events}

    if cache is not None:
        cache.setex(cache_key, 86400, json.dumps(response))

    return response


@app.get("/history")
def history(trainNumber: str, station: str = "", limit: int = 200) -> dict:
    """The most recent real stop events for one train, newest first - the raw list behind
    the click-through delay-history modal's "highest known delays" summary (distinct from
    /predict's aggregated stats). Not windowed to a fixed number of real-clock days: the
    imported dataset's coverage can lag behind wall-clock "now" by months, and a rider
    cares about the train's last known behavior, not literally the last 30 calendar days.
    Narrowed to `station` when given, since a train's history at its actual stop on this
    leg is what a rider cares about, not every stop on its whole route."""
    query: dict = {"train_number": trainNumber}
    if station:
        query["station_name"] = station

    client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=5000)
    projection = {"_id": 0, "station_name": 1, "planned_arrival_time": 1, "actual_arrival_time": 1, "cancelled": 1}
    docs = list(
        client[MONGO_DATABASE]["train_stop_events"]
        .find(query, projection)
        .sort("planned_arrival_time", -1)
        .limit(limit)
    )

    events = []
    for doc in docs:
        planned = doc.get("planned_arrival_time")
        actual = doc.get("actual_arrival_time")
        cancelled = bool(int(doc.get("cancelled") or 0))
        delay_minutes = None
        if planned is not None and actual is not None and not cancelled:
            delay_minutes = round((actual - planned).total_seconds() / 60)
        events.append(
            {
                "date": planned.isoformat() if planned is not None else None,
                "station": doc.get("station_name"),
                "delayMinutes": delay_minutes,
                "cancelled": cancelled,
            }
        )
    return {"events": events}


@app.get("/accuracy")
def accuracy() -> dict:
    collection = predictions_collection()
    if collection is None:
        return {"matchedLegs": 0, "totalCalls": 0}

    docs = list(collection.find())
    delay_errors = []
    cancel_correct = 0
    cancel_total = 0

    for doc in docs:
        departure_time = pd.Timestamp(doc["departureTime"])
        for leg in doc.get("legs", []):
            candidates = query_arrival_window(
                MONGO_URI, MONGO_DATABASE, departure_time, str(doc["trainNumber"]), leg["to"]
            )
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

    cache = cache_client()
    cache_key = "predict:" + hashlib.sha256(req.model_dump_json().encode()).hexdigest()
    if cache:
        cached = cache.get(cache_key)
        if cached:
            logger.info("predict cache hit train=%s", req.trainNumber)
            return PredictResponse.model_validate_json(cached)

    event_time = pd.Timestamp(req.departureTime) if req.departureTime else pd.Timestamp.now()
    if event_time.tzinfo is not None:
        event_time = event_time.tz_convert("UTC").tz_localize(None)
    origin = req.legs[0].from_ if req.legs else ""
    destination = req.legs[-1].to if req.legs else ""
    route_key = f"{origin} -> {destination}"

    # The source feed only publishes full months, so a live departure time is
    # normally weeks ahead of the newest ingested row - anchoring recency windows
    # to it would always find them empty. Anchor to whichever is earlier.
    latest = latest_event_time(MONGO_URI, MONGO_DATABASE)
    history_anchor = min(event_time, latest) if latest is not None else event_time

    legs = []
    for leg in req.legs:
        history_features = history_stats(
            MONGO_URI, MONGO_DATABASE, history_anchor, req.trainNumber, origin, destination, leg.to
        )
        features = snapshot_features(
            history_features,
            event_time=event_time,
            train_type=req.trainType or "unknown",
            route_key=route_key,
            station_key=leg.to,
        )
        legs.append(estimate_leg(leg, features))

    response = PredictResponse(legs=legs)
    if cache:
        far_future = event_time - pd.Timestamp(started_at).tz_localize(None) > PREDICT_CACHE_FAR_FUTURE_THRESHOLD
        ttl = PREDICT_CACHE_TTL_FAR_FUTURE_SECONDS if far_future else PREDICT_CACHE_TTL_SECONDS
        cache.setex(cache_key, ttl, response.model_dump_json())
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
                        "spikeProbability": leg.spikeProbability,
                    }
                    for leg in response.legs
                ],
            }
        )
    except Exception as error:  # noqa: BLE001 - logging never blocks a prediction response
        logger.warning("Failed to log prediction to Mongo: %s", error)


def has_real_history(features: dict) -> bool:
    return any(
        features.get(f"{prefix}_delay_mean_{label}") is not None
        for prefix in ("train", "route", "station")
        for label in ("7d", "30d", "90d")
    )


def estimate_leg(leg: Leg, features: dict) -> LegEstimate:
    if not has_real_history(features):
        return LegEstimate(
            from_=leg.from_,
            to=leg.to,
            explanation="no recent history for this train/route/station; not enough data for a real estimate",
        )

    row = encode_row(features)
    delay_point = max(float(state.delay_booster.predict(row)[0]), 0.0)
    cancellation_probability = float(state.cancel_booster.predict(row)[0])

    if state.delay_p10_booster is not None and state.delay_p90_booster is not None:
        # Quantile predictions straight from the real (right-skewed) delay distribution, not a
        # symmetric mean +/- std-dev band - captures worst-reasonable-case tail risk instead of
        # just widening around the average.
        delay_low = max(round(float(state.delay_p10_booster.predict(row)[0])), 0)
        delay_high = max(round(float(state.delay_p90_booster.predict(row)[0])), delay_low, round(delay_point))
    else:
        spread = features.get("route_delay_std_30d") or features.get("station_delay_std_30d") or DEFAULT_DELAY_SPREAD
        delay_low = max(round(delay_point - spread), 0)
        delay_high = round(delay_point + spread)

    spike_probability = float(state.spike_booster.predict(row)[0]) if state.spike_booster is not None else None

    return LegEstimate(
        from_=leg.from_,
        to=leg.to,
        delayMinutes=round(delay_point),
        delayMinutesLow=delay_low,
        delayMinutesHigh=delay_high,
        cancellationProbability=round(cancellation_probability, 4),
        spikeProbability=round(spike_probability, 4) if spike_probability is not None else None,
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
    if features.get("route_spike_rate_30d"):
        drivers.append(f"{features['route_spike_rate_30d'] * 100:.0f}% of recent trips on this route spiked past {SPIKE_THRESHOLD_MIN:.0f} min")
    if not drivers:
        drivers.append("no recent history for this train/route; using global baseline")
    return "; ".join(drivers)
