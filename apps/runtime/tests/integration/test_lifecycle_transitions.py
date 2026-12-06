"""Integration: every ChatLifecycle edge fires as the REAL ChatAgent drives turns.

The pure ChatLifecycle transition table is unit-tested in
``tests/chatlifecycle/test_chatlifecycle_machine.py`` (every edge from every
source). This file proves the complementary, integration-level fact: that those
edges actually fire end to end as the production turn pipeline runs — scripted
LLM -> real ``run_turn`` -> ``StreamEventTranslator`` -> persistence -> lifecycle
— observed on the chatlifecycle event bus via ``subscribe_sync``.

Each scenario asserts the precise ``(event, from_state, to_state)`` edges it
drives; ``test_scenarios_exercise_every_lifecycle_event`` guards that the
scenarios collectively touch all 16 ``ChatLifecycleEvent`` edges.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterable
from pathlib import Path
from typing import Any

import local_runtime.chat.turn.runner as turn_runner_module
import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.sessions import SessionManager
from local_runtime.chatlifecycle.events import ChatLifecycleEvent as Ev
from local_runtime.chatlifecycle.schema import CHATLIFECYCLE_DOMAIN
from local_runtime.chatlifecycle.states import ChatLifecycleState as St
from local_runtime.chatlifecycle.transition_specs import all_transition_specs
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.harness.tools.approval import resolve_approval
from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage

from tests.integration.conftest import SeededStore, build_seeded_manager
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step
from tests.integration.test_turn_e2e import _build_turn_agent

pytestmark = [pytest.mark.state_machine, pytest.mark.lifecycle]

Edge = tuple[Ev, St, St]

# ── Asserted edges per scenario (also aggregated for the completeness guard) ──
_TEXT_TURN_EDGES: list[Edge] = [
    (Ev.PREPARE_REQUESTED, St.UNBUILT, St.PREPARING),
    (Ev.PREPARE_SUCCEEDED, St.PREPARING, St.IDLE),
    (Ev.TURN_STARTED, St.IDLE, St.STREAMING),
    (Ev.TURN_COMPLETED, St.STREAMING, St.PERSISTING),
    (Ev.PERSIST_SUCCEEDED, St.PERSISTING, St.IDLE),
]
_APPROVAL_EDGES: list[Edge] = [
    (Ev.APPROVAL_REQUESTED, St.STREAMING, St.WAITING_FOR_APPROVAL),
    (Ev.APPROVAL_RESOLVED, St.WAITING_FOR_APPROVAL, St.STREAMING),
]
_STOP_EDGES: list[Edge] = [
    (Ev.STOP_REQUESTED, St.STREAMING, St.STOPPED),
    (Ev.STOP_READY_TO_PERSIST, St.STOPPED, St.PERSISTING),
]
_SUSPEND_REBUILD_EDGES: list[Edge] = [
    (Ev.SUSPEND_REQUESTED, St.IDLE, St.SUSPENDED),
    (Ev.PREPARE_REQUESTED, St.SUSPENDED, St.PREPARING),
]
_STALE_EDGES: list[Edge] = [(Ev.STALE_TIMEOUT_ELAPSED, St.SUSPENDED, St.STALE)]
_CLOSE_EDGES: list[Edge] = [(Ev.CLOSE_REQUESTED, St.UNBUILT, St.CLOSED)]
_BUILD_FAIL_EDGES: list[Edge] = [
    (Ev.PREPARE_REQUESTED, St.UNBUILT, St.PREPARING),
    (Ev.PREPARE_FAILED, St.PREPARING, St.UNBUILT),
]
_TURN_FAIL_EDGES: list[Edge] = [
    (Ev.TURN_FAILED, St.STREAMING, St.PERSISTING),
    (Ev.PERSIST_FAILED, St.PERSISTING, St.ERROR),
]
_RECOVER_EDGES: list[Edge] = [(Ev.ERROR_RECOVERED, St.ERROR, St.IDLE)]
_SUSPEND_FROM_ERROR_EDGES: list[Edge] = [
    (Ev.SUSPEND_REQUESTED, St.ERROR, St.SUSPENDED)
]

_ALL_ASSERTED_EDGES: list[Edge] = [
    *_TEXT_TURN_EDGES,
    *_APPROVAL_EDGES,
    *_STOP_EDGES,
    *_SUSPEND_REBUILD_EDGES,
    *_STALE_EDGES,
    *_CLOSE_EDGES,
    *_BUILD_FAIL_EDGES,
    *_TURN_FAIL_EDGES,
    *_RECOVER_EDGES,
    *_SUSPEND_FROM_ERROR_EDGES,
]


# ── A raising translator: yields one delta then raises, to drive a turn into
#    TURN_FAILED -> PERSIST_FAILED -> ERROR through the real run_turn except path.
class _FakePersisted:
    service_name = "edit"
    model_name = "mock-llm"
    finish_reason = "error"
    usage = None
    message_metadata: dict = {}


class _RaisingTranslator:
    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.persisted = _FakePersisted()

    async def stream(self, events: Any) -> AsyncIterator[dict]:
        yield {"type": "text_delta", "text": "partial"}
        raise ValueError("kaboom")

    def build_committed_parts(self) -> tuple[str, list[dict]]:
        return "partial", [{"type": "text", "text": "partial"}]


# ── Harness ──────────────────────────────────────────────────────────────────
def _harness(
    seeded: SeededStore, ws: Path, llm: ScriptedLLM, *, mode: str = "dangerous-edit"
) -> tuple[RuntimeEventApp, ChatAgent, SessionManager]:
    """A real agent (publishing lifecycle facts onto our own app's bus) wired
    into a SessionManager so turns run through the real ``run_prompt`` path."""
    app = RuntimeEventApp()
    agent = _build_turn_agent(seeded, ws, llm, mode=mode, runtime_events=app)
    manager = build_seeded_manager(seeded, ws.parent)

    async def _factory(chat_id: str) -> ChatAgent:
        return agent

    manager._get_or_build_agent = _factory
    return app, agent, manager


def _record(app: RuntimeEventApp, chat_id: str) -> tuple[list[Edge], Any]:
    edges: list[Edge] = []
    sub = app.bus.subscribe_sync(
        lambda e: edges.append((e.event, e.from_state, e.to_state)),
        domain=CHATLIFECYCLE_DOMAIN,
        scope=chat_id,
    )
    return edges, sub


def _resolve(event: dict, *, approve: bool = True) -> None:
    decisions = {
        call["tool_call_id"]: ApprovalDecision(approved=approve)
        for call in event["tool_calls"]
    }
    resolve_approval(
        event["request_id"],
        ApprovalResponseMessage(request_id=event["request_id"], decisions=decisions),
    )


async def _drive(manager: SessionManager, chat_id: str, prompt: str) -> list[dict]:
    return [ev async for ev in manager.run_prompt(chat_id, prompt=prompt)]


def _assert_contains(edges: list[Edge], expected: Iterable[Edge]) -> None:
    for edge in expected:
        assert edge in edges, f"missing edge {edge}; recorded {edges}"


# ── Scenarios ────────────────────────────────────────────────────────────────
async def test_build_and_text_turn_edges(seeded: SeededStore, tmp_path: Path) -> None:
    """UNBUILT -> PREPARING -> IDLE -> STREAMING -> PERSISTING -> IDLE."""
    ws = tmp_path / "ws"
    ws.mkdir()
    app, agent, manager = _harness(seeded, ws, ScriptedLLM([text_step("hi", chunks=2)]))
    edges, sub = _record(app, seeded.chat_id)

    await _drive(manager, seeded.chat_id, "hello")
    app.bus.dispose(sub)

    assert edges == _TEXT_TURN_EDGES  # exact full lifecycle of a fresh first turn
    assert agent.state == ChatAgentState.IDLE


async def test_approval_roundtrip_edges(seeded: SeededStore, tmp_path: Path) -> None:
    """STREAMING -> WAITING_FOR_APPROVAL -> STREAMING when a tool is approved."""
    ws = tmp_path / "ws"
    ws.mkdir()
    llm = ScriptedLLM(
        [tool_step("write", {"path": "a.txt", "content": "x"}), text_step("done")]
    )
    app, agent, manager = _harness(seeded, ws, llm, mode="edit")
    edges, sub = _record(app, seeded.chat_id)

    async for ev in manager.run_prompt(seeded.chat_id, prompt="write a.txt"):
        if ev.get("type") == "approval_request":
            _resolve(ev, approve=True)
    app.bus.dispose(sub)

    _assert_contains(edges, _APPROVAL_EDGES)
    req = edges.index(_APPROVAL_EDGES[0])
    res = edges.index(_APPROVAL_EDGES[1])
    assert req < res, "APPROVAL_REQUESTED must precede APPROVAL_RESOLVED"
    assert agent.state == ChatAgentState.IDLE


async def test_stop_midturn_edges(seeded: SeededStore, tmp_path: Path) -> None:
    """STREAMING -> STOPPED -> PERSISTING -> IDLE on a user stop."""
    ws = tmp_path / "ws"
    ws.mkdir()
    llm = ScriptedLLM([text_step("streaming a long answer", chunks=5, block=True)])
    app, agent, manager = _harness(seeded, ws, llm)
    edges, sub = _record(app, seeded.chat_id)

    events: list[dict] = []

    async def _consume() -> None:
        async for ev in manager.run_prompt(seeded.chat_id, prompt="go"):
            events.append(ev)

    task = asyncio.create_task(_consume())
    for _ in range(400):
        if any(e.get("type") == "text_delta" for e in events):
            break
        await asyncio.sleep(0.01)
    await agent.request_stop()
    await asyncio.wait_for(task, timeout=15.0)
    app.bus.dispose(sub)

    _assert_contains(edges, _STOP_EDGES)
    assert (Ev.PERSIST_SUCCEEDED, St.PERSISTING, St.IDLE) in edges
    assert agent.state == ChatAgentState.IDLE


async def test_suspend_then_rebuild_edges(seeded: SeededStore, tmp_path: Path) -> None:
    """IDLE -> SUSPENDED, then a later turn rebuilds SUSPENDED -> PREPARING -> IDLE."""
    ws = tmp_path / "ws"
    ws.mkdir()
    app, agent, manager = _harness(
        seeded, ws, ScriptedLLM([text_step("one"), text_step("two")])
    )
    edges, sub = _record(app, seeded.chat_id)

    await _drive(manager, seeded.chat_id, "first")  # build + turn -> IDLE
    await agent.suspend()  # IDLE -> SUSPENDED
    assert agent.state == ChatAgentState.SUSPENDED
    await _drive(manager, seeded.chat_id, "second")  # rebuild from SUSPENDED + turn
    app.bus.dispose(sub)

    _assert_contains(edges, _SUSPEND_REBUILD_EDGES)
    assert agent.state == ChatAgentState.IDLE


async def test_mark_stale_edge(seeded: SeededStore, tmp_path: Path) -> None:
    """SUSPENDED -> STALE when the registry's stale TTL elapses."""
    ws = tmp_path / "ws"
    ws.mkdir()
    app, agent, manager = _harness(seeded, ws, ScriptedLLM([text_step("hi")]))
    edges, sub = _record(app, seeded.chat_id)

    await _drive(manager, seeded.chat_id, "hello")
    await agent.suspend()
    await agent.mark_stale()
    app.bus.dispose(sub)

    _assert_contains(edges, _STALE_EDGES)
    assert agent.state == ChatAgentState.STALE


async def test_close_edge(seeded: SeededStore, tmp_path: Path) -> None:
    """Any non-terminal state -> CLOSED on close()."""
    ws = tmp_path / "ws"
    ws.mkdir()
    app, agent, _ = _harness(seeded, ws, ScriptedLLM([text_step("hi")]))
    edges, sub = _record(app, seeded.chat_id)

    await agent.close()  # from UNBUILT (never built)
    app.bus.dispose(sub)

    _assert_contains(edges, _CLOSE_EDGES)
    assert agent.state == ChatAgentState.CLOSED


async def test_build_failure_edge(seeded: SeededStore, tmp_path: Path) -> None:
    """PREPARING -> UNBUILT when the build raises."""
    ws = tmp_path / "ws"
    ws.mkdir()
    app, agent, manager = _harness(seeded, ws, ScriptedLLM([text_step("hi")]))

    async def _boom(self: ChatAgent) -> None:
        raise RuntimeError("build exploded")

    agent._build = _boom.__get__(agent, ChatAgent)
    edges, sub = _record(app, seeded.chat_id)

    with pytest.raises(RuntimeError, match="build exploded"):
        await _drive(manager, seeded.chat_id, "hello")
    app.bus.dispose(sub)

    assert edges == _BUILD_FAIL_EDGES
    assert agent.state == ChatAgentState.UNBUILT


async def test_turn_failure_then_recovery_edges(
    seeded: SeededStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """STREAMING -> PERSISTING (TURN_FAILED) -> ERROR (PERSIST_FAILED), then the
    next turn recovers ERROR -> IDLE before starting again."""
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _RaisingTranslator)
    ws = tmp_path / "ws"
    ws.mkdir()
    app, agent, manager = _harness(seeded, ws, ScriptedLLM([text_step("hi")]))
    edges, sub = _record(app, seeded.chat_id)

    with pytest.raises(ValueError):
        await _drive(manager, seeded.chat_id, "first")
    assert agent.state == ChatAgentState.ERROR
    _assert_contains(edges, _TURN_FAIL_EDGES)

    # The next turn must recover (not be bricked in ERROR) before streaming again.
    with pytest.raises(ValueError):
        await _drive(manager, seeded.chat_id, "second")
    app.bus.dispose(sub)

    _assert_contains(edges, _RECOVER_EDGES)
    assert edges.index((Ev.ERROR_RECOVERED, St.ERROR, St.IDLE)) < len(edges) - 1


async def test_suspend_from_error_edge(
    seeded: SeededStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ERROR -> SUSPENDED: a chat that errored can still be suspended/evicted."""
    monkeypatch.setattr(turn_runner_module, "StreamEventTranslator", _RaisingTranslator)
    ws = tmp_path / "ws"
    ws.mkdir()
    app, agent, manager = _harness(seeded, ws, ScriptedLLM([text_step("hi")]))
    edges, sub = _record(app, seeded.chat_id)

    with pytest.raises(ValueError):
        await _drive(manager, seeded.chat_id, "first")
    assert agent.state == ChatAgentState.ERROR
    await agent.suspend()  # ERROR -> SUSPENDED
    app.bus.dispose(sub)

    _assert_contains(edges, _SUSPEND_FROM_ERROR_EDGES)
    assert agent.state == ChatAgentState.SUSPENDED


def test_scenarios_exercise_every_lifecycle_event() -> None:
    """Completeness guard: the scenarios above touch every ChatLifecycle edge."""
    all_events = {spec.event for spec in all_transition_specs()}
    covered = {edge[0] for edge in _ALL_ASSERTED_EDGES}
    missing = all_events - covered
    assert not missing, f"lifecycle events with no integration scenario: {missing}"
