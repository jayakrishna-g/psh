"""Runtime events that make the scheduler look again.

``every`` jobs are checked on a one-minute tick; these routers add the
runtime moments a job can name in ``wake_on`` (``SIGNALS`` in
``app_scheduler``), so maintenance runs right when it can — the event-driven
half of the design, with the tick as the fallback. One router per source
domain, bound onto the shared ``RuntimeEventApp`` at the composition root.

These handlers only *nudge*: the due-check still decides, so a signal never
runs a job early or skips a failed job's backoff. A nudge only posts to the
scheduler's own loop, so it returns at once and is called on this loop directly.
"""

from __future__ import annotations

from local_runtime.chatlifecycle.events import ChatLifecycleEvent
from local_runtime.chatlifecycle.schema import (
    CHATLIFECYCLE_DOMAIN,
    ChatLifecycleTransition,
)
from local_runtime.event_bus.router import EventRouter
from local_runtime.network.schema import NETWORK_DOMAIN, NetworkTransitioned
from local_runtime.network.states import NetworkState
from local_runtime.scheduler.app_scheduler import scheduler
from local_runtime.scheduler.constants import AUTH_RESTORED, NETWORK_ONLINE, TURN_FINISHED
from local_runtime.scheduler.metrics import scheduler_metric_events
from local_runtime.schemas.auth_events import AUTH_DOMAIN, AuthTransitioned
from local_runtime.state_machines.auth.states import AuthState

scheduler_turn_events = EventRouter(domain=CHATLIFECYCLE_DOMAIN)
scheduler_network_events = EventRouter(domain=NETWORK_DOMAIN)
scheduler_auth_events = EventRouter(domain=AUTH_DOMAIN)

#: Everything ``main.py`` includes: the wake signals, and the forwarding of
#: job metrics to the desktop (``scheduler/metrics.py``).
scheduler_routers = (
    scheduler_turn_events,
    scheduler_network_events,
    scheduler_auth_events,
    scheduler_metric_events,
)


@scheduler_turn_events.on(ChatLifecycleTransition)
async def nudge_on_turn_finished(event: ChatLifecycleTransition) -> None:
    # PERSIST_SUCCEEDED, not TURN_COMPLETED: the turn's messages are written
    # and the chat is idle again. Completed, failed and stopped turns all
    # pass through it.
    if event.event is ChatLifecycleEvent.PERSIST_SUCCEEDED:
        scheduler.nudge(TURN_FINISHED)


@scheduler_network_events.on(NetworkTransitioned)
async def nudge_on_network_online(event: NetworkTransitioned) -> None:
    # No SagaDedup here: its (domain, scope, sequence) key is shared with the
    # network saga, which would then skip the fact. The nudge debounce is
    # enough to make a repeat harmless.
    if event.to_state is NetworkState.ONLINE:
        scheduler.nudge(NETWORK_ONLINE)


@scheduler_auth_events.on(AuthTransitioned)
async def nudge_on_auth_restored(event: AuthTransitioned) -> None:
    if event.to_state is AuthState.AUTHENTICATED:
        scheduler.nudge(AUTH_RESTORED)
