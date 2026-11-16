"""Direct tests of the ChatAgent state machine — transitions and invariants.

Built via the public ``ChatAgent`` constructor so transitions are observed
through real lock-protected calls. Heavy build (`_build`) is patched to
avoid spinning up a real workspace, gateway, or pydantic-ai Agent.

Transitions are driven through the ``ChatLifecycleController`` intent methods
(the canonical write surface); the old-name states (INITIALIZED/BUILDING/READY/
RUNNING) remain valid as aliases of UNBUILT/PREPARING/IDLE/STREAMING.
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock

import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.services import ChatServices


def _build_chat_agent(tmp_path: Path, **overrides) -> ChatAgent:
    return ChatAgent(
        chat_id="chat_x",
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=MagicMock(),
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=MagicMock(),
            chat_meta_store=MagicMock(data_root=tmp_path),
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
            **overrides,
        ),
    )


async def _to_ready(agent: ChatAgent) -> None:
    """Drive UNBUILT -> PREPARING -> IDLE via intent events."""
    await agent._lifecycle_controller.prepare_requested()
    await agent._lifecycle_controller.prepare_succeeded()


def test_injected_settings_reach_agent_and_builder(tmp_path: Path) -> None:
    """Production injects settings (SessionManager); the same instance must be
    used by the agent and its runtime builder — no global re-resolution."""
    from local_runtime.settings import RuntimeSettings, get_settings

    injected = RuntimeSettings()
    agent = _build_chat_agent(tmp_path, settings=injected)
    assert agent._settings is injected
    assert agent._runtime_builder._settings is injected

    # Bare construction (tests) falls back to the cached global.
    bare = _build_chat_agent(tmp_path)
    assert bare._settings is get_settings()


@pytest.mark.asyncio
async def test_initial_state_is_initialized(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    assert agent.state == ChatAgentState.INITIALIZED


@pytest.mark.asyncio
async def test_transition_initialized_to_building(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    await agent._lifecycle_controller.prepare_requested()
    assert agent.state == ChatAgentState.BUILDING


@pytest.mark.asyncio
async def test_transition_building_to_ready(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    await _to_ready(agent)
    assert agent.state == ChatAgentState.READY


@pytest.mark.asyncio
async def test_invalid_transition_raises(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    # UNBUILT -> IDLE directly (prepare_succeeded) is not allowed; must build first.
    with pytest.raises(RuntimeError, match="Invalid ChatLifecycle event"):
        await agent._lifecycle_controller.prepare_succeeded()


@pytest.mark.asyncio
async def test_invalidate_marks_flag(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    assert agent._invalidated is False
    agent.invalidate()
    assert agent._invalidated is True


@pytest.mark.asyncio
async def test_suspend_only_from_ready_or_higher_drops_resources(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    await _to_ready(agent)
    agent._agent = MagicMock()
    agent.workspace = MagicMock()
    await agent.suspend()
    assert agent.state == ChatAgentState.SUSPENDED
    assert agent._agent is None
    assert agent.workspace is None


@pytest.mark.asyncio
async def test_suspend_noop_from_running(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    await _to_ready(agent)
    await agent._lifecycle_controller.turn_started()
    await agent.suspend()
    assert agent.state == ChatAgentState.RUNNING


@pytest.mark.asyncio
async def test_mark_stale_only_from_suspended(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    await _to_ready(agent)
    await agent.suspend()
    assert agent.state == ChatAgentState.SUSPENDED
    await agent.mark_stale()
    assert agent.state == ChatAgentState.STALE


@pytest.mark.asyncio
async def test_close_terminal_from_initialized(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    await agent.close()
    assert agent.state == ChatAgentState.CLOSED


@pytest.mark.asyncio
async def test_close_idempotent(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    await agent.close()
    await agent.close()
    assert agent.state == ChatAgentState.CLOSED


@pytest.mark.asyncio
async def test_run_turn_on_closed_raises(tmp_path: Path) -> None:
    agent = _build_chat_agent(tmp_path)
    await agent.close()

    async def _consume():
        async for _ in agent.run_turn(prompt="hi"):
            pass

    with pytest.raises(RuntimeError, match="closed"):
        await _consume()


@pytest.mark.asyncio
async def test_lazy_build_runs_on_first_run_turn(tmp_path: Path) -> None:
    """``run_turn`` triggers ``_build`` exactly once before streaming."""
    agent = _build_chat_agent(tmp_path)
    build_calls = []

    async def fake_build(self):
        build_calls.append(1)
        # Pretend the build set up just enough to satisfy the running guard.
        self._agent = object()
        self._llm_id = "llm-x"
        self._user_id = "user-1"
        self.workspace_id = "ws_1"
        self._model = object()

    async def fake_stream(self, **kwargs):
        if False:
            yield {}

    agent._build = fake_build.__get__(agent, ChatAgent)
    agent._stream_turn = fake_stream.__get__(agent, ChatAgent)
    async for _ in agent.run_turn(prompt="hi"):
        pass

    assert build_calls == [1]
    assert agent.state == ChatAgentState.READY


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["complete", "error", "cancel"])
async def test_turn_defers_repeated_refresh_and_rebuilds_on_next_prepare(tmp_path, outcome):
    import asyncio
    from unittest.mock import AsyncMock

    agent = _build_chat_agent(tmp_path)
    await _to_ready(agent)
    agent._build = AsyncMock()

    async def stream(**kwargs):
        agent.invalidate()
        agent.invalidate()
        assert not agent._invalidated
        assert agent._rebuild_pending
        # Concurrent prepare calls must not rebuild the active agent either.
        await agent._ensure_built()
        agent._build.assert_not_awaited()
        yield {"type": "status", "status": "working"}
        if outcome == "error":
            raise ValueError("synthetic failure")
        if outcome == "cancel":
            raise asyncio.CancelledError()

    agent._stream_turn = stream
    if outcome == "complete":
        events = [event async for event in agent.run_turn(prompt="hello")]
        assert len(events) == 1
    else:
        with pytest.raises(ValueError if outcome == "error" else asyncio.CancelledError):
            _ = [event async for event in agent.run_turn(prompt="hello")]
    assert agent._invalidated
    assert not agent._rebuild_pending
    if agent.state == ChatAgentState.ERROR:
        await agent._lifecycle_controller.error_recovered()
    await agent._ensure_built()
    agent._build.assert_awaited_once()
    assert not agent._invalidated


@pytest.mark.asyncio
async def test_prepare_recovers_from_interrupted_build(tmp_path: Path) -> None:
    """A build that died before its terminal event (process kill mid-build,
    cancelled task) parks the machine in PREPARING. The next _ensure_built
    must reset to UNBUILT and rebuild — not raise 'Invalid ChatLifecycle
    event 'prepare_requested' from 'preparing''."""
    agent = _build_chat_agent(tmp_path)
    await agent._lifecycle_controller.prepare_requested()
    assert agent.state == ChatAgentState.BUILDING

    build_calls = []

    async def fake_build(self):
        build_calls.append(1)
        self._agent = object()
        self._llm_id = "llm-x"
        self._user_id = "user-1"
        self.workspace_id = "ws_1"
        self._model = object()

    agent._build = fake_build.__get__(agent, ChatAgent)

    # Simulates the user's next turn after the interrupted build.
    await agent._ensure_built()

    assert build_calls == [1]
    assert agent.state == ChatAgentState.READY


@pytest.mark.asyncio
async def test_prepare_recovery_emits_failed_then_succeeded(tmp_path: Path) -> None:
    """The recovery resets through PREPARE_FAILED, releasing a half-built
    runtime's leftovers first, and the machine still lands in READY after the
    rebuild succeeds."""
    from unittest.mock import AsyncMock

    agent = _build_chat_agent(tmp_path)
    await agent._lifecycle_controller.prepare_requested()
    assert agent.state == ChatAgentState.BUILDING
    agent._built_inputs = object()

    controller = agent._lifecycle_controller
    controller.prepare_failed_if_preparing = AsyncMock(wraps=controller.prepare_failed_if_preparing)
    released_before_reset = []
    real_release = agent._release_agent_state

    def spy_release():
        released_before_reset.append(controller.prepare_failed_if_preparing.await_count == 0)
        real_release()

    agent._release_agent_state = spy_release

    async def fake_build(self):
        assert self._built_inputs is None, "rebuild must not start from stale state"
        self._agent = object()
        self._llm_id = "llm-x"
        self._user_id = "user-1"
        self.workspace_id = "ws_1"
        self._model = object()

    agent._build = fake_build.__get__(agent, ChatAgent)
    await agent._ensure_built()

    controller.prepare_failed_if_preparing.assert_awaited_once()
    assert released_before_reset == [True]
    assert agent.state == ChatAgentState.READY


@pytest.mark.asyncio
async def test_prepare_recovery_keeps_a_live_runtime_for_the_rebuild(
    tmp_path: Path,
) -> None:
    """_build assigns the runtime in one synchronous step, so a chat parked in
    PREPARING with an agent attached holds a complete runtime: the one an
    interrupted rebuild was replacing, or one whose prepare_succeeded was
    interrupted. Its subagent registries must stay visible to the rebuild,
    which shares them with the fresh tools; dropping them would orphan running
    children that nothing could list, stop, or reap on close."""
    agent = _build_chat_agent(tmp_path)
    await agent._lifecycle_controller.prepare_requested()
    old_agent = object()
    manager = MagicMock()
    agent._agent = old_agent
    agent._capabilities = [MagicMock(task_manager=manager)]

    seen = {}

    async def fake_build(self):
        seen["agent"] = self._agent
        seen["managers"] = self.task_managers()
        self._agent = object()
        self._llm_id = "llm-x"
        self._user_id = "user-1"
        self.workspace_id = "ws_1"
        self._model = object()

    agent._build = fake_build.__get__(agent, ChatAgent)
    await agent._ensure_built()

    assert seen["agent"] is old_agent
    assert manager in seen["managers"]
    assert agent.state == ChatAgentState.READY


@pytest.mark.asyncio
async def test_cancelled_build_returns_to_unbuilt(tmp_path: Path) -> None:
    """Root cause of the PREPARING brick: the turn's producer task is
    cancelled while _build is in flight (client disconnect, chat switch, app
    killed). CancelledError is a BaseException, so the build's failure path
    must still release state and emit prepare_failed — the chat lands in
    UNBUILT, not PREPARING, and the next _ensure_built succeeds."""
    import asyncio

    agent = _build_chat_agent(tmp_path)
    build_started = asyncio.Event()

    async def hanging_build(self):
        # Like the real _build, assign nothing until the runtime is fully
        # built (_apply_built_runtime runs last), so a cancel here leaves
        # self._agent as it was: None on a first build.
        build_started.set()
        await asyncio.Event().wait()

    agent._build = hanging_build.__get__(agent, ChatAgent)
    task = asyncio.create_task(agent._ensure_built())
    await build_started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert agent.state == ChatAgentState.INITIALIZED
    assert agent._agent is None
    assert not agent._build_lock.locked()

    async def fake_build(self):
        self._agent = object()
        self._llm_id = "llm-x"
        self._user_id = "user-1"
        self.workspace_id = "ws_1"
        self._model = object()

    agent._build = fake_build.__get__(agent, ChatAgent)
    await agent._ensure_built()
    assert agent.state == ChatAgentState.READY


@pytest.mark.asyncio
async def test_live_build_is_not_reset(tmp_path: Path) -> None:
    """While a real build is running (build lock held by another task), a
    concurrent _ensure_built must wait for the lock — not reset the live
    build. After the in-flight build completes, the waiter sees READY."""
    import asyncio

    agent = _build_chat_agent(tmp_path)
    await agent._lifecycle_controller.prepare_requested()
    assert agent.state == ChatAgentState.BUILDING

    async def unexpected_build(self):
        raise AssertionError("the waiter must not reset or rerun a live build")

    agent._build = unexpected_build.__get__(agent, ChatAgent)
    held = asyncio.Event()
    finish = asyncio.Event()

    async def holder():
        async with agent._build_lock:
            held.set()
            # The in-flight build finishes its own transition only once the
            # concurrent waiter is blocked on the lock.
            await finish.wait()
            await agent._lifecycle_controller.prepare_succeeded()

    holder_task = asyncio.create_task(holder())
    await held.wait()
    waiter = asyncio.create_task(agent._ensure_built())
    for _ in range(5):
        await asyncio.sleep(0)
    # Still PREPARING and the waiter is parked on the build lock: the backstop
    # did not run against the live build.
    assert agent.state == ChatAgentState.BUILDING
    assert not waiter.done()

    finish.set()
    await asyncio.wait_for(waiter, timeout=5)
    await holder_task

    assert agent.state == ChatAgentState.READY


@pytest.mark.asyncio
async def test_double_cancelled_build_does_not_break_the_waiting_turn(
    tmp_path: Path,
) -> None:
    """A build cancelled twice — once mid-build, again while its shielded
    prepare_failed waits on a contended lifecycle lock — releases the build
    lock with that transition still queued. The next turn, already waiting on
    the build lock, then finds the chat in PREPARING and resets it too. The
    queued transition lands first, so the waiter's reset must be a no-op, not
    "Invalid ChatLifecycle event 'prepare_failed' from 'unbuilt'"; the waiting
    turn rebuilds and reaches IDLE."""
    import asyncio

    agent = _build_chat_agent(tmp_path)
    build_started = asyncio.Event()

    async def hanging_build(self):
        build_started.set()
        await asyncio.Event().wait()

    agent._build = hanging_build.__get__(agent, ChatAgent)
    first = asyncio.create_task(agent._ensure_built())
    await build_started.wait()

    async def fake_build(self):
        self._agent = object()
        self._llm_id = "llm-x"
        self._user_id = "user-1"
        self.workspace_id = "ws_1"
        self._model = object()

    agent._build = fake_build.__get__(agent, ChatAgent)
    waiting = asyncio.create_task(agent._ensure_built())
    for _ in range(5):
        await asyncio.sleep(0)
    assert agent._build_lock.locked() and not waiting.done()

    lifecycle_lock = agent._lifecycle._lock
    await lifecycle_lock.acquire()
    try:
        first.cancel()
        for _ in range(50):
            if lifecycle_lock._waiters:
                break
            await asyncio.sleep(0)
        assert lifecycle_lock._waiters, "prepare_failed never queued on the lock"
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        # The waiting turn takes the build lock and queues its own reset
        # behind the first build's detached transition.
        for _ in range(50):
            if len(lifecycle_lock._waiters) >= 2:
                break
            await asyncio.sleep(0)
        assert agent.state == ChatAgentState.BUILDING
    finally:
        lifecycle_lock.release()

    await asyncio.wait_for(waiting, timeout=5)
    assert agent.state == ChatAgentState.READY
