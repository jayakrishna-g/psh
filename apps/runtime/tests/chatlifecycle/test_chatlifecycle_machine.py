from __future__ import annotations

import asyncio

import pytest
from local_runtime.chatlifecycle.controller import (
    ChatLifecycleController,
)
from local_runtime.chatlifecycle.events import ChatLifecycleEvent
from local_runtime.chatlifecycle.machine import ChatLifecycle
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.schema import (
    CHATLIFECYCLE_DOMAIN,
    ChatLifecycleSnapshot,
    ChatLifecycleTransition,
)
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.chatlifecycle.transition_specs import (
    all_transition_specs,
)
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.schemas.export import RUNTIME_SCHEMA_MODELS


def _owner(state: ChatLifecycleState):
    owner = type("Owner", (), {})()
    owner._state = state
    return owner


def _wiring() -> tuple[
    RuntimeEventApp, ChatLifecyclePublisher, ChatLifecycleSnapshotReader
]:
    """A fresh isolated event app + its chatlifecycle publisher/snapshot reader.

    Each test owns its own ``RuntimeEventApp`` (the module-global singleton bus
    is gone); transitions publish through ``publisher`` onto ``app.bus`` and are
    read back via ``snapshot_reader`` / ``app.bus``."""
    app = RuntimeEventApp()
    return app, ChatLifecyclePublisher(app), ChatLifecycleSnapshotReader(app)


def _lifecycle(owner, chat_id: str) -> ChatLifecycle:
    _, publisher, snapshot_reader = _wiring()
    return ChatLifecycle(
        owner,
        chat_id=chat_id,
        publisher=publisher,
        snapshot_reader=snapshot_reader,
    )


@pytest.mark.asyncio
async def test_all_declared_edges_are_valid() -> None:
    for spec in all_transition_specs():
        for source in spec.sources:
            owner = _owner(source)
            lifecycle = _lifecycle(
                owner, chat_id=f"{source.value}-{spec.event.value}"
            )

            await lifecycle.transition(spec.event)

            assert owner._state == spec.target


@pytest.mark.asyncio
async def test_all_declared_edges_publish_before_and_after_states() -> None:
    for spec in all_transition_specs():
        for source in spec.sources:
            chat_id = f"{source.value}-{spec.event.value}"
            app, publisher, snapshot_reader = _wiring()
            seen: list[ChatLifecycleTransition] = []
            subscription = app.bus.subscribe_sync(
                seen.append, domain=CHATLIFECYCLE_DOMAIN, scope=chat_id
            )
            owner = _owner(source)
            lifecycle = ChatLifecycle(
                owner,
                chat_id=chat_id,
                publisher=publisher,
                snapshot_reader=snapshot_reader,
            )

            before = lifecycle.state
            await lifecycle.transition(spec.event)
            after = lifecycle.state
            app.bus.dispose(subscription)

            assert before == source
            assert after == spec.target
            assert [event.event for event in seen] == [spec.event]
            assert [(event.from_state, event.to_state) for event in seen] == [
                (source, spec.target)
            ]


@pytest.mark.asyncio
async def test_invalid_edges_raise() -> None:
    owner = _owner(ChatLifecycleState.UNBUILT)
    lifecycle = _lifecycle(owner, chat_id="chat_x")

    with pytest.raises(RuntimeError, match="Invalid ChatLifecycle event"):
        await lifecycle.transition(ChatLifecycleEvent.TURN_STARTED)


@pytest.mark.asyncio
async def test_closed_is_terminal() -> None:
    owner = _owner(ChatLifecycleState.CLOSED)
    lifecycle = _lifecycle(owner, chat_id="chat_x")

    with pytest.raises(RuntimeError, match="Invalid ChatLifecycle event"):
        await lifecycle.transition(ChatLifecycleEvent.PREPARE_REQUESTED)


@pytest.mark.asyncio
async def test_streaming_to_idle_via_explicit_intent_events() -> None:
    app, publisher, snapshot_reader = _wiring()
    owner = _owner(ChatLifecycleState.STREAMING)
    lifecycle = ChatLifecycle(
        owner,
        chat_id="chat_x",
        publisher=publisher,
        snapshot_reader=snapshot_reader,
    )
    controller = ChatLifecycleController(lifecycle)

    await controller.turn_completed()
    await controller.persist_succeeded()

    assert owner._state == ChatLifecycleState.IDLE
    latest = snapshot_reader.latest_snapshot("chat_x")
    assert latest is not None
    assert latest.last_event == ChatLifecycleEvent.PERSIST_SUCCEEDED


@pytest.mark.asyncio
async def test_stopped_to_idle_via_explicit_intent_events() -> None:
    app, publisher, snapshot_reader = _wiring()
    seen: list[ChatLifecycleTransition] = []
    subscription = app.bus.subscribe_sync(
        seen.append, domain=CHATLIFECYCLE_DOMAIN, scope="chat_x"
    )
    owner = _owner(ChatLifecycleState.STOPPED)
    lifecycle = ChatLifecycle(
        owner,
        chat_id="chat_x",
        publisher=publisher,
        snapshot_reader=snapshot_reader,
    )
    controller = ChatLifecycleController(lifecycle)

    before = lifecycle.state
    await controller.stop_ready_to_persist()
    await controller.persist_succeeded()
    after = lifecycle.state
    app.bus.dispose(subscription)

    assert before == ChatLifecycleState.STOPPED
    assert after == ChatLifecycleState.IDLE
    # Same published (event, from, to) sequence the removed transition_to map
    # produced — only the trigger changed (intent events, not transition_to).
    assert [
        (event.event, event.from_state, event.to_state)
        for event in seen
    ] == [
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
    ]


def test_no_transition_to_on_controller() -> None:
    assert not hasattr(ChatLifecycleController, "transition_to")
    assert not hasattr(ChatLifecycle, "transition_to")
    assert not hasattr(ChatLifecycle, "_compatibility_events")


def test_typegen_model_set_is_stable() -> None:
    assert ChatLifecycleTransition in RUNTIME_SCHEMA_MODELS
    assert ChatLifecycleSnapshot in RUNTIME_SCHEMA_MODELS
    assert ChatLifecycleTransition.model_json_schema()["title"] == (
        "ChatLifecycleTransition"
    )


# ── ERROR recovery + atomic transitions (0.3 / 0.4) ────────────────────────


@pytest.mark.asyncio
async def test_error_recovered_edge_returns_to_idle() -> None:
    owner = _owner(ChatLifecycleState.ERROR)
    lifecycle = _lifecycle(owner, chat_id="c")

    await lifecycle.transition(ChatLifecycleEvent.ERROR_RECOVERED)

    assert owner._state == ChatLifecycleState.IDLE


@pytest.mark.asyncio
async def test_turn_started_from_error_is_invalid() -> None:
    # Documents the trap the agent's run_turn must route around (recover first).
    owner = _owner(ChatLifecycleState.ERROR)
    lifecycle = _lifecycle(owner, chat_id="c")

    with pytest.raises(RuntimeError, match="Invalid ChatLifecycle event"):
        await lifecycle.transition(ChatLifecycleEvent.TURN_STARTED)


@pytest.mark.asyncio
async def test_transition_if_transitions_only_from_allowed_source() -> None:
    owner = _owner(ChatLifecycleState.IDLE)
    lifecycle = _lifecycle(owner, chat_id="c")

    moved = await lifecycle.transition_if(
        ChatLifecycleEvent.TURN_STARTED,
        allowed_sources=(ChatLifecycleState.IDLE,),
    )
    assert moved is True
    assert owner._state == ChatLifecycleState.STREAMING

    not_moved = await lifecycle.transition_if(
        ChatLifecycleEvent.TURN_STARTED,
        allowed_sources=(ChatLifecycleState.IDLE,),
    )
    assert not_moved is False  # disallowed source -> no-op, no raise
    assert owner._state == ChatLifecycleState.STREAMING


@pytest.mark.asyncio
async def test_guard_runs_action_only_when_state_allowed() -> None:
    owner = _owner(ChatLifecycleState.STREAMING)
    lifecycle = _lifecycle(owner, chat_id="c")
    ran: list[str] = []

    ok = await lifecycle.guard(
        (ChatLifecycleState.STREAMING, ChatLifecycleState.WAITING_FOR_APPROVAL),
        lambda: ran.append("did"),
    )
    assert ok is True and ran == ["did"]

    await lifecycle.transition(ChatLifecycleEvent.TURN_COMPLETED)  # -> PERSISTING
    ran.clear()
    ok = await lifecycle.guard(
        (ChatLifecycleState.STREAMING, ChatLifecycleState.WAITING_FOR_APPROVAL),
        lambda: ran.append("did"),
    )
    assert ok is False and ran == []


@pytest.mark.asyncio
async def test_concurrent_stop_and_completion_resolve_to_single_terminal_state() -> None:
    owner = _owner(ChatLifecycleState.STREAMING)
    lifecycle = _lifecycle(owner, chat_id="c")
    stopped: list[str] = []

    async def stopper() -> None:
        await lifecycle.guard(
            (ChatLifecycleState.STREAMING, ChatLifecycleState.WAITING_FOR_APPROVAL),
            lambda: stopped.append("stop"),
        )

    async def completer() -> None:
        await lifecycle.transition_if(
            ChatLifecycleEvent.TURN_COMPLETED,
            allowed_sources=(
                ChatLifecycleState.STREAMING,
                ChatLifecycleState.WAITING_FOR_APPROVAL,
            ),
        )

    # Racing the stop decision against natural completion must never raise an
    # invalid-transition error and must converge to one terminal state.
    await asyncio.gather(stopper(), completer())

    assert owner._state == ChatLifecycleState.PERSISTING
    assert len(stopped) <= 1
