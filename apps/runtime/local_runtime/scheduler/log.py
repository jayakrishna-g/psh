"""The scheduler's own log file: ``scheduler.log`` beside runtime.log.

Every line the scheduler writes goes there, and so does every line written on
the scheduler's thread: a job's, its ``when`` condition's and its watermark's,
whatever logger they use. It is a feature log (``runtime/log_files.py``): capped
and kept per start like runtime.log, and listed in Settings → Logs. Before the
app sets the log folder (CLI commands, tests), the lines stay in runtime.log
with ``log_file=scheduler`` showing.
"""

from __future__ import annotations

import structlog
from structlog.typing import FilteringBoundLogger

from local_runtime.runtime.log_files import LOG_FILE_KEY, is_feature_log_name

#: The feature log's name, so the file is ``scheduler.log``.
SCHEDULER_LOG = "scheduler"
assert is_feature_log_name(SCHEDULER_LOG)


def scheduler_logger(name: str) -> FilteringBoundLogger:
    """A module's logger whose lines go to scheduler.log.

    Not ``log_files.feature_log``: that one is bound at once, so at module
    level it would keep the processors of before ``configure_runtime_logging``
    and never reach the file. This one is assembled at each call, like any
    ``structlog.get_logger``.
    """
    return structlog.get_logger(name, **{LOG_FILE_KEY: SCHEDULER_LOG})


def route_this_thread() -> None:
    """Send every line this thread writes from now on to scheduler.log.

    For a thread the scheduler owns: a new thread starts with an empty
    context, and the tasks of an event loop running on it copy this one.
    """
    structlog.contextvars.bind_contextvars(**{LOG_FILE_KEY: SCHEDULER_LOG})
