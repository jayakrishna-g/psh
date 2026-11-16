"""Network-domain event facts (global scope)."""

from __future__ import annotations

from typing import Literal

from local_runtime.network.states import NetworkState
from local_runtime.schemas.events import RuntimeEvent

NETWORK_DOMAIN = "network"
NETWORK_SCOPE = "global"


class NetworkTransitioned(RuntimeEvent):
    type: Literal["network.transitioned"] = "network.transitioned"
    domain: Literal["network"] = NETWORK_DOMAIN
    from_state: NetworkState
    to_state: NetworkState
