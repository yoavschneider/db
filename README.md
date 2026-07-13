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
- Python baseline model that trains and predicts without heavy ML dependencies
- Static visual route search page for origin/destination risk checks
- Existing Go backend and Firefox extension scaffold

## Project Structure

```text
/
├── backend/                 # Existing Go API scaffold
├── data/
│   ├── app/                 # Station coordinates for the visual app
│   └── sample/              # Small CSV samples for training and prediction
├── docs/
│   ├── api.md
│   ├── data_contract.md
│   ├── feature_catalog.csv
│   └── methodology_he.md
├── firefox-extension/       # Existing Firefox overlay scaffold
├── landing-page/            # Visual overview page
├── schema/
│   └── train_stop_events.sql
├── src/
│   └── db_delay_predictor/  # Python starter kit
├── requirements.txt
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

## Recommended Build Path

1. Normalize your DB historical data into `train_stop_events`.
2. Train `delay_15`, `delay_30`, and `cancelled` baselines.
3. Validate with a time split, never a random split.
4. Add weather forecast features along the route.
5. Add construction and planned disruption features.
6. Add network congestion and same-day corridor delay features.
7. Replace or complement the baseline with LightGBM/XGBoost.
8. Wire the model output into the Go API and Firefox overlay.

## Existing Overlay Scaffold

The existing Go backend currently returns synthetic delay estimates. The long-term plan is:

```text
Firefox content script -> Go API -> trained risk model -> DB risk overlay
```

For local visual testing of the page:

```bash
python -m http.server 3000
```

Then open:

```text
http://localhost:3000/landing-page/
```
