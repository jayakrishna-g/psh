import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.manager.archives import (
    WorkspaceArchived,
    archive_state,
    register_workspace,
    workspace_archived,
)
from local_runtime.schemas.workspace import WorkspaceCreateRequest


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    yield manager
    await manager.close_all()


@pytest.mark.parametrize("new_key", [None, "other-client", "ssh://host/project"])
async def test_archive_guard_resolves_the_same_project_as_registration(runtime, tmp_path, new_key):
    workspace = await runtime.workspace_store.upsert(str(tmp_path), workspace_key="original-client")
    await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id="test-user")
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    with pytest.raises(WorkspaceArchived, match="archived"):
        await register_workspace(runtime.manager_thread, "test-user", WorkspaceCreateRequest(
            workspace_root=str(tmp_path), workspace_key=new_key,
        ))
    assert (await runtime.workspace_store.get(workspace.id)).workspace_key == "original-client"


async def test_explicit_restore_with_another_client_key_keeps_history_and_clears_archive(runtime, tmp_path):
    workspace = await runtime.workspace_store.upsert(str(tmp_path), workspace_key="original-client")
    chat = await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id="test-user")
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    revision = await archive_state(runtime.manager_thread, "test-user", workspace.id)
    restored = await register_workspace(runtime.manager_thread, "test-user", WorkspaceCreateRequest(
        workspace_root=str(tmp_path), workspace_key="other-client", restore_archived=True,
        expected_archive_updated_at=revision["updated_at"],
    ))
    assert restored.id == workspace.id
    assert not await workspace_archived(runtime, "test-user", workspace.id)
    assert await runtime.store.get_chat_ownership(chat.chat_id) == ("test-user", restored.id)


async def test_internal_registration_does_not_reuse_an_archived_project(runtime, tmp_path):
    workspace = await runtime.workspace_store.upsert(str(tmp_path), workspace_key="project")
    await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id="test-user")
    await runtime.manager_thread.sync_workspace_archive("test-user", workspace.id, archived=True)
    internal = await register_workspace(runtime.manager_thread, "test-user", WorkspaceCreateRequest(
        workspace_root=str(tmp_path), workspace_key="cairnly-internal:review-test",
    ))
    assert internal.id != workspace.id
    assert await workspace_archived(runtime, "test-user", workspace.id)
