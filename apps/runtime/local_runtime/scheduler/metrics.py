"""Scheduler metrics, forwarded to the desktop app's analytics.

Codex sends its job counters to OpenAI from the process itself. This runtime
may not start hosted telemetry (``main.py``), so its counters leave the way
every other runtime fact reaches a client: published on the shared
``RuntimeEventApp`` and broadcast over Socket.IO as ``scheduler_metric``.
The desktop renderer captures them in PostHog, the analytics it already runs.
With no client connected the samples are simply not delivered.

Only what ``AppScheduler`` counts leaves: the metric name, the job id, the
run status and a duration. Never an error message or job data.

One sample per finished run, not one per metric. A run produces up to three
samples (``started``, its outcome, its duration), and each forwarded sample
becomes a PostHog event in every connected desktop. So only the one that
describes the finished run leaves: the duration of a succeeded or failed run,
or the counter of a run skipped as unchanged (which has no duration). The
full Codex-shaped counters still reach the logs and ``scheduler_job_state``.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Annotated, Literal

from local_runtime.event_bus.dependencies import Depends
from local_runtime.event_bus.ports import SocketEmitter
from local_runtime.event_bus.providers import get_socket_emitter
from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.event_bus.router import EventRouter
from local_runtime.schemas.events import RuntimeEvent

SCHEDULER_DOMAIN = "scheduler"
#: The Socket.IO event the desktop listens for.
SCHEDULER_METRIC_SOCKET_EVENT = "scheduler_metric"


class SchedulerMetricRecorded(RuntimeEvent):
    """One metric sample from a scheduler run, scoped by job id."""

    type: Literal["scheduler.metric"] = "scheduler.metric"
    domain: Literal["scheduler"] = "scheduler"
    scope_key: str
    kind: Literal["counter", "histogram"]
    name: str
    value: float
    tags: dict[str, str]


#: Counter statuses that finish a run without a duration sample.
_FINISHED_WITHOUT_DURATION = frozenset({"unchanged"})


class SchedulerMetricsPublisher(DomainPublisher):
    """The ``SchedulerMetrics`` sink ``main.py`` hands to the scheduler: each
    finished run becomes one :class:`SchedulerMetricRecorded` fact."""

    def counter(self, name: str, value: int, tags: Mapping[str, str]) -> None:
        # ``started``, ``succeeded`` and ``failed`` counters are covered by the
        # run's duration sample (or say nothing a finished run doesn't).
        if tags.get("status") in _FINISHED_WITHOUT_DURATION:
            self._record("counter", name, value, tags)

    def histogram(self, name: str, value: float, tags: Mapping[str, str]) -> None:
        self._record("histogram", name, value, tags)

    def _record(
        self,
        kind: Literal["counter", "histogram"],
        name: str,
        value: float,
        tags: Mapping[str, str],
    ) -> None:
        self._emit(
            SchedulerMetricRecorded(
                scope_key=tags.get("job_id", ""),
                kind=kind,
                name=name,
                value=value,
                tags=dict(tags),
            )
        )


scheduler_metric_events = EventRouter(domain=SCHEDULER_DOMAIN)


@scheduler_metric_events.on(SchedulerMetricRecorded)
async def forward_scheduler_metric(
    event: SchedulerMetricRecorded,
    emit_socket: Annotated[SocketEmitter, Depends(get_socket_emitter)],
) -> None:
    await emit_socket.broadcast(
        SCHEDULER_METRIC_SOCKET_EVENT,
        {"kind": event.kind, "name": event.name, "value": event.value, "tags": event.tags},
    )
