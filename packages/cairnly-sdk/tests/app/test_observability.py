"""Observability: env-aware defaults, opt-out, /metrics, logging, no tracing."""

from __future__ import annotations

import json
import logging
from collections.abc import Iterator
from uuid import uuid4

import pytest
import structlog
from fastapi.testclient import TestClient

from cairnly_sdk.app import ObservabilityConfig, CairnlyService


@pytest.fixture(autouse=True)
def _clean_state(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Each test starts from a known env."""
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("CAIRNLY_OBSERVABILITY", raising=False)
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    monkeypatch.delenv("LOG_FORMAT", raising=False)
    monkeypatch.delenv("LOG_LEVEL", raising=False)
    yield


# ---------------------------------------------------- Env-aware defaults


def test_default_in_dev_env_skips_metrics(monkeypatch: pytest.MonkeyPatch) -> None:
    """ENVIRONMENT=dev (or unset) -> no /metrics, no instrumentator middleware."""
    monkeypatch.setenv("ENVIRONMENT", "dev")
    app = CairnlyService(title="DevApp")
    client = TestClient(app)
    r = client.get("/metrics")
    assert r.status_code == 404


def test_default_unset_env_skips_metrics() -> None:
    """ENVIRONMENT unset behaves like dev."""
    app = CairnlyService(title="UnsetApp")
    client = TestClient(app)
    r = client.get("/metrics")
    assert r.status_code == 404


def test_default_test_env_skips_metrics(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test")
    app = CairnlyService(title="TestApp")
    client = TestClient(app)
    assert client.get("/metrics").status_code == 404


def test_default_in_production_mounts_metrics(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    app = CairnlyService(title="ProdApp")
    client = TestClient(app)
    r = client.get("/metrics")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/plain")


def test_default_in_staging_mounts_metrics(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "staging")
    app = CairnlyService(title="StagingApp")
    client = TestClient(app)
    assert client.get("/metrics").status_code == 200


def test_cairnly_observability_force_overrides_dev(monkeypatch: pytest.MonkeyPatch) -> None:
    """CAIRNLY_OBSERVABILITY=force lights up the stack even with ENVIRONMENT=dev."""
    monkeypatch.setenv("ENVIRONMENT", "dev")
    monkeypatch.setenv("CAIRNLY_OBSERVABILITY", "force")
    app = CairnlyService(title="ForceApp")
    client = TestClient(app)
    r = client.get("/metrics")
    assert r.status_code == 200


def test_cairnly_observability_off_overrides_production(monkeypatch: pytest.MonkeyPatch) -> None:
    """CAIRNLY_OBSERVABILITY=off shuts the stack down even in production."""
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("CAIRNLY_OBSERVABILITY", "off")
    app = CairnlyService(title="OffApp")
    client = TestClient(app)
    assert client.get("/metrics").status_code == 404


# ---------------------------------------------------- Hard opt-out


def test_disabled_factory_blocks_everything(monkeypatch: pytest.MonkeyPatch) -> None:
    """ObservabilityConfig.disabled() wins regardless of env."""
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318")
    app = CairnlyService(title="DisabledApp", observability=ObservabilityConfig.disabled())
    client = TestClient(app)
    assert client.get("/metrics").status_code == 404


def test_production_factory_explicit(monkeypatch: pytest.MonkeyPatch) -> None:
    """ObservabilityConfig.production() lights up the stack regardless of env."""
    monkeypatch.setenv("ENVIRONMENT", "dev")
    app = CairnlyService(title="ExplicitProd", observability=ObservabilityConfig.production())
    client = TestClient(app)
    assert client.get("/metrics").status_code == 200


# ---------------------------------------------------- /metrics shape


def test_metrics_excludes_health_paths(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    app = CairnlyService(title="MetricsExclTest")
    client = TestClient(app)
    for _ in range(3):
        client.get("/health")
    r = client.get("/metrics")
    assert 'handler="/health"' not in r.text
    assert 'handler="/metrics"' not in r.text


def test_metrics_install_preserves_global_collectors(monkeypatch: pytest.MonkeyPatch) -> None:
    from prometheus_client import REGISTRY, Gauge

    monkeypatch.setenv("ENVIRONMENT", "production")
    metric_name = f"http_request_external_{uuid4().hex}"
    collector = Gauge(metric_name, "External collector", registry=REGISTRY)
    try:
        app = CairnlyService(title="MetricsRegistryIsolation")
        client = TestClient(app)
        assert client.get("/metrics").status_code == 200
        names_to_collectors = getattr(REGISTRY, "_names_to_collectors", {})
        assert metric_name in names_to_collectors
    finally:
        try:
            REGISTRY.unregister(collector)
        except KeyError:
            pass


def test_metrics_can_be_disabled_via_field(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    app = CairnlyService(
        title="MetricsOff",
        observability=ObservabilityConfig(metrics_enabled=False),
    )
    client = TestClient(app)
    assert client.get("/metrics").status_code == 404


# ---------------------------------------------------- Tracing


def test_no_trace_context_leaves_even_when_otlp_is_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    """Zero data retention: there is no tracing. A stray OTLP endpoint and forced
    observability still install no instrumentation, so outbound SDK calls carry
    no ``traceparent``."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from cairnly_sdk.discovery import SyncServiceLocator

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("CAIRNLY_OBSERVABILITY", "force")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318")
    CairnlyService(title="NoTrace", observability=ObservabilityConfig())
    seen: list[str | None] = []

    class Registry(BaseHTTPRequestHandler):
        def log_message(self, *args: object) -> None:
            pass

        def do_GET(self) -> None:
            seen.append(self.headers.get("traceparent"))
            body = json.dumps({"svc": {"url": "http://svc.internal"}}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Registry)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = SyncServiceLocator(f"http://127.0.0.1:{server.server_port}").resolve("svc")
    finally:
        server.shutdown()

    assert url == "http://svc.internal"
    assert seen == [None]


# ---------------------------------------------------- Logging


def test_json_log_format(capfd: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("LOG_FORMAT", "json")
    CairnlyService(title="LogA")
    log = structlog.get_logger("test_observability.json")
    log.info("hello-json", extra_key="extra-value")
    captured = capfd.readouterr().out + capfd.readouterr().err
    line = next(
        (ln for ln in captured.splitlines() if "hello-json" in ln and ln.lstrip().startswith("{")),
        None,
    )
    assert line is not None, f"no JSON log line found in:\n{captured}"
    payload = json.loads(line)
    assert payload["event"] == "hello-json"
    assert payload["extra_key"] == "extra-value"
    assert payload["level"] == "info"
    assert "timestamp" in payload


def test_console_log_format(capfd: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("LOG_FORMAT", "console")
    CairnlyService(title="LogB")
    log = structlog.get_logger("test_observability.console")
    log.info("hello-console", k="v")
    captured = capfd.readouterr().out + capfd.readouterr().err
    assert "hello-console" in captured
    line = next((ln for ln in captured.splitlines() if "hello-console" in ln), "")
    assert not line.lstrip().startswith("{"), f"expected console format, got JSON: {line}"


def test_log_level_respected(monkeypatch: pytest.MonkeyPatch, capfd: pytest.CaptureFixture[str]) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("LOG_FORMAT", "json")
    monkeypatch.setenv("LOG_LEVEL", "WARNING")
    CairnlyService(title="LogC")
    log = structlog.get_logger("test_observability.level")
    log.info("filtered-out")
    log.warning("kept")
    captured = capfd.readouterr().out + capfd.readouterr().err
    assert "kept" in captured
    assert "filtered-out" not in captured
    logging.getLogger().setLevel(logging.INFO)


def test_access_logs_include_inbound_traceparent(
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("LOG_FORMAT", "json")
    trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
    app = CairnlyService(title="LogTraceParent")

    @app.get("/hello")
    def hello() -> dict[str, str]:
        return {"ok": "yes"}

    client = TestClient(app)
    response = client.get(
        "/hello",
        headers={"traceparent": f"00-{trace_id}-00f067aa0ba902b7-01"},
    )
    assert response.headers["X-Trace-ID"] == trace_id

    captured = capfd.readouterr().out + capfd.readouterr().err
    line = next(
        (ln for ln in captured.splitlines() if "request completed" in ln and ln.lstrip().startswith("{")),
        None,
    )
    assert line is not None, f"no access log line:\n{captured}"
    payload = json.loads(line)
    assert payload["trace_id"] == trace_id
    assert payload["path"] == "/hello"


def test_dev_default_does_not_redirect_stdlib_logging(monkeypatch: pytest.MonkeyPatch) -> None:
    """In dev, structlog reconfig must not call logging.basicConfig(force=True)."""
    monkeypatch.setenv("ENVIRONMENT", "dev")
    # Capture root logger handlers before
    root = logging.getLogger()
    handlers_before = list(root.handlers)
    CairnlyService(title="DevLogIsolation")
    # Stdlib root logger handlers should be unchanged.
    assert root.handlers == handlers_before


def test_production_default_redirects_stdlib_logging(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    root = logging.getLogger()
    CairnlyService(title="ProdLogRedirect")
    # basicConfig with force=True replaces handlers; we just check at least one exists.
    assert root.handlers, "expected stdlib root logger to have handlers in production"
