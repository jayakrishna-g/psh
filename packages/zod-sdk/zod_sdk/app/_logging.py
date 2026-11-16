"""structlog configuration.

Two renderers:

* **console** (default in TTY/dev): coloured key=value, easy to read.
* **json** (``LOG_FORMAT=json`` or non-TTY stdout): one JSON object per line.
  Loki/Vector pick this off pod stdout.
"""

from __future__ import annotations

import logging
import os
import sys

import structlog


def configure_structlog(
    *,
    level: str = "INFO",
    format_: str | None = None,
    redirect_stdlib: bool = True,
) -> None:
    """Idempotent structlog reconfiguration.

    ``format_`` accepts ``"json"`` or ``"console"``. When None, picks json if
    stdout isn't a TTY (the cloud-native default), console otherwise.

    ``redirect_stdlib=False`` skips the global ``logging.basicConfig`` call --
    used in dev environments so engineers keep the colored uvicorn startup
    banner and other libraries' loggers stay untouched.
    """
    chosen = (format_ or _autodetect_format()).lower()
    log_level = getattr(logging, level.upper(), logging.INFO)

    shared_processors: list[structlog.types.Processor] = [
        structlog.contextvars.merge_contextvars,
        structlog.processors.add_log_level,
        structlog.processors.TimeStamper(fmt="iso", utc=True),
        structlog.processors.StackInfoRenderer(),
    ]

    if chosen == "json":
        renderer: structlog.types.Processor = structlog.processors.JSONRenderer()
        shared_processors.append(structlog.processors.format_exc_info)
    else:
        renderer = structlog.dev.ConsoleRenderer(colors=sys.stdout.isatty())

    structlog.configure(
        processors=[*shared_processors, renderer],
        wrapper_class=structlog.make_filtering_bound_logger(log_level),
        cache_logger_on_first_use=True,
    )

    if redirect_stdlib:
        # Route stdlib logging through structlog so 3rd-party libs share the format.
        logging.basicConfig(level=log_level, format="%(message)s", force=True)


def _autodetect_format() -> str:
    if os.environ.get("LOG_FORMAT"):
        return os.environ["LOG_FORMAT"]
    return "json" if not sys.stdout.isatty() else "console"


__all__ = ["configure_structlog"]
