"""Turn admission: every way a user starts work goes through one gate.

The gate (``SessionManager._reserve_chat_turn``) checks the chat's owner, the
chat's and project's archive state, and records turns in progress so archival
can see them. These cases are the ones a user meets in ordinary chats: every
way a turn can end, archiving racing a send, shared folders, accounts, deleted
chats, restore round trips and the queued-prompt path.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from pathlib import Path

import pytest
from local_runtime.chat.agent import ChatAgentState
from local_runtime.chat.sessions import SessionManager
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.manager.archives import write_state
from local_runtime.persistence.sql.models import ChatModel
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from cairnly_sdk.client.ws_protocol import PromptMessage

from tests.integration.admission_harness import (
    assert_completed,
    latest_prompt,
    run_turn,
    seed_chats,
    use_model,
)
from tests.integration.conftest import SeededStore

pytestmark = pytest.mark.concurrency


class ScriptedModel:
    """Prompts starting with ``hold`` wait for ``release``; ``fail`` raises."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.entered = asyncio.Event()
        self.release = asyncio.Event()

    async def stream(self, messages, info):
        prompt = latest_prompt(messages)
        self.calls.append(prompt)
        if prompt.startswith("fail"):
            raise RuntimeError("model exploded")
        if prompt.startswith("hold"):
            self.entered.set()
            yield "working "
            await self.release.wait()
        yield f"answer-{prompt}"


async def eventually(predicate: Callable[[], bool], timeout: float = 5) -> None:
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.01)


async def user_turn(manager: SessionManager, chat_id: str, prompt: str) -> list[dict]:
    """A user turn, bounded so a gate that serializes or deadlocks fails fast."""
    return await asyncio.wait_for(run_turn(manager, chat_id, prompt), 10)


def admitted(manager: SessionManager) -> dict[str, int]:
    return dict(manager._workspace_turn_reservations)


def idle(manager: SessionManager, chat_id: str) -> bool:
    return manager.lifecycle_snapshot(chat_id).state in {ChatAgentState.IDLE, ChatAgentState.UNBUILT}


async def archive_project(manager: SessionManager, workspace_id: str, user_id: str = "user1") -> dict:
    """The Space Assistant-style archive: refuses while any work is admitted."""
    return await asyncio.wait_for(
        manager.manager_thread.sync_workspace_archive(user_id, workspace_id, archived=True), 10,
    )


@pytest.fixture
def model(admission_manager: SessionManager, monkeypatch: pytest.MonkeyPatch) -> ScriptedModel:
    scripted = ScriptedModel()
    use_model(admission_manager, monkeypatch, scripted.stream)
    return scripted


@pytest.mark.parametrize("ending", [
    "completes", "model_error", "user_stop", "stream_abandoned", "agent_build_fails", "compaction",
])
async def test_every_way_a_turn_ends_releases_admission_so_the_project_can_be_archived(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch, model: ScriptedModel, ending: str,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a"], ["project"])

    if ending == "completes":
        assert_completed(await user_turn(manager, "chat-a", "hello"))
    elif ending == "model_error":
        # A model failure ends the turn with an error event the UI shows.
        events = await user_turn(manager, "chat-a", "fail")
        assert any(event.get("type") == "error" for event in events), events
    elif ending == "user_stop":
        turn = asyncio.create_task(user_turn(manager, "chat-a", "hold"))
        await asyncio.wait_for(model.entered.wait(), 5)
        assert admitted(manager) == {"chat-a": 1}
        assert await asyncio.wait_for(manager.request_stop("chat-a"), 5) is True
        assert_completed(await asyncio.wait_for(turn, 5))
    elif ending == "stream_abandoned":
        # A window closing mid-turn drops its stream consumer.
        stream = manager.run_prompt("chat-a", prompt="hold")
        await asyncio.wait_for(stream.__anext__(), 5)
        await asyncio.wait_for(model.entered.wait(), 5)
        await asyncio.wait_for(stream.aclose(), 5)
        model.release.set()
        await eventually(lambda: idle(manager, "chat-a"))
    elif ending == "agent_build_fails":
        async def broken(_chat_id: str):
            raise RuntimeError("agent build failed")
        monkeypatch.setattr(manager, "_get_or_build_agent", broken)
        with pytest.raises(RuntimeError, match="agent build failed"):
            await user_turn(manager, "chat-a", "hello")
    elif ending == "compaction":
        try:
            await asyncio.wait_for(manager.compact_chat("chat-a"), 10)
        except Exception:  # noqa: BLE001 -- an empty chat may have nothing to compact
            pass

    assert admitted(manager) == {}
    assert "chat-a" not in manager.workspace_pending_chat_ids()
    assert (await archive_project(manager, "project"))["archived"] is True


async def test_a_send_arriving_during_an_archive_waits_then_is_refused_without_model_work(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a"], ["project"])
    row = await manager.workspace_store.get("project")
    async with manager.workspace_lifecycle_lock("project"):
        turn = asyncio.create_task(user_turn(manager, "chat-a", "late send"))
        await asyncio.sleep(0.2)
        assert not turn.done(), "Admission waits for the archive in progress"
        await write_state(manager.manager_thread, "user1", row, True)
    with pytest.raises(PermissionError, match="Workspace is archived"):
        await asyncio.wait_for(turn, 5)
    assert model.calls == []
    assert admitted(manager) == {}


async def test_an_admitted_turn_holds_off_archiving_until_it_ends(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a"], ["project"])
    turn = asyncio.create_task(user_turn(manager, "chat-a", "hold"))
    await asyncio.wait_for(model.entered.wait(), 5)
    with pytest.raises(ValueError, match="Stop running workers"):
        await archive_project(manager, "project")
    model.release.set()
    assert_completed(await asyncio.wait_for(turn, 5))
    assert (await archive_project(manager, "project"))["archived"] is True


async def test_a_running_turn_does_not_hold_the_project_lock(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a", "chat-b"], ["project", "project"])
    turn = asyncio.create_task(user_turn(manager, "chat-a", "hold"))
    try:
        await asyncio.wait_for(model.entered.wait(), 5)
        async with asyncio.timeout(1):
            async with manager.workspace_lifecycle_lock("project"):
                pass
        assert_completed(await asyncio.wait_for(user_turn(manager, "chat-b", "beside it"), 5))
    finally:
        model.release.set()
    assert_completed(await asyncio.wait_for(turn, 5))


async def test_one_projects_archive_never_delays_sends_in_another_project(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a", "chat-b"], ["project-a", "project-b"])
    async with manager.workspace_lifecycle_lock("project-a"):
        assert_completed(await asyncio.wait_for(user_turn(manager, "chat-b", "unrelated"), 5))


async def test_rapid_repeat_sends_to_one_chat_all_finish_and_balance_admission(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    """A double click, or the same chat open in two windows."""
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a"], ["project"])
    first = asyncio.create_task(user_turn(manager, "chat-a", "hold-first"))
    await asyncio.wait_for(model.entered.wait(), 5)
    repeats = [asyncio.create_task(user_turn(manager, "chat-a", f"repeat-{index}")) for index in range(4)]
    await eventually(lambda: admitted(manager).get("chat-a", 0) >= 2)
    model.release.set()
    for events in await asyncio.wait_for(asyncio.gather(first, *repeats), 10):
        assert_completed(events)
    assert admitted(manager) == {}


@pytest.mark.parametrize("previous", ["completed", "stopped", "save_failed"])
async def test_a_send_while_the_previous_turn_is_still_saving_waits_and_then_runs(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch, model: ScriptedModel, previous: str,
) -> None:
    """Stop-then-send, or a fast second send, lands while the turn commits."""
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a"], ["project"])
    assert_completed(await user_turn(manager, "chat-a", "warm"))
    controller = manager.chat_agents.get("chat-a")._lifecycle_controller
    original = controller.persist_succeeded
    saving, finish = asyncio.Event(), asyncio.Event()

    async def slow_save(*args, **kwargs):
        saving.set()
        await finish.wait()
        if previous == "save_failed":
            return await controller.persist_failed()
        return await original(*args, **kwargs)

    monkeypatch.setattr(controller, "persist_succeeded", slow_save)
    first = asyncio.create_task(user_turn(manager, "chat-a", "hold" if previous == "stopped" else "first"))
    if previous == "stopped":
        await asyncio.wait_for(model.entered.wait(), 5)
        assert await asyncio.wait_for(manager.request_stop("chat-a"), 5) is True
    await asyncio.wait_for(saving.wait(), 5)
    monkeypatch.setattr(controller, "persist_succeeded", original)
    second = asyncio.create_task(user_turn(manager, "chat-a", "next"))
    await asyncio.sleep(0.2)
    assert not second.done(), "The next turn waits for the save"
    finish.set()
    await asyncio.gather(first, return_exceptions=True)
    assert_completed(await asyncio.wait_for(second, 10))
    assert model.calls[-1] == "next"
    assert admitted(manager) == {}


async def test_many_chats_in_one_project_start_together_without_deadlock(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    chats = [f"chat-{index}" for index in range(10)]
    await seed_chats(seeded, tmp_path, chats, ["project"] * len(chats))
    results = await asyncio.wait_for(
        asyncio.gather(*(user_turn(manager, chat_id, chat_id) for chat_id in chats)), 20,
    )
    for events in results:
        assert_completed(events)
    assert admitted(manager) == {}


async def test_a_shared_folder_archived_by_one_user_still_runs_the_other_users_chats(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["mine", "theirs"], ["shared", "shared"], owners=["user1", "user2"])
    row = await manager.workspace_store.get("shared")
    # The previous account on this Mac archived the folder for itself.
    await write_state(manager.manager_thread, "user2", row, True)
    assert_completed(await user_turn(manager, "mine", "still mine"))
    manager.auth.effective_identity.return_value = ("user2", None)
    with pytest.raises(PermissionError, match="Workspace is archived"):
        await user_turn(manager, "theirs", "archived for me")
    assert admitted(manager) == {}


async def test_a_chat_of_another_account_is_refused_before_any_model_work(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["theirs"], ["project"], owners=["user2"])
    with pytest.raises(PermissionError, match="different authenticated user"):
        await user_turn(manager, "theirs", "not mine")
    assert model.calls == []
    assert admitted(manager) == {}


async def test_a_signed_out_runtime_refuses_turns_and_recovers_after_sign_in(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a"], ["project"])
    manager.auth.effective_identity.side_effect = PermissionError("Sign in to Cairnly")
    with pytest.raises(PermissionError, match="Sign in"):
        await user_turn(manager, "chat-a", "while signed out")
    assert admitted(manager) == {}
    manager.auth.effective_identity.side_effect = None
    assert_completed(await user_turn(manager, "chat-a", "after sign-in"))


async def test_a_deleted_chat_fails_cleanly_and_other_chats_keep_working(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["gone", "kept"], ["project", "project"])
    async with seeded.session_factory() as session:
        await session.delete(await session.get(ChatModel, "gone"))
        await session.commit()
    with pytest.raises(KeyError):
        await user_turn(manager, "gone", "too late")
    assert admitted(manager) == {}
    assert_completed(await user_turn(manager, "kept", "still here"))


@pytest.mark.parametrize("target", ["chat", "project"])
async def test_archive_refuses_sends_and_restore_brings_them_back(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path,
    model: ScriptedModel, target: str,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a", "sibling"], ["project", "project"])
    if target == "chat":
        await manager.chat_repository.archive_chat("chat-a", user_id="user1")
        refusal = "Chat is archived"
    else:
        await asyncio.wait_for(manager.manager_thread.sync_workspace_archive("user1", "project", archived=True), 10)
        refusal = "Workspace is archived"
    with pytest.raises(PermissionError, match=refusal):
        await user_turn(manager, "chat-a", "while archived")
    if target == "chat":
        # Archiving one chat leaves the rest of its project working.
        assert_completed(await user_turn(manager, "sibling", "unaffected"))
        await manager.chat_repository.restore_chat("chat-a", user_id="user1")
    else:
        await asyncio.wait_for(manager.manager_thread.sync_workspace_archive("user1", "project", archived=False), 10)
    assert_completed(await user_turn(manager, "chat-a", "after restore"))
    assert admitted(manager) == {}


async def test_queued_prompts_run_in_order_through_admission_on_the_socket_server(
    admission_manager: SessionManager, seeded: SeededStore, tmp_path: Path, model: ScriptedModel,
) -> None:
    manager = admission_manager
    await seed_chats(seeded, tmp_path, ["chat-a"], ["project"])
    server = RuntimeSocketIOServer()
    server.manager = manager
    server.prompt_queue_store = SqlitePromptQueueStore(seeded.session_factory)
    try:
        first = await asyncio.wait_for(
            server._submit_prompt("desktop", PromptMessage(chat_id="chat-a", prompt="hold-first")), 10,
        )
        assert first.accepted is True
        await asyncio.wait_for(model.entered.wait(), 5)
        # Queuing checks admission too; it must not wait for the running turn.
        second = await asyncio.wait_for(server._submit_prompt(
            "desktop", PromptMessage(chat_id="chat-a", prompt="queued-second", enqueue=True),
        ), 10)
        assert second.accepted is True
        assert [item.prompt for item in await server.prompt_queue_store.list("chat-a")] == ["queued-second"]
        model.release.set()
        await eventually(lambda: model.calls[-1:] == ["queued-second"] and not server._active_chats, 10)
        assert await server.prompt_queue_store.list("chat-a") == []
        history = str(await manager.message_store.read_ui_history(workspace_id="project", chat_id="chat-a"))
        assert history.index("answer-hold-first") < history.index("answer-queued-second")
        assert admitted(manager) == {}
    finally:
        model.release.set()
        await asyncio.wait_for(server.close(), 10)
