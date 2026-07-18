#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NETWORK="bahn-delay-overlay-net"
BACKEND_IMAGE="bahn-delay-overlay-backend:local"
BACKEND_CONTAINER="bahn-delay-overlay-backend"
MODEL_IMAGE="bahn-delay-overlay-model:local"
MODEL_CONTAINER="bahn-delay-overlay-model"
LANDING_IMAGE="bahn-delay-overlay-landing:local"
LANDING_CONTAINER="bahn-delay-overlay-landing"
BACKEND_PORT="8080"
MODEL_PORT="8090"
LANDING_PORT="3000"
DIST_DIR="$ROOT_DIR/dist"

mkdir -p "$DIST_DIR"
docker network create "$NETWORK" >/dev/null 2>&1 || true

package_firefox_extension() {
  local output="$DIST_DIR/bahn-delay-overlay-firefox.zip"
  rm -f "$output"
  (
    cd "$ROOT_DIR/firefox-extension"
    zip -qr "$output" .
  )
  printf 'Packaged Firefox extension: %s\n' "$output"
}

start_model_service() {
  docker build -t "$MODEL_IMAGE" -f "$ROOT_DIR/model_service/Dockerfile" "$ROOT_DIR" >/dev/null
  docker rm -f "$MODEL_CONTAINER" >/dev/null 2>&1 || true
  docker run \
    -d \
    --name "$MODEL_CONTAINER" \
    --network "$NETWORK" \
    -p "$MODEL_PORT:8090" \
    "$MODEL_IMAGE" >/dev/null
}

start_backend() {
  docker build -t "$BACKEND_IMAGE" "$ROOT_DIR/backend" >/dev/null
  docker rm -f "$BACKEND_CONTAINER" >/dev/null 2>&1 || true
  docker run \
    -d \
    --name "$BACKEND_CONTAINER" \
    --network "$NETWORK" \
    -e "MODEL_SERVICE_URL=http://${MODEL_CONTAINER}:8090" \
    -p "$BACKEND_PORT:8080" \
    "$BACKEND_IMAGE" >/dev/null
}

start_landing_page() {
  docker build -t "$LANDING_IMAGE" -f "$ROOT_DIR/landing-page/Dockerfile" "$ROOT_DIR" >/dev/null
  docker rm -f "$LANDING_CONTAINER" >/dev/null 2>&1 || true
  docker run \
    -d \
    --name "$LANDING_CONTAINER" \
    -p "$LANDING_PORT:80" \
    "$LANDING_IMAGE" >/dev/null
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

Backend health:
  http://localhost:${BACKEND_PORT}/health

Model service health:
  http://localhost:${MODEL_PORT}/health

Firefox extension package:
  ${DIST_DIR}/bahn-delay-overlay-firefox.zip

Install in Firefox:
  1. Open about:debugging#/runtime/this-firefox
  2. Click "Load Temporary Add-on"
  3. Select ${ROOT_DIR}/firefox-extension/manifest.json

Useful commands:
  docker logs ${BACKEND_CONTAINER}
  docker logs ${MODEL_CONTAINER}
  docker logs ${LANDING_CONTAINER}
  docker rm -f ${BACKEND_CONTAINER}
  docker rm -f ${MODEL_CONTAINER}
  docker rm -f ${LANDING_CONTAINER}
EOF
}

package_firefox_extension
start_model_service
wait_for_model_service
train_model
start_backend
start_landing_page
wait_for_backend
wait_for_landing_page
print_instructions
