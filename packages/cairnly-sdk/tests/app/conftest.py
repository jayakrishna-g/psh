"""Disable observability in app tests except those that exercise it.

Prometheus' default registry is a process-singleton, so spinning up many
``CairnlyService`` instances in a single pytest session collides. ``test_observability.py`` exercises observability
on purpose and resets state itself; everywhere else runs with it off.
"""

from __future__ import annotations

from collections.abc import Iterator

import pytest

from cairnly_sdk.app.observability import ObservabilityConfig


@pytest.fixture(autouse=True)
def disable_observability(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> Iterator[None]:
    if request.node.fspath.basename == "test_observability.py":
        yield
        return

    original = ObservabilityConfig.from_env

    @classmethod  # type: ignore[arg-type]
    def _disabled(cls) -> ObservabilityConfig:
        return cls(enabled=False)

    monkeypatch.setattr(ObservabilityConfig, "from_env", _disabled)
    yield
    monkeypatch.setattr(ObservabilityConfig, "from_env", original)
