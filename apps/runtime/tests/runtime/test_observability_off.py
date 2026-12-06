"""Regression: local_runtime must never expose /metrics or start an OTel exporter.

This service runs on a user's machine. Even if a stray
``OTEL_EXPORTER_OTLP_ENDPOINT`` is set in the user's environment, runtime must
not exfiltrate telemetry. The contract is enforced by passing
``observability=ObservabilityConfig.disabled()`` to ``CairnlyService`` in
``local_runtime/main.py``.

Do not "fix" this -- if a maintainer ever deletes that line, this test fails.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Force the worst-case env: production + OTLP endpoint set."""
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://example.invalid:4318")
    monkeypatch.setenv("CAIRNLY_OBSERVABILITY", "force")


def test_runtime_app_construction_does_not_install_observability() -> None:
    """A bare runtime ``CairnlyService`` constructed with the same flags must not
    have /metrics nor a Prometheus instrumentator middleware.

    We don't import the full runtime app (it pulls in DB, sockets, etc. and
    requires lots of fixtures). Instead we exercise the *exact* CairnlyService
    construction call shape that ``local_runtime/main.py`` uses, asserting
    that ``ObservabilityConfig.disabled()`` is honored even with hostile env.
    """
    from cairnly_sdk.app import CORSConfig, ObservabilityConfig, CairnlyService

    app = CairnlyService(
        title="Cairnly Local Runtime",
        version="0.0.0-test",
        cors=CORSConfig(allow_origins=["*"]),
        install_request_id=False,
        install_access_log=False,
        install_exception_handlers=False,
        install_health=False,
        install_discovery=False,
        observability=ObservabilityConfig.disabled(),
    )

    paths = {getattr(r, "path", None) for r in app.routes}
    assert "/metrics" not in paths, (
        "/metrics must not be mounted on local_runtime; "
        "ObservabilityConfig.disabled() was bypassed"
    )

    middlewares = [m.cls.__name__ for m in app.user_middleware]
    assert "PrometheusFastApiInstrumentator" not in middlewares
    # No instrumentator middleware variants either.
    for name in middlewares:
        assert "instrumentator" not in name.lower(), (
            f"unexpected instrumentation middleware on local_runtime: {name}"
        )


def test_runtime_module_keeps_observability_disabled_marker() -> None:
    """Static check: the source file declares ObservabilityConfig.disabled().

    This is the human-readable assertion that a maintainer would have to also
    delete to break the contract.
    """
    spec = importlib.util.find_spec("local_runtime.main")
    assert spec is not None
    assert spec.origin is not None
    source = Path(spec.origin).read_text(encoding="utf-8")
    assert "ObservabilityConfig.disabled()" in source, (
        "local_runtime/main.py must construct CairnlyService with "
        "observability=ObservabilityConfig.disabled() -- this is a hard contract"
    )
