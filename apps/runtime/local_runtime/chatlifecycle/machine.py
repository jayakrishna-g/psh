"""ChatLifecycle machine wrapper."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterable
from datetime import datetime
from typing import Any

from statemachine import StateMachine
from statemachine.exceptions import TransitionNotAllowed

from local_runtime.chatlifecycle.events import (
    ChatLifecycleEvent,
)
from local_runtime.chatlifecycle.listeners import (
    ChatLifecyclePublisherListener,
)
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.schema import (
    ChatLifecycleSnapshot,
)
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.chatlifecycle.states import (
    STATE_DESCRIPTIONS,
    ChatLifecycleState,
    canonical_state,
)
from local_runtime.chatlifecycle.transition_specs import (
    all_transition_specs,
)
from local_runtime.state_machines.core.machine_builder import build_state_machine_class

ChatLifecycleMachine = build_state_machine_class(
    name="ChatLifecycleMachine",
    states=ChatLifecycleState,
    state_descriptions=STATE_DESCRIPTIONS,
    transition_specs=all_transition_specs(),
    initial_state=ChatLifecycleState.UNBUILT,
    final_state=ChatLifecycleState.CLOSED,
)


class ChatLifecycle:
    """Async-aware facade around the authoritative python-statemachine object.

    Callers drive transitions by firing intent events through
    :class:`ChatLifecycleController`; the machine validates them against the
    declarative ``transition_specs`` (the single source of truth)."""

    def __init__(
        self,
        owner: Any,
        *,
        chat_id: str,
        publisher: ChatLifecyclePublisher,
        snapshot_reader: ChatLifecycleSnapshotReader,
    ) -> None:
        self._owner = owner
        self._chat_id = chat_id
        self._snapshot_reader = snapshot_reader
        self._lock = asyncio.Lock()
        self._machine = ChatLifecycleMachine(
            model=owner,
            state_field="_state",
            listeners=[
                ChatLifecyclePublisherListener(
                    chat_id=chat_id, publisher=publisher
                ),
            ],
        )

    @property
    def machine(self) -> StateMachine:
        return self._machine

    @property
    def state(self) -> ChatLifecycleState:
        return canonical_state(self._owner._state)

    async def transition(self, event: ChatLifecycleEvent) -> None:
        async with self._lock:
            self._transition_event(event)

    async def transition_if(
        self,
        event: ChatLifecycleEvent,
        *,
        allowed_sources: Iterable[ChatLifecycleState],
    ) -> bool:
        """Atomically transition on ``event`` iff the current state is allowed.

        Folds the source-state check and the transition into one lock-held
        critical section, so concurrent callers cannot interleave between the
        check and the act (P3: the machine is the single writer and its
        state-dependent decisions are atomic)."""

        allowed = tuple(allowed_sources)
        async with self._lock:
            if self.state not in allowed:
                return False
            self._transition_event(event)
            return True

    async def guard(
        self,
        allowed_sources: Iterable[ChatLifecycleState],
        action: Callable[[], None],
    ) -> bool:
        """Run ``action()`` under the lifecycle lock iff the state is allowed.

        For decisions that must observe the state and act atomically *without*
        themselves transitioning — e.g. cancelling an in-flight turn. Returns
        whether ``action`` ran."""

        allowed = tuple(allowed_sources)
        async with self._lock:
            if self.state not in allowed:
                return False
            action()
            return True

    def snapshot(self) -> ChatLifecycleSnapshot:
        latest = self._snapshot_reader.latest_snapshot(self._chat_id)
        if latest is not None and latest.state == self.state:
            return latest
        initial_timestamp = self._initial_timestamp()
        return ChatLifecycleSnapshot(
            chat_id=self._chat_id,
            state=self.state,
            sequence=latest.sequence if latest is not None else 0,
            updated_at=(
                latest.updated_at
                if latest is not None
                else initial_timestamp.isoformat()
            ),
        )

    def _transition_event(self, event: ChatLifecycleEvent) -> None:
        try:
            self._machine.send(event.value)
        except TransitionNotAllowed as exc:
            raise RuntimeError(
                f"Invalid ChatLifecycle event {event.value!r} "
                f"from {self.state.value!r}"
            ) from exc

    @staticmethod
    def _initial_timestamp() -> datetime:
        from local_runtime.schemas.events import utcnow

        return utcnow()
