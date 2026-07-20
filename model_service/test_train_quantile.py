"""Minimal self-check for evaluate_quantile's pinball-loss/coverage math. Run directly:
    python3 -m model_service.test_train_quantile
"""

from __future__ import annotations

import pandas as pd

from model_service.train import evaluate_quantile


class _StubBooster:
    def __init__(self, predictions):
        self._predictions = predictions

    def predict(self, _matrix):
        return self._predictions


def _matrix_for_stub(frame, _category_maps):
    return frame


def main() -> None:
    import model_service.train as train_module

    train_module.matrix_for = _matrix_for_stub  # avoid needing real category maps/features

    valid_frame = pd.DataFrame({"arrival_delay_min": [0.0, 5.0, 10.0, 50.0]})

    # A p90 booster that always predicts higher than every actual delay should have perfect
    # (100%) coverage and a small, purely-underprediction-free pinball loss.
    always_high = _StubBooster([100.0, 100.0, 100.0, 100.0])
    result = evaluate_quantile(always_high, valid_frame, {}, alpha=0.9)
    assert result["coverage"] == 1.0, result
    assert result["rows"] == 4

    # A booster that always predicts below every actual delay -> 0% coverage.
    always_low = _StubBooster([-1.0, -1.0, -1.0, -1.0])
    result_zero = evaluate_quantile(always_low, valid_frame, {}, alpha=0.9)
    assert result_zero["coverage"] == 0.0, result_zero
    # Underprediction is penalized by (1 - alpha); pinball loss should still be positive.
    assert result_zero["pinball_loss"] > 0

    # Empty validation frame short-circuits instead of crashing on an empty array.
    assert evaluate_quantile(always_low, valid_frame.iloc[0:0], {}, alpha=0.9) == {"rows": 0}

    print("test_train_quantile: all assertions passed")


if __name__ == "__main__":
    main()
