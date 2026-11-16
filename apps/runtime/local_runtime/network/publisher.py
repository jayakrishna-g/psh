"""Typed publisher for network-domain facts (global scope)."""

from __future__ import annotations

from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.network.schema import NETWORK_SCOPE, NetworkTransitioned
from local_runtime.network.states import NetworkState


class NetworkPublisher(DomainPublisher):
    def transitioned(
        self, *, from_state: NetworkState, to_state: NetworkState
    ) -> NetworkTransitioned:
        return self._emit(
            NetworkTransitioned(
                scope_key=NETWORK_SCOPE,
                from_state=from_state,
                to_state=to_state,
            )
        )
