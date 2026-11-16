"""NetworkProbe — the IO driver that feeds the (pure) Network state machine.

The state machine has no timers/IO (P-rule: machines are pure). This driver owns
the probe loop and the ``HysteresisCounter`` debounce, translates raw probe
results into debounced machine events, and publishes a ``NetworkTransitioned``
fact whenever the machine's state actually changes. The NetworkSaga (router)
reacts to those facts (pause/resume turns); the probe never touches the manager.

A ``probe_fn`` is injected so tests drive transitions deterministically with no
real sleeps or sockets.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

import structlog

from local_runtime.network.connectivity import ConnectivityFacts
from local_runtime.network.events import NetworkEvent
from local_runtime.network.hysteresis import HysteresisCounter
from local_runtime.network.machine import Network
from local_runtime.network.publisher import NetworkPublisher
from local_runtime.network.states import NetworkState

logger = structlog.get_logger(__name__)

ProbeFn = Callable[[], Awaitable[bool]]


class _Owner:
    """Minimal owner holding the machine's ``_state`` field."""

    def __init__(self, state: NetworkState) -> None:
        self._state = state


class NetworkProbe:
    """Drives the Network machine from periodic reachability probes."""

    def __init__(
        self,
        *,
        publisher: NetworkPublisher,
        probe_fn: ProbeFn,
        interval: float = 15.0,
        threshold: int = 3,
        recovery_threshold: int = 1,
        initial_state: NetworkState = NetworkState.ONLINE,
    ) -> None:
        self._publisher = publisher
        self._probe_fn = probe_fn
        self._interval = interval
        self._owner = _Owner(initial_state)
        self._machine = Network(self._owner)
        self._down = HysteresisCounter(threshold=threshold)
        self._up = HysteresisCounter(threshold=recovery_threshold)
        self._tick_lock = asyncio.Lock()
        self._task: asyncio.Task[None] | None = None

    @property
    def state(self) -> NetworkState:
        return self._machine.state

    @property
    def gateway_reachable(self) -> bool:
        return self._machine.state not in {
            NetworkState.GATEWAY_UNREACHABLE,
            NetworkState.OFFLINE,
        }

    async def tick(self) -> None:
        """Run one probe and apply the debounced result to the machine.

        A failed probe only trips ``gateway_fail`` after ``threshold`` consecutive
        failures; a success trips recovery after ``recovery_threshold`` consecutive
        successes. Flap is suppressed (the counters reset on the opposite signal).
        Publishes a transition fact only when the state changes."""

        async with self._tick_lock:
            ok = await self._safe_probe()
            await self._apply_observation(ok)

    async def observe(self, reachable: bool) -> None:
        """Apply a gateway result produced by the shared health monitor."""

        async with self._tick_lock:
            await self._apply_observation(reachable)

    async def observe_connectivity(self, facts: ConnectivityFacts) -> None:
        """Apply already-stabilized link and gateway facts.

        The connectivity monitor owns remote hysteresis. This method only
        projects its effective snapshot into the Network state machine so turn
        hold/resume behavior and Desktop gating use the same stable facts.
        """

        async with self._tick_lock:
            before = self._machine.state
            if facts.network_link_available is False:
                await self._machine.try_transition(NetworkEvent.LINK_DOWN)
            elif facts.network_link_available is True:
                await self._machine.try_transition(NetworkEvent.LINK_UP)

            if self._machine.state is not NetworkState.OFFLINE:
                if facts.gateway_reachable is True:
                    await self._machine.try_transition(NetworkEvent.GATEWAY_OK)
                    await self._machine.try_transition(NetworkEvent.PROBE_OK)
                elif facts.gateway_reachable is False:
                    await self._machine.try_transition(NetworkEvent.GATEWAY_FAIL)

            after = self._machine.state
            if after != before:
                self._publisher.transitioned(from_state=before, to_state=after)

    async def start(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        task = self._task
        self._task = None
        if task is None:
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    async def _loop(self) -> None:
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # pragma: no cover - defensive
                logger.warning("Network probe tick failed", exc_info=True)
            await asyncio.sleep(self._interval)

    async def _safe_probe(self) -> bool:
        try:
            return await self._probe_fn()
        except Exception:
            return False

    async def _apply_observation(self, reachable: bool) -> None:
        before = self._machine.state
        if reachable:
            self._down.reset()
            if self._up.record("ok"):
                await self._machine.try_transition(NetworkEvent.GATEWAY_OK)
                await self._machine.try_transition(NetworkEvent.PROBE_OK)
        else:
            self._up.reset()
            if self._down.record("fail"):
                await self._machine.try_transition(NetworkEvent.GATEWAY_FAIL)
        after = self._machine.state
        if after != before:
            self._publisher.transitioned(from_state=before, to_state=after)
