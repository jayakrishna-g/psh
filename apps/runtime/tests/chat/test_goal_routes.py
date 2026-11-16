"""The goal routes, against the real session methods.

The handlers are called directly, as the other chat-router tests do, but the
`manager` they get is the real `SessionManager` goal surface bound to a real
`GoalStore`. So these exercise the actual validation, the actual record and
the actual status payload -- only the chat row and the workspace check are
faked.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import HTTPException
from local_runtime.chat import http_router as routes
from local_runtime.chat.goal import (
    DEFAULT_MAX_ROUNDS,
    MAX_OBJECTIVE_CHARS,
    GoalPhase,
    GoalStore,
)
from local_runtime.chat.sessions import SessionManager
from local_runtime.customization.goal_mode import GoalModePreferences
from local_runtime.schemas.chat import GoalSetRequest, GoalUpdateRequest
from tests.chat.goal_parts import GoalSessionParts


class _ChatStore:
    def __init__(self) -> None:
        self.meta: dict[str, Any] = {}

    async def get_chat_by_id(self, chat_id: str) -> Any:
        from types import SimpleNamespace

        return SimpleNamespace(metadata=dict(self.meta))

    async def get_chat_ownership(self, chat_id: str) -> tuple[str, str]:
        return ("user1", "ws1")

    async def update_chat(
        self, chat_id: str, user_id: str, *, metadata_updates: dict[str, Any] | None = None
    ) -> None:
        self.meta.update({k: v for k, v in (metadata_updates or {}).items() if v is not None})


class _MetaStore:
    """Just enough of ChatMetaStore for `_goal_tokens` to read a real total."""

    def __init__(self) -> None:
        self.total = 0

    def load(self, *, workspace_id: str, chat_id: str) -> Any:
        from types import SimpleNamespace

        return SimpleNamespace(cumulative_usage=SimpleNamespace(total_tokens=self.total))


class _Manager(GoalSessionParts):
    """The real goal surface of SessionManager over a real store."""

    def __init__(self) -> None:
        self.store = _ChatStore()
        self.goal_store = GoalStore(self.store)
        self.chat_meta_store = _MetaStore()
        self._armed_goals: set[str] = set()
        self.background = False

    def _goal_background_running(self, chat_id: str) -> bool:
        return self.background

    def spend(self, tokens: int) -> None:
        """Move the chat's cumulative counter, as a finished turn would."""

        self.chat_meta_store.total += tokens

    set_goal = SessionManager.set_goal
    get_goal = SessionManager.get_goal
    resume_goal = SessionManager.resume_goal
    update_goal = SessionManager.update_goal
    clear_goal = SessionManager.clear_goal
    goal_status_payload = SessionManager.goal_status_payload
    _goal_tokens = SessionManager._goal_tokens


class _Repo:
    def __init__(self, workspace_id: str = "ws1", known: bool = True) -> None:
        self.workspace_id, self.known = workspace_id, known

    async def get_chat(self, chat_id: str) -> Any:
        if not self.known:
            raise KeyError(chat_id)
        return object()

    async def get_chat_workspace_id(self, chat_id: str) -> str:
        return self.workspace_id


async def _set(manager: _Manager, condition: str, **kw: Any) -> Any:
    return await routes.set_chat_goal(
        "ws1", "c1", GoalSetRequest(condition=condition, **kw), _Repo(), manager
    )


# ── the happy path, end to end through the handlers ──────────────────────────


@pytest.mark.asyncio
async def test_set_then_get_returns_the_goal() -> None:
    manager = _Manager()

    created = await _set(manager, "tests in tests/auth pass")

    assert created.goal is not None
    assert created.goal.objective == "tests in tests/auth pass"
    assert created.goal.phase == "active"
    assert created.goal.rounds == 0
    assert created.goal.max_rounds == DEFAULT_MAX_ROUNDS
    assert created.goal.rounds_left == DEFAULT_MAX_ROUNDS

    fetched = await routes.get_chat_goal("ws1", "c1", _Repo(), manager)
    assert fetched.goal is not None
    assert fetched.goal.id == created.goal.id


@pytest.mark.asyncio
async def test_setting_a_goal_arms_it() -> None:
    """Armed is the difference between a condition and a running loop."""

    manager = _Manager()

    created = await _set(manager, "x")

    assert created.goal is not None
    assert created.goal.armed is True
    assert created.goal.runnable is True


@pytest.mark.asyncio
async def test_pause_disarms_and_resume_rearms() -> None:
    manager = _Manager()
    await _set(manager, "x")

    paused = await routes.pause_chat_goal("ws1", "c1", _Repo(), manager)
    assert paused.goal is not None
    assert paused.goal.phase == "paused"
    assert paused.goal.armed is False
    assert paused.goal.runnable is False

    resumed = await routes.resume_chat_goal("ws1", "c1", _Repo(), manager)
    assert resumed.goal is not None
    assert resumed.goal.phase == "active"
    assert resumed.goal.armed is True
    assert resumed.goal.runnable is True


@pytest.mark.asyncio
async def test_clear_removes_it() -> None:
    manager = _Manager()
    await _set(manager, "x")

    cleared = await routes.clear_chat_goal("ws1", "c1", _Repo(), manager)

    assert cleared.goal is None
    assert (await routes.get_chat_goal("ws1", "c1", _Repo(), manager)).goal is None


@pytest.mark.asyncio
async def test_a_chat_with_no_goal_answers_null_rather_than_404() -> None:
    """"No goal" is an ordinary state, not an error."""

    assert (await routes.get_chat_goal("ws1", "c1", _Repo(), _Manager())).goal is None


# ── validation and guards ────────────────────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize("condition", ["", "   ", "\n\t "])
async def test_a_blank_condition_is_422(condition: str) -> None:
    """Not a stored record `from_json` would then refuse to read -- a goal that
    exists on disk, is invisible to the loop, and cannot be cleared."""

    with pytest.raises(HTTPException) as caught:
        await _set(_Manager(), condition)

    assert caught.value.status_code == 422


@pytest.mark.asyncio
async def test_an_oversized_condition_is_422() -> None:
    with pytest.raises(HTTPException) as caught:
        await _set(_Manager(), "x" * (MAX_OBJECTIVE_CHARS + 1))

    assert caught.value.status_code == 422


@pytest.mark.asyncio
async def test_a_nonsense_round_budget_is_422() -> None:
    with pytest.raises(HTTPException) as caught:
        await _set(_Manager(), "x", max_rounds=0)

    assert caught.value.status_code == 422


@pytest.mark.asyncio
async def test_an_unknown_chat_is_404() -> None:
    with pytest.raises(HTTPException) as caught:
        await routes.get_chat_goal("ws1", "c1", _Repo(known=False), _Manager())

    assert caught.value.status_code == 404


@pytest.mark.asyncio
async def test_a_chat_in_another_workspace_is_403() -> None:
    """The URL's workspace has to own the chat, or a goal could be set on
    someone else's chat by id."""

    with pytest.raises(HTTPException) as caught:
        await routes.get_chat_goal("ws1", "c1", _Repo(workspace_id="ws2"), _Manager())

    assert caught.value.status_code == 403


@pytest.mark.asyncio
async def test_every_goal_route_checks_the_workspace() -> None:
    manager = _Manager()
    repo = _Repo(workspace_id="ws2")
    calls = [
        routes.set_chat_goal("ws1", "c1", GoalSetRequest(condition="x"), repo, manager),
        routes.get_chat_goal("ws1", "c1", repo, manager),
        routes.pause_chat_goal("ws1", "c1", repo, manager),
        routes.resume_chat_goal("ws1", "c1", repo, manager),
        routes.clear_chat_goal("ws1", "c1", repo, manager),
    ]
    for call in calls:
        with pytest.raises(HTTPException) as caught:
            await call
        assert caught.value.status_code == 403


@pytest.mark.asyncio
async def test_setting_a_second_goal_replaces_the_first() -> None:
    manager = _Manager()
    first = await _set(manager, "first condition")

    second = await _set(manager, "second condition")

    assert second.goal is not None and first.goal is not None
    assert second.goal.objective == "second condition"
    assert second.goal.id != first.goal.id


# ── the token budget, through the routes ─────────────────────────────────────


@pytest.mark.asyncio
async def test_spend_is_measured_from_where_the_goal_started() -> None:
    """A chat that had already spent tokens before the goal was set does not
    start the goal half-way through its budget."""

    manager = _Manager()
    manager.spend(5_000)  # an earlier, unrelated conversation

    created = await _set(manager, "x", max_tokens=1_000)
    assert created.goal is not None
    assert created.goal.tokens_spent == 0
    assert created.goal.max_tokens == 1_000

    manager.spend(400)

    fetched = await routes.get_chat_goal("ws1", "c1", _Repo(), manager)
    assert fetched.goal is not None
    assert fetched.goal.tokens_spent == 400


@pytest.mark.asyncio
async def test_no_token_budget_by_default() -> None:
    """Omitting it means the round cap is the only bound, not a budget of 0."""

    created = await _set(_Manager(), "x")

    assert created.goal is not None
    assert created.goal.max_tokens is None


@pytest.mark.asyncio
async def test_a_nonsense_token_budget_is_422() -> None:
    for budget in (0, -1):
        with pytest.raises(HTTPException) as caught:
            await _set(_Manager(), "x", max_tokens=budget)
        assert caught.value.status_code == 422


@pytest.mark.asyncio
async def test_resume_rebaselines_the_token_counter() -> None:
    """Claude Code resets the token baseline on resume. Without this, a goal
    resumed after exhausting its budget is still over it and stops at once."""

    manager = _Manager()
    await _set(manager, "x", max_tokens=1_000)
    manager.spend(1_200)

    before = await routes.get_chat_goal("ws1", "c1", _Repo(), manager)
    assert before.goal is not None and before.goal.tokens_spent == 1_200

    resumed = await routes.resume_chat_goal("ws1", "c1", _Repo(), manager)

    assert resumed.goal is not None
    assert resumed.goal.tokens_spent == 0
    assert resumed.goal.max_tokens == 1_000


# ── picking a run back up ────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_reading_an_interrupted_goal_picks_it_back_up() -> None:
    """A Runtime restart leaves a goal active but armed by nothing.

    That is right for a headless start -- work must not resume with nobody
    watching -- but it left the user pressing a button to carry on, which is
    not what "set a goal and leave" promises. Reading the goal is the client
    opening the chat, so someone is watching by definition.
    """

    manager = _Manager()
    await manager.set_goal("c1", "the tests pass")
    # The restart: the record survives, the process's arming does not.
    manager._armed_goals.clear()

    record = await manager.get_goal("c1")

    assert record is not None and record.auto_resume
    assert "c1" in manager._armed_goals, "the run picks up when the user returns"


@pytest.mark.asyncio
async def test_a_paused_goal_does_not_restart_itself() -> None:
    """Pause is the user stopping the run, and it has to stay stopped."""

    manager = _Manager()
    await manager.set_goal("c1", "x")
    await manager.pause_goal("c1")
    manager._armed_goals.clear()

    record = await manager.get_goal("c1")

    assert record is not None and record.auto_resume is False
    assert "c1" not in manager._armed_goals


@pytest.mark.asyncio
async def test_resume_restores_the_intent_as_well_as_the_phase() -> None:
    """Pressing Resume asks for the run back, including after an interruption."""

    manager = _Manager()
    await manager.set_goal("c1", "x")
    await manager.pause_goal("c1")

    resumed = await manager.resume_goal("c1")

    assert resumed is not None and resumed.auto_resume is True


@pytest.mark.asyncio
async def test_an_active_goal_the_user_stopped_still_does_not_restart() -> None:
    """`auto_resume` carries the intent even when the phase disagrees.

    Pause normally writes PAUSED and clears the flag together, so the phase
    alone would usually be enough. It is not always: a turn already in flight
    when the user paused can write ACTIVE back afterwards, which is the race
    `StaleGoalRevision` exists for. The flag is what survives that -- the user
    said stop, so reopening the chat must not start another round, whatever
    the phase ended up saying.
    """

    manager = _Manager()
    record = await manager.set_goal("c1", "the tests pass")
    assert record is not None
    # The state the race leaves behind: runnable again, but not wanted.
    await manager.goal_store.put(
        "c1",
        record.next_revision(phase=GoalPhase.ACTIVE, auto_resume=False),
        expect_revision=record.revision,
    )
    manager._armed_goals.clear()

    restored = await manager.get_goal("c1")

    assert restored is not None
    assert restored.is_runnable, "the phase and budget do allow another round"
    assert restored.auto_resume is False
    assert "c1" not in manager._armed_goals, "but the user stopped it"


@pytest.mark.asyncio
async def test_a_finished_goal_is_not_picked_back_up() -> None:
    """`is_runnable` is false for a goal that is out of rounds, so reading it
    must not start a round that the budget has already stopped."""

    manager = _Manager()
    record = await manager.set_goal("c1", "x", max_rounds=1)
    await manager.goal_store.put(
        "c1", record.next_revision(rounds=1), expect_revision=record.revision
    )
    manager._armed_goals.clear()

    await manager.get_goal("c1")

    assert "c1" not in manager._armed_goals


async def _declines_the_turn(chat_id: str, prompt: str, event: dict) -> bool:
    """`socket_server.start_runtime_turn`'s answer when the chat cannot run one."""

    return False


@pytest.mark.asyncio
async def test_a_goal_the_runtime_could_not_resume_is_left_owed() -> None:
    """A chat that is busy or offline is not a resume, and not a loss either.

    `_start_goal_turn` reports both by returning False rather than raising --
    `start_runtime_turn` returns False when the manager is holding new turns,
    the same guard `scheduled_tasks` makes before it spends a run. So the
    round has to stay owed, so the server starts it once the chat frees up
    (`claim_pending_goal_turn`), and the attach must not report a pickup that
    did not happen.
    """

    manager = _Manager()
    record = await manager.set_goal("c1", "x")
    await manager.goal_store.put(
        "c1", record.next_revision(auto_resume=True), expect_revision=record.revision
    )
    manager._armed_goals.clear()
    # A server that is there and declines, which is what offline looks like:
    # `start_runtime_turn` returns False on `holding_new_turns`. A double with
    # no server at all returns earlier and owes nothing, because there is
    # nothing to owe it to.
    manager._start_runtime_turn = _declines_the_turn

    resumed = await manager.get_goal("c1")

    # Armed, so a message carries it on; owed, so the server owes it a turn.
    assert resumed is not None and resumed.auto_resume is True
    assert "c1" in manager._armed_goals
    assert manager.goal_turn_owed("c1") is True


# ── the budget a goal starts with ────────────────────────────────────────────


@pytest.mark.asyncio
async def test_a_new_goal_takes_its_bounds_from_the_configured_defaults() -> None:
    """Settings decides what a goal starts with.

    The only way to change the bounds used to be typing them on the command
    that created the goal, which means remembering two flags every time and
    leaves a chat with no goal no way to say what the next one should allow.
    """

    manager = _Manager()
    manager.goal_defaults = GoalModePreferences(max_rounds=40, max_tokens=2_000_000)

    record = await manager.set_goal("c1", "the tests pass")

    assert record.max_rounds == 40
    assert record.max_tokens == 2_000_000


@pytest.mark.asyncio
async def test_the_command_still_wins_over_the_configured_defaults() -> None:
    """A flag is about this one goal, so it overrides the default for it."""

    manager = _Manager()
    manager.goal_defaults = GoalModePreferences(max_rounds=40, max_tokens=2_000_000)

    record = await manager.set_goal("c1", "x", max_rounds=3, max_tokens=50_000)

    assert record.max_rounds == 3
    assert record.max_tokens == 50_000


@pytest.mark.asyncio
async def test_without_configuration_a_goal_is_bounded_by_rounds_alone() -> None:
    """The built-in default, which is what every goal had before this existed:
    a round budget and no token budget."""

    record = await _Manager().set_goal("c1", "x")

    assert record.max_rounds == DEFAULT_MAX_ROUNDS
    assert record.max_tokens is None


@pytest.mark.asyncio
async def test_a_configured_token_budget_is_still_raised_by_resume() -> None:
    """Resume's own budget is the way out of a run that needs more than the
    default allowed, and it has to beat the default rather than be reset to
    it."""

    manager = _Manager()
    manager.goal_defaults = GoalModePreferences(max_tokens=50_000)
    await manager.set_goal("c1", "x")

    resumed = await manager.resume_goal("c1", max_tokens=400_000)

    assert resumed is not None and resumed.max_tokens == 400_000


@pytest.mark.asyncio
async def test_the_baseline_itself_is_not_in_the_payload() -> None:
    """It is an implementation detail, and a client showing it beside a spend
    invites reading one as the other."""

    manager = _Manager()
    manager.spend(900)
    record = await manager.set_goal("c1", "x")

    payload = await manager.goal_status_payload(record, "c1")

    assert "tokens_at_start" not in payload
    assert payload["tokens_spent"] == 0


@pytest.mark.asyncio
async def test_an_unreadable_token_total_reports_no_spend() -> None:
    """Fail-open: a counter that cannot be read must not trip a budget and
    stop a healthy run."""

    manager = _Manager()
    record = await manager.set_goal("c1", "x", max_tokens=10)

    def _boom(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError("meta store is gone")

    manager.chat_meta_store.load = _boom

    payload = await manager.goal_status_payload(record, "c1")

    assert payload["tokens_spent"] == 0


@pytest.mark.asyncio
async def test_the_status_says_when_a_round_is_waiting_on_work() -> None:
    """A deferred round leaves the goal armed and active, so the phase alone
    cannot tell a client whether the agent is working or waiting."""

    manager = _Manager()
    created = await _set(manager, "the tests pass")
    assert created.goal is not None
    assert created.goal.waiting_on_work is False

    manager.background = True

    waiting = await routes.get_chat_goal("ws1", "c1", _Repo(), manager)
    assert waiting.goal is not None
    assert waiting.goal.phase == "active"
    assert waiting.goal.armed is True
    assert waiting.goal.waiting_on_work is True


@pytest.mark.asyncio
async def test_a_paused_goal_is_not_reported_as_waiting_on_work() -> None:
    """Pausing is the user's decision and outranks whatever is in flight;
    saying "waiting" would suggest it would resume by itself."""

    manager = _Manager()
    await _set(manager, "x")
    manager.background = True

    paused = await routes.pause_chat_goal("ws1", "c1", _Repo(), manager)

    assert paused.goal is not None
    assert paused.goal.waiting_on_work is False


# ── the timer, and raising the budget on resume ──────────────────────────────


@pytest.mark.asyncio
async def test_the_status_reports_how_long_the_run_has_been_going() -> None:
    created = await _set(_Manager(), "x")

    assert created.goal is not None
    # Just set, so the run is seconds old at most -- the assertion that matters
    # is that it is a real number and not absent.
    assert created.goal.elapsed_seconds >= 0
    assert created.goal.elapsed_seconds < 60


@pytest.mark.asyncio
async def test_resume_restarts_the_timer() -> None:
    """Claude Code resets the timer on resume along with the turn count and the
    token baseline, so the duration times this run, not the condition's age."""

    from datetime import UTC, datetime, timedelta

    manager = _Manager()
    await _set(manager, "x")
    # Backdate the run by an hour, as if it had been going a while.
    record = await manager.goal_store.get("c1")
    assert record is not None
    old = (datetime.now(UTC) - timedelta(hours=1)).isoformat(timespec="seconds")
    await manager.goal_store.put(
        "c1", record.next_revision(started_at=old), expect_revision=record.revision
    )

    before = await routes.get_chat_goal("ws1", "c1", _Repo(), manager)
    assert before.goal is not None and before.goal.elapsed_seconds >= 3500

    resumed = await routes.resume_chat_goal("ws1", "c1", _Repo(), manager)

    assert resumed.goal is not None
    assert resumed.goal.elapsed_seconds < 60, "resume must restart the timer"


@pytest.mark.asyncio
async def test_resume_can_raise_the_token_budget() -> None:
    """The affordance Codex's goal mode is missing: a goal that reached its
    budget there cannot be given more and carried on, so the objective has to
    be re-created and its rounds and verdicts are lost."""

    from local_runtime.schemas.chat import GoalResumeRequest

    manager = _Manager()
    created = await _set(manager, "the tests pass", max_tokens=1_000)
    assert created.goal is not None
    goal_id = created.goal.id
    manager.spend(1_200)  # blows the budget

    resumed = await routes.resume_chat_goal(
        "ws1", "c1", _Repo(), manager, GoalResumeRequest(max_tokens=5_000)
    )

    assert resumed.goal is not None
    assert resumed.goal.max_tokens == 5_000, "the new budget must take effect"
    assert resumed.goal.tokens_spent == 0, "and spend is rebaselined"
    assert resumed.goal.id == goal_id, "the same goal, with its history intact"
    assert resumed.goal.runnable is True


@pytest.mark.asyncio
async def test_resume_without_a_budget_keeps_the_one_it_had() -> None:
    manager = _Manager()
    await _set(manager, "x", max_tokens=2_000)

    resumed = await routes.resume_chat_goal("ws1", "c1", _Repo(), manager)

    assert resumed.goal is not None
    assert resumed.goal.max_tokens == 2_000


@pytest.mark.asyncio
async def test_a_nonsense_budget_on_resume_is_422() -> None:
    from local_runtime.schemas.chat import GoalResumeRequest

    manager = _Manager()
    await _set(manager, "x")

    with pytest.raises(HTTPException) as caught:
        await routes.resume_chat_goal(
            "ws1", "c1", _Repo(), manager, GoalResumeRequest(max_tokens=0)
        )

    assert caught.value.status_code == 422


@pytest.mark.asyncio
async def test_a_finished_goal_keeps_reporting_the_duration_it_took() -> None:
    """Through the routes, which is where a client reads it. Without the end
    stamp this number grows for as long as the chat exists."""

    from datetime import UTC, datetime, timedelta

    manager = _Manager()
    await _set(manager, "x")
    record = await manager.goal_store.get("c1")
    assert record is not None
    # A run that started two hours ago and finished an hour ago.
    await manager.goal_store.put(
        "c1",
        record.next_revision(
            phase=GoalPhase.COMPLETE,
            started_at=(datetime.now(UTC) - timedelta(hours=2)).isoformat(timespec="seconds"),
            ended_at=(datetime.now(UTC) - timedelta(hours=1)).isoformat(timespec="seconds"),
        ),
        expect_revision=record.revision,
    )

    status = await routes.get_chat_goal("ws1", "c1", _Repo(), manager)

    assert status.goal is not None
    assert status.goal.phase == "complete"
    assert 3_500 < status.goal.elapsed_seconds < 3_700, status.goal.elapsed_seconds
    # The raw stamps are not part of the contract; the duration is.
    payload = await manager.goal_status_payload(
        (await manager.goal_store.get("c1")), "c1"
    )
    assert "started_at" not in payload and "ended_at" not in payload


@pytest.mark.asyncio
async def test_a_nonsense_budget_on_resume_is_422_even_with_no_goal() -> None:
    """A malformed argument is malformed whatever state the goal is in.

    The check used to sit after the early return for "no goal here", so
    resuming a chat that had none answered 200 to a request that could never
    have been honoured.
    """

    from local_runtime.schemas.chat import GoalResumeRequest

    manager = _Manager()  # no goal was ever set
    assert await manager.get_goal("c1") is None

    with pytest.raises(HTTPException) as caught:
        await routes.resume_chat_goal(
            "ws1", "c1", _Repo(), manager, GoalResumeRequest(max_tokens=0)
        )

    assert caught.value.status_code == 422


@pytest.mark.asyncio
async def test_resuming_a_chat_with_no_goal_is_still_a_quiet_null() -> None:
    """The ordinary case must not have become an error."""

    resumed = await routes.resume_chat_goal("ws1", "c1", _Repo(), _Manager())

    assert resumed.goal is None


# ── editing ──────────────────────────────────────────────────────────────────


async def _edit(manager: _Manager, **body: Any) -> Any:
    return await routes.update_chat_goal("ws1", "c1", GoalUpdateRequest(**body), _Repo(), manager)


@pytest.mark.asyncio
async def test_an_edit_changes_only_what_it_sends() -> None:
    manager = _Manager()
    created = await _set(manager, "the tests pass", max_tokens=1_000)
    assert created.goal is not None

    edited = await _edit(manager, goal_id=created.goal.id, max_rounds=40)

    assert edited.goal is not None
    assert edited.goal.max_rounds == 40
    assert edited.goal.objective == "the tests pass"
    assert edited.goal.max_tokens == 1_000, "a field left out stays as it was"


@pytest.mark.asyncio
async def test_a_null_budget_removes_it() -> None:
    manager = _Manager()
    created = await _set(manager, "x", max_tokens=1_000)
    assert created.goal is not None

    edited = await _edit(manager, goal_id=created.goal.id, max_tokens=None)

    assert edited.goal is not None and edited.goal.max_tokens is None


@pytest.mark.asyncio
async def test_an_edit_to_a_goal_that_was_replaced_is_409() -> None:
    manager = _Manager()
    first = await _set(manager, "first")
    await _set(manager, "second")
    assert first.goal is not None

    with pytest.raises(HTTPException) as caught:
        await _edit(manager, goal_id=first.goal.id, condition="first, edited")

    assert caught.value.status_code == 409
    current = await routes.get_chat_goal("ws1", "c1", _Repo(), manager)
    assert current.goal is not None and current.goal.objective == "second"


@pytest.mark.asyncio
async def test_a_finished_goal_cannot_be_edited() -> None:
    manager = _Manager()
    created = await _set(manager, "x")
    assert created.goal is not None
    record = await manager.goal_store.get("c1")
    assert record is not None
    await manager.goal_store.put(
        "c1", record.next_revision(phase=GoalPhase.COMPLETE), expect_revision=record.revision
    )

    with pytest.raises(HTTPException) as caught:
        await _edit(manager, goal_id=created.goal.id, condition="y")

    assert caught.value.status_code == 409


@pytest.mark.asyncio
async def test_editing_without_a_goal_is_404_and_a_blank_condition_is_422() -> None:
    manager = _Manager()
    with pytest.raises(HTTPException) as missing:
        await _edit(manager, goal_id="goal_x", condition="y")
    assert missing.value.status_code == 404

    created = await _set(manager, "x")
    assert created.goal is not None
    with pytest.raises(HTTPException) as blank:
        await _edit(manager, goal_id=created.goal.id, condition="   ")
    assert blank.value.status_code == 422
