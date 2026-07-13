from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pandas as pd


CLASSIFICATION_TARGETS = {"delay_5", "delay_15", "delay_30", "cancelled"}


@dataclass(frozen=True)
class GroupSpec:
    name: str
    columns: tuple[str, ...]
    prior_weight: float


GROUP_SPECS = [
    GroupSpec("train_station_bucket", ("train_number", "station_key", "hour_bucket"), 10.0),
    GroupSpec("route_station_weekday", ("route_key", "station_key", "day_of_week"), 12.0),
    GroupSpec("route_station", ("route_key", "station_key"), 18.0),
    GroupSpec("train_number", ("train_number",), 20.0),
    GroupSpec("route", ("route_key",), 25.0),
    GroupSpec("station", ("station_key",), 25.0),
    GroupSpec("train_type", ("train_type",), 40.0),
]


class EmpiricalRiskModel:
    """Smoothed historical baseline for delay and cancellation risk.

    The model is intentionally simple and transparent. It creates empirical
    averages for several operational groups and combines the matching groups
    with global smoothing at prediction time.
    """

    def __init__(self, target: str, groups: list[dict[str, Any]], global_mean: float, row_count: int):
        self.target = target
        self.groups = groups
        self.global_mean = float(global_mean)
        self.row_count = int(row_count)
        self.kind = "classification" if target in CLASSIFICATION_TARGETS else "regression"

    @classmethod
    def fit(cls, frame: pd.DataFrame, target: str) -> "EmpiricalRiskModel":
        if target not in frame.columns:
            raise ValueError(f"Target column not found: {target}")

        trainable = frame.copy()
        trainable[target] = pd.to_numeric(trainable[target], errors="coerce")
        trainable = trainable[trainable[target].notna()]
        if trainable.empty:
            raise ValueError(f"No non-null target values found for {target}")

        global_mean = float(trainable[target].mean())
        groups = []
        for spec in GROUP_SPECS:
            available_cols = [col for col in spec.columns if col in trainable.columns]
            if len(available_cols) != len(spec.columns):
                continue

            stats = (
                trainable.groupby(list(spec.columns), dropna=False)[target]
                .agg(["mean", "count"])
                .reset_index()
            )
            mapping = {}
            for _, row in stats.iterrows():
                key = make_key(row[col] for col in spec.columns)
                mapping[key] = {
                    "mean": float(row["mean"]),
                    "count": int(row["count"]),
                }

            groups.append(
                {
                    "name": spec.name,
                    "columns": list(spec.columns),
                    "prior_weight": spec.prior_weight,
                    "mapping": mapping,
                }
            )

        return cls(target=target, groups=groups, global_mean=global_mean, row_count=len(trainable))

    def predict_frame(self, frame: pd.DataFrame) -> pd.DataFrame:
        predictions = []
        explanations = []

        for _, row in frame.iterrows():
            prediction, drivers = self.predict_row(row)
            predictions.append(prediction)
            explanations.append("; ".join(drivers))

        result = frame.copy()
        prediction_column = f"predicted_{self.target}"
        result[prediction_column] = predictions
        result["risk_explanation"] = explanations

        if self.kind == "classification":
            result["risk_percent"] = (result[prediction_column] * 100).round(1)
        else:
            result[prediction_column] = result[prediction_column].round(1)

        return result

    def predict_row(self, row: pd.Series) -> tuple[float, list[str]]:
        weighted_sum = self.global_mean * 30.0
        weight = 30.0
        matched = []

        for group in self.groups:
            key = make_key(row.get(col, "unknown") for col in group["columns"])
            stats = group["mapping"].get(key)
            if not stats:
                continue

            count = min(float(stats["count"]), 200.0)
            mean = float(stats["mean"])
            group_weight = count / max(float(group["prior_weight"]), 1.0)
            weighted_sum += mean * group_weight
            weight += group_weight
            matched.append((group["name"], mean, int(stats["count"])))

        prediction = weighted_sum / weight
        if self.kind == "classification":
            prediction = min(max(prediction, 0.0), 1.0)
        else:
            prediction = max(prediction, 0.0)

        return prediction, self.explain(matched)

    def explain(self, matched: list[tuple[str, float, int]]) -> list[str]:
        if not matched:
            return ["Global historical baseline"]

        threshold = 0.05 if self.kind == "classification" else 3.0
        high_risk = [
            item
            for item in matched
            if item[1] >= self.global_mean + threshold and item[2] >= 1
        ]
        source = high_risk or matched
        source = sorted(source, key=lambda item: (item[1], item[2]), reverse=True)[:3]

        labels = []
        for name, mean, count in source:
            if self.kind == "classification":
                labels.append(f"{name}: {mean * 100:.0f}% historical risk over {count} rows")
            else:
                labels.append(f"{name}: {mean:.1f} min historical delay over {count} rows")
        return labels

    def to_dict(self) -> dict[str, Any]:
        return {
            "model_type": "empirical_risk_baseline",
            "target": self.target,
            "kind": self.kind,
            "global_mean": self.global_mean,
            "row_count": self.row_count,
            "groups": self.groups,
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "EmpiricalRiskModel":
        return cls(
            target=payload["target"],
            groups=payload["groups"],
            global_mean=float(payload["global_mean"]),
            row_count=int(payload["row_count"]),
        )

    def save(self, path: str | Path) -> None:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(json.dumps(self.to_dict(), indent=2), encoding="utf-8")

    @classmethod
    def load(cls, path: str | Path) -> "EmpiricalRiskModel":
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
        return cls.from_dict(payload)


def make_key(values: Any) -> str:
    normalized = []
    for value in values:
        if value is None:
            normalized.append("unknown")
            continue
        if isinstance(value, float) and math.isnan(value):
            normalized.append("unknown")
            continue
        normalized.append(str(value))
    return "||".join(normalized)
