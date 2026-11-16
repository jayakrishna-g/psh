"""Exception logging safe for the daemon's shared event loop."""

import structlog
from structlog.typing import Processor

from local_runtime.runtime.log_files import FeatureLogRouter


def runtime_log_processors() -> list[Processor]:
    """How every runtime log line renders: ``2026-10-12 16:18:46 [info     ] event key=value``.

    Settings → Logs in the desktop app parses this layout. An event bound with
    ``log_file="<name>"`` renders the same and goes to ``<name>.log`` instead
    of runtime.log (``log_files.FeatureLogRouter``).
    """
    return [
        structlog.contextvars.merge_contextvars,
        structlog.processors.add_log_level,
        structlog.processors.StackInfoRenderer(),
        structlog.dev.set_exc_info,
        structlog.processors.TimeStamper(fmt="%Y-%m-%d %H:%M:%S", utc=False),
        FeatureLogRouter(
            structlog.dev.ConsoleRenderer(
                colors=False,
                exception_formatter=structlog.dev.plain_traceback,
            )
        ),
    ]


def configure_runtime_logging() -> None:
    """Keep readable logs without Rich rendering arbitrary frame locals.

    Structlog's default console renderer selects Rich when it is installed,
    even for redirected output. Rendering an agent's locals can monopolize the
    event loop while handling an otherwise recoverable background error.
    Configure only structlog; uvicorn owns its separate file handlers and the
    Runtime must not enable hosted telemetry or redirect stdlib logging.
    """
    structlog.configure(processors=runtime_log_processors())
