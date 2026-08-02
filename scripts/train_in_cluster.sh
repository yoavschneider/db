#!/usr/bin/env bash
# In-cluster counterpart to train_and_deploy.sh, run via k8s/train-job.yaml.
# Same fetch -> import_mongo -> train pipeline, but writes straight into the
# model-service PVC mount (already at this path/image) instead of `kubectl
# cp`, and restarts model-service by deleting its pod through the k8s API
# instead of shelling out to a kubectl binary this image doesn't have.
set -euo pipefail
cd /app

: "${MONGO_URI:?}"
MONGO_DATABASE="${MONGO_DATABASE:-db_risk_factor}"
CSV_PATH="data/real/train_stop_events.csv"

MONTHS=$(python3 -c "
from datetime import date
today = date.today()
y, m = today.year, today.month
months = []
for _ in range(3):
    m -= 1
    if m == 0:
        m, y = 12, y - 1
    months.append(f'{y:04d}-{m:02d}')
print(' '.join(reversed(months)))
")
echo "months: $MONTHS"

python3 scripts/fetch_deutsche_bahn_data.py --months $MONTHS --output "$CSV_PATH"

TRAIN_STOP_EVENTS_CSV="$CSV_PATH" MONGO_URI="$MONGO_URI" MONGO_DATABASE="$MONGO_DATABASE" \
  python3 scripts/import_mongo.py

python3 -m model_service.train \
  --model-dir model_service/models \
  --mongo-uri "$MONGO_URI" \
  --mongo-database "$MONGO_DATABASE"

python3 scripts/restart_model_service.py
