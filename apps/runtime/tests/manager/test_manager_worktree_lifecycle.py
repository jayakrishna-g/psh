"""Coordinator model/tool lifecycle with real Git, receipts and persisted history."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.git.service import GitRepository, run_git
from local_runtime.harness.tools.approval import resolve_approval
from local_runtime.manager.service import ManagerService
from local_runtime.workspace.project_settings import merge_project_settings, read_project_settings
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await manager.manager_thread.configure("test-user", enabled=True)
    yield manager
    await manager.close_all()


@pytest.mark.parametrize("review_mode", ["SAFE", "NEEDS_APPROVAL", "unavailable"])
async def test_coordinator_model_manages_one_recoverable_worktree_with_real_git(
    runtime, tmp_path, monkeypatch, review_mode
):
    # This catches tool dispatch, review-gate and lifecycle wiring defects that
    # direct service/helper calls miss. Only the external model is scripted.
    service = runtime.manager_thread
    session = await service.ensure_session("test-user", llm_id="test-model")
    root = tmp_path / "source"
    root.mkdir()
    run_git(root, ["init", "--initial-branch=main"])
    run_git(root, ["config", "user.name", "Coordinator lifecycle test"])
    run_git(root, ["config", "user.email", "coordinator@example.test"])
    (root / "tracked.txt").write_bytes(b"initial\n")
    (root / ".gitignore").write_bytes(b"ignored.txt\n")
    run_git(root, ["add", "."])
    run_git(root, ["commit", "-m", "Initial"])
    source = await runtime.workspace_store.upsert(str(root))
    source_repo = GitRepository(root)
    source_head = source_repo.head_commit()
    (root / "unfinished.txt").write_bytes(b"source work to preserve\n")
    merge_project_settings(
        runtime.settings.resolved_data_dir,
        source.id,
        {
            "label": "Source project",
            "appearance": {"color": "teal"},
            "defaults": {"review": True},
        },
    )

    stage = {}
    results = {}
    counter = 0

    def respond(messages, info):
        if not info.function_tools:
            return ModelResponse(
                parts=[TextPart("NEEDS_APPROVAL" if review_mode == "NEEDS_APPROVAL" else "SAFE")]
            )
        returned = next(
            (
                part
                for message in messages
                for part in message.parts
                if isinstance(part, ToolReturnPart) and part.tool_call_id == stage["call_id"]
            ),
            None,
        )
        if returned is not None:
            results[stage["call_id"]] = returned.content
            return ModelResponse(parts=[TextPart(f"Finished {stage['name']}.")])
        return ModelResponse(
            parts=[
                ToolCallPart(
                    stage["name"],
                    stage["args"],
                    tool_call_id=stage["call_id"],
                )
            ]
        )

    async def stream(messages, info):
        for part in respond(messages, info).parts:
            if isinstance(part, ToolCallPart):
                yield {
                    0: DeltaToolCall(
                        name=part.tool_name,
                        json_args=json.dumps(part.args),
                        tool_call_id=part.tool_call_id,
                    )
                }
            else:
                yield part.content

    async def build_model_with_config(*args, **kwargs):
        return FunctionModel(respond, stream_function=stream), SimpleNamespace(
            display_name="Lifecycle model",
            model_name="test-model",
            reasoning_levels=[],
            supports_reasoning=False,
            default_reasoning_effort=None,
        )

    async def build_review_model(*args, **kwargs):
        if review_mode == "unavailable":
            raise RuntimeError("Test reviewer unavailable")
        return FunctionModel(respond)

    async def context_window(*args, **kwargs):
        return 100_000

    async def is_custom(*args, **kwargs):
        return False

    async def fingerprint(*args, **kwargs):
        return None

    runtime.settings.auto_review_llm_id = "test-reviewer"
    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", build_model_with_config)
    monkeypatch.setattr(runtime.llm_registry, "build_model", build_review_model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    monkeypatch.setattr(runtime.llm_registry, "is_user_configured_model", is_custom)
    monkeypatch.setattr(runtime.llm_registry, "custom_recovery_fingerprint", fingerprint)

    async def turn(name, arguments, *, approved=True, before_approval=None, raw=False):
        nonlocal counter
        counter += 1
        call_id = f"lifecycle-{counter}"
        stage.update(name=name, args=arguments, call_id=call_id)
        events = []
        requests = []
        async with asyncio.timeout(15):
            async for event in runtime.run_prompt(session["chat_id"], prompt=f"{name} {counter}"):
                events.append(event)
                if event.get("type") == "approval_request":
                    requests.append(event)
                    assert review_mode != "SAFE"
                    if before_approval is not None:
                        await before_approval()
                    assert resolve_approval(
                        event["request_id"],
                        ApprovalResponseMessage(
                            request_id=event["request_id"],
                            decisions={
                                call["tool_call_id"]: ApprovalDecision(approved=approved)
                                for call in event["tool_calls"]
                            },
                        ),
                    )
        assert events[-1]["type"] == "done"
        assert not [event for event in events if event.get("type") == "error"]
        assert any(event["type"] == "committed_message" for event in events)
        mutating = name in {
            "manager_create_worktree",
            "manager_archive_workspace",
            "manager_restore_workspace",
        }
        assert len(requests) == int(mutating and review_mode != "SAFE")
        result = results[call_id]
        return json.loads(result) if isinstance(result, str) and approved and not raw else result

    destination = tmp_path / "worker"
    creation = {
        "source_workspace_id": source.id,
        "name": "Worker tree",
        "branch": "feat/worker",
        "location": str(destination),
        "action_id": "model-create",
    }

    async def assert_not_created():
        assert not destination.exists()
        assert (source_repo.run(["branch", "--list", "feat/worker"])[0]).strip() == ""
        assert {row.id for row in await runtime.workspace_store.list()} == {source.id}
        assert not (await service.list_actions("test-user"))["actions"]

    if review_mode != "SAFE":
        await turn(
            "manager_create_worktree", creation, approved=False, before_approval=assert_not_created
        )
        await assert_not_created()

    created = await turn("manager_create_worktree", creation, before_approval=assert_not_created)
    workspace_id = created["workspaceId"]
    registered = await runtime.workspace_store.get(workspace_id)
    assert registered.workspace_root == str(destination.resolve())
    assert registered.worktree["worktreeId"] == created["worktree"]["worktreeId"]
    tree_repo = GitRepository(destination)
    assert tree_repo.head_commit() == source_head
    inherited = read_project_settings(runtime.settings.resolved_data_dir, workspace_id)
    assert inherited == {
        "version": 1,
        "appearance": {"color": "teal"},
        "defaults": {"review": True},
    }

    # Exercise filtering at the model/tool boundary, not only in the helper.
    foreign_root = tmp_path / "foreign α"
    source_repo.run(["worktree", "add", "-b", "feat/foreign", str(foreign_root)])
    foreign = await runtime.workspace_store.upsert(str(foreign_root))
    await runtime.store.create_chat(user_id="another-user", workspace_id=foreign.id)
    unregistered_root = tmp_path / "unregistered β"
    source_repo.run(["worktree", "add", "-b", "feat/unregistered", str(unregistered_root)])

    (destination / "local.txt").write_bytes(b"local commit to keep\n")
    tree_repo.run(["add", "local.txt"])
    tree_repo.run(["commit", "-m", "Local worker commit"])
    tree_head = tree_repo.head_commit()
    (destination / "tracked.txt").write_bytes(b"staged\n")
    tree_repo.run(["add", "tracked.txt"])
    (destination / "tracked.txt").write_bytes(b"staged and unstaged\n")
    (destination / "untracked.txt").write_bytes(b"unfinished work\n")
    (destination / "ignored.txt").write_bytes(b"ignored work\n")
    before_files = {
        path.name: path.read_bytes() for path in destination.iterdir() if path.is_file()
    }
    before_index = (tree_repo.git_dir / "index").read_bytes()
    before_marker = (tree_repo.git_dir / "cairnly-worktree-id").read_bytes()
    worker = await service.create_chat("test-user", workspace_id, title="Active worker")
    archived_worker = await service.create_chat("test-user", workspace_id, title="Archived worker")
    for chat in (worker, archived_worker):
        await runtime.message_store.append_user_turn(
            workspace_id=workspace_id, chat_id=chat["chat_id"], content="Preserved worktree history"
        )
    await runtime.chat_repository.archive_chat(archived_worker["chat_id"], user_id="test-user")
    worker_history = await runtime.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=worker["chat_id"]
    )

    listed = await turn("manager_list_worktrees", {"source_workspace_id": source.id})
    visible = {row["workspace_id"]: row for row in listed["worktrees"]}
    assert set(visible) == {source.id, workspace_id}
    assert str(foreign_root) not in json.dumps(listed)
    assert str(unregistered_root) not in json.dumps(listed)
    assert visible[workspace_id]["head"] == tree_head
    assert visible[workspace_id]["branch"] == "feat/worker"
    assert visible[workspace_id]["managed"] is True
    assert visible[workspace_id]["dirty"] == {
        "staged": 1,
        "unstaged": 1,
        "untracked": 1,
        "ignored": 1,
        "conflicted": 0,
        "total": 3,
    }

    async def assert_not_archived():
        assert workspace_id not in await service.archived_workspace_ids("test-user")

    archived = await turn(
        "manager_archive_workspace",
        {"workspace_id": workspace_id, "action_id": "model-archive"},
        before_approval=assert_not_archived,
    )
    assert archived["workspace_id"] == workspace_id and archived["archived"] is True
    archived_view = await turn(
        "manager_list_worktrees", {"source_workspace_id": workspace_id, "status": "archived"}
    )
    assert [row["workspace_id"] for row in archived_view["worktrees"]] == [workspace_id]
    assert archived_view["worktrees"][0]["dirty"] == visible[workspace_id]["dirty"]
    archive_page = await turn("manager_archives", {})
    assert [row["id"] for row in archive_page["workspaces"]] == [workspace_id]
    assert [row["chat_id"] for row in archive_page["chats"]] == [archived_worker["chat_id"]]

    # Rebuild the real chat runtime from saved history before restoring.
    await runtime.chat_agents.close(session["chat_id"])

    async def assert_still_archived():
        assert workspace_id in await service.archived_workspace_ids("test-user")

    restored = await turn(
        "manager_restore_workspace",
        {"workspace_id": workspace_id, "action_id": "model-restore"},
        before_approval=assert_still_archived,
    )
    assert restored["workspace_id"] == workspace_id and restored["archived"] is False
    # Reusing a model-chosen action ID in a later request is a new action, not
    # a silent replay of the earlier receipt. The duplicate is refused without
    # touching the restored checkout.
    retried = await turn("manager_create_worktree", creation, raw=True)
    assert "already registered at the destination" in retried
    assert {row.id for row in await runtime.workspace_store.list()} == {
        source.id,
        workspace_id,
        foreign.id,
    }
    current = await runtime.workspace_store.get(workspace_id)
    assert current.worktree == registered.worktree
    assert current.workspace_root == registered.workspace_root
    assert tree_repo.head_commit() == tree_head
    assert (tree_repo.git_dir / "index").read_bytes() == before_index
    assert (tree_repo.git_dir / "cairnly-worktree-id").read_bytes() == before_marker
    assert {
        path.name: path.read_bytes() for path in destination.iterdir() if path.is_file()
    } == before_files
    assert read_project_settings(runtime.settings.resolved_data_dir, workspace_id) == inherited
    assert source_repo.head_commit() == source_head
    assert (root / "unfinished.txt").read_bytes() == b"source work to preserve\n"
    assert (await runtime.store.get_chat_by_id(worker["chat_id"])).status == "active"
    assert (await runtime.store.get_chat_by_id(archived_worker["chat_id"])).status == "archived"
    assert (
        await runtime.message_store.read_ui_history(
            workspace_id=workspace_id, chat_id=worker["chat_id"]
        )
        == worker_history
    )
    restarted = ManagerService(runtime)
    receipts = {
        row["action_id"]: row for row in (await restarted.list_actions("test-user"))["actions"]
    }
    # Model-chosen IDs are scoped to their source request.
    assert sorted(
        (identifier.rsplit(":", 1)[-1], row["state"])
        for identifier, row in receipts.items()
        if identifier.rsplit(":", 1)[-1].startswith("model-")
    ) == [
        ("model-archive", "succeeded"),
        ("model-create", "needs_review"),
        ("model-create", "succeeded"),
        ("model-restore", "succeeded"),
    ]
    assert next(
        row["result"] for identifier, row in receipts.items()
        if identifier.endswith(":model-create") and row["state"] == "succeeded"
    ) == created
    history = await runtime.message_store.read_agent_history(
        workspace_id=session["workspace_id"], chat_id=session["chat_id"]
    )
    saved_tools = {
        part.tool_name
        for message in history
        for part in message.parts
        if isinstance(part, ToolReturnPart)
    }
    assert {
        "manager_create_worktree",
        "manager_list_worktrees",
        "manager_archive_workspace",
        "manager_archives",
        "manager_restore_workspace",
    } <= saved_tools
