"""Download real Deutsche Bahn delay data and convert it to our train_stop_events contract.

Source: https://github.com/piebro/deutsche-bahn-data (data hosted on HuggingFace as
monthly Parquet files: https://huggingface.co/datasets/piebro/deutsche-bahn-data).

Usage:
    pip install -r requirements-model-service.txt huggingface-hub pyarrow
    python scripts/fetch_deutsche_bahn_data.py --months 2024-07 2024-08 --output data/real/train_stop_events.csv
"""

from __future__ import annotations

import argparse
import shutil
from pathlib import Path

import pandas as pd

ROOT_DIR = Path(__file__).resolve().parents[1]
HF_REPO = "piebro/deutsche-bahn-data"


def download_months(months: list[str] | None, cache_dir: Path) -> list[Path]:
    from huggingface_hub import snapshot_download

    patterns = (
        [f"monthly_processed_data/data-{month}.parquet" for month in months]
        if months
        else ["monthly_processed_data/*.parquet"]
    )
    local_dir = snapshot_download(
        repo_id=HF_REPO,
        repo_type="dataset",
        allow_patterns=patterns,
        local_dir=str(cache_dir),
    )
    return sorted(Path(local_dir, "monthly_processed_data").glob("*.parquet"))


def to_train_stop_events(raw: pd.DataFrame) -> pd.DataFrame:
    # ponytail: some monthly parquet files ship duplicate-named columns (upstream data
    # quality issue); duplicates break boolean indexing ("cannot reindex on an axis
    # with duplicate labels"), so drop repeats and keep the first occurrence.
    frame = raw.loc[:, ~raw.columns.duplicated()].copy()
    frame["arrival_planned_time"] = pd.to_datetime(frame["arrival_planned_time"], errors="coerce")
    frame["departure_planned_time"] = pd.to_datetime(frame["departure_planned_time"], errors="coerce")

    # ponytail: piebro's "*_change_time" columns are only populated on realtime
    # updates; a null change time is treated as "ran on schedule".
    actual_arrival = frame["arrival_change_time"].fillna(frame["arrival_planned_time"])
    actual_departure = frame["departure_change_time"].fillna(frame["departure_planned_time"])

    origin_by_ride = (
        frame.sort_values("train_line_station_num")
        .groupby("train_line_ride_id")["station_name"]
        .first()
    )

    out = pd.DataFrame(
        {
            "service_date": frame["arrival_planned_time"].fillna(frame["departure_planned_time"]).dt.normalize(),
            "train_id": frame["train_line_ride_id"],
            "train_number": frame["train_number"],
            "train_type": frame["train_type"],
            "origin_station": frame["train_line_ride_id"].map(origin_by_ride),
            "destination_station": frame["final_destination_station"],
            "station_id": frame["eva"],
            "station_name": frame["station_name"],
            "stop_sequence": frame["train_line_station_num"],
            "planned_arrival_time": frame["arrival_planned_time"],
            "actual_arrival_time": actual_arrival,
            "planned_departure_time": frame["departure_planned_time"],
            "actual_departure_time": actual_departure,
            "cancelled": frame["is_canceled"].fillna(False).astype(int),
        }
    )
    out = out.dropna(subset=["train_id", "planned_arrival_time"])
    # ponytail: upstream occasionally repeats the exact same stop (same ride/station/sequence)
    # verbatim, which collides with Mongo's unique service_train_station_stop index on import.
    return out.drop_duplicates(subset=["service_date", "train_id", "station_id", "stop_sequence"])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--months", nargs="*", help="e.g. 2024-07 2024-08. Omit for all available months.")
    parser.add_argument("--output", default=str(ROOT_DIR / "data/real/train_stop_events.csv"))
    parser.add_argument("--cache-dir", default=str(ROOT_DIR / "tmp/deutsche-bahn-data"))
    parser.add_argument("--keep-cache", action="store_true", help="keep downloaded parquet files instead of deleting them after conversion")
    args = parser.parse_args()

    cache_dir = Path(args.cache_dir)
    try:
        parquet_files = download_months(args.months, cache_dir)
        if not parquet_files:
            raise SystemExit("No parquet files downloaded; check --months values.")

        output_path = Path(args.output)
        output_path.parent.mkdir(parents=True, exist_ok=True)

        # ponytail: write month-by-month instead of pd.concat-ing every month's
        # frame in memory at once - at ~600MB parquet/month that OOMs a 6Gi
        # container by month 3. Peak stays ~one month's worth this way.
        total_rows = 0
        for i, path in enumerate(parquet_files):
            converted = to_train_stop_events(pd.read_parquet(path))
            converted.to_csv(output_path, index=False, mode="w" if i == 0 else "a", header=i == 0)
            total_rows += len(converted)
        print(f"Wrote {total_rows} train-stop events from {len(parquet_files)} month(s) to {output_path}")
    finally:
        if not args.keep_cache:
            shutil.rmtree(cache_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
