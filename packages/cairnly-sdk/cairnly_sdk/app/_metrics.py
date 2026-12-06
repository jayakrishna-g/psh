"""Prometheus metrics via ``prometheus-fastapi-instrumentator``.

Exposes a Prometheus scrape endpoint (``/metrics`` by default) and
auto-tracks per-route request count, duration histogram, and exceptions.
Health/readiness/metrics paths are excluded so the histograms aren't polluted
by liveness traffic.
"""

from __future__ import annotations

from collections.abc import Iterable

import structlog
from fastapi import FastAPI

logger = structlog.get_logger(__name__)


def install_metrics(
    app: FastAPI,
    *,
    metrics_path: str = "/metrics",
    excluded_handlers: Iterable[str] | None = None,
) -> None:
    try:
        from prometheus_client import CollectorRegistry
        from prometheus_fastapi_instrumentator import Instrumentator
    except ImportError:  # pragma: no cover - dep is in core
        logger.warning("prometheus-fastapi-instrumentator not installed; skipping metrics")
        return

    excluded = list(excluded_handlers or [])
    registry = CollectorRegistry(auto_describe=True)
    instrumentator = Instrumentator(
        should_group_status_codes=True,
        should_ignore_untemplated=True,
        should_respect_env_var=False,
        # Upstream still registers the in-progress gauge on the global
        # registry even when a custom registry is supplied. Keep it off so
        # each CairnlyService stays isolated.
        should_instrument_requests_inprogress=False,
        excluded_handlers=excluded,
        inprogress_name="http_requests_inprogress",
        inprogress_labels=True,
        registry=registry,
    )
    instrumentator.instrument(app).expose(
        app,
        endpoint=metrics_path,
        include_in_schema=False,
        should_gzip=False,
    )
    app.state.prometheus_registry = registry
    app.state.prometheus_instrumentator = instrumentator


__all__ = ["install_metrics"]
