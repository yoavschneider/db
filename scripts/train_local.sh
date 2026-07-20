#!/usr/bin/env bash
# Trains the delay/cancellation models on the host instead of inside the
# model-service container, so training gets the host's full RAM instead of
# being capped by the Docker VM's memory limit (see model-service OOMs on
# large fetches). Talks to the same Mongo the containers use (exposed on
# localhost:27018), then copies the trained model files into the running
# model-service container and restarts it to pick them up.
#
# ponytail: reuses model_service/train.py's existing __main__ CLI instead of
# duplicating training logic here.
set -euo pipefail
cd "$(dirname "$0")/.."

MODEL_DIR="model_service/models"
MONGO_URI="mongodb://localhost:27018"
MONGO_DATABASE="db_risk_factor"

if [ ! -d .venv ]; then
  echo "creating .venv and installing model-service dependencies"
  python3 -m venv .venv
  .venv/bin/pip install -q -r requirements-model-service.txt
fi

echo "training against $MONGO_URI/$MONGO_DATABASE (train.py prints its own [n%] progress below)"
.venv/bin/python3 -m model_service.train \
  --model-dir "$MODEL_DIR" \
  --mongo-uri "$MONGO_URI" \
  --mongo-database "$MONGO_DATABASE"

echo "copying trained models into model-service container"
docker cp "$MODEL_DIR/." db-risk-factor-model-service-1:/app/model_service/models/

echo "restarting model-service to load the new models"
docker compose restart model-service
