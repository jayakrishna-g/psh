"""Daily Manager summaries publish ordinary segments without consuming turns."""

from __future__ import annotations

import asyncio
import threading
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.harness.summarizer import format_message
from local_runtime.manager.context import observation_only
from local_runtime.manager.daily import DailySummary, ManagerDaily
from local_runtime.persistence.chat.message_store import PendingApproval
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint
from local_runtime.persistence.files.file_layout import segment_path
from tests.manager import test_manager_service as fixtures

runtime = fixtures.runtime
USER = "test-user"
MIDNIGHT = datetime.fromisoformat("2026-10-29T00:00:00-07:00")


@pytest.fixture
async def daily_env(runtime):
    await fixtures.enable(runtime)
    session = await runtime.manager_thread.ensure_session(USER, llm_id="test-model")
    runtime.settings.user_timezone = "America/Los_Angeles"
    calls = []

    async def workspace(user_id):
        await runtime.manager_thread.require_enabled(user_id)
        return await runtime.workspace_store.get(session["workspace_id"])

    async def summarize(request):
        calls.append(request)
        return DailySummary(
            markdown="Summary: " + " | ".join(str(record.get("content")) for record in request.activity),
            recap="Preserved context: " + "\n".join(entry for message in request.context for entry in format_message(message)),
        )

    def service(**kwargs):
        return ManagerDaily(
            runtime.manager_thread, summarize=kwargs.pop("summarize", summarize),
            workspace_getter=workspace, **kwargs,
        )

    yield SimpleNamespace(session=session, calls=calls, service=service)


async def append(runtime, env, text="Yesterday's evidence", at="2026-10-28T13:00:00-07:00"):
    return await runtime.message_store.append_user_turn(
        workspace_id=env.session["workspace_id"], chat_id=env.session["chat_id"], content=text, created_at=at,
    )


async def active_text(runtime, env):
    messages = await runtime.message_store.read_agent_history(
        workspace_id=env.session["workspace_id"], chat_id=env.session["chat_id"],
    )
    return "\n".join(entry for message in messages for entry in format_message(message))


async def test_daily_runs_at_local_midnight_and_keeps_standard_history(runtime, daily_env):
    env = daily_env
    await append(runtime, env)
    source = segment_path(runtime.settings.resolved_data_dir, env.session["workspace_id"], env.session["chat_id"], 0)
    original = source.read_bytes()
    service = env.service()
    assert (await service.run_due(USER, now=datetime.fromisoformat("2026-10-28T23:59:59-07:00")))["status"] == "not_due"
    assert env.calls == []
    result = await service.run_due(USER, now=MIDNIGHT)
    assert result["status"] == "completed" and result["day"] == "2026-10-28"
    assert result["segment_seq"] == 1
    summary = Path(result["summary_path"])
    assert summary.is_relative_to((await runtime.manager_thread.storage_root(USER)) / "day-summaries")
    assert summary.suffix == ".md" and "Yesterday's evidence" in summary.read_text()
    assert source.read_bytes() == original
    lines = await runtime.message_store.read_active_segment_lines(
        workspace_id=env.session["workspace_id"], chat_id=env.session["chat_id"],
    )
    assert len(lines) == 1 and lines[0]["kind"] == "compaction"
    assert "Yesterday's evidence" in lines[0]["summary"]
    assert "Yesterday's evidence" in await active_text(runtime, env)
    found = await runtime.manager_thread.search_transcript(USER, "Yesterday's evidence")
    assert "Yesterday's evidence" in found and "0:1:0:0" in found


async def test_offline_catchup_uses_last_active_day_not_empty_calendar_days(runtime, daily_env):
    await append(runtime, daily_env, at="2026-10-20T23:00:00-07:00")
    runtime.hold_new_turns(reason="network")
    assert (await daily_env.service().run_due(USER, now=MIDNIGHT))["status"] == "deferred"
    assert daily_env.calls == []
    runtime.release_new_turns(reason="network")
    result = await daily_env.service().run_due(USER, now=MIDNIGHT)
    assert result["day"] == "2026-10-20" and result["status"] == "completed"
    assert len(daily_env.calls) == 1
    assert (await daily_env.service().run_due(USER, now=MIDNIGHT))["status"] == "not_due"


async def test_new_day_activity_stays_in_recap_but_out_of_previous_days_markdown(runtime, daily_env):
    await append(runtime, daily_env)
    await append(runtime, daily_env, text="This morning's new decision", at="2026-10-29T08:00:00-07:00")
    result = await daily_env.service().run_due(USER, now=datetime.fromisoformat("2026-10-29T09:00:00-07:00"))
    assert "This morning's new decision" not in Path(result["summary_path"]).read_text()
    assert "This morning's new decision" in await active_text(runtime, daily_env)


async def test_concurrent_firings_and_fresh_services_rotate_once(runtime, daily_env):
    await append(runtime, daily_env)
    results = await asyncio.gather(*(daily_env.service().run_due(USER, now=MIDNIGHT) for _ in range(3)))
    assert sum(result["status"] == "completed" for result in results) == 1
    assert len(daily_env.calls) == 1
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 2


@pytest.mark.parametrize("committed", [False, True], ids=["before-publication", "after-publication"])
async def test_retry_reuses_draft_and_never_duplicates_a_committed_rotation(runtime, daily_env, monkeypatch, committed):
    await append(runtime, daily_env)
    rotate = runtime.message_store.rotate_segment_fingerprinted

    async def interrupted(**kwargs):
        if committed:
            await rotate(**kwargs)
        raise RuntimeError("Simulated process loss at rotation")

    with monkeypatch.context() as patch:
        patch.setattr(runtime.message_store, "rotate_segment_fingerprinted", interrupted)
        with pytest.raises(RuntimeError, match="process loss"):
            await daily_env.service().run_due(USER, now=MIDNIGHT)
    result = await daily_env.service().run_due(USER, now=MIDNIGHT)
    assert result["status"] == "completed" and result["segment_seq"] == 1
    assert len(daily_env.calls) == 1
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 2
    assert Path(result["summary_path"]).exists()


async def test_summary_failure_leaves_history_and_segments_unchanged(runtime, daily_env):
    await append(runtime, daily_env)

    async def unavailable(_request):
        raise RuntimeError("model unavailable")

    with pytest.raises(RuntimeError, match="model unavailable"):
        await daily_env.service(summarize=unavailable).run_due(USER, now=MIDNIGHT)
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 1
    assert not list(Path(daily_env.session["workspace_root"]).glob("day-summaries/**/*.md"))


@pytest.mark.parametrize("blocked", ["active", "approval", "recovery", "socket"])
async def test_daily_does_not_rotate_active_paused_or_recoverable_turns(runtime, daily_env, blocked):
    session = daily_env.session
    message_id = await append(runtime, daily_env)
    if blocked == "active":
        async with runtime._admit_chat_turn(session["chat_id"]):
            assert (await daily_env.service().run_due(USER, now=MIDNIGHT))["status"] == "deferred"
    else:
        if blocked == "approval":
            await runtime.message_store.write_pending_approval(
                workspace_id=session["workspace_id"], chat_id=session["chat_id"],
                pending=PendingApproval(request_id="pending", user_message_id=message_id, wire_tool_calls=[], deferred_messages=[]),
            )
        elif blocked == "recovery":
            await runtime.recovery_store.create(RecoveryCheckpoint(
                request_id="pending", chat_id=session["chat_id"], workspace_id=session["workspace_id"],
                user_message_id=message_id, llm_id="test-model", history_revision="still-current", payload={}, state="waiting_for_connection",
            ))
        else:
            runtime.active_prompt_chat_ids = lambda: {session["chat_id"]}
        assert (await daily_env.service().run_due(USER, now=MIDNIGHT))["status"] == "deferred"
    assert daily_env.calls == []
    assert len(await runtime.message_store.list_segments(chat_id=session["chat_id"])) == 1


async def test_account_switch_while_summarizing_cannot_publish_the_old_owners_data(runtime, daily_env):
    await append(runtime, daily_env)

    async def switched(_request):
        runtime.settings.default_user_id = "other-user"
        return DailySummary(markdown="Old owner's private evidence", recap="Old context")

    with pytest.raises(PermissionError):
        await daily_env.service(summarize=switched).run_due(USER, now=MIDNIGHT)
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 1
    assert not list(Path(daily_env.session["workspace_root"]).glob("day-summaries/**/*.md"))


async def test_account_switch_while_reading_cannot_send_history_to_a_summary_model(runtime, daily_env, monkeypatch):
    await append(runtime, daily_env)
    read = runtime.message_store.read_ui_history

    async def switched_read(**kwargs):
        lines = await read(**kwargs)
        runtime.settings.default_user_id = "other-user"
        return lines

    monkeypatch.setattr(runtime.message_store, "read_ui_history", switched_read)
    with pytest.raises(PermissionError):
        await daily_env.service().run_due(USER, now=MIDNIGHT)
    assert daily_env.calls == []


async def test_daily_calendar_obeys_timezone_during_dst_transition(runtime, daily_env):
    await append(runtime, daily_env, at="2026-10-31T23:30:00-07:00")
    result = await daily_env.service().run_due(USER, now=datetime(2026, 11, 1, 7, 0, tzinfo=UTC))
    assert result["day"] == "2026-10-31"


async def test_empty_days_do_not_generate_model_requests_or_new_segments(runtime, daily_env):
    assert (await daily_env.service().run_due(USER, now=MIDNIGHT))["status"] == "not_due"
    assert daily_env.calls == []
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 1


async def test_accounts_sharing_a_reserved_workspace_have_separate_daily_inputs_and_files(runtime, daily_env):
    await append(runtime, daily_env, text="Owner one private evidence")
    runtime.settings.default_user_id = "other-user"
    await runtime.manager_thread.configure("other-user", enabled=True)
    other = await runtime.manager_thread.ensure_session("other-user", llm_id="test-model")
    assert other["workspace_id"] == daily_env.session["workspace_id"]
    await runtime.message_store.append_user_turn(
        workspace_id=other["workspace_id"], chat_id=other["chat_id"], content="Owner two secret",
        created_at="2026-10-28T14:00:00-07:00",
    )
    runtime.settings.default_user_id = USER
    first = await daily_env.service().run_due(USER, now=MIDNIGHT)
    assert "Owner two secret" not in Path(first["summary_path"]).read_text()
    assert "Owner two secret" not in str(daily_env.calls[0])
    runtime.settings.default_user_id = "other-user"
    second = await daily_env.service().run_due("other-user", now=MIDNIGHT)
    assert Path(first["summary_path"]).parent != Path(second["summary_path"]).parent
    assert "Owner two secret" in Path(second["summary_path"]).read_text()
    assert "Owner one private evidence" not in str(daily_env.calls[1])


async def test_parent_storage_root_is_used_inside_reserved_workspace(runtime, daily_env):
    await append(runtime, daily_env)
    owner_root = Path(daily_env.session["workspace_root"]) / "owners" / "test-user"
    async def storage_root(_user):
        return owner_root

    result = await daily_env.service(storage_root=storage_root).run_due(USER, now=MIDNIGHT)
    assert Path(result["summary_path"]) == owner_root / "day-summaries" / "2026-10-28.md"


async def test_daily_does_not_reread_completed_history_until_next_local_day(runtime, daily_env, monkeypatch):
    await append(runtime, daily_env)
    await daily_env.service().run_due(USER, now=MIDNIGHT)

    async def forbidden_read(**_kwargs):
        pytest.fail("A completed day must not rescan the entire Manager transcript every minute")

    monkeypatch.setattr(runtime.message_store, "read_ui_history", forbidden_read)
    assert (await daily_env.service().run_due(USER, now=MIDNIGHT))["status"] == "not_due"


async def test_observation_only_progress_cannot_invoke_daily_mutations(runtime, daily_env):
    await append(runtime, daily_env)
    token = observation_only.set(True)
    try:
        with pytest.raises(PermissionError, match="read-only"):
            await daily_env.service().run_due(USER, now=MIDNIGHT)
    finally:
        observation_only.reset(token)
    assert daily_env.calls == []


@pytest.mark.parametrize("activity_only", [False, True])
async def test_default_daily_summary_requests_have_no_tools(runtime, daily_env, monkeypatch, activity_only):
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import FunctionModel

    if activity_only:
        await runtime.message_store.append_runtime_activity(
            workspace_id=daily_env.session["workspace_id"], chat_id=daily_env.session["chat_id"],
            record={"message_id": "worker-outcome", "created_at": "2026-10-28T14:00:00-07:00",
                    "role": "system", "content": "Worker finished its review", "metadata": {"kind": "worker_outcome"}},
        )
    else:
        await append(runtime, daily_env)
    requests = []

    def respond(messages, info):
        assert info.function_tools == []
        requests.append(messages)
        return ModelResponse(parts=[TextPart("A tool-free daily summary and recap.")])

    async def build_model(_llm_id, **_kwargs):
        return FunctionModel(function=respond)

    async def context_window(_llm_id, **_kwargs):
        return 40000

    monkeypatch.setattr(runtime.llm_registry, "build_model", build_model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    result = await daily_env.service(summarize=None).run_due(USER, now=MIDNIGHT)
    assert result["status"] == "completed" and len(requests) == (1 if activity_only else 2)
    assert "A tool-free daily summary and recap." in Path(result["summary_path"]).read_text()


async def test_account_switch_during_model_build_prevents_daily_model_requests(runtime, daily_env, monkeypatch):
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import FunctionModel

    await append(runtime, daily_env)
    requests = []

    def respond(messages, _info):
        requests.append(messages)
        return ModelResponse(parts=[TextPart("Private summary")])

    async def build_model(_llm_id, **_kwargs):
        runtime.settings.default_user_id = "other-user"
        return FunctionModel(function=respond)

    async def context_window(_llm_id, **_kwargs):
        return 40000

    monkeypatch.setattr(runtime.llm_registry, "build_model", build_model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    with pytest.raises(PermissionError):
        await daily_env.service(summarize=None).run_due(USER, now=MIDNIGHT)
    assert requests == []


@pytest.mark.parametrize("selected_model, incognito, expected", [
    ("changed-model", False, "Current selected model"),
    ("test-model", True, "Private model with overlapping ID"),
])
async def test_daily_uses_current_manager_model_and_privacy_scope(
    runtime, daily_env, monkeypatch, selected_model, incognito, expected,
):
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import FunctionModel

    await append(runtime, daily_env)
    await runtime.chat_repository.update_chat(
        daily_env.session["chat_id"], user_id=USER,
        composer_preferences={"llm_id": selected_model, "incognito": incognito},
    )
    assert (await runtime.manager_thread.settings(USER)).llm_id == "test-model"
    scopes = []

    async def build_model(llm_id, *, incognito=False):
        scopes.append(("model", llm_id, incognito))
        text = expected if (llm_id, incognito) == (selected_model, incognito_expected) else "Wrong public or stale model"
        return FunctionModel(function=lambda _messages, _info: ModelResponse(parts=[TextPart(text)]))

    async def context_window(llm_id, *, incognito=False):
        scopes.append(("window", llm_id, incognito))
        return 40000

    incognito_expected = incognito
    monkeypatch.setattr(runtime.llm_registry, "build_model", build_model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    result = await daily_env.service(summarize=None).run_due(USER, now=MIDNIGHT)
    assert expected in Path(result["summary_path"]).read_text()
    assert scopes == [("model", selected_model, incognito), ("window", selected_model, incognito)]


async def test_daily_never_falls_back_from_an_unavailable_current_private_model(runtime, daily_env, monkeypatch):
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import FunctionModel

    await append(runtime, daily_env)
    await runtime.chat_repository.update_chat(
        daily_env.session["chat_id"], user_id=USER,
        composer_preferences={"llm_id": "unavailable", "incognito": True},
    )

    async def build_model(llm_id, *, incognito=False):
        if (llm_id, incognito) == ("unavailable", True):
            raise ValueError("Selected private model is unavailable")
        return FunctionModel(function=lambda _messages, _info: ModelResponse(parts=[TextPart("Unsafe fallback")]))

    async def context_window(_llm_id, **_kwargs):
        return 40000

    monkeypatch.setattr(runtime.llm_registry, "build_model", build_model)
    monkeypatch.setattr(runtime.llm_registry, "get_context_window", context_window)
    with pytest.raises(ValueError, match="private model is unavailable"):
        await daily_env.service(summarize=None).run_due(USER, now=MIDNIGHT)
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 1
    assert not list(Path(daily_env.session["workspace_root"]).glob("**/day-summaries/*.md"))


async def test_offline_backlog_preserves_each_active_day_and_skips_empty_days(runtime, daily_env):
    await append(runtime, daily_env, text="Monday's decision", at="2026-10-19T12:00:00-07:00")
    await append(runtime, daily_env, text="Wednesday's outcome", at="2026-10-21T12:00:00-07:00")
    first = await daily_env.service().run_due(USER, now=MIDNIGHT)
    second = await daily_env.service().run_due(USER, now=MIDNIGHT)
    assert [first["day"], second["day"]] == ["2026-10-19", "2026-10-21"]
    assert "Wednesday's outcome" not in Path(first["summary_path"]).read_text()
    assert "Wednesday's outcome" in Path(second["summary_path"]).read_text()
    assert (await daily_env.service().run_due(USER, now=MIDNIGHT))["status"] == "not_due"
    assert len(daily_env.calls) == 2


async def test_context_updates_after_publication_do_not_erase_daily_idempotence(runtime, daily_env, monkeypatch):
    await append(runtime, daily_env)
    rotate = runtime.message_store.rotate_segment_fingerprinted

    async def after_commit(**kwargs):
        await rotate(**kwargs)
        raise RuntimeError("Process stopped before the completion receipt")

    with monkeypatch.context() as patch:
        patch.setattr(runtime.message_store, "rotate_segment_fingerprinted", after_commit)
        with pytest.raises(RuntimeError, match="completion receipt"):
            await daily_env.service().run_due(USER, now=MIDNIGHT)
    await runtime.message_store.update_latest_segment_context(
        chat_id=daily_env.session["chat_id"], tokens=50, source="usage",
        context_window=40000, llm_id="test-model", harness_mode="edit",
    )
    result = await daily_env.service().run_due(USER, now=MIDNIGHT)
    assert result["segment_seq"] == 1 and len(daily_env.calls) == 1


async def test_history_changed_during_summary_publication_is_not_rotated(runtime, daily_env, monkeypatch):
    from local_runtime.manager import daily as module

    await append(runtime, daily_env)
    entered, release = threading.Event(), threading.Event()
    write = module._write_markdown

    def paused_write(*args):
        entered.set()
        assert release.wait(3)
        return write(*args)

    monkeypatch.setattr(module, "_write_markdown", paused_write)
    task = asyncio.create_task(daily_env.service().run_due(USER, now=MIDNIGHT))
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        await append(runtime, daily_env, text="New outcome arrived during publication", at="2026-10-29T00:00:00-07:00")
    finally:
        release.set()
    assert (await task)["status"] == "deferred"
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 1
    assert "New outcome arrived during publication" in await active_text(runtime, daily_env)


async def test_fresh_runtime_recovers_a_published_daily_segment_without_another_model_call(
    runtime, daily_env, tmp_db, tmp_session_factory, monkeypatch,
):
    from local_runtime.chat.sessions import SessionManager

    await append(runtime, daily_env)
    rotate = runtime.message_store.rotate_segment_fingerprinted

    async def after_commit(**kwargs):
        await rotate(**kwargs)
        raise RuntimeError("Process stopped after SQL publication")

    with monkeypatch.context() as patch:
        patch.setattr(runtime.message_store, "rotate_segment_fingerprinted", after_commit)
        with pytest.raises(RuntimeError, match="SQL publication"):
            await daily_env.service().run_due(USER, now=MIDNIGHT)
    restored = SessionManager(runtime.settings, tmp_db, session_factory=tmp_session_factory)

    async def forbidden_summary(_request):
        pytest.fail("A published recap must survive Runtime reconstruction")

    try:
        result = await ManagerDaily(restored.manager_thread, summarize=forbidden_summary).run_due(USER, now=MIDNIGHT)
        assert result["status"] == "completed" and result["segment_seq"] == 1
        assert Path(result["summary_path"]).exists()
        assert len(await restored.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 2
    finally:
        await restored.close_all()


async def test_summarizing_does_not_block_a_new_manager_prompt_and_stale_recap_is_not_published(runtime, daily_env):
    await append(runtime, daily_env)
    entered, release = asyncio.Event(), asyncio.Event()

    async def slow_summary(_request):
        entered.set()
        await release.wait()
        return DailySummary(markdown="Previous day", recap="Old context")

    summarizing = asyncio.create_task(daily_env.service(summarize=slow_summary).run_due(USER, now=MIDNIGHT))
    arriving = None
    try:
        await asyncio.wait_for(entered.wait(), 2)

        async def user_prompt():
            async with runtime._admit_chat_turn(daily_env.session["chat_id"]):
                await append(runtime, daily_env, text="Fresh user decision", at="2026-10-29T00:00:01-07:00")

        arriving = asyncio.create_task(user_prompt())
        done, _ = await asyncio.wait({arriving}, timeout=1)
        assert arriving in done, "A read-only summary must not hold the Manager's prompt-admission lock"
        await arriving
    finally:
        release.set()
        if arriving is not None:
            await asyncio.gather(arriving, return_exceptions=True)
    result = await summarizing
    assert result["status"] == "deferred"
    assert len(await runtime.message_store.list_segments(chat_id=daily_env.session["chat_id"])) == 1
    assert "Fresh user decision" in await active_text(runtime, daily_env)
