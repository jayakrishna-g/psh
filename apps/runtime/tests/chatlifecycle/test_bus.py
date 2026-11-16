"""ChatLifecycle publish surface: publisher + snapshot reader + the router's
logging handler.

The module-global ``ChatLifecycleBus`` singleton is gone — transitions publish
through ``ChatLifecyclePublisher`` onto the shared ``RuntimeEventApp`` bus, are
read back via ``ChatLifecycleSnapshotReader``, and logged by the
``chatlifecycle_events`` router handler. Generic bus mechanics (filtering,
async/sync fan-out, exception isolation, dispose) are covered by
``tests/event_bus/test_core.py``.
"""

from __future__ import annotations

import pytest
from local_runtime.chatlifecycle.events import ChatLifecycleEvent
from local_runtime.chatlifecycle.events_router import (
    log_chatlifecycle_transition,
)
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.schema import (
    CHATLIFECYCLE_DOMAIN,
    ChatLifecycleTransition,
)
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.event_bus.app import RuntimeEventApp


def _transition(
    chat_id: str,
    event: ChatLifecycleEvent = ChatLifecycleEvent.TURN_STARTED,
    *,
    from_state: ChatLifecycleState = ChatLifecycleState.IDLE,
    to_state: ChatLifecycleState = ChatLifecycleState.STREAMING,
) -> ChatLifecycleTransition:
    return ChatLifecycleTransition(
        chat_id=chat_id,
        scope_key=chat_id,
        event=event,
        from_state=from_state,
        to_state=to_state,
    )


def test_publisher_publishes_onto_shared_bus_and_snapshot_reads_back() -> None:
    app = RuntimeEventApp()
    publisher = ChatLifecyclePublisher(app)
    reader = ChatLifecycleSnapshotReader(app)

    publisher.publish_transition(_transition("chat_1"))
    publisher.publish_transition(_transition("chat_2"))

    latest = app.bus.latest(CHATLIFECYCLE_DOMAIN, "chat_1")
    assert latest is not None
    assert latest.sequence == 1

    snap = reader.latest_snapshot("chat_1")
    assert snap is not None
    assert snap.chat_id == "chat_1"
    assert snap.state == ChatLifecycleState.STREAMING
    assert snap.last_event == ChatLifecycleEvent.TURN_STARTED
    assert snap.previous_state == ChatLifecycleState.IDLE


def test_snapshot_reader_returns_none_for_unknown_chat() -> None:
    reader = ChatLifecycleSnapshotReader(RuntimeEventApp())
    assert reader.latest_snapshot("never") is None


def test_snapshot_scope_is_isolated_per_chat() -> None:
    app = RuntimeEventApp()
    publisher = ChatLifecyclePublisher(app)
    reader = ChatLifecycleSnapshotReader(app)

    publisher.publish_transition(_transition("chat_1"))

    assert reader.latest_snapshot("chat_1") is not None
    assert reader.latest_snapshot("chat_2") is None


@pytest.mark.parametrize(
    ("event", "from_state", "to_state"),
    [
        (
            ChatLifecycleEvent.TURN_STARTED,
            ChatLifecycleState.IDLE,
            ChatLifecycleState.STREAMING,
        ),
        (
            ChatLifecycleEvent.STOP_REQUESTED,
            ChatLifecycleState.STREAMING,
            ChatLifecycleState.STOPPED,
        ),
        (
            ChatLifecycleEvent.STOP_READY_TO_PERSIST,
            ChatLifecycleState.STOPPED,
            ChatLifecycleState.PERSISTING,
        ),
        (
            ChatLifecycleEvent.PERSIST_SUCCEEDED,
            ChatLifecycleState.PERSISTING,
            ChatLifecycleState.IDLE,
        ),
    ],
)
async def test_logging_handler_does_not_collide_with_structlog_event(
    event: ChatLifecycleEvent,
    from_state: ChatLifecycleState,
    to_state: ChatLifecycleState,
) -> None:
    # The router's logging handler maps ``event`` to ``lifecycle_event`` so it
    # never collides with structlog's reserved ``event`` key.
    await log_chatlifecycle_transition(
        _transition(
            "chat_1",
            event=event,
            from_state=from_state,
            to_state=to_state,
        )
    )
