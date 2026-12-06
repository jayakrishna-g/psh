from __future__ import annotations

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.manager.service import ManagerService


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    yield manager
    await manager.close_all()


async def enable(runtime):
    return await runtime.manager_thread.configure("test-user", enabled=True)


async def test_flag_defaults_off_and_session_is_persistent(runtime):
    service = runtime.manager_thread
    with pytest.raises(PermissionError, match="disabled"):
        await service.ensure_session("test-user", llm_id="test-model")
    await enable(runtime)
    first = await service.ensure_session("test-user", llm_id="test-model")
    restored = ManagerService(runtime)
    second = await restored.ensure_session("test-user", llm_id="test-model")
    assert first == second
    assert await runtime.workspace_store.list() == []
    chat = await runtime.store.get_chat_by_id(first["chat_id"])
    assert chat.metadata["cairnly_internal_purpose"] == "manager"
    assert chat.metadata["composer_preferences"]["auto_mode"] is True
    assert chat.metadata["composer_preferences"]["mode"] == "edit"
    await runtime.chat_repository.update_chat(
        chat.chat_id, user_id="test-user",
        composer_preferences={"mode": "plan", "auto_mode": False, "llm_id": "test-model"},
    )
    restored_chat = await runtime.store.get_chat_by_id(chat.chat_id)
    assert restored_chat.metadata["composer_preferences"]["auto_mode"] is True
    assert restored_chat.metadata["composer_preferences"]["mode"] == "edit"
    await service.configure("test-user", enabled=False)
    with pytest.raises(PermissionError):
        await restored.ensure_session("test-user", llm_id="test-model")


@pytest.mark.parametrize("legacy_title", ["Manager Thread", "Coordinator", "Space Coordinator"])
async def test_space_manager_name_migrates_without_replacing_the_chat(runtime, legacy_title):
    service = runtime.manager_thread
    await enable(runtime)
    original = await service.ensure_session("test-user", llm_id="test-model")
    chat = await runtime.store.get_chat_by_id(original["chat_id"])
    assert chat.title == "Space Assistant"
    await runtime.chat_repository.update_chat(chat.chat_id, user_id="test-user", title=legacy_title)
    await runtime.message_store.append_user_turn(
        workspace_id=original["workspace_id"], chat_id=chat.chat_id, content="Keep track of my API review"
    )
    reopened = await service.ensure_session("test-user", llm_id="test-model")
    assert reopened == original
    assert (await runtime.store.get_chat_by_id(chat.chat_id)).title == "Space Assistant"
    history = await runtime.message_store.read_ui_history(workspace_id=original["workspace_id"], chat_id=chat.chat_id)
    assert "Keep track of my API review" in str(history)
    await runtime.chat_repository.update_chat(chat.chat_id, user_id="test-user", title="My work")
    await service.ensure_session("test-user", llm_id="test-model")
    assert (await runtime.store.get_chat_by_id(chat.chat_id)).title == "My work"


async def test_workspace_and_chat_crud_preserves_project_files(runtime, tmp_path):
    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    root = tmp_path / "project"
    workspace = await service.create_workspace("test-user", str(root), name="Project")
    assert root.is_dir()
    updated = await service.update_workspace("test-user", workspace["id"], name="Renamed")
    assert updated["client_context"]["manager_workspace_name"] == "Renamed"
    chat = await service.create_chat("test-user", workspace["id"], title="Worker")
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=chat["chat_id"], content="Review the API"
    )
    read = await service.read_chat("test-user", chat["chat_id"])
    assert "Review the API" in str(read["messages"])
    await service.update_chat("test-user", chat["chat_id"], title="API review", is_pinned=True)
    overview = await service.overview("test-user")
    assert [c["title"] for c in overview["chats"]] == ["API review"]
    assert overview["chats"][0]["is_pinned"] is True
    await service.delete_chat("test-user", chat["chat_id"])
    assert (await service.overview("test-user"))["chats"] == []
    (root / "keep.txt").write_text("user work")
    await service.delete_workspace("test-user", workspace["id"])
    assert [row.id for row in await runtime.workspace_store.list()] == [workspace["id"]]
    assert (await service.overview("test-user"))["workspaces"] == []
    assert (root / "keep.txt").read_text() == "user work"
    change = (await service.navigation_changes("test-user"))[0]
    assert change["deleted"] is True
    assert change["workspace_root"] == str(root)


async def test_manager_cannot_manage_foreign_or_internal_chats(runtime, tmp_path):
    service = runtime.manager_thread
    await enable(runtime)
    internal = await service.ensure_session("test-user", llm_id="test-model")
    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    foreign = await runtime.store.create_chat(user_id="someone-else", workspace_id=workspace.id)
    for chat_id in (foreign.chat_id, internal["chat_id"]):
        with pytest.raises(PermissionError):
            await service.delete_chat("test-user", chat_id)
    with pytest.raises(PermissionError):
        await service.delete_workspace("test-user", internal["workspace_id"])
    with pytest.raises(PermissionError):
        await service.delete_workspace("test-user", workspace.id)
    assert (await service.overview("test-user"))["chats"] == []


async def test_manager_overview_includes_every_owned_chat_across_catalog_pages(runtime, tmp_path):
    from local_runtime.persistence.sql.models import ChatModel

    await enable(runtime)
    await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    expected = {f"chat_catalog_{number:016d}" for number in range(105)}
    async with runtime.session_factory() as session:
        session.add_all([ChatModel(id=chat_id, user_id="test-user", workspace_id=workspace.id) for chat_id in expected])
        session.add(ChatModel(id="chat_foreign", user_id="other-user", workspace_id=workspace.id))
        await session.commit()
    found = set()
    offset = 0
    while True:
        overview = await runtime.manager_thread.overview("test-user", offset=offset, limit=40)
        assert overview["total_chats"] == 105
        assert len(overview["chats"]) <= 40
        found.update(chat["chat_id"] for chat in overview["chats"])
        if overview["next_offset"] is None:
            break
        offset = overview["next_offset"]
    assert found == expected


async def test_dispatch_uses_normal_submission_and_cannot_target_itself(runtime, tmp_path):
    service = runtime.manager_thread
    await enable(runtime)
    session = await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    chat = await service.create_chat("test-user", workspace["id"])
    submitted = []

    async def submit(chat_id, prompt, submission_id):
        submitted.append((chat_id, prompt, submission_id))
        return {"accepted": True}

    service.submit_prompt = submit
    assert (await service.send_message("test-user", chat["chat_id"], "Review changes"))["accepted"]
    assert submitted[0][0:2] == (chat["chat_id"], "Review changes")
    with pytest.raises(PermissionError):
        await service.send_message("test-user", session["chat_id"], "Do the work yourself")


async def test_manual_checks_skip_unchanged_state_and_resume_after_restart(runtime, tmp_path):
    service = runtime.manager_thread
    await enable(runtime)
    session = await service.ensure_session("test-user", llm_id="test-model")
    submitted = []

    async def submit(chat_id, prompt, submission_id):
        assert prompt.startswith("Progress check.")
        submitted.append(chat_id)
        return {"accepted": True}

    service.submit_prompt = submit
    await service.check_now("test-user")
    await service.check_now("test-user")
    assert submitted == [session["chat_id"]]
    restored = ManagerService(runtime)
    restored.submit_prompt = submit
    await restored.check_now("test-user")
    assert len(submitted) == 1
    await service.create_workspace("test-user", str(tmp_path / "new"))
    await restored.check_now("test-user")
    assert len(submitted) == 2


@pytest.mark.parametrize("review_reply", ["SAFE", "unavailable"])
async def test_manager_build_loads_no_project_tools_and_observations_are_read_only(runtime, monkeypatch, tmp_path, review_reply):
    from types import SimpleNamespace

    from local_runtime.harness.deps import HarnessDeps
    from local_runtime.manager.context import observation_only
    from pydantic_ai import DeferredToolRequests, DeferredToolResults
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import DeltaToolCall, FunctionModel

    await enable(runtime)
    session = await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    observed = []
    assignment = None
    operation = "manager_send_message"

    def respond(_messages, info):
        if not info.function_tools:
            return ModelResponse(parts=[TextPart(review_reply)])
        observed.append({tool.name for tool in info.function_tools})
        if assignment and not any(
            isinstance(part, ToolReturnPart) for message in _messages for part in message.parts
        ):
            return ModelResponse(parts=[ToolCallPart(
                operation,
                {"chat_id": assignment, **({"prompt": "Review the API"} if operation == "manager_send_message" else {})},
                tool_call_id="manager-assign-1",
            )])
        return ModelResponse(parts=[TextPart("Worker overview is ready")])

    async def stream(messages, info):
        import json
        response = respond(messages, info)
        for part in response.parts:
            if isinstance(part, ToolCallPart):
                yield {0: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id)}
            else:
                yield part.content

    async def model(*args, **kwargs):
        return FunctionModel(respond, stream_function=stream), SimpleNamespace(
            display_name="Test model", model_name="test-model", reasoning_levels=[],
            supports_reasoning=False, default_reasoning_effort=None,
        )

    async def forbidden(*args, **kwargs):
        raise AssertionError("Manager initialized ambient project tools")

    async def context_window(*args, **kwargs):
        return 100_000

    async def not_custom(*args, **kwargs):
        return False

    async def fingerprint(*args, **kwargs):
        return None

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    monkeypatch.setattr(runtime.llm_registry, "is_user_configured_model", not_custom)
    monkeypatch.setattr(runtime.llm_registry, "custom_recovery_fingerprint", fingerprint)
    monkeypatch.setattr(runtime.workspace_registry, "get_or_create", forbidden)
    cached = await runtime._get_or_build_agent(session["chat_id"])
    built = await cached._runtime_builder.build(owner=cached)
    assert built.composer_prefs.auto_mode is True
    assert built.composer_prefs.mode == "edit"
    deps = HarnessDeps(backend=built.backend, user_id="test-user", chat_id=session["chat_id"])
    await built.agent.run("Show current work", deps=deps)
    assert "manager_create_worktree" in observed[-1]
    assert "manager_send_message" in observed[-1]
    # A read-only shell for context; no project file, task or search tools.
    assert "execute" in observed[-1]
    assert not any(name in observed[-1] for name in ("read_file", "write_file", "edit_file", "task", "web_search"))
    token = observation_only.set(True)
    try:
        await built.agent.run("Automatic observation", deps=deps)
        # Read-only web fetch stays; native web search is not a function tool.
        assert observed[-1] == {"manager_overview", "manager_read_chat", "manager_search_chats", "search_transcript", "read_transcript", "manager_actions", "manager_archives", "manager_list_worktrees", "web_fetch", "current_time", "list_memory", "search_memory", "read_memory_entry", "manager_list_scheduled_tasks", "manager_read_scheduled_task", "manager_list_agents", "execute", "show_user_message"}
        with pytest.raises(PermissionError, match="read-only"):
            await runtime.manager_thread.create_workspace("test-user", "/tmp/should-not-create")
    finally:
        observation_only.reset(token)
    workspace = await runtime.manager_thread.create_workspace("test-user", str(tmp_path / "worker"))
    assignment = (await runtime.manager_thread.create_chat("test-user", workspace["id"]))["chat_id"]
    submissions = []

    async def submit(*args):
        submissions.append(args)
        return {"accepted": True}

    runtime.manager_thread.submit_prompt = submit
    pending = await built.agent.run("Assign the review", deps=deps)
    if review_reply == "SAFE":
        assert not isinstance(pending.output, DeferredToolRequests)
    else:
        assert isinstance(pending.output, DeferredToolRequests)
        assert pending.output.approvals[0].tool_name == "manager_send_message"
        assert submissions == []
        await built.agent.run(
            message_history=pending.all_messages(), deps=deps,
            deferred_tool_results=DeferredToolResults(approvals={"manager-assign-1": True}),
        )
    assert len(submissions) == 1
    assert submissions[0][:2] == (assignment, "Review the API")
    operation = "manager_archive_chat"
    archival = await built.agent.run("Archive the worker", deps=deps)
    if review_reply == "SAFE":
        assert not isinstance(archival.output, DeferredToolRequests)
        assert (await runtime.store.get_chat_by_id(assignment)).status == "archived"
    else:
        assert isinstance(archival.output, DeferredToolRequests)
        assert archival.output.approvals[0].tool_name == "manager_archive_chat"
        assert (await runtime.store.get_chat_by_id(assignment)).status == "active"
    await runtime.manager_thread.configure("test-user", enabled=False)
    with pytest.raises(PermissionError, match="disabled"):
        await cached._runtime_builder.build(owner=cached)


async def test_managed_worktree_creation_preserves_source_and_registration(runtime, tmp_path):
    import subprocess

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    source = tmp_path / "source"
    workspace = await service.create_workspace("test-user", str(source))
    subprocess.run(["git", "init", str(source)], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(source), "-c", "user.name=Test", "-c", "user.email=test@example.com",
                    "commit", "--allow-empty", "-m", "Initial"], check=True, capture_output=True)
    (source / "unrelated.txt").write_text("keep")
    result = await service.create_worktree(
        "test-user", workspace["id"], name="Worker branch", branch="feat/manager-test",
        base_ref="HEAD", location=str(tmp_path / "worker"),
    )
    assert result["worktree"]["sourceWorkspaceId"] == workspace["id"]
    assert (await runtime.workspace_store.get(result["workspaceId"])).worktree["branch"] == "feat/manager-test"
    assert (source / "unrelated.txt").read_text() == "keep"


async def test_http_gate_and_internal_workspace_is_not_an_execution_escape(runtime):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from local_runtime.manager.http_router import router

    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        assert (await client.get("/api/manager/settings")).json()["enabled"] is False
        assert (await client.get("/api/manager/overview")).status_code == 403
        assert (await client.put("/api/manager/settings", json={"enabled": "true"})).status_code == 422
        assert (await client.put("/api/manager/settings", json={"enabled": True})).status_code == 200
        response = await client.post("/api/manager/session", json={"llm_id": "test-model"})
        assert response.status_code == 200
        manager_session = response.json()
        with pytest.raises(PermissionError, match="Internal"):
            await runtime.chat_repository.create_chat(workspace_id=manager_session["workspace_id"])
        with pytest.raises(PermissionError, match="Space Assistant"):
            await runtime.chat_repository.fork_chat(manager_session["chat_id"], "some-message")
        assert (await client.put("/api/manager/settings", json={"enabled": False})).status_code == 200
        assert (await client.post("/api/manager/check")).status_code == 403


async def test_new_workers_use_manager_selection_without_elevating_existing_chats(runtime, tmp_path):
    from local_runtime.schemas.common import ComposerPreferences

    service = runtime.manager_thread
    await enable(runtime)
    session = await service.ensure_session("test-user", llm_id="first-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    first = await service.create_chat("test-user", workspace["id"])
    await runtime.chat_repository.update_chat(session["chat_id"], composer_preferences=ComposerPreferences(
        llm_id="second-model", mode="plan", auto_mode=True,
    ))
    await service.ensure_session("test-user", llm_id="second-model", worker_mode="plan")
    second = await service.create_chat("test-user", workspace["id"])
    manager_chat = await runtime.store.get_chat_by_id(session["chat_id"])
    assert manager_chat.metadata["composer_preferences"]["auto_mode"] is True
    assert manager_chat.metadata["composer_preferences"]["mode"] == "edit"
    old = (await runtime.store.get_chat_by_id(first["chat_id"])).metadata["composer_preferences"]
    new = (await runtime.store.get_chat_by_id(second["chat_id"])).metadata["composer_preferences"]
    assert old["llm_id"] == "first-model"
    assert new["llm_id"] == "second-model"
    assert new["mode"] == "plan"
    assert new["auto_mode"] is False
    with pytest.raises(ValueError):
        await runtime.chat_repository.update_chat(session["chat_id"], composer_preferences=ComposerPreferences(
            llm_id="second-model", mode="dangerous-edit",
        ))


async def test_completed_worker_turn_changes_observation_even_when_chat_is_idle(runtime, tmp_path):
    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])
    submissions = []

    async def submit(*args):
        submissions.append(args)
        return {"accepted": True}

    service.submit_prompt = submit
    await service.check_now("test-user")
    runtime.chat_meta_store.record_turn(
        workspace_id=workspace["id"], chat_id=worker["chat_id"], llm_id="test-model",
        harness_mode="edit", usage=None, finish_reason="stop",
    )
    await service.check_now("test-user")
    assert len(submissions) == 2


async def test_manager_context_includes_bounded_tool_evidence_and_pending_approval(runtime, tmp_path):
    from local_runtime.schemas.storage import PendingApproval

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path / "project"))
    worker = await service.create_chat("test-user", workspace["id"])
    await runtime.message_store.append_turn_meta(
        workspace_id=workspace["id"], chat_id=worker["chat_id"], mode="append", llm_id="test-model",
        ui_meta={"content_parts": [{"type": "tool", "name": "execute", "result": "Test failed: " + "x" * 9000}]},
    )
    await runtime.message_store.write_pending_approval(
        workspace_id=workspace["id"], chat_id=worker["chat_id"],
        pending=PendingApproval(request_id="review-1", wire_tool_calls=[{
            "tool_name": "write_file", "args": {"path": "answer.py"},
        }]),
    )
    context = await service.read_chat("test-user", worker["chat_id"])
    evidence = context["messages"][0]
    assert "Test failed" in evidence["details"]
    assert len(evidence["details"]) <= 8000
    assert evidence["details_truncated"] is True
    assert context["pending_approval"]["request_id"] == "review-1"
    assert "answer.py" in context["pending_approval"]["details"]


async def test_manager_assignment_enters_the_existing_fifo_queue(runtime, tmp_path, tmp_session_factory):
    import asyncio

    from local_runtime.main import RuntimeSocketIOServer
    from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
    from cairnly_sdk.client.ws_protocol import PromptMessage

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])
    server = RuntimeSocketIOServer()
    server.manager = runtime
    server.prompt_queue_store = SqlitePromptQueueStore(tmp_session_factory)
    server._active_chats[worker["chat_id"]] = asyncio.current_task()
    await server.prompt_queue_store.enqueue(PromptMessage(chat_id=worker["chat_id"], prompt="User request", enqueue=True))
    service.submit_prompt = server.submit_managed_prompt
    result = await service.send_message("test-user", worker["chat_id"], "Manager follow-up")
    assert result["accepted"] and result["disposition"] == "queued"
    assert [item.prompt for item in await server.prompt_queue_store.list(worker["chat_id"])] == [
        "User request", "Manager follow-up",
    ]
    server._active_chats.clear()


async def test_manager_does_not_delete_chats_or_workspaces_with_queued_work(runtime, tmp_path, tmp_session_factory):
    from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
    from cairnly_sdk.client.ws_protocol import PromptMessage

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path / "project"))
    worker = await service.create_chat("test-user", workspace["id"])
    queue = SqlitePromptQueueStore(tmp_session_factory)
    await queue.enqueue(PromptMessage(chat_id=worker["chat_id"], prompt="Pending work", enqueue=True))
    with pytest.raises(ValueError, match="queued"):
        await service.delete_chat("test-user", worker["chat_id"])
    with pytest.raises(ValueError, match="queued"):
        await service.delete_workspace("test-user", workspace["id"])
    snapshot = (await service.overview("test-user"))["chats"][0]
    assert snapshot["chat_id"] == worker["chat_id"]
    assert snapshot["queued_prompt_count"] == 1
    assert len(await queue.list(worker["chat_id"])) == 1


async def test_real_manager_turn_streams_persists_and_reloads_as_read_only_observation(runtime, monkeypatch):
    from types import SimpleNamespace

    from pydantic_ai.models.function import FunctionModel
    from cairnly_sdk.client.ws_protocol import PromptMessage

    service = runtime.manager_thread
    await enable(runtime)
    session = await service.ensure_session("test-user", llm_id="test-model")
    requests = []

    async def stream(messages, info):
        requests.append((messages, {tool.name for tool in info.function_tools}))
        yield "The workers need a review decision."

    async def build_model(*args, **kwargs):
        return FunctionModel(stream_function=stream), SimpleNamespace(
            display_name="Test", model_name="test-model", reasoning_levels=[],
            supports_reasoning=False, default_reasoning_effort=None,
        )

    async def context_window(*args, **kwargs):
        return 100_000

    async def is_custom(*args, **kwargs):
        return False

    async def fingerprint(*args, **kwargs):
        return None

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", build_model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    monkeypatch.setattr(runtime.llm_registry, "is_user_configured_model", is_custom)
    monkeypatch.setattr(runtime.llm_registry, "custom_recovery_fingerprint", fingerprint)
    events = [event async for event in runtime.run_prompt(session["chat_id"], prompt="Show current work")]
    assert any(event["type"] == "committed_message" for event in events)
    assert "manager_create_workspace" in requests[0][1]
    await runtime.chat_agents.close(session["chat_id"])
    observation = PromptMessage(
        chat_id=session["chat_id"], prompt="Observe current work",
        submission_id="sub_manager_check_0123456789abcdef0123456789abcdef",
    )
    events = [event async for event in runtime.run_prompt(
        observation.chat_id, prompt=observation.prompt,
        submission_id=observation.submission_id,
        submission_payload_hash=observation.submission_payload_hash(),
    )]
    assert any(event["type"] == "committed_message" for event in events)
    assert requests[-1][1] == {"manager_overview", "manager_read_chat", "manager_search_chats", "search_transcript", "read_transcript", "manager_actions", "manager_archives", "manager_list_worktrees", "web_fetch", "current_time", "list_memory", "search_memory", "read_memory_entry", "manager_list_scheduled_tasks", "manager_read_scheduled_task", "manager_list_agents", "execute", "show_user_message"}
    assert "The workers need a review decision" in str(requests[-1][0])
    await service.configure("test-user", enabled=False)
    with pytest.raises(PermissionError, match="disabled"):
        _ = [event async for event in runtime.run_prompt(session["chat_id"], prompt="Continue")]


async def test_manager_start_never_schedules_model_wakeups(runtime, monkeypatch):
    from local_runtime.runtime.periodic import PeriodicTask

    await enable(runtime)
    await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")

    def unexpected_timer(_self):
        pytest.fail("Opening Manager must not schedule automatic model turns")

    monkeypatch.setattr(PeriodicTask, "start", unexpected_timer)
    runtime.manager_thread.start()
    restored = ManagerService(runtime)
    restored.start()
    assert "check_interval_seconds" not in (await restored.settings("test-user")).model_dump()


async def test_catalog_hides_foreign_workspace_metadata_and_bounds_results(runtime, tmp_path):
    await enable(runtime)
    service = runtime.manager_thread
    await service.ensure_session("test-user", llm_id="test-model")
    foreign = await runtime.workspace_store.upsert(str(tmp_path / "secret-other-user"))
    await runtime.store.create_chat(user_id="other", workspace_id=foreign.id)
    own = await service.create_workspace("test-user", str(tmp_path / "ours"))
    await service.create_chat("test-user", own["id"], title="API review")
    await service.create_chat("test-user", own["id"], title="UI polish")
    result = await service.overview("test-user", limit=1, query="API")
    assert result["total_chats"] == 2
    assert result["matching_chats"] == 1
    assert result["chats"][0]["title"] == "API review"
    assert all(row["id"] != foreign.id for row in result["workspaces"])
    assert "secret-other-user" not in str(result)
    with pytest.raises(ValueError):
        await service.overview("test-user", limit=1001)


async def test_worker_creation_action_is_durable_and_rejects_conflicting_replays(runtime, tmp_path):
    import asyncio

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    first, replay = await asyncio.gather(*[
        service.create_chat("test-user", workspace["id"], title="API review", action_id="assign-api")
        for _ in range(2)
    ])
    assert first == replay
    restored = ManagerService(runtime)
    assert await restored.create_chat("test-user", workspace["id"], title="API review", action_id="assign-api") == first
    assert len((await service.overview("test-user"))["chats"]) == 1
    with pytest.raises(ValueError, match="different"):
        await restored.create_chat("test-user", workspace["id"], title="Different task", action_id="assign-api")
    receipts = await restored.list_actions("test-user")
    receipt = next(item for item in receipts["actions"] if item["action_id"] == "assign-api")
    assert receipt["state"] == "succeeded"
    assert receipt["result"]["chat_id"] == first["chat_id"]


async def test_dispatch_retry_keeps_one_fifo_assignment(runtime, tmp_path, tmp_session_factory):
    import asyncio

    from local_runtime.main import RuntimeSocketIOServer
    from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])
    server = RuntimeSocketIOServer()
    server.manager = runtime
    server.prompt_queue_store = SqlitePromptQueueStore(tmp_session_factory)
    server._active_chats[worker["chat_id"]] = asyncio.current_task()
    service.submit_prompt = server.submit_managed_prompt
    result = await service.send_message("test-user", worker["chat_id"], "Review API", action_id="review-api")
    restored = ManagerService(runtime)
    restored.submit_prompt = server.submit_managed_prompt
    assert await restored.send_message("test-user", worker["chat_id"], "Review API", action_id="review-api") == result
    assert [item.prompt for item in await server.prompt_queue_store.list(worker["chat_id"])] == ["Review API"]
    server._active_chats.clear()


async def test_manager_transcript_has_sources_older_page_and_aggregate_budget(runtime, tmp_path):
    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])
    for number in range(6):
        await runtime.message_store.append_user_turn(
            workspace_id=workspace["id"], chat_id=worker["chat_id"], content=f"Message {number}: " + "x" * 9000,
        )
    result = await service.read_chat("test-user", worker["chat_id"], limit=50)
    assert sum(len(item["content"]) + len(item["details"]) for item in result["messages"]) <= 24000
    assert result["history_truncated"] is True
    assert result["next_before"]
    assert all(item["message_id"] and item["created_at"] for item in result["messages"])
    previous = await service.read_chat("test-user", worker["chat_id"], before=result["next_before"])
    assert {item["message_id"] for item in previous["messages"]}.isdisjoint(item["message_id"] for item in result["messages"])


async def test_search_indexes_history_incrementally_with_sources_and_ownership(runtime, tmp_path):
    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"], title="API")
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=worker["chat_id"], content="Investigate the uncommon zebra blocker",
    )
    foreign = await runtime.store.create_chat(user_id="other", workspace_id=workspace["id"])
    await runtime.message_store.init_chat(workspace_id=workspace["id"], chat_id=foreign.chat_id)
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=foreign.chat_id, content="Secret uncommon zebra",
    )
    await service.context_index.refresh("test-user")
    result = await service.search_chats("test-user", "uncommon zebra")
    assert result["coverage"]["pending_chats"] == 0
    match = next(item for item in result["matches"] if item["source_kind"] == "message")
    assert match["chat_id"] == worker["chat_id"]
    assert match["message_id"]
    assert match["source_revision"]
    assert "Secret" not in str(result)
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=worker["chat_id"], content="The narwhal dependency is resolved",
    )
    await service.context_index.refresh("test-user")
    assert (await service.search_chats("test-user", "narwhal"))["matches"]
    restored = ManagerService(runtime)
    assert (await restored.search_chats("test-user", "zebra"))["matches"]
    await runtime.chat_repository.archive_chat(worker["chat_id"], user_id="test-user")
    assert (await service.search_chats("test-user", "zebra"))["matches"] == []


async def test_search_falls_back_without_fts_and_never_returns_stale_history(runtime, tmp_path):
    from local_runtime.manager.index import ChatContextIndex
    from local_runtime.persistence.files.file_layout import segment_path

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=worker["chat_id"], content="A literal OR operator must be searchable",
    )
    fallback = ChatContextIndex(runtime, path=tmp_path / "fallback.sqlite3", use_fts=False)
    await fallback.refresh("test-user")
    assert (await fallback.search("test-user", 'literal " OR *'))["matches"]
    segment_path(runtime.settings.resolved_data_dir, workspace["id"], worker["chat_id"], 0).write_text("")
    assert (await fallback.search("test-user", "literal"))["matches"] == []
    assert (await fallback.search("test-user", "literal"))["coverage"]["backend"] == "literal"
    await fallback.close()


async def test_interrupted_action_is_visible_and_never_replayed(runtime, tmp_path):
    import asyncio

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])
    committed = []

    async def interrupted(chat_id, prompt, submission_id):
        committed.append(submission_id)
        raise asyncio.CancelledError()

    service.submit_prompt = interrupted
    with pytest.raises(asyncio.CancelledError):
        await service.send_message("test-user", worker["chat_id"], "Review", action_id="interrupted")
    restored = ManagerService(runtime)
    restored.submit_prompt = interrupted
    with pytest.raises(ValueError, match="needs review"):
        await restored.send_message("test-user", worker["chat_id"], "Review", action_id="interrupted")
    assert len(committed) == 1
    receipt = next(item for item in (await restored.list_actions("test-user"))["actions"] if item["action_id"] == "interrupted")
    assert receipt["state"] == "needs_review"


async def test_http_exposes_public_settings_and_rejects_unbounded_pages(runtime):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from local_runtime.manager.http_router import router

    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        public = (await client.put("/api/manager/settings", json={"enabled": True})).json()
        assert set(public) == {"enabled", "llm_id", "last_checked_at"}
        assert (await client.get("/api/manager/overview?limit=1001")).status_code == 422
        assert (await client.get("/api/manager/overview?offset=-1")).status_code == 422
        assert (await client.post("/api/manager/session", json={"llm_id": "test", "worker_mode": "dangerous-edit"})).status_code == 422
        assert (await client.post("/api/manager/session", json={"llm_id": "test", "check_interval_seconds": 60})).status_code == 422
        assert (await client.get("/api/manager/search?q=hello")).status_code == 200
        assert (await client.get("/api/manager/actions?limit=101")).status_code == 422


async def test_restored_pending_approval_is_attention_in_catalog(runtime, tmp_path):
    from local_runtime.schemas.storage import PendingApproval

    await enable(runtime)
    service = runtime.manager_thread
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])
    await runtime.message_store.write_pending_approval(
        workspace_id=workspace["id"], chat_id=worker["chat_id"],
        pending=PendingApproval(request_id="approval", wire_tool_calls=[]),
    )
    restored = ManagerService(runtime)
    result = await restored.overview("test-user", activity="attention")
    assert result["counts"]["attention"] == 1
    assert result["chats"][0]["state"] == "waiting_for_approval"


async def test_index_unavailable_reports_incomplete_coverage_without_breaking_catalog(runtime, tmp_path):
    from local_runtime.manager.index import ChatContextIndex

    await enable(runtime)
    service = runtime.manager_thread
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    await service.create_chat("test-user", workspace["id"])
    corrupt = tmp_path / "corrupt-index.sqlite3"
    corrupt.write_text("invalid sqlite database")
    index = ChatContextIndex(runtime, path=corrupt)
    result = await index.search("test-user", "anything")
    assert result["coverage"]["backend"] == "unavailable"
    assert result["coverage"]["pending_chats"] == 1
    assert result["error"]
    assert (await service.overview("test-user"))["total_chats"] == 1
    await index.close()


async def test_manager_turn_stops_repeated_tool_loop_with_bounded_requests(runtime, monkeypatch):
    from types import SimpleNamespace

    from pydantic_ai.models.function import DeltaToolCall, FunctionModel

    await enable(runtime)
    session = await runtime.manager_thread.ensure_session("test-user", llm_id="test-model")
    requests = []

    async def stream(_messages, _info):
        requests.append(1)
        if len(requests) >= 25:
            yield "End the runaway loop"
        else:
            yield {0: DeltaToolCall(name="manager_overview", json_args="{}", tool_call_id=f"loop-{len(requests)}")}

    async def build(*_args, **_kwargs):
        return FunctionModel(stream_function=stream), SimpleNamespace(
            display_name="Test", model_name="test-model", reasoning_levels=[],
            supports_reasoning=False, default_reasoning_effort=None,
        )

    async def context_window(*_args, **_kwargs):
        return 100_000

    async def false(*_args, **_kwargs):
        return False

    async def none(*_args, **_kwargs):
        return None

    monkeypatch.setattr(runtime.llm_registry, "build_model_with_config", build)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    monkeypatch.setattr(runtime.llm_registry, "is_user_configured_model", false)
    monkeypatch.setattr(runtime.llm_registry, "custom_recovery_fingerprint", none)
    events = [event async for event in runtime.run_prompt(session["chat_id"], prompt="Show progress")]
    assert len(requests) <= 20
    assert any(event["type"] in {"error", "committed_message"} for event in events)


async def test_archive_excludes_context_immediately_and_removes_projection_in_background(runtime, tmp_path):
    import asyncio
    import sqlite3

    service = runtime.manager_thread
    await enable(runtime)
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])
    await runtime.message_store.append_user_turn(
        workspace_id=workspace["id"], chat_id=worker["chat_id"], content="private search evidence",
    )
    await service.context_index.refresh("test-user")
    assert (await service.search_chats("test-user", "private"))["matches"]
    await runtime.chat_repository.archive_chat(worker["chat_id"], user_id="test-user")
    assert (await service.search_chats("test-user", "private"))["matches"] == []
    async with asyncio.timeout(2):
        while True:
            with sqlite3.connect(service.context_index.path) as connection:
                if connection.execute("SELECT COUNT(*) FROM chunks WHERE chat_id=?", (worker["chat_id"],)).fetchone()[0] == 0:
                    break
            await asyncio.sleep(0.01)


async def test_rejected_dispatch_is_never_reported_as_accepted_action(runtime, tmp_path):
    await enable(runtime)
    service = runtime.manager_thread
    await service.ensure_session("test-user", llm_id="test-model")
    workspace = await service.create_workspace("test-user", str(tmp_path))
    worker = await service.create_chat("test-user", workspace["id"])

    async def rejected(*_args):
        return {"accepted": False, "disposition": "rejected"}

    service.submit_prompt = rejected
    result = await service.send_message("test-user", worker["chat_id"], "Review", action_id="not-admitted")
    assert result["accepted"] is False
    receipt = next(item for item in (await service.list_actions("test-user"))["actions"] if item["action_id"] == "not-admitted")
    assert receipt["state"] == "rejected"
    assert await service.send_message("test-user", worker["chat_id"], "Review", action_id="not-admitted") == result
