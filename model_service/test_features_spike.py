"""Minimal self-check for the spike-rate rolling feature and the generalized
evaluate_classification. Run directly:
    python3 -m model_service.test_features_spike
"""

from __future__ import annotations

import pandas as pd

from model_service.features import SPIKE_THRESHOLD_MIN, add_rolling_history_features
from model_service.train import evaluate_classification


class _StubBooster:
    def __init__(self, predictions):
        self._predictions = predictions

    def predict(self, _matrix):
        return self._predictions


def _matrix_for_stub(frame, _category_maps):
    return frame


def _frame(rows):
    frame = pd.DataFrame(rows)
    frame["event_time"] = pd.to_datetime(frame["event_time"])
    frame["route_key"] = frame["route_key"].astype("category")
    for col in ("train_number", "station_key"):
        frame[col] = "x"
    return frame


def main() -> None:
    # Five trips on the same route: two are spikes (> threshold), three are not, none
    # cancelled - route_spike_rate_30d for the LAST trip (only one seeing all four priors)
    # should be 2/4 = 0.5, not influenced by the ones on other routes.
    rows = [
        {"event_time": "2024-01-01", "route_key": "A", "cancelled": 0, "arrival_delay_min": 5.0},
        {"event_time": "2024-01-02", "route_key": "A", "cancelled": 0, "arrival_delay_min": SPIKE_THRESHOLD_MIN + 10},
        {"event_time": "2024-01-03", "route_key": "A", "cancelled": 0, "arrival_delay_min": 3.0},
        {"event_time": "2024-01-04", "route_key": "A", "cancelled": 0, "arrival_delay_min": SPIKE_THRESHOLD_MIN + 1},
        {"event_time": "2024-01-05", "route_key": "A", "cancelled": 0, "arrival_delay_min": 0.0},
        {"event_time": "2024-01-06", "route_key": "B", "cancelled": 0, "arrival_delay_min": SPIKE_THRESHOLD_MIN + 50},
    ]
    frame = _frame(rows)
    result = add_rolling_history_features(frame)
    last_route_a = result[(result["route_key"] == "A") & (result["event_time"] == "2024-01-05")].iloc[0]
    assert last_route_a["route_spike_rate_30d"] == 0.5, last_route_a["route_spike_rate_30d"]

    # A cancelled row (no delay) must not count as a non-spike and dilute the rate: the
    # cancelled row sits between the 5 real trips above (2 spikes) and this new one, so the
    # rate should stay 2/5 = 0.4, not drop to 2/6 as it would if cancelled counted as 0.
    rows_with_cancel = rows[:5] + [
        {"event_time": "2024-01-06", "route_key": "A", "cancelled": 1, "arrival_delay_min": None},
        {"event_time": "2024-01-07", "route_key": "A", "cancelled": 0, "arrival_delay_min": 1.0},
    ]
    frame2 = _frame(rows_with_cancel)
    result2 = add_rolling_history_features(frame2)
    last_row = result2[(result2["route_key"] == "A") & (result2["event_time"] == "2024-01-07")].iloc[0]
    assert last_row["route_spike_rate_30d"] == 0.4, last_row["route_spike_rate_30d"]

    # Two trains interleaved in time on the same route - the permutation-based realignment
    # (_inverse_permutation/_assign_rolling in features.py) must attribute each rolling stat
    # back to the correct original row even when a row's group-sorted position is nowhere
    # near its position in the original (time-ordered, interleaved) frame. A same-train_number
    # bug here would leak train B's delays into train A's rolling stats or vice versa.
    interleaved_rows = [
        {"event_time": "2024-02-01", "route_key": "A", "train_number": "T1", "station_key": "x", "cancelled": 0, "arrival_delay_min": 10.0},
        {"event_time": "2024-02-02", "route_key": "A", "train_number": "T2", "station_key": "x", "cancelled": 0, "arrival_delay_min": 200.0},
        {"event_time": "2024-02-03", "route_key": "A", "train_number": "T1", "station_key": "x", "cancelled": 0, "arrival_delay_min": 20.0},
        {"event_time": "2024-02-04", "route_key": "A", "train_number": "T2", "station_key": "x", "cancelled": 0, "arrival_delay_min": 300.0},
        {"event_time": "2024-02-05", "route_key": "A", "train_number": "T1", "station_key": "x", "cancelled": 0, "arrival_delay_min": 0.0},
    ]
    frame3 = pd.DataFrame(interleaved_rows)
    frame3["event_time"] = pd.to_datetime(frame3["event_time"])
    frame3["route_key"] = frame3["route_key"].astype("category")
    result3 = add_rolling_history_features(frame3)
    last_t1 = result3[(result3["train_number"] == "T1") & (result3["event_time"] == "2024-02-05")].iloc[0]
    assert last_t1["train_delay_max_90d"] == 20.0, last_t1["train_delay_max_90d"]
    assert last_t1["train_delay_mean_90d"] == 15.0, last_t1["train_delay_mean_90d"]
    # Route-level (mixing both trains) must still see T2's much bigger delays.
    assert last_t1["route_delay_max_90d"] == 300.0, last_t1["route_delay_max_90d"]

    # evaluate_classification, generalized to take `actual` directly instead of a
    # hardcoded "cancelled" column - a spike label works the same way a cancellation
    # label used to.
    import model_service.train as train_module

    train_module.matrix_for = _matrix_for_stub
    valid_frame = pd.DataFrame({"anything": [1, 2, 3, 4]})
    actual = pd.Series([1, 0, 1, 0])
    perfect = _StubBooster([1.0, 0.0, 1.0, 0.0])
    metrics = evaluate_classification(perfect, valid_frame, actual, {})
    assert metrics["rows"] == 4
    assert metrics["base_rate"] == 0.5
    assert metrics["brier_score"] == 0.0

    print("test_features_spike: all assertions passed")


if __name__ == "__main__":
    main()
