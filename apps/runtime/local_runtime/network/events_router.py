"""Network domain event router (saga).

Network facts wake pending model requests. They never cancel unrelated turns
or prevent local tools and direct providers from working. Endpoint probes and
request errors determine which model requests actually wait.
"""

from __future__ import annotations

from typing import Annotated, Any

from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.dependencies import Depends
from local_runtime.event_bus.providers import get_saga_dedup, get_session_manager
from local_runtime.event_bus.router import EventRouter
from local_runtime.network.schema import (
    NETWORK_DOMAIN,
    NETWORK_SCOPE,
    NetworkTransitioned,
)
from local_runtime.network.states import NetworkState

network_events = EventRouter(domain=NETWORK_DOMAIN)

@network_events.on(NetworkTransitioned)
async def on_network_transitioned(
    event: NetworkTransitioned,
    manager: Annotated[Any, Depends(get_session_manager)],
    dedup: Annotated[SagaDedup, Depends(get_saga_dedup)],
) -> None:
    if not dedup.first_time(NETWORK_DOMAIN, NETWORK_SCOPE, event.sequence):
        return
    if event.to_state is NetworkState.ONLINE:
        manager.wake_model_recovery()
