"""Events for the Network state machine.

Hard signals (``link_down``/``link_up``) are not debounced; soft signals
(``probe_slow``/``probe_ok``/``gateway_fail``/``gateway_ok``) are commanded by
the probe only after the hysteresis counter trips.
"""

from __future__ import annotations

from enum import StrEnum


class NetworkEvent(StrEnum):
    PROBE_SLOW = "probe_slow"
    PROBE_OK = "probe_ok"
    GATEWAY_FAIL = "gateway_fail"
    GATEWAY_OK = "gateway_ok"
    LINK_DOWN = "link_down"
    LINK_UP = "link_up"
