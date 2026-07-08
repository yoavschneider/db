#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_IMAGE="bahn-delay-overlay-backend:local"
BACKEND_CONTAINER="bahn-delay-overlay-backend"
LANDING_IMAGE="bahn-delay-overlay-landing:local"
LANDING_CONTAINER="bahn-delay-overlay-landing"
BACKEND_PORT="8080"
LANDING_PORT="3000"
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

start_backend() {
  docker build -t "$BACKEND_IMAGE" "$ROOT_DIR/backend" >/dev/null
  docker rm -f "$BACKEND_CONTAINER" >/dev/null 2>&1 || true
  docker run \
    -d \
    --name "$BACKEND_CONTAINER" \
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

Firefox extension package:
  ${DIST_DIR}/bahn-delay-overlay-firefox.zip

Install in Firefox:
  1. Open about:debugging#/runtime/this-firefox
  2. Click "Load Temporary Add-on"
  3. Select ${ROOT_DIR}/firefox-extension/manifest.json

Useful commands:
  docker logs ${BACKEND_CONTAINER}
  docker logs ${LANDING_CONTAINER}
  docker rm -f ${BACKEND_CONTAINER}
  docker rm -f ${LANDING_CONTAINER}
EOF
}

package_firefox_extension
start_backend
start_landing_page
wait_for_backend
wait_for_landing_page
print_instructions
