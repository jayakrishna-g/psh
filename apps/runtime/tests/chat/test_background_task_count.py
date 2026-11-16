"""Per-chat background tasks: agent snapshot/counter + emit-on-change poll."""

from __future__ import annotations

import asyncio
import threading
import weakref
from unittest.mock import MagicMock

import pytest
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.sessions import SessionManager


class _FakeProc:
    def __init__(self, running: bool) -> None:
        self.running = running


class _FakeBackend:
    def __init__(self, *running: bool) -> None:
        self._running = running

    def list_background(self) -> list[_FakeProc]:
        return [_FakeProc(r) for r in self._running]


def _agent(backend: object | None) -> ChatAgent:
    agent = ChatAgent.__new__(ChatAgent)
    agent._backend = backend
    return agent


def test_running_background_count() -> None:
    assert _agent(_FakeBackend(True, True, False)).running_background_count() == 2
    assert _agent(_FakeBackend()).running_background_count() == 0
    assert _agent(None).running_background_count() == 0
    # A backend without the method (older/other backends) is 0, not a crash.
    assert _agent(object()).running_background_count() == 0


async def test_stopping_a_subagent_uses_only_the_requested_chats_registry():
    from types import SimpleNamespace

    from subagents_pydantic_ai.message_bus import TaskManager
    from subagents_pydantic_ai.types import TaskHandle, TaskStatus

    managers = [TaskManager(), TaskManager()]
    for registry in managers:
        handle = TaskHandle(task_id='same-id', subagent_name='general-purpose', description='Review the changes')
        handle.status = TaskStatus.RUNNING
        registry.handles[handle.task_id] = handle
        registry.tasks[handle.task_id] = asyncio.create_task(asyncio.sleep(30))
    agents = {str(index): SimpleNamespace(task_managers=lambda registry=registry: (registry,), background_task_snapshots=lambda: [])
              for index, registry in enumerate(managers)}
    registry = SimpleNamespace(get=agents.get, active_chat_ids=lambda: list(agents))
    manager, emitted = _session_manager(registry)
    try:
        assert await manager.stop_task('0', 'same-id')
        assert managers[0].tasks['same-id'].cancelled()
        assert not managers[1].tasks['same-id'].done()
        assert not await manager.stop_task('0', 'unknown')
        assert not await manager.stop_task('unknown-chat', 'same-id')
        cancelled_update = next(payload for room, _, payload in emitted if room == '0')
        assert cancelled_update['subagent_tasks'][0]['status'] == 'cancelled'
        assert {room for room, _, _ in emitted} == {'0'}, "only the stopped task's chat is refreshed"
    finally:
        for registry in managers:
            for task in registry.tasks.values():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


class _SnapshotAgent:
    """Stands in for a ChatAgent, returning canned background snapshots."""

    def __init__(self, snapshots: list[dict]) -> None:
        self._snapshots = snapshots

    def background_task_snapshots(self) -> list[dict]:
        # Return fresh dict copies each poll, as the real agent does.
        return [dict(s) for s in self._snapshots]


def _snap(
    shell_id: str,
    running: bool,
    exit_code: int | None,
    output: str,
    output_revision: int | None = None,
) -> dict:
    return {
        "shell_id": shell_id,
        "command": "npm run dev",
        "running": running,
        "exit_code": exit_code,
        "output": output,
        "output_revision": len(output) if output_revision is None else output_revision,
    }


def _session_manager(registry: object) -> tuple[SessionManager, list]:
    sm = SessionManager.__new__(SessionManager)
    emitted: list = []

    async def emit(chat_id: str, event: str, data: dict) -> None:
        emitted.append((chat_id, event, data))

    sm._emit_stream_event = emit
    sm._last_bg_sigs = {}
    sm._sent_activity = {}
    sm._task_elicitations = {}
    sm._bg_started_at = {}
    sm._bg_ended_at = {}
    sm._bg_count_poll = None
    sm._task_loop = None
    sm._task_refresh_lock = asyncio.Lock()
    sm._pending_task_refreshes = set()
    sm._task_refresh_tasks = set()
    sm._hooked_child_tasks = weakref.WeakSet()
    sm.chat_agents = registry
    return sm, emitted


@pytest.mark.asyncio
async def test_poll_emits_only_on_change() -> None:
    registry = MagicMock()
    registry.active_chat_ids.return_value = ["chatA"]
    agent = _SnapshotAgent([_snap("bg_1", True, None, "boot")])
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, emitted = _session_manager(registry)

    await sm._poll_background_counts()
    assert len(emitted) == 1
    chat_id, event, data = emitted[0]
    assert (chat_id, event) == ("chatA", "background_tasks")
    assert [t["shell_id"] for t in data["tasks"]] == ["bg_1"]
    assert data["tasks"][0]["started_at"] is not None

    # Unchanged → no new emit.
    await sm._poll_background_counts()
    assert len(emitted) == 1

    # Output grows → re-emit (revision is part of the change signature).
    agent._snapshots = [_snap("bg_1", True, None, "boot\nmore")]
    await sm._poll_background_counts()
    assert len(emitted) == 2

    # Task exits → status flip re-emits.
    agent._snapshots = [_snap("bg_1", False, 0, "boot\nmore\ndone")]
    await sm._poll_background_counts()
    assert emitted[-1][2]["tasks"][0]["running"] is False


@pytest.mark.asyncio
async def test_poll_reemits_when_a_full_tail_changes_at_the_same_length() -> None:
    registry = MagicMock()
    registry.active_chat_ids.return_value = ["chatA"]
    agent = _SnapshotAgent([_snap("bg_1", True, None, "aaaa", output_revision=4)])
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, emitted = _session_manager(registry)

    await sm._poll_background_counts()
    agent._snapshots = [_snap("bg_1", True, None, "bbbb", output_revision=8)]
    await sm._poll_background_counts()

    assert len(emitted) == 2
    assert emitted[-1][2]["tasks"][0]["output"] == "bbbb"


@pytest.mark.asyncio
async def test_started_at_is_stable_across_polls() -> None:
    registry = MagicMock()
    registry.active_chat_ids.return_value = ["chatA"]
    agent = _SnapshotAgent([_snap("bg_1", True, None, "a")])
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, emitted = _session_manager(registry)

    await sm._poll_background_counts()
    first = emitted[0][2]["tasks"][0]["started_at"]

    agent._snapshots = [_snap("bg_1", True, None, "ab")]
    await sm._poll_background_counts()
    assert emitted[-1][2]["tasks"][0]["started_at"] == first


@pytest.mark.asyncio
async def test_poll_prunes_cache_for_evicted_chats() -> None:
    registry = MagicMock()
    registry.active_chat_ids.return_value = ["chatA"]
    agent = _SnapshotAgent([_snap("bg_1", True, None, "x")])
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, _emitted = _session_manager(registry)

    await sm._poll_background_counts()
    assert "chatA" in sm._last_bg_sigs
    assert "chatA:bg_1" in sm._bg_started_at

    # Chat evicted → its caches are dropped so a fresh agent re-emits clean.
    registry.active_chat_ids.return_value = []
    await sm._poll_background_counts()
    assert sm._last_bg_sigs == {}
    assert sm._bg_started_at == {}


# ── User-initiated kill (panel stop button) ─────────────────────────────


class _KillableBackend:
    def __init__(self, running_ids: set[str]) -> None:
        self._running_ids = running_ids
        self.killed: list[str] = []

    def kill_background(self, shell_id: str) -> bool:
        self.killed.append(shell_id)
        return shell_id in self._running_ids


def test_agent_kill_background_shell() -> None:
    backend = _KillableBackend({"bg_1"})
    assert _agent(backend).kill_background_shell("bg_1") is True
    assert backend.killed == ["bg_1"]
    # Unknown shell → False; nothing extra killed.
    assert _agent(backend).kill_background_shell("bg_missing") is False
    # No backend / no method / empty id → False, never raises.
    assert _agent(None).kill_background_shell("bg_1") is False
    assert _agent(object()).kill_background_shell("bg_1") is False
    assert _agent(backend).kill_background_shell("") is False


class _KillableSnapshotAgent(_SnapshotAgent):
    def __init__(self, snapshots: list[dict], kill_result: bool) -> None:
        super().__init__(snapshots)
        self.kill_result = kill_result
        self.kill_calls: list[str] = []

    def kill_background_shell(self, shell_id: str) -> bool:
        self.kill_calls.append(shell_id)
        return self.kill_result


@pytest.mark.asyncio
async def test_kill_background_task_kills_and_rebroadcasts() -> None:
    registry = MagicMock()
    agent = _KillableSnapshotAgent([_snap("bg_1", False, 137, "boot")], kill_result=True)
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, emitted = _session_manager(registry)

    killed = await sm.kill_background_task("chatA", "bg_1")
    assert killed is True
    assert agent.kill_calls == ["bg_1"]
    # Fresh snapshot broadcast so every client flips immediately.
    assert len(emitted) == 1
    chat_id, event, data = emitted[0]
    assert (chat_id, event) == ("chatA", "background_tasks")
    assert [t["shell_id"] for t in data["tasks"]] == ["bg_1"]


@pytest.mark.asyncio
async def test_kill_background_task_unknown_chat_or_shell() -> None:
    registry = MagicMock()
    agent = _KillableSnapshotAgent([], kill_result=False)
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, emitted = _session_manager(registry)

    # Unknown chat → False, no emit, no kill attempt.
    assert await sm.kill_background_task("missing", "bg_1") is False
    # Known chat, kill reports not-running → False and no redundant emit.
    assert await sm.kill_background_task("chatA", "bg_missing") is False
    assert emitted == []
    assert agent.kill_calls == ["bg_missing"]


@pytest.mark.asyncio
async def test_kill_background_task_does_not_block_the_runtime_loop() -> None:
    release = threading.Event()
    agent = _KillableSnapshotAgent([], kill_result=True)
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    completed_after_release = []

    def kill(_shell_id):
        loop.call_soon_threadsafe(entered.set)
        completed_after_release.append(release.wait(timeout=1))
        return True

    agent.kill_background_shell = kill
    sm, _ = _session_manager({"chatA": agent})
    pending = asyncio.create_task(sm.kill_background_task("chatA", "bg_1"))
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        release.set()
        assert await pending is True
        assert completed_after_release == [True]
    finally:
        release.set()
        await pending




class _StoppableBackend:
    """A backend whose one monitored shell ends when the user stops it."""

    def __init__(self) -> None:
        self.running = True

    def background_task_snapshots(self) -> list[dict]:
        snapshot = _snap("bg_1", self.running, None if self.running else 143, "building")
        return [{**snapshot, "stopped": not self.running}]

    def kill(self, _shell_id: str) -> bool:
        self.running = False
        return True


@pytest.mark.asyncio
async def test_a_task_the_user_stops_does_not_wake_the_agent() -> None:
    from types import SimpleNamespace

    from local_runtime.harness.task_listener import BackgroundTaskListener

    backend = _StoppableBackend()
    agent = SimpleNamespace(
        _backend=backend,
        background_task_snapshots=backend.background_task_snapshots,
        kill_background_shell=backend.kill,
    )
    sm, _ = _session_manager({"chatA": agent})
    wakeups = []

    async def deliver(wakeup) -> bool:
        wakeups.append(wakeup)
        return True

    sm.task_listener = BackgroundTaskListener(deliver)
    sm.task_listener.listen("chatA", backend, "bg_1")
    assert await sm.kill_background_task("chatA", "bg_1")
    await sm.task_listener.observe("chatA", backend, backend.background_task_snapshots())
    assert wakeups == [], "The user knows they stopped it; no turn starts to say so"
    assert sm.task_listener.monitor_snapshots("chatA")[0]["status"] == "unsubscribed"


@pytest.mark.asyncio
async def test_kill_and_next_poll_share_the_same_change_signature():
    registry = MagicMock()
    registry.active_chat_ids.return_value = ["chatA"]
    registry.get.return_value = _KillableSnapshotAgent(
        [_snap("bg_1", False, 137, "boot")], kill_result=True,
    )
    sm, emitted = _session_manager(registry)
    assert await sm.kill_background_task("chatA", "bg_1")
    await sm._poll_background_counts()
    assert len(emitted) == 1


@pytest.mark.asyncio
async def test_cancel_monitor_on_unbuilt_agent_returns_response():
    from local_runtime.harness.task_listener import BackgroundTaskListener

    registry = MagicMock()
    # ChatAgent does not acquire a backend until its first build.
    registry.get.return_value = ChatAgent.__new__(ChatAgent)
    sm, emitted = _session_manager(registry)
    sm.task_listener = BackgroundTaskListener(None)
    assert not await sm.cancel_task_monitor("chatA", "bg_1")
    assert emitted[-1][2] == {
        "tasks": [], "monitors": [], "subagent_tasks": [], "task_elicitations": [], "interrupted_tasks": [],
    }


def test_signature_tracks_child_activity_by_revision_not_body() -> None:
    child = {
        "task_id": "child",
        "status": "running",
        "activity": {"text": "x" * 40_000},
        "activity_revision": 1,
    }
    signature = SessionManager._background_task_signature([], [], [child])
    # The large body is never serialized for comparison...
    assert "x" * 100 not in repr(signature)
    # ...while any recorded activity change still re-broadcasts.
    assert SessionManager._background_task_signature([], [], [{**child, "activity_revision": 2}]) != signature


@pytest.mark.asyncio
async def test_poll_snapshots_each_chat_once_and_skips_idle_listeners() -> None:
    calls = []

    class _CountingAgent(_SnapshotAgent):
        def background_task_snapshots(self) -> list[dict]:
            calls.append("shells")
            return super().background_task_snapshots()

        def task_managers(self) -> tuple:
            calls.append("children")
            return ()

    registry = MagicMock()
    registry.active_chat_ids.return_value = ["chatA"]
    agent = _CountingAgent([_snap("bg_1", True, None, "boot")])
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, emitted = _session_manager(registry)
    sm.task_listener = MagicMock()
    sm.task_listener.has_listeners.return_value = False
    sm.task_listener.monitor_snapshots.return_value = []

    await sm._poll_background_counts()

    assert calls == ["shells", "children"]
    sm.task_listener.observe.assert_not_called()
    assert len(emitted) == 1


@pytest.mark.asyncio
async def test_poll_sends_child_activity_only_when_it_changes() -> None:
    from subagents_pydantic_ai.message_bus import TaskManager
    from subagents_pydantic_ai.types import TaskHandle, TaskStatus

    registry_manager = TaskManager()
    handle = TaskHandle(task_id="child", subagent_name="general-purpose", description="Review")
    handle.status = TaskStatus.COMPLETED
    handle.activity = {"child": {"taskId": "child", "text": "x" * 40_000}}
    handle.activity_revision = 1
    registry_manager.handles["child"] = handle

    class _Agent(_SnapshotAgent):
        def task_managers(self) -> tuple:
            return (registry_manager,)

    registry = MagicMock()
    registry.active_chat_ids.return_value = ["chatA"]
    agent = _Agent([_snap("bg_1", True, None, "boot")])
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, emitted = _session_manager(registry)

    await sm._poll_background_counts()
    # A dev server keeps printing: the task list changes, the child does not.
    agent._snapshots = [_snap("bg_1", True, None, "boot\nready")]
    await sm._poll_background_counts()
    handle.activity_revision = 2
    await sm._poll_background_counts()

    sent = [payload["subagent_tasks"][0] for _, event, payload in emitted if event == "background_tasks"]
    assert [("activity" in child) for child in sent] == [True, False, True]
    # A reload still hydrates the full activity.
    assert sm.background_task_state_for_chat("chatA")["subagent_tasks"][0]["activity"]


# ── Pushed task changes ──────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_a_finished_background_shell_is_broadcast_without_waiting_for_the_poll(tmp_path) -> None:
    from types import SimpleNamespace

    from local_runtime.harness.backend import SandboxedLocalBackend

    backend = SandboxedLocalBackend(root_dir=str(tmp_path))
    agent = SimpleNamespace(
        _backend=backend,
        background_task_snapshots=backend.background_task_snapshots,
        task_managers=lambda: (),
    )
    registry = SimpleNamespace(get={"chatA": agent}.get, active_chat_ids=lambda: ["chatA"])
    sm, emitted = _session_manager(registry)
    sm._bg_count_poll = None
    # A long interval: only a pushed change can explain a prompt update.
    await sm.start_background_task_poll(interval_seconds=60)
    backend.on_task_change = lambda: sm.notify_task_change("chatA")
    try:
        (tmp_path / "go").write_text("")
        handle = await backend.async_execute_background(
            "while [ -e go ]; do sleep 0.02; done; echo done"
        )
        async with asyncio.timeout(1):
            while not any(
                payload["tasks"] and payload["tasks"][0]["running"] for _, _, payload in emitted
            ):
                await asyncio.sleep(0.01)
        (tmp_path / "go").unlink()
        async with asyncio.timeout(1):
            while not any(
                payload["tasks"] and payload["tasks"][0]["exit_code"] == 0 for _, _, payload in emitted
            ):
                await asyncio.sleep(0.01)
        assert emitted[-1][2]["tasks"][0]["shell_id"] == handle.shell_id
    finally:
        await sm.stop_background_task_poll()
        backend.kill_all_background()


@pytest.mark.asyncio
async def test_a_task_change_refreshes_only_its_own_chat() -> None:
    from types import SimpleNamespace

    snapshots: dict[str, int] = {"chatA": 0, "chatB": 0}

    def agent(chat_id: str):
        def snap():
            snapshots[chat_id] += 1
            return [_snap("bg_1", True, None, f"{chat_id} {snapshots[chat_id]}")]

        return SimpleNamespace(background_task_snapshots=snap, task_managers=lambda: ())

    agents = {"chatA": agent("chatA"), "chatB": agent("chatB")}
    registry = SimpleNamespace(get=agents.get, active_chat_ids=lambda: list(agents))
    sm, emitted = _session_manager(registry)
    # A long interval: only a pushed change can explain a refresh.
    await sm.start_background_task_poll(interval_seconds=60)
    try:
        for _ in range(5):
            sm.notify_task_change("chatA")
        async with asyncio.timeout(1):
            while not emitted:
                await asyncio.sleep(0.01)
        await asyncio.sleep(0.05)
        assert snapshots == {"chatA": 1, "chatB": 0}, "a burst shares one refresh of that chat"
        assert [chat_id for chat_id, _, _ in emitted] == ["chatA"]

        # A change reported from another thread lands on the poll's loop.
        thread = threading.Thread(target=sm.notify_task_change, args=("chatB",))
        thread.start()
        thread.join()
        async with asyncio.timeout(1):
            while snapshots["chatB"] == 0:
                await asyncio.sleep(0.01)
        assert snapshots["chatA"] == 1
    finally:
        await sm.stop_background_task_poll()
    sm.notify_task_change("chatA")
    await asyncio.sleep(0.05)
    assert snapshots["chatA"] == 1, "nothing refreshes once the poll stopped"


@pytest.mark.asyncio
async def test_a_change_during_a_refresh_refreshes_that_chat_again() -> None:
    from types import SimpleNamespace

    calls = 0
    release = asyncio.Event()

    def snap():
        nonlocal calls
        calls += 1
        return [_snap("bg_1", calls == 1, None, str(calls))]

    agent = SimpleNamespace(background_task_snapshots=snap, task_managers=lambda: ())
    registry = SimpleNamespace(get={"chatA": agent}.get, active_chat_ids=lambda: ["chatA"])
    sm, emitted = _session_manager(registry)
    emit = sm._emit_stream_event

    async def slow_emit(chat_id, event, data):
        await emit(chat_id, event, data)
        await release.wait()

    sm._emit_stream_event = slow_emit
    await sm.start_background_task_poll(interval_seconds=60)
    try:
        sm.notify_task_change("chatA")
        async with asyncio.timeout(1):
            while not emitted:
                await asyncio.sleep(0.01)
        # The first refresh already took its snapshot; this change is newer.
        sm.notify_task_change("chatA")
        release.set()
        async with asyncio.timeout(1):
            while len(emitted) < 2:
                await asyncio.sleep(0.01)
        assert [payload["tasks"][0]["running"] for _, _, payload in emitted] == [True, False]
    finally:
        await sm.stop_background_task_poll()


@pytest.mark.asyncio
async def test_a_finished_subagent_reports_its_own_chat() -> None:
    from types import SimpleNamespace

    child = asyncio.get_running_loop().create_future()
    manager = SimpleNamespace(tasks={"child-1": child}, handles={})
    agent = SimpleNamespace(task_managers=lambda: (manager,), background_task_snapshots=lambda: [])
    registry = SimpleNamespace(get={"chatA": agent}.get, active_chat_ids=lambda: ["chatA"])
    sm, _emitted = _session_manager(registry)
    changes = []
    sm.notify_task_change = changes.append

    await sm._poll_background_counts()
    await sm._poll_background_counts()
    assert changes == [], "watching a running child reports nothing"
    child.set_result(None)
    await asyncio.sleep(0)
    assert changes == ["chatA"], "its end reports once, however many ticks saw it"


@pytest.mark.asyncio
async def test_a_shells_own_start_and_end_times_win_over_first_seen() -> None:
    registry = MagicMock()
    registry.active_chat_ids.return_value = ["chatA"]
    reported = {**_snap("bg_1", False, 0, "done"), "started_at": 1000.0, "ended_at": 1075.0}
    agent = _SnapshotAgent([reported, _snap("bg_2", True, None, "boot")])
    registry.get.side_effect = lambda cid: agent if cid == "chatA" else None
    sm, emitted = _session_manager(registry)

    await sm._poll_background_counts()

    tasks = {task["shell_id"]: task for task in emitted[-1][2]["tasks"]}
    assert (tasks["bg_1"]["started_at"], tasks["bg_1"]["ended_at"]) == (1000.0, 1075.0)
    # A snapshot without its own times still gets the first-seen stamp.
    assert isinstance(tasks["bg_2"]["started_at"], float) and tasks["bg_2"]["ended_at"] is None


def test_notify_without_a_running_poll_is_a_no_op() -> None:
    sm, _emitted = _session_manager(MagicMock())
    sm.notify_task_change()
    sm.notify_task_change("chatA")
