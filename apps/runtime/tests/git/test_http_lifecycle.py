from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Depends, FastAPI
from local_runtime.chat.sessions import ActiveWorkspaceAgentsError
from local_runtime.deps import (
    get_session_manager_optional,
    get_workspace_registry,
    get_workspace_store,
    require_auth_token,
)
from local_runtime.git.http_router import catalog_router, router
from local_runtime.persistence.sql.workspace_store import WorkspaceStore


@pytest.mark.asyncio
async def test_authenticated_catalog_and_worktree_lifecycle(repo, tmp_path, tmp_session_factory):
    (repo.root / "file").write_text("base\n")
    repo.commit("initial", all_files=True)
    store = WorkspaceStore(tmp_session_factory)
    source = await store.upsert(str(repo.root))
    app = FastAPI()
    app.state.expected_auth_token = "test-token"
    app.dependency_overrides[get_workspace_store] = lambda: store
    app.dependency_overrides[get_session_manager_optional] = lambda: None

    async def dispose(*args):
        return False

    app.dependency_overrides[get_workspace_registry] = lambda: SimpleNamespace(dispose=dispose)
    app.include_router(router, dependencies=[Depends(require_auth_token)])
    app.include_router(catalog_router, dependencies=[Depends(require_auth_token)])
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://runtime.test"
    ) as client:
        assert (await client.post("/api/git/repositories", json={})).status_code == 401
        client.headers["Authorization"] = "Bearer test-token"
        result = await client.post("/api/git/repositories", json={"workspaceIds": [source.id]})
        assert result.status_code == 200
        assert result.json()["workspaces"][0]["identity"]["root"] == str(repo.root)
        prefix = f"/api/workspaces/{source.id}/git"
        revision = repo.head_commit()
        files = await client.get(prefix + "/commit-files", params={"commit": revision})
        assert files.status_code == 200
        assert files.json() == [{"path": "file", "status": "A"}]
        patch = await client.get(
            prefix + "/commit-patch", params={"commit": revision, "path": "file"}
        )
        assert patch.status_code == 200
        assert "+base" in patch.json()["patch"]
        assert (
            await client.get(
                prefix + "/commit-patch", params={"commit": revision, "path": "missing"}
            )
        ).status_code == 400

        request = {"workspaceName": "API", "branchName": "api", "location": str(tmp_path / "api")}
        # Workspace lifecycle routes must never silently act on the parent
        # repository when a client selects a nested repository.
        assert (
            await client.post(prefix + "/worktree-workspaces?repositoryPath=nested", json=request)
        ).status_code == 422
        assert (
            await client.post(
                prefix + "/worktree-workspaces", json={**request, "args": ["--force"]}
            )
        ).status_code == 422
        created = await client.post(prefix + "/worktree-workspaces", json=request)
        assert created.status_code == 200, created.text
        assert not created.json()["gitWorktree"]["locked"]
        assert (await store.get(created.json()["workspaceId"])).worktree["branch"] == "api"
        assert len((await client.get(prefix + "/worktrees")).json()) == 2
        assert (
            await client.post(prefix + "/worktrees/remove", json={"path": str(tmp_path / "api")})
        ).status_code == 204
        assert not (tmp_path / "api").exists()
        assert (
            await client.post(
                prefix + "/worktrees/remove", json={"path": str(repo.root), "force": True}
            )
        ).status_code == 400


@pytest.mark.asyncio
async def test_managed_worktree_routes_need_no_source_workspace(
    repo, tmp_path, tmp_session_factory, monkeypatch
):
    from local_runtime.git.lifecycle import WorktreeLifecycle

    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    (repo.root / "file").write_text("base\n")
    repo.commit("initial", all_files=True)
    store = WorkspaceStore(tmp_session_factory)
    source = await store.upsert(str(repo.root))
    created = await WorktreeLifecycle(store, home=home).create(
        source.id, {"workspaceName": "Managed", "branchName": "managed"}
    )
    tree = created["workspaceRoot"]

    class Manager:
        # One agent is working in the worktree's project, and its turn is slow to stop.
        stuck = True

        def active_agents(self, workspace_id):
            return [("agent", "turn")] if workspace_id == created["workspaceId"] else []

        async def quiesce_workspace(self, workspace_id, *, force):
            if not force:
                raise ActiveWorkspaceAgentsError(workspace_id, 1)
            if self.stuck:
                raise TimeoutError("Timed out waiting for 1 active turn(s) to stop.")
            return 0

    manager = Manager()
    app = FastAPI()
    app.state.expected_auth_token = "test-token"
    app.dependency_overrides[get_workspace_store] = lambda: store
    app.dependency_overrides[get_session_manager_optional] = lambda: manager

    async def dispose(*args):
        return False

    app.dependency_overrides[get_workspace_registry] = lambda: SimpleNamespace(dispose=dispose)
    app.include_router(catalog_router, dependencies=[Depends(require_auth_token)])
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://runtime.test",
        headers={"Authorization": "Bearer test-token"},
    ) as client:
        status = await client.post("/api/git/managed-worktrees/status", json={"path": tree})
        assert status.status_code == 200
        assert status.json()["branch"] == "managed"
        assert status.json()["activeAgentCount"] == 1
        outside = await client.post("/api/git/managed-worktrees/remove", json={"path": str(repo.root)})
        assert outside.status_code == 400
        # Force alone does not stop the agent; a turn that won't stop keeps the worktree.
        busy = await client.post("/api/git/managed-worktrees/remove", json={"path": tree, "force": True})
        assert busy.status_code == 409
        stuck = await client.post(
            "/api/git/managed-worktrees/remove", json={"path": tree, "force": True, "stopAgents": True}
        )
        assert stuck.status_code == 409
        assert Path(tree).is_dir()
        manager.stuck = False
        removed = await client.post(
            "/api/git/managed-worktrees/remove", json={"path": tree, "force": True, "stopAgents": True}
        )
        assert removed.status_code == 204
    assert not Path(tree).exists()
