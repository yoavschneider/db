#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

BACKEND_PORT="${BACKEND_PORT:-8080}"
MODEL_PORT="${MODEL_SERVICE_PORT:-8090}"
LANDING_PORT="${LANDING_PORT:-3000}"
MONGO_PORT="${MONGO_PORT:-27018}"
DIST_DIR="$ROOT_DIR/dist"

mkdir -p "$DIST_DIR"

package_firefox_extension() {
  local output="$DIST_DIR/bahn-delay-overlay-firefox.zip"
  rm -f "$output"
  (
    cd "$ROOT_DIR/firefox-extension"
    zip -qr "$output" .
  )
  printf 'Packaged Firefox extension: %s\n' "$output"
}

wait_for_model_service() {
  local attempt
  for attempt in {1..40}; do
    if curl -fsS "http://localhost:${MODEL_PORT}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done

  echo "Model service failed to become ready on port ${MODEL_PORT}." >&2
  exit 1
}

train_model() {
  curl -fsS -X POST "http://localhost:${MODEL_PORT}/train" \
    -H "Content-Type: application/json" -d '{}' >/dev/null
  printf 'Trained delay/cancellation models from the sample dataset.\n'
}

wait_for_backend() {
  local attempt
  for attempt in {1..20}; do
    if curl -fsS "http://localhost:${BACKEND_PORT}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done

  echo "Backend failed to become ready on port ${BACKEND_PORT}." >&2
  exit 1
}

wait_for_landing_page() {
  local attempt
  for attempt in {1..20}; do
    if curl -fsS "http://localhost:${LANDING_PORT}/landing-page/" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done

  echo "Landing page failed to become ready on port ${LANDING_PORT}." >&2
  exit 1
}

print_instructions() {
  cat <<EOF

Local environment is ready.

Landing page:
  http://localhost:${LANDING_PORT}/landing-page/

Admin page:
  http://localhost:${LANDING_PORT}/landing-page/admin.html

Backend health:
  http://localhost:${BACKEND_PORT}/health

Model service health:
  http://localhost:${MODEL_PORT}/health

Mongo:
  mongodb://localhost:${MONGO_PORT}

Firefox extension package:
  ${DIST_DIR}/bahn-delay-overlay-firefox.zip

Install in Firefox:
  1. Open about:debugging#/runtime/this-firefox
  2. Click "Load Temporary Add-on"
  3. Select ${ROOT_DIR}/firefox-extension/manifest.json

Useful commands:
  docker compose logs -f model-service
  docker compose logs -f backend
  docker compose logs -f landing-page
  docker compose logs -f mongo
  docker compose down

First run only, to preload the sample dataset into Mongo (skip this if you
already fetched real data via the admin page - it would overwrite it):
  docker compose run --rm mongo-seed
EOF
}

package_firefox_extension
docker compose up -d --build mongo model-service backend landing-page
wait_for_model_service
train_model
wait_for_backend
wait_for_landing_page
print_instructions
