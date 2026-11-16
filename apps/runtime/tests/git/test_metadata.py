from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient
from local_runtime.git.catalog import repository_catalog
from local_runtime.git.metadata import WorktreeMetadata
from local_runtime.git.service import GitRepository
from local_runtime.persistence.sql.models import WorkspaceModel
from local_runtime.persistence.sql.workspace_store import WorkspaceStore


@pytest.fixture
async def metadata(repo, tmp_session_factory, tmp_path):
    (repo.root / "file").write_text("base\n")
    repo.commit("seed", all_files=True)
    store = WorkspaceStore(tmp_session_factory)
    source = await store.upsert(str(repo.root), workspace_key="local://primary")
    path = tmp_path / "linked"
    repo.run(["worktree", "add", "-b", "feature", str(path)])
    row = await store.upsert(str(path), workspace_key="ssh://legacy")
    legacy = {
        "sourceWorkspaceId": "old-desktop-id",
        "sourceWorkspaceRoot": str(repo.root),
        "gitCommonDir": str(repo.common_dir),
        "path": str(path),
        "branch": "old-branch",
        "baseRef": "main",
    }
    return store, source, row, legacy


@pytest.mark.asyncio
async def test_adoption_verifies_git_and_resolves_runtime_source_without_mutating_files(metadata):
    store, source, row, legacy = metadata
    path = Path(row.workspace_root)
    (path / "file").write_text("unsaved\n")
    (path / "untracked").write_text("keep")
    result = await WorktreeMetadata(store).adopt(row.id, legacy)
    assert result["status"] == "adopted"
    descriptor = result["worktree"]
    assert descriptor["sourceWorkspaceId"] == source.id
    assert descriptor["branch"] == "feature"
    assert descriptor["baseRef"] == GitRepository(path).head_commit()
    assert descriptor["worktreeId"]
    assert (path / "file").read_text() == "unsaved\n"
    assert (path / "untracked").read_text() == "keep"
    assert (await WorktreeMetadata(store).adopt(row.id, {**legacy, "baseRef": "untrusted"}))[
        "status"
    ] == "already_owned"
    assert (await store.get(row.id)).workspace_key == "ssh://legacy"


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["path", "gitCommonDir", "sourceWorkspaceRoot"])
async def test_obsolete_desktop_metadata_cannot_mark_an_unrelated_worktree(metadata, field):
    store, _, row, legacy = metadata
    result = await WorktreeMetadata(store).adopt(row.id, {**legacy, field: "/different/repository"})
    assert result == {"status": "obsolete", "worktree": None}
    assert (await store.get(row.id)).worktree is None


@pytest.mark.asyncio
async def test_catalog_updates_branch_and_drops_provenance_after_recreation(metadata):
    store, _, row, legacy = metadata
    await WorktreeMetadata(store).adopt(row.id, legacy)
    repo = GitRepository(row.workspace_root)
    repo.create_branch("changed")
    repo.checkout("changed")
    state = (await repository_catalog(store, [row.id]))["workspaces"][0]
    assert state["worktree"]["branch"] == "changed"
    assert (await store.get(row.id)).worktree["branch"] == "feature"
    source = GitRepository(legacy["sourceWorkspaceRoot"])
    # Windows cannot remove a process's working directory. Simulate external
    # removal from the surviving main repository on every platform.
    source.run(["worktree", "remove", "--", row.workspace_root])
    source.run(["worktree", "add", "--", row.workspace_root, "feature"])
    state = (await repository_catalog(store, [row.id]))["workspaces"][0]
    assert state["identity"]["isWorktree"]
    assert state["worktree"] is None


@pytest.mark.asyncio
async def test_catalog_shares_provenance_without_merging_existing_keyed_history(
    metadata, tmp_session_factory
):
    store, source, row, legacy = metadata
    # A folder resolves to one workspace whatever key registers it...
    assert (await store.upsert(row.workspace_root, workspace_key="local://other")).id == row.id
    # ...but rows from when the key decided identity retain their IDs and chats.
    async with tmp_session_factory() as session:
        session.add(
            WorkspaceModel(
                id="ws_desktop0001",
                workspace_root=row.workspace_root,
                workspace_key="local://desktop",
                cwd=row.workspace_root,
                client_context={},
            )
        )
        await session.commit()
    desktop = await store.get("ws_desktop0001")
    adopted = await WorktreeMetadata(store).adopt(row.id, legacy)
    attached = await store.upsert(row.workspace_root, workspace_key="local://desktop")
    assert attached.id == desktop.id
    state = (await repository_catalog(store, [desktop.id]))["workspaces"][0]
    assert state["worktree"] == adopted["worktree"]
    assert state["worktree"]["sourceWorkspaceId"] == source.id
    assert (await store.get(row.id)).id == row.id
    assert (await store.get(desktop.id)).workspace_key == "local://desktop"


@pytest.mark.asyncio
async def test_adoption_failure_keeps_legacy_retryable_and_never_touches_git(metadata, monkeypatch):
    store, _, row, legacy = metadata

    async def fail(*args):
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(store, "set_worktree", fail)
    with pytest.raises(RuntimeError, match="database unavailable"):
        await WorktreeMetadata(store).adopt(row.id, legacy)
    assert (await store.get(row.id)).worktree is None
    assert GitRepository(row.workspace_root).identity()["branch"] == "feature"


@pytest.mark.asyncio
async def test_unresolvable_legacy_base_is_not_stored_as_current_state(metadata):
    store, _, row, legacy = metadata
    result = await WorktreeMetadata(store).adopt(
        row.id, {**legacy, "baseRef": "--output=/tmp/unsafe"}
    )
    assert result["status"] == "adopted"
    assert result["worktree"]["baseRef"] is None


@pytest.mark.asyncio
async def test_adoption_contract_requires_registered_workspace_and_forbids_extra_paths(metadata):
    from fastapi import FastAPI
    from local_runtime.deps import get_workspace_store
    from local_runtime.git.http_router import router

    store, _, row, legacy = metadata
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_workspace_store] = lambda: store
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://runtime") as client:
        url = f"/api/workspaces/{row.id}/git/worktree-metadata/adopt"
        assert (await client.post(url, json={**legacy, "creationId": "forged"})).status_code == 422
        assert (
            await client.post("/api/workspaces/missing/git/worktree-metadata/adopt", json=legacy)
        ).status_code == 404
        response = await client.post(url, json=legacy)
        assert response.status_code == 200
        assert response.json()["worktree"]["sourceWorkspaceId"] != "old-desktop-id"
