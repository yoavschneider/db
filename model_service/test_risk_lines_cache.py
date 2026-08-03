"""Minimal self-check for /risk/lines' cache-or-compute branch. Run directly:
    python3 -m model_service.test_risk_lines_cache
"""

from __future__ import annotations

import json

from model_service import app as app_module


class _StubCache:
    def __init__(self, values=None):
        self.values = values or {}

    def get(self, key):
        return self.values.get(key)


def _run(cache, monkeypatched_threads):
    app_module.cache_client = lambda: cache
    app_module.threading.Thread = monkeypatched_threads
    return app_module.risk_lines


def demo() -> None:
    real_client, real_thread = app_module.cache_client, app_module.threading.Thread
    started = []

    class _StubThread:
        def __init__(self, **kwargs):
            started.append(kwargs)

        def start(self):
            pass

    try:
        payload = {
            "delay": [{"route": "A -> B", "avgDelayMin": 9.0}, {"route": "C -> D", "avgDelayMin": 2.0}],
            "cancel": [{"route": "C -> D", "cancelRate": 0.5}],
        }
        risk_lines = _run(_StubCache({"risk_lines:v1:5": json.dumps(payload)}), _StubThread)

        # Cache hit serves the requested ranking, sliced to limit, without scanning.
        assert risk_lines(limit=1, sort_by="delay") == {"lines": payload["delay"][:1]}
        assert risk_lines(sort_by="cancel") == {"lines": payload["cancel"]}
        assert not started, "cache hit must not kick off a scan"

        # Cache miss answers immediately and computes in the background instead of
        # blocking the request past the CDN's response timeout.
        risk_lines = _run(_StubCache(), _StubThread)
        assert risk_lines() == {"lines": [], "computing": True}
        assert len(started) == 1 and started[0]["args"] == (5, "risk_lines:v1:5")

        print("ok")
    finally:
        app_module.cache_client, app_module.threading.Thread = real_client, real_thread


if __name__ == "__main__":
    demo()
