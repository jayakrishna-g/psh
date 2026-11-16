"""The scheduler's process-wide state.

The runners take only a job id, so what they need lives here, at module
level. :meth:`AppScheduler.configure` and :meth:`AppScheduler.start` rebind
some of it, so every part reads it as ``shared.<name>``, never by importing
the name itself.
"""

from __future__ import annotations

import asyncio
import contextvars
import threading
from collections.abc import Callable, MutableMapping
from datetime import datetime
from typing import TYPE_CHECKING, Any

from local_runtime.scheduler.contracts import SchedulerMetrics, TaskSpec, _NoMetrics, _RunToken
from local_runtime.scheduler.job_state import JobStateStore

if TYPE_CHECKING:
    from local_runtime.scheduler.app_scheduler import AppScheduler


#: Declared jobs, by id. Populated at import time by the decorators; this is
#: what turns an id back into a function.
_registry: dict[str, TaskSpec] = {}
#: Guards every write to the registry and every iteration of it. A module
#: imported after start declares its job from whichever thread imports it,
#: while the tick (the scheduler's thread) and nudges (the runtime's) iterate.
_registry_lock = threading.Lock()
#: Where firings record their outcome. Set by :meth:`AppScheduler.configure`.
#: Module state for the same reason as the registry: the runners take only an
#: id, so they can only reach what the module holds.
_state_store: JobStateStore | None = None
#: Jobs with a run in progress, however it was started (the scheduler, or a
#: direct :func:`run_registered` or :func:`run_if_due` call), so no path
#: starts a second run of one job beside the first.
_running: set[str] = set()
_running_lock = threading.Lock()
#: ``every`` jobs whose latest outcome could not be written (a full disk, a
#: read-only file), with when each may next run. The state table then still
#: says the job is due, at every check; this keeps a daily job from becoming
#: a once-a-tick job exactly when the disk is full. In memory only: a restart
#: forgets it, and the job runs once.
_holds: dict[str, datetime] = {}
#: The scheduler that owns the module state below. The shared runners can
#: only reach module state, so a second instance configuring or starting
#: would silently re-point the first one's store, services and metrics.
_active: AppScheduler | None = None
#: Provider → replacement, as on ``RuntimeEventApp.dependency_overrides``.
#: :meth:`AppScheduler.configure` can share the event app's mapping, so the
#: composition root wires each service once for handlers and jobs alike.
_dependency_overrides: MutableMapping[Callable[..., Any], Callable[..., Any]] = {}
#: Where job counters go; see :class:`SchedulerMetrics`.
_metrics: SchedulerMetrics = _NoMetrics()
#: The runtime's event loop: for metrics, the watchdog and
#: :meth:`JobContext.on_runtime`.
_loop: asyncio.AbstractEventLoop | None = None
#: Parameter plans by callable, worked out once at declaration.
_plans: dict[Callable[..., Any], dict[str, Any]] = {}
#: The run the current task is executing for the scheduler, if any.
_this_run: contextvars.ContextVar[_RunToken | None] = contextvars.ContextVar(
    "scheduler_run", default=None
)
