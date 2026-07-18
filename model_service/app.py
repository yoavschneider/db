from __future__ import annotations

import json
import logging
import os
from datetime import UTC, datetime
from pathlib import Path
from typing import Optional

import lightgbm as lgb
import pandas as pd
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field
from pymongo import MongoClient

from model_service.features import FEATURE_COLUMNS, load_history_csv, snapshot_features
from model_service.train import train_models

HISTORY_CSV_PATH = os.getenv("HISTORY_CSV_PATH", "data/sample/train_stop_events_sample.csv")
MODEL_DIR = os.getenv("MODEL_DIR", "model_service/models")
MONGO_URI = os.getenv("MONGO_URI", "mongodb://localhost:27017")
MONGO_DATABASE = os.getenv("MONGO_DATABASE", "db_risk_factor")
DEFAULT_DELAY_SPREAD = 8.0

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
    historyCsvPath: Optional[str] = None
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

    def load(self, history_csv_path: str, model_dir: str) -> None:
        model_path = Path(model_dir)
        self.history = load_history_csv(history_csv_path)
        delay_model_path = model_path / "delay_minutes_model.txt"
        cancel_model_path = model_path / "cancellation_model.txt"
        category_maps_path = model_path / "category_maps.json"
        if delay_model_path.exists() and cancel_model_path.exists() and category_maps_path.exists():
            self.delay_booster = lgb.Booster(model_file=str(delay_model_path))
            self.cancel_booster = lgb.Booster(model_file=str(cancel_model_path))
            self.category_maps = json.loads(category_maps_path.read_text(encoding="utf-8"))


state = ModelState()


@app.on_event("startup")
def _startup() -> None:
    state.load(HISTORY_CSV_PATH, MODEL_DIR)


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "modelReady": state.ready}


@app.post("/train")
def train(req: TrainRequest) -> dict:
    history_csv_path = req.historyCsvPath or HISTORY_CSV_PATH
    model_dir = req.modelDir or MODEL_DIR
    metrics = train_models(history_csv_path, model_dir)
    state.load(history_csv_path, model_dir)
    return metrics


@app.post("/predict", response_model=PredictResponse)
def predict(req: PredictRequest) -> PredictResponse:
    if not state.ready:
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
