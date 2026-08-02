# DB Risk Factor

DB Risk Factor is a starter kit for predicting Deutsche Bahn delay and cancellation risk from historical timetable and actual-arrival data.

The repository still contains the first Firefox overlay scaffold, but the core direction is now a risk model:

```text
train + station + planned time + prediction horizon -> delay/cancellation risk
```

## What Is Included

- Hebrew methodology for building a DB delay/cancellation model
- Data contract for `train_stop_events`
- Feature catalog for schedule, history, weather, construction, network, and live signals
- SQL schema for the base events table
- Sample historical timetable/actuals data
- Sample future timetable data
- Station coordinate catalog for the visual app
- Browser-side weather integration with Open-Meteo forecast data
- Python baseline (empirical averages) and a LightGBM model service for delay minutes + cancellation probability
- A script (and an admin-page button) to fetch real historical data from [piebro/deutsche-bahn-data](https://github.com/piebro/deutsche-bahn-data) into Mongo
- Static visual route search page for origin/destination risk checks
- Admin page: recent prediction calls, retrospective accuracy, and one-click data fetch + retraining with live progress/logs
- Go backend that serves estimates from the model service, and a Firefox extension that overlays them on bahn.de

## Project Structure

```text
/
├── backend/                       # Go API: takes a journey, calls model-service, returns per-leg estimates
├── model_service/                 # Python FastAPI service: trains/serves the LightGBM delay + cancellation models
├── data/
│   ├── app/                       # Station coordinates for the visual app
│   ├── sample/                    # Small CSV samples for training and prediction
│   └── real/                      # Real data fetched via scripts/fetch_deutsche_bahn_data.py (gitignored)
├── docs/
│   ├── api.md
│   ├── data_contract.md
│   ├── feature_catalog.csv
│   └── methodology_he.md
├── firefox-extension/             # Overlays estimates onto bahn.de journey cards
├── landing-page/
│   ├── index.html / app.js        # Visual route search page
│   └── admin.html / admin.js      # Admin page: calls, accuracy, data fetch + training progress
├── scripts/
│   ├── fetch_deutsche_bahn_data.py  # Download + convert real DB data to the train_stop_events contract
│   ├── evaluate_predictions.py      # Compare logged predictions (Mongo) against actual outcomes
│   ├── import_mongo.py              # Load a train_stop_events CSV into Mongo (TRAIN_STOP_EVENTS_CSV env var)
│   ├── train_local.sh               # Fetch/import/train on the host against the local docker-compose Mongo
│   ├── train_and_deploy.sh          # Same pipeline, last 3 months, against any reachable MONGO_URI
│   ├── train_in_cluster.sh          # In-cluster counterpart run by k8s/train-job.yaml (see Deployment)
│   └── deploy_model_k8s.sh          # Push a locally-trained model_service/models/ onto the k8s pod
├── schema/
│   └── train_stop_events.sql
├── src/
│   └── db_delay_predictor/        # Original empirical-baseline Python starter kit
├── requirements.txt
├── requirements-model-service.txt
├── docker-compose.yml              # mongo, model-service, backend, landing-page
└── run-local.sh                    # Wraps `docker compose up` for the four long-running services
```

## Data Model

The central dataset is one row per train stop event:

```text
service_date + train_id + station_id + stop_sequence
```

Required fields are documented in [docs/data_contract.md](docs/data_contract.md).

The most important targets are:

- `delay_15`: arrival delay of 15 minutes or more
- `delay_30`: arrival delay of 30 minutes or more
- `cancelled`: cancelled stop or trip
- `arrival_delay_min`: delay in minutes

Real historical data can be fetched from [piebro/deutsche-bahn-data](https://github.com/piebro/deutsche-bahn-data) via `scripts/fetch_deutsche_bahn_data.py`.

## Visual Route Search

The landing page now behaves like a small DB-style risk checker:

- search an origin station and destination station in Germany
- load historical stop events from `data/sample/train_stop_events_sample.csv`
- use station coordinates from `data/app/stations.json`
- fetch live forecast data from Open-Meteo in the browser
- combine local historical delay/cancellation rates with weather risk

Open:

```text
http://localhost:3000/landing-page/
```

The first version supports the stations in `data/app/stations.json` and can geocode additional German city/station names through Open-Meteo. For production, replace the sample CSV with real DB historical stop events in the same `train_stop_events` shape.

Weather sources:

- Open-Meteo Forecast API: `https://open-meteo.com/en/docs`
- Open-Meteo Geocoding API: `https://open-meteo.com/en/docs/geocoding-api`

## Run The Baseline

Use the bundled or local Python environment. Install the only required package:

```bash
pip install -r requirements.txt
```

Train a delay risk model:

```bash
PYTHONPATH=src python -m db_delay_predictor.train \
  --input data/sample/train_stop_events_sample.csv \
  --target delay_15 \
  --model-out models/delay_15_model.json \
  --metrics-out models/delay_15_metrics.json
```

Predict future risk:

```bash
PYTHONPATH=src python -m db_delay_predictor.predict \
  --input data/sample/future_timetable_sample.csv \
  --model models/delay_15_model.json \
  --output predictions.csv
```

Evaluate a saved model:

```bash
PYTHONPATH=src python -m db_delay_predictor.evaluate \
  --input data/sample/train_stop_events_sample.csv \
  --model models/delay_15_model.json
```

On Windows PowerShell, use:

```powershell
$env:PYTHONPATH = "src"
python -m db_delay_predictor.train --input data/sample/train_stop_events_sample.csv --target delay_15 --model-out models/delay_15_model.json
```

## Run Everything With Docker Compose

`docker-compose.yml` defines the whole stack: `mongo`, `model-service`, `backend`, `landing-page`. `./run-local.sh` is a thin wrapper around it that also packages the Firefox extension and waits for each service's health check:

```bash
./run-local.sh
```

Or drive compose directly:

```bash
docker compose up --build -d mongo model-service backend landing-page
```

MongoDB is available at `mongodb://localhost:27018` by default (set `MONGO_PORT` to choose a different host port), persisted in the Docker volume `mongo_data`, database `db_risk_factor`. `model_service` reads its training data from Mongo's `train_stop_events` collection when it has rows, falling back to the checked-in CSV sample otherwise (see [Model Service](#model-service-lightgbm)).

To open a Mongo shell:

```bash
docker compose exec mongo mongosh db_risk_factor
```

## Baseline Model

The current Python model is an empirical risk baseline. It learns historical averages by:

- train number + station + time bucket
- route + station + weekday
- route + station
- train number
- route
- station
- train type

At prediction time it combines matching historical groups with global smoothing and returns:

- predicted risk or delay
- `risk_percent` for classification targets
- short risk explanation strings

This is intentionally transparent. It is the benchmark that a future LightGBM/XGBoost model should beat.

## Model Service (LightGBM)

`model_service/` is a standalone FastAPI service that trains and serves two LightGBM models per request leg:

- expected delay in minutes (regression, with a low/high range from the matched group's volatility)
- cancellation probability (binary classification)

Features are point-in-time correct: rolling 7/30/90-day delay means (and 30-day volatility) per train number, route, and station, plus schedule features (weekday, month, season, hour bucket, German public holidays). See `model_service/features.py`.

`model_service` loads training history from Mongo's `train_stop_events` collection whenever it has rows, and falls back to the checked-in CSV sample (`HISTORY_CSV_PATH`) otherwise — see `load_history_raw` in `model_service/features.py`.

### Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Service + model readiness |
| `POST` | `/predict` | Per-leg delay/cancellation estimate; every call is logged to Mongo's `predictions` collection |
| `POST` | `/train` | Kick off training in the background (409 if already running) |
| `GET` | `/train/status` | Training job state, progress, log lines, last trained time + metrics |
| `POST` | `/data/fetch` | Fetch real DB data (`{"sinceDays": 90}`) from HuggingFace into `train_stop_events`, replacing it |
| `GET` | `/data/status` | Data-fetch job state, progress, log lines |
| `GET` | `/calls?limit=100` | Recent logged predictions |
| `GET` | `/accuracy` | Retrospective accuracy: joins logged predictions against actual outcomes in `train_stop_events` |

### Admin page

The easiest way to drive all of the above is the admin page:

```text
http://localhost:3000/landing-page/admin.html
```

It shows recent calls and retrospective accuracy, and has two buttons with live progress bars + log panels: **Fetch data** (pulls the last N days of real DB data into Mongo — a large-ish network operation, since the dataset ships one ~600MB parquet file per month) and **Start training**. Point it at a different `model_service` instance via the URL field at the top (saved to `localStorage`).

### Command line

Fetch real historical data and write it to a CSV (instead of, or in addition to, the admin page's fetch):

```bash
pip install -r requirements-model-service.txt
python scripts/fetch_deutsche_bahn_data.py --months 2024-07 2024-08 --output data/real/train_stop_events.csv
```

Load a CSV into Mongo's `train_stop_events` (defaults to the sample file; point `TRAIN_STOP_EVENTS_CSV` at real data instead):

```bash
TRAIN_STOP_EVENTS_CSV=data/real/train_stop_events.csv MONGO_URI=mongodb://localhost:27018 python scripts/import_mongo.py
```

Run the service and train it:

```bash
uvicorn model_service.app:app --port 8090
curl -X POST http://localhost:8090/train -H "Content-Type: application/json" -d '{}'
```

Or train from the command line directly (writes the same artifacts under `model_service/models/`, and reads Mongo first if `--mongo-uri` is set and has data, else the `--input` CSV):

```bash
python -m model_service.train --input data/real/train_stop_events.csv --model-dir model_service/models --mongo-uri mongodb://localhost:27018
```

Ask for an estimate:

```bash
curl -X POST http://localhost:8090/predict -H "Content-Type: application/json" -d '{
  "trainNumber": "ICE 703",
  "trainType": "ICE",
  "departureTime": "2026-07-20T08:00:00",
  "legs": [{"from": "Berlin Hbf", "to": "Muenchen Hbf"}]
}'
```

Logging is skipped with a warning if Mongo isn't reachable. Once real outcomes land in `train_stop_events`, check how the model is actually doing (same join the admin page's `/accuracy` does, as a script):

```bash
python scripts/evaluate_predictions.py
```

## Go Backend + Firefox Overlay

```text
Firefox content script -> Go API (backend/) -> model_service (LightGBM) -> DB risk overlay
```

The backend takes a journey (train number, legs, departure time) and forwards it to `model_service` via `MODEL_SERVICE_URL` (default `http://localhost:8090`), returning per-leg delay minutes (point + range) and cancellation probability.

Run everything together, including packaging the extension:

```bash
./run-local.sh
```

This runs `docker compose up --build` for `mongo` (port 27018), `model_service` (port 8090, trained once from whatever data Mongo/CSV has), the Go `backend` (port 8080), and the landing page (port 3000) — see [Run Everything With Docker Compose](#run-everything-with-docker-compose). For local visual testing of just the landing page:

```bash
python -m http.server 3000
```

Then open:

```text
http://localhost:3000/landing-page/
```

## Deployment

`k8s/` has manifests for `mongo`, `model-service`, `backend`, and `landing-page` (Basic Auth on `/admin` via an `admin-auth` Secret — see `k8s/secrets.example.yaml`). There is no Ingress manifest in this repo: whatever fronts the public site (e.g. `yoavschneider.dev/projects/db`) and routes to the `landing-page` Service lives outside this repo. `landing-page/nginx.conf` matches routes at root (`/`, `/admin`), so that outer proxy must strip the `/projects/db` prefix before forwarding — otherwise sub-paths like `/projects/db/admin` 404 even though the root path loads fine.

### Retraining production

Production Mongo (`mongo-credentials` Secret) only resolves from inside the cluster (`*.mongo-headless.db.svc.cluster.local`), so retraining against it runs as a one-off k8s Job rather than from a laptop:

```bash
kubectl delete job -n db-risk-factor train-and-deploy --ignore-not-found
kubectl apply -f k8s/train-job.yaml
kubectl logs -n db-risk-factor -f job/train-and-deploy
```

This downloads the last 3 full calendar months of real DB data, imports it into Mongo, retrains, writes straight into the `model-data` PVC that `model-service` reads from, and restarts `model-service` (via the k8s API, since the image has no `kubectl`) to load the new models. It always pulls `db-model-service:latest`, so merge to `main` (which triggers `.github/workflows/build.yml`) before running it. Needs `imagePullSecrets: ghcr-pull` on its ServiceAccount (already in the manifest) since the image is private, and its memory limit (6Gi) is sized to this cluster's largest node — training OOMs below ~4-5Gi.

## Next Steps

1. Add weather forecast features along the route (Open-Meteo, then DWD).
2. Add construction and planned disruption features.
3. Add live network congestion and same-day corridor delay features.
4. Add a live DB timetable/station search so the backend resolves real trains, not just caller-supplied legs.
5. `/data/fetch` replaces all of `train_stop_events` on every run; switch to an upsert so re-fetching doesn't drop actuals for predictions still awaiting an outcome.