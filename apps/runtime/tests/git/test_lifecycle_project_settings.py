import pytest
from local_runtime.git import lifecycle as lifecycle_module
from local_runtime.git.lifecycle import WorktreeLifecycle
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.workspace.project_settings import merge_project_settings, read_project_settings

APPEARANCE = {"icon": "rocket", "color": "blue"}


@pytest.fixture
async def source_workspace(repo, tmp_session_factory):
    (repo.root / "file").write_text("base\n")
    repo.commit("initial", all_files=True)
    store = WorkspaceStore(tmp_session_factory)
    return store, await store.upsert(str(repo.root))


@pytest.mark.asyncio
async def test_worktree_creation_always_imports_project_settings(source_workspace, tmp_path):
    store, source = source_workspace
    data_root = tmp_path / "data"
    merge_project_settings(data_root, source.id, {"label": "cairnly", "appearance": APPEARANCE})
    service = WorktreeLifecycle(store, home=tmp_path / "home", data_root=data_root)
    result = await service.create(source.id, {"workspaceName": "cairnly-grizzly", "branchName": "cairnly-grizzly"})
    assert not result["warnings"]
    assert read_project_settings(data_root, result["workspaceId"]) == {
        "appearance": APPEARANCE,
        "version": 1,
    }


@pytest.mark.asyncio
async def test_a_failed_import_only_warns(source_workspace, tmp_path, monkeypatch):
    store, source = source_workspace

    def fail(*args):
        raise OSError("disk full")

    monkeypatch.setattr(lifecycle_module, "import_project_settings", fail)
    service = WorktreeLifecycle(store, home=tmp_path / "home", data_root=tmp_path / "data")
    result = await service.create(source.id, {"workspaceName": "cairnly-otter", "branchName": "cairnly-otter"})
    assert await store.get(result["workspaceId"])
    assert any("Project settings were not copied" in warning for warning in result["warnings"])
