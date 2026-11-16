"""Manager worker controls reuse ordinary preferences and preserve identities."""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.manager.context import observation_only
from tests.manager import test_manager_service as fixtures

runtime = fixtures.runtime
USER = "test-user"


@pytest.fixture
async def configured(runtime, tmp_path):
    service = runtime.manager_thread
    await service.configure(USER, enabled=True)
    session = await service.ensure_session(USER, llm_id="test-model")
    workspace = await service.create_workspace(USER, str(tmp_path / "worker"))
    worker = await service.create_chat(USER, workspace["id"], title="Worker")
    return service, session, workspace, worker


async def test_new_workers_default_to_auto_without_changing_their_model(configured, runtime):
    _service, _session, _workspace, worker = configured
    chat = await runtime.store.get_chat_by_id(worker["chat_id"])
    preferences = chat.metadata["composer_preferences"]
    assert preferences["mode"] == "edit"
    assert preferences["auto_mode"] is True
    assert preferences["llm_id"] == "test-model"


@pytest.mark.parametrize("mode,harness_mode,automatic", [
    ("auto", "edit", True), ("plan", "plan", False),
    ("edit", "edit", False), ("dangerous-edit", "dangerous-edit", False),
])
async def test_manager_changes_worker_modes_through_normal_preferences(
    configured, runtime, mode, harness_mode, automatic,
):
    service, _session, _workspace, worker = configured
    result = await service.update_chat(USER, worker["chat_id"], mode=mode)
    chat = await runtime.store.get_chat_by_id(worker["chat_id"])
    preferences = chat.metadata["composer_preferences"]
    assert preferences["mode"] == harness_mode
    assert preferences["auto_mode"] is automatic
    assert preferences["llm_id"] == "test-model"
    assert result["chat_id"] == worker["chat_id"]
    assert result["composer_preferences"] == preferences


async def test_observation_cannot_change_worker_mode(configured, runtime):
    service, _session, _workspace, worker = configured
    token = observation_only.set(True)
    try:
        with pytest.raises(PermissionError):
            await service.update_chat(USER, worker["chat_id"], mode="edit")
    finally:
        observation_only.reset(token)
    chat = await runtime.store.get_chat_by_id(worker["chat_id"])
    assert chat.metadata["composer_preferences"]["auto_mode"] is True


async def test_manager_workspace_files_are_private_per_authenticated_user(configured, runtime, monkeypatch):
    service, first_session, _workspace, _worker = configured
    first = await service.storage_root(USER)

    async def other_identity(**_kwargs):
        return "second-user", "second@example.invalid"

    monkeypatch.setattr(runtime.auth, "effective_identity", other_identity)
    await service.configure("second-user", enabled=True)
    second_session = await service.ensure_session("second-user", llm_id="test-model")
    second = await service.storage_root("second-user")
    assert first != second
    assert first.is_dir() and second.is_dir()
    assert first_session["chat_id"] != second_session["chat_id"]
    assert first.is_relative_to(Path(first_session["workspace_root"]).resolve())
    assert second.is_relative_to(Path(second_session["workspace_root"]).resolve())
    with pytest.raises(PermissionError):
        await service.storage_root(USER)


async def test_unknown_goal_dispatch_preserves_feedback_watch_and_review_receipt(configured, runtime, monkeypatch):
    from local_runtime.persistence.sql.models import RuntimeMetadataModel
    from sqlalchemy import select

    service, _session, _workspace, worker = configured
    monkeypatch.setattr(service.controls, "_require_bound", lambda: None)

    async def unknown(*_args, **_kwargs):
        return {"accepted": None, "needs_review": True, "status": "needs_review"}

    monkeypatch.setattr(service.controls, "start_goal", unknown)
    result = await service.start_goal(USER, worker["chat_id"], "Verify", action_id="uncertain-goal")
    assert result["needs_review"]
    async with runtime.session_factory() as session:
        watch = await session.scalar(select(RuntimeMetadataModel.key).where(
            RuntimeMetadataModel.key.startswith("manager-dispatch-watch:" + worker["chat_id"] + ":", autoescape=True),
        ))
    assert watch is not None
    receipts = await service.list_actions(USER)
    assert next(item for item in receipts["actions"] if item["action_id"] == "uncertain-goal")["state"] == "needs_review"
