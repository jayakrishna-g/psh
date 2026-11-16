"""Production observability for ``ZodService``.

Two concerns, two submodules, one orchestration entry-point:

* **Metrics** -- Prometheus via ``prometheus-fastapi-instrumentator`` (already
  the team's choice). Exposes ``/metrics``; auto-tracks request count, request
  duration histogram, in-flight requests.
* **Logging** -- structlog reconfigured with a JSON renderer in production
  (``LOG_FORMAT=json`` or non-tty stdout). Loki picks the JSON up off pod
  stdout.

There is no tracing. Zero data retention: no prompts, completions, tool
inputs/outputs, file contents or other user content leave the process for
observability, so no span exporter is ever started. The ``tracing_*`` /
``otlp_endpoint`` / ``instrument_*`` fields of ``ObservabilityConfig`` are kept
for API compatibility and are ignored.

Both are default-on at ``ZodService`` construction. Pass
``observability=ObservabilityConfig(enabled=False)`` to fully disable
(useful in tests).
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field

import structlog
from fastapi import FastAPI

from . import _logging as _log_mod
from . import _metrics as _metrics_mod

_logger = structlog.get_logger(__name__)


_PROD_ENVS = {"production", "staging", "prod"}
_DEV_ENVS = {"dev", "local", "test", "ci", ""}


def _read_environment() -> str:
    return (os.environ.get("ENVIRONMENT") or "").strip().lower()


def _read_observability_override() -> str:
    return (os.environ.get("ZOD_OBSERVABILITY") or "").strip().lower()


def _is_production_like() -> bool:
    """True when this process is running where someone is actually scraping it.

    ``ZOD_OBSERVABILITY`` overrides everything: ``force`` enables, ``off`` disables.
    Otherwise we look at ``ENVIRONMENT``: production/staging → on, anything else
    (dev/local/test/CI/unset) → off.
    """
    override = _read_observability_override()
    if override == "force":
        return True
    if override == "off":
        return False
    return _read_environment() in _PROD_ENVS


@dataclass(slots=True)
class ObservabilityConfig:
    """Tunables for the production observability stack.

    The default constructor is **environment-aware**: in dev/local/test it
    auto-downgrades to skip metrics middleware and stdlib-logging redirect
    (so engineers running services on a laptop don't pay overhead for an
    unused stack). In production/staging it lights up the full set.

    Override knobs:

    * ``ZOD_OBSERVABILITY=force`` -- engineer-side spot-check; lights up
      the full stack against a local docker-compose with Prometheus + Loki.
    * ``ZOD_OBSERVABILITY=off`` -- belt-and-suspenders kill switch.
    * ``ObservabilityConfig.disabled()`` -- per-service hard opt-out
      (used by ``apps/runtime/local_runtime`` -- runs on user
      machines and must never expose ``/metrics``).
    """

    enabled: bool = True

    # Metrics
    metrics_enabled: bool = True
    metrics_path: str = "/metrics"
    metrics_excluded_paths: list[str] = field(
        default_factory=lambda: ["/health", "/ready", "/metrics"]
    )

    # Tracing -- removed (zero data retention). Accepted and ignored so
    # existing callers keep working; nothing is ever exported.
    tracing_enabled: bool = False
    service_name: str | None = None
    otlp_endpoint: str | None = None
    instrument_httpx: bool = False
    instrument_aiohttp: bool = False

    # Logging
    logging_enabled: bool = True
    log_level: str | None = None  # falls back to LOG_LEVEL or INFO
    log_format: str | None = None  # "json" or "console"; auto-detected when None
    redirect_stdlib_logging: bool = True

    @classmethod
    def from_env(cls) -> ObservabilityConfig:
        """Default factory used by ``ZodService`` when caller passes nothing.

        Auto-downgrades in dev/local/test (or any non-production-like env)
        unless ``ZOD_OBSERVABILITY=force`` overrides.
        """
        if _is_production_like():
            return cls()
        # Dev/local/test path -- skip the bits that mutate global process
        # state or add per-request overhead with no scraper to read them.
        return cls(
            metrics_enabled=False,
            redirect_stdlib_logging=False,
        )

    @classmethod
    def disabled(cls) -> ObservabilityConfig:
        """Hard opt-out -- nothing installed, nothing reconfigured.

        Use this for services that run on user machines (e.g. local-runtime):
        no ``/metrics`` route and no logging reconfiguration.
        """
        return cls(
            enabled=False,
            metrics_enabled=False,
            tracing_enabled=False,
            logging_enabled=False,
        )

    @classmethod
    def production(cls) -> ObservabilityConfig:
        """Explicit full-stack factory.

        Equivalent to the dataclass defaults; provided for symmetry with
        ``disabled()`` and for services that want to be explicit instead of
        relying on the env-aware default.
        """
        return cls()


def install_observability(app: FastAPI, config: ObservabilityConfig) -> None:
    """Wire metrics and logging onto ``app``. Logging first: everything else logs."""
    if not config.enabled:
        _logger.debug("observability fully disabled (ObservabilityConfig.disabled())")
        return

    env = _read_environment() or "<unset>"
    if not _is_production_like():
        _logger.info(
            "observability auto-downgraded for non-production env; "
            "set ZOD_OBSERVABILITY=force to run the full stack",
            environment=env,
            metrics_enabled=config.metrics_enabled,
        )

    if config.logging_enabled:
        _log_mod.configure_structlog(
            level=config.log_level or os.environ.get("LOG_LEVEL", "INFO"),
            format_=config.log_format or os.environ.get("LOG_FORMAT"),
            redirect_stdlib=config.redirect_stdlib_logging,
        )

    if config.metrics_enabled:
        _metrics_mod.install_metrics(
            app,
            metrics_path=config.metrics_path,
            excluded_handlers=config.metrics_excluded_paths,
        )


__all__ = ["ObservabilityConfig", "install_observability"]
