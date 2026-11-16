"""Goal-loop terminal events preserve ordinary turn admission and streaming."""

from __future__ import annotations

from collections.abc import AsyncIterator
from types import SimpleNamespace
from typing import Any

import pytest
from local_runtime.chat.goal import RETRY_LIMIT, GoalRecord, GoalStore
from local_runtime.chat.sessions import SessionManager
from tests.chat.test_goal_mode import _AdversarialSessions, _FakeChatStore


@pytest.fixture
async def goal_admission(tmp_db, tmp_session_factory, runtime_settings, tmp_path):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    workspace = await manager.workspace_store.upsert(str(tmp_path))
    await manager.store.create_chat(user_id="test-user", chat_id="c1", workspace_id=workspace.id)
    yield manager
    await manager.close_all()


class _StreamSessions(_AdversarialSessions):
    """The real ``run_prompt`` driving the real loop, recording what a client
    would actually receive.

    Each turn ends the way a real one does: a tool call, then the terminal
    event. ``turn_events`` supplies one list per turn, so a turn can be made to
    fail instead of finish.
    """

    def __init__(
        self, store: GoalStore, *, admission: SessionManager, turn_events: list[list[Any]] | None = None,
    ) -> None:
        super().__init__(store)
        self._turn_events = list(turn_events or [])
        self.holding_new_turns = False
        # `run_prompt` runs the whole turn inside the real per-chat admission,
        # and the goal rounds with it. Borrowed rather than faked, so the test
        # exercises the same nesting the app does.
        self._chat_admissions: dict[str, Any] = {}
        # Keep actor/workspace admission real while the evaluator and model
        # output stay controlled by these goal-loop tests.
        self._reserve_chat_turn = admission._reserve_chat_turn
        self._manager_prompt_scope = admission._manager_prompt_scope
        self._validate_chat_turn_admission = admission._validate_chat_turn_admission
        self.workspace_lifecycle_lock = admission.workspace_lifecycle_lock
        self.chat_titler = SimpleNamespace(prompt_committed=lambda *_a: None)
        self.prompt_suggester = SimpleNamespace(cancel=lambda *_a: None)

    async def _stream_agent_turn(self, chat_id: str, make_turn: Any) -> AsyncIterator[Any]:
        self.turns += 1
        self.chat_meta_store.total += self._tokens_per_round
        if self._turn_events:
            for event in self._turn_events.pop(0):
                yield event
            return
        yield {"type": "tool_call", "name": "execute"}
        yield {"type": "done"}

    async def _run_user_prompt_submit_hooks(self, chat_id: str, prompt: Any) -> Any:
        return prompt

    async def _get_or_build_agent(self, chat_id: str) -> Any:
        return SimpleNamespace(run_turn=lambda **_kw: None)

    _goal_turn_failed = SessionManager._goal_turn_failed
    _admit_chat_turn = SessionManager._admit_chat_turn
    _retain_chat_admission = SessionManager._retain_chat_admission
    _release_chat_admission = SessionManager._release_chat_admission
    run_prompt = SessionManager.run_prompt


async def _client_events(sessions: Any) -> list[dict[str, Any]]:
    return [e async for e in sessions.run_prompt("c1", prompt="go")]


@pytest.mark.asyncio
async def test_a_goal_run_reports_done_once_at_the_end(goal_admission) -> None:
    """`done` ends the stream as far as the client is concerned.

    It drops its live handler on `done`, so the composer stops queueing and
    sends the next message straight at a chat the runtime still holds -- which
    the transport rejects with "A stream is already active for this chat". A
    user reported exactly that: for a whole goal run, every message errored,
    with no way to ask anything or even check the status.
    """

    store = GoalStore(_FakeChatStore())
    await store.put("c1", GoalRecord.create("x", max_rounds=3), expect_revision=None)
    sessions = _StreamSessions(store, admission=goal_admission)

    events = await _client_events(sessions)

    # The caller's own turn, then one per round: the loop really did keep
    # going past the point where the old code had already said `done`.
    assert sessions.turns == 4
    kinds = [e["type"] for e in events]
    assert [k for k in kinds if k in {"done", "error"}] == ["done"], kinds
    assert kinds[-1] == "done", "and it comes last, after the final verdict"
    assert kinds.index("done") > kinds.index("goal_verdict")


@pytest.mark.asyncio
async def test_a_chat_with_no_goal_streams_exactly_as_before(goal_admission) -> None:
    """The ordinary turn is the overwhelming majority of turns. Nothing
    follows it, so nothing may be held back or reordered."""

    sessions = _StreamSessions(GoalStore(_FakeChatStore()), admission=goal_admission)
    sessions._armed_goals.clear()

    events = await _client_events(sessions)

    assert [e["type"] for e in events] == ["tool_call", "done"]
    assert sessions.turns == 1


@pytest.mark.asyncio
async def test_a_retried_failure_does_not_leave_the_run_looking_failed(goal_admission) -> None:
    """A turn that failed and was retried yields `error`, which tears the
    client's handler down exactly as `done` does. The run recovered, so what
    reaches the client is the `done` of the turn that worked."""

    store = GoalStore(_FakeChatStore())
    await store.put("c1", GoalRecord.create("x", max_rounds=2), expect_revision=None)
    sessions = _StreamSessions(
        store,
        admission=goal_admission,
        turn_events=[[{"type": "error", "error": "upstream overloaded"}]],
    )

    events = await _client_events(sessions)

    kinds = [e["type"] for e in events]
    assert [k for k in kinds if k in {"done", "error"}] == ["done"], kinds
    assert "goal_retry" in kinds, "the retry itself is still reported"
    assert sessions.turns > 1, "and the goal really did take another turn"


@pytest.mark.asyncio
async def test_a_failure_that_never_recovers_still_reports_its_error(goal_admission) -> None:
    """Holding the terminal event must not swallow a genuine failure: a run
    that died on an error has to say so, or the chat streams forever."""

    store = GoalStore(_FakeChatStore())
    await store.put("c1", GoalRecord.create("x", max_rounds=5), expect_revision=None)
    sessions = _StreamSessions(
        store,
        admission=goal_admission,
        turn_events=[[{"type": "error", "error": "upstream overloaded"}]] * (RETRY_LIMIT + 1),
    )

    events = await _client_events(sessions)

    kinds = [e["type"] for e in events]
    assert kinds[-1] == "error", kinds
    assert [k for k in kinds if k in {"done", "error"}] == ["error"], kinds
    assert events[-1]["error"] == "upstream overloaded"


@pytest.mark.asyncio
async def test_a_goal_set_while_the_turn_runs_still_closes_its_stream(goal_admission) -> None:
    """Arming is checked when the terminal event arrives, not before the turn,
    because `/goal` from another window lands in between. Either way exactly
    one terminal event reaches the client."""

    store = GoalStore(_FakeChatStore())
    await store.put("c1", GoalRecord.create("x", max_rounds=1), expect_revision=None)
    sessions = _StreamSessions(store, admission=goal_admission)
    sessions._armed_goals.clear()

    async def _arm_then_finish(chat_id: str, make_turn: Any) -> AsyncIterator[Any]:
        sessions.turns += 1
        sessions._armed_goals.add("c1")
        yield {"type": "tool_call", "name": "execute"}
        yield {"type": "done"}

    sessions._stream_agent_turn = _arm_then_finish

    kinds = [e["type"] for e in await _client_events(sessions)]

    assert [k for k in kinds if k in {"done", "error"}] == ["done"], kinds
    assert kinds[-1] == "done"


def test_the_side_call_budget_has_room_for_a_reasoning_model() -> None:
    """512 was consumed by thinking before any answer was generated, so every
    evaluation failed on a high-reasoning model. A cap is not a reservation:
    a short answer is still billed short."""

    from local_runtime.chat.side_calls import _SIDE_CALL_MAX_TOKENS

    assert _SIDE_CALL_MAX_TOKENS >= 2_048, (
        f"{_SIDE_CALL_MAX_TOKENS} leaves a reasoning model no room to answer"
    )
