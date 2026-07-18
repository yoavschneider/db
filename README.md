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
- A script to fetch real historical data from [piebro/deutsche-bahn-data](https://github.com/piebro/deutsche-bahn-data)
- Static visual route search page for origin/destination risk checks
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
├── landing-page/                  # Visual overview page
├── scripts/
│   ├── fetch_deutsche_bahn_data.py  # Download + convert real DB data to the train_stop_events contract
│   ├── evaluate_predictions.py      # Compare logged predictions (Mongo) against actual outcomes
│   └── import_mongo.py
├── schema/
│   └── train_stop_events.sql
├── src/
│   └── db_delay_predictor/        # Original empirical-baseline Python starter kit
├── requirements.txt
├── requirements-model-service.txt
└── run-local.sh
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

## Run MongoDB Locally

Start MongoDB and load the checked-in sample data plus the saved model artifacts:

```bash
docker compose up --build
```

MongoDB is available at `mongodb://localhost:27018` by default (set `MONGO_PORT` to choose a different host port). The data is saved in the Docker volume `mongo_data`, under database `db_risk_factor`, in these collections:

- `train_stop_events` — historical sample records
- `future_timetable` — future schedule rows ready for prediction
- `models` — saved model JSON, one document per target
- `model_metrics` — validation metrics, one document per target

The `mongo-seed` service exits after loading the data. Re-running the command refreshes all four collections from the repository files. To open a Mongo shell:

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

Install dependencies and fetch real historical data:

```bash
pip install -r requirements-model-service.txt
python scripts/fetch_deutsche_bahn_data.py --months 2024-07 2024-08 --output data/real/train_stop_events.csv
```

Run the service and train it:

```bash
HISTORY_CSV_PATH=data/real/train_stop_events.csv uvicorn model_service.app:app --port 8090
curl -X POST http://localhost:8090/train -H "Content-Type: application/json" -d '{}'
```

Or train from the command line directly (writes the same artifacts under `model_service/models/`):

```bash
python -m model_service.train --input data/real/train_stop_events.csv --model-dir model_service/models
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

Every `/predict` call is logged to Mongo (`predictions` collection, set `MONGO_URI`/`MONGO_DATABASE`; logging is skipped with a warning if Mongo isn't reachable). Once real outcomes land in `train_stop_events`, check how the model is actually doing:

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

This builds and starts `model_service` (port 8090), trains it once from the checked-in sample data, starts the Go `backend` (port 8080), and starts the landing page (port 3000). For local visual testing of just the landing page:

```bash
python -m http.server 3000
```

Then open:

```text
http://localhost:3000/landing-page/
```

## Next Steps

1. Fetch and use the full real dataset (`scripts/fetch_deutsche_bahn_data.py`) instead of the bundled sample.
2. Add weather forecast features along the route (Open-Meteo, then DWD).
3. Add construction and planned disruption features.
4. Add live network congestion and same-day corridor delay features.
5. Add a live DB timetable/station search so the backend resolves real trains, not just caller-supplied legs.
6. Build an admin dashboard on top of `/train`, `predictions`, and `scripts/evaluate_predictions.py` for retraining and accuracy monitoring.
