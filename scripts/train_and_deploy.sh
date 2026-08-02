#!/usr/bin/env bash
# Downloads the last 3 full months of Deutsche Bahn data, imports it into
# Mongo, trains the models (see train_local.sh), and pushes the result to
# k8s (see deploy_model_k8s.sh). One command version of the manual pipeline
# those two scripts already document separately.
#
# Imports/trains against MONGO_URI (required) rather than the local docker
# mongo, so it must run somewhere that can reach that host - e.g. the
# mongo-headless.db.svc.cluster.local replica set is only resolvable inside
# the cluster (as a k8s Job), not from a laptop.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env ] && set -a && source .env && set +a

MONGO_URI="${MONGO_URI:-${MONGO_DB_RISK_FACTOR_BACKUP_URI:-}}"
: "${MONGO_URI:?set MONGO_URI or MONGO_DB_RISK_FACTOR_BACKUP_URI (.env)}"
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

if [ ! -d .venv ]; then
  echo "creating .venv and installing model-service dependencies"
  python3 -m venv .venv
  .venv/bin/pip install -q -r requirements-model-service.txt huggingface-hub pyarrow
fi

.venv/bin/python3 scripts/fetch_deutsche_bahn_data.py --months $MONTHS --output "$CSV_PATH"

TRAIN_STOP_EVENTS_CSV="$CSV_PATH" MONGO_URI="$MONGO_URI" MONGO_DATABASE="$MONGO_DATABASE" \
  .venv/bin/python3 scripts/import_mongo.py

.venv/bin/python3 -m model_service.train \
  --model-dir model_service/models \
  --mongo-uri "$MONGO_URI" \
  --mongo-database "$MONGO_DATABASE"

scripts/deploy_model_k8s.sh
