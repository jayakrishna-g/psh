from __future__ import annotations

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.workspace.project_settings import merge_project_settings


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    runtime = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await runtime.manager_thread.configure("test-user", enabled=True)
    yield runtime
    await runtime.close_all()


async def register_tree(runtime, tmp_path):
    service = runtime.manager_thread
    source = await service.create_workspace("test-user", str(tmp_path / "source"), name="Source")
    tree = await service.create_workspace("test-user", str(tmp_path / "topic"), name="Topic")
    descriptor = {
        "sourceWorkspaceId": source["id"],
        "sourceWorkspaceRoot": source["workspace_root"],
        "gitCommonDir": str(tmp_path / "source" / ".git"),
        "branchName": "feature/topic",
        "baseRef": "a" * 40,
        "path": tree["workspace_root"],
        "creationId": "private provenance",
        "privateExtra": "should not be projected",
    }
    await runtime.workspace_store.set_worktree(tree["id"], descriptor)
    merge_project_settings(runtime.settings.resolved_data_dir, tree["id"], {
        "appearance": {"icon": "git-branch", "color": "teal", "privateExtra": "not appearance"},
        "defaults": {"privateExtra": "not navigation"},
    })
    return source, tree


@pytest.mark.parametrize("archived", [False, True])
async def test_navigation_retains_desktop_identity_for_unseen_active_and_archived_worktrees(runtime, tmp_path, archived):
    _source, tree = await register_tree(runtime, tmp_path)
    if archived:
        await runtime.manager_thread.archive_workspace("test-user", tree["id"])
    # Recycle/navigation reconciliation must work with the feature switched off.
    await runtime.manager_thread.configure("test-user", enabled=False)
    changes = await runtime.manager_thread.navigation_changes("test-user")
    change = next(item for item in changes if item["id"] == tree["id"])
    assert change["deleted"] is archived
    assert change.get("appearance") == {"icon": "git-branch", "color": "teal"}
    assert change.get("worktree") == {
        "sourceWorkspaceId": _source["id"],
        "sourceWorkspaceRoot": str(tmp_path / "source"),
        "gitCommonDir": str(tmp_path / "source" / ".git"),
        "branch": "feature/topic",
        "baseRef": "a" * 40,
        "path": str(tmp_path / "topic"),
    }
    assert "privateExtra" not in str(change)
    assert "private provenance" not in str(change)


async def test_navigation_omits_provenance_that_points_to_a_foreign_source(runtime, tmp_path):
    source, tree = await register_tree(runtime, tmp_path)
    await runtime.store.create_chat(user_id="other-user", workspace_id=source["id"])
    changes = await runtime.manager_thread.navigation_changes("test-user")
    assert all(item["id"] != source["id"] for item in changes)
    change = next(item for item in changes if item["id"] == tree["id"])
    assert change.get("worktree") is None
    assert source["workspace_root"] not in str(change)
    assert change.get("appearance") == {"icon": "git-branch", "color": "teal"}


@pytest.mark.parametrize("field,value", [("sourceWorkspaceId", []), ("path", None), ("sourceWorkspaceRoot", {}), ("branchName", [])])
async def test_navigation_omits_malformed_legacy_worktree_provenance(runtime, tmp_path, field, value):
    _source, tree = await register_tree(runtime, tmp_path)
    row = await runtime.workspace_store.get(tree["id"])
    await runtime.workspace_store.set_worktree(tree["id"], {**row.worktree, field: value})
    change = next(item for item in await runtime.manager_thread.navigation_changes("test-user") if item["id"] == tree["id"])
    assert change.get("worktree") is None
    assert change.get("appearance") == {"icon": "git-branch", "color": "teal"}
