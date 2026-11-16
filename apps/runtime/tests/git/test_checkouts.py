import asyncio
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Depends, FastAPI
from local_runtime.chat.sessions import ActiveWorkspaceAgentsError
from local_runtime.deps import (
    get_session_manager_optional,
    get_settings,
    get_workspace_registry,
    get_workspace_store,
    require_auth_token,
)
from local_runtime.git.checkouts import MrCheckouts
from local_runtime.git.clone import clone_repository
from local_runtime.git.http_router import catalog_router
from local_runtime.git.service import GitError, GitRepository, run_git
from local_runtime.git.worktrees import GitWorktrees
from local_runtime.persistence.sql.workspace_store import WorkspaceStore


@pytest.fixture
async def checkout(gitlab, repo, tmp_path, tmp_session_factory):
    clone, requests, _ = gitlab
    bare = tmp_path / "http/group/project.git"
    run_git(bare, ["update-ref", "refs/heads/feature", repo.head_commit()])
    run_git(bare, ["update-ref", "refs/merge-requests/7/head", repo.head_commit()])
    run_git(bare, ["update-server-info"])
    store = WorkspaceStore(tmp_session_factory)
    service = MrCheckouts(store, tmp_path / "runtime/mr-checkouts", home=tmp_path / "home")
    request = {
        "projectId": 42,
        "mrIid": 7,
        "cloneUrl": clone["cloneUrl"],
        "token": clone["token"],
        "sourceBranch": "feature",
    }
    return service, request, bare


def publish(repo, bare, text="remote update"):
    (repo.root / "remote.txt").write_text(text)
    repo.commit(text, all_files=True)
    run_git(repo.root, ["push", str(bare), "HEAD:refs/merge-requests/7/head"])
    run_git(bare, ["update-server-info"])


def local_commit(result):
    target = GitRepository(result["worktreePath"])
    target.run(["config", "user.name", "Runtime Test"])
    target.run(["config", "user.email", "runtime@example.test"])
    (target.root / "local.txt").write_text("valuable local work")
    target.commit("local work", all_files=True)
    return target


@pytest.mark.asyncio
async def test_stale_unrelated_checkout_does_not_block_healthy_operations(checkout):
    service, request, _ = checkout
    result = await service.start(request)
    stale = service.root / "wt" / "999-999"
    stale.mkdir()
    (stale / ".git").write_text("gitdir: /missing/cache/worktrees/stale\n")
    assert (await service.list(url=request["cloneUrl"]))[0]["checkoutId"] == result["checkoutId"]
    assert (await service.start(request))["checkoutId"] == result["checkoutId"]
    await service.remove(result["checkoutId"])
    assert stale.is_dir()
    assert (stale / ".git").is_file()


@pytest.mark.asyncio
async def test_mr_clone_register_refresh_remove_and_reopen_preserves_workspace_history(
    checkout, repo
):
    service, request, bare = checkout
    result = await service.start(request)
    row = await service.store.get(result["workspaceId"])
    assert row.worktree["mergeRequest"]["mrIid"] == 7
    assert result["fetchedFrom"] == "mr-ref"
    assert len(await service.store.list()) == 1  # Internal clone cache is hidden.
    assert (await service.list(url=request["cloneUrl"]))[0]["checkoutId"] == result["checkoutId"]
    assert request["token"] not in (Path(result["cacheRepoPath"]) / ".git/config").read_text()
    publish(repo, bare)
    updated = await service.start(request)
    assert updated["workspaceId"] == result["workspaceId"]
    assert (Path(result["worktreePath"]) / "remote.txt").read_text() == "remote update"
    await service.remove(result["checkoutId"])
    assert not Path(result["worktreePath"]).exists()
    assert (await service.store.get(row.id)).id == row.id
    reopened = await service.start(request)
    assert reopened["workspaceId"] == row.id
    assert reopened["checkoutId"] != result["checkoutId"]
    with pytest.raises(KeyError):
        await service.remove(result["checkoutId"])
    assert Path(reopened["worktreePath"]).exists()


@pytest.mark.asyncio
async def test_refresh_keeps_local_commits_and_refuses_divergent_history(checkout, repo):
    service, request, bare = checkout
    result = await service.start(request)
    target = local_commit(result)
    head = target.head_commit()
    assert (await service.start(request))["checkoutId"] == result["checkoutId"]
    assert target.head_commit() == head
    with pytest.raises(GitError, match="local commits"):
        await service.remove(result["checkoutId"])
    publish(repo, bare)
    with pytest.raises(GitError, match="diverged"):
        await service.start(request)
    assert target.head_commit() == head
    assert (target.root / "local.txt").read_text() == "valuable local work"


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["tracked", "untracked", "ignored", "locked"])
async def test_refresh_and_cleanup_preserve_dirty_ignored_and_locked_worktrees(checkout, kind):
    service, request, _ = checkout
    result = await service.start(request)
    target = GitRepository(result["worktreePath"])
    if kind == "tracked":
        (target.root / "hello.py").write_text("modified")
    elif kind == "untracked":
        (target.root / "scratch").write_text("untracked")
    elif kind == "ignored":
        (target.common_dir / "info/exclude").write_text("private\n")
        (target.root / "private").write_text("ignored")
    else:
        target.run(["worktree", "lock", "--", str(target.root)])
    before = target.status(True)
    with pytest.raises(GitError, match="locked|preserved"):
        await service.start(request)
    with pytest.raises(GitError, match="locked|preserved"):
        await service.remove(result["checkoutId"])
    assert target.root.is_dir() and target.status(True) == before


@pytest.mark.asyncio
async def test_active_agents_block_refresh_and_removal_including_nested_workspaces(checkout):
    service, request, _ = checkout
    result = await service.start(request)
    nested = Path(result["worktreePath"]) / "nested"
    nested.mkdir()
    row = await service.store.upsert(str(nested))
    calls = []

    class Manager:
        async def quiesce_workspace(self, workspace_id, *, force):
            calls.append((workspace_id, force))
            if workspace_id == row.id:
                raise ActiveWorkspaceAgentsError(workspace_id, 1)

    service.lifecycle.manager = Manager()
    with pytest.raises(ActiveWorkspaceAgentsError):
        await service.start(request)
    with pytest.raises(ActiveWorkspaceAgentsError):
        await service.remove(result["checkoutId"])
    assert (row.id, False) in calls
    assert Path(result["worktreePath"]).exists()


@pytest.mark.asyncio
async def test_mr_ref_absence_is_the_only_source_branch_fallback(checkout, monkeypatch):
    service, request, bare = checkout
    run_git(bare, ["update-ref", "-d", "refs/merge-requests/7/head"])
    run_git(bare, ["update-server-info"])
    result = await service.start(request)
    assert result["fetchedFrom"] == "source-branch"
    from local_runtime.git import checkouts

    original = checkouts.network_git
    calls = []

    def record(root, args, *rest, **kwargs):
        calls.append(args)
        return original(root, args, *rest, **kwargs)

    monkeypatch.setattr(checkouts, "network_git", record)
    with pytest.raises(GitError):
        await service.start({**request, "token": "incorrect-test-credential"})
    assert len(calls) == 1 and calls[0][0] == "ls-remote"


@pytest.mark.asyncio
async def test_checkout_without_source_branch_is_detached_and_updates_safely(checkout, repo):
    service, request, bare = checkout
    result = await service.start({**request, "sourceBranch": None})
    assert GitRepository(result["worktreePath"]).identity()["detached"]
    publish(repo, bare)
    await service.start({**request, "sourceBranch": None})
    assert (Path(result["worktreePath"]) / "remote.txt").exists()


@pytest.mark.asyncio
async def test_legacy_checkout_discovery_reuse_and_credential_migration(checkout, tmp_path):
    service, request, _ = checkout
    root = tmp_path / "old-electron/mr-checkouts"
    cache = root / "repo-cache/42"
    repo = clone_repository(request["cloneUrl"], cache, request["token"], detach=True)
    repo.run(
        [
            "remote",
            "set-url",
            "origin",
            request["cloneUrl"].replace("://", f"://oauth2:{request['token']}@"),
        ]
    )
    destination = root / "wt/42-7"
    GitWorktrees(repo).create(str(destination), "feature", "HEAD")
    locations = await service.list(str(root), request["cloneUrl"])
    assert locations[0]["worktreePath"] == str(destination)
    assert request["token"] not in str(locations)
    result = await service.start({**request, "legacyRoot": str(root)})
    assert result["worktreePath"] == str(destination)
    assert request["token"] not in (cache / ".git/config").read_text()
    await service.remove(result["checkoutId"], str(root))
    assert not destination.exists() and cache.exists()


@pytest.mark.asyncio
async def test_clone_identity_separates_equal_project_ids_and_concurrent_start_reuses_checkout(
    checkout, tmp_path
):
    service, request, bare = checkout
    alternate = tmp_path / "http/other/repo.git"
    alternate.parent.mkdir()
    run_git(tmp_path, ["clone", "--bare", str(bare), str(alternate)])
    run_git(
        alternate,
        [
            "update-ref",
            "refs/merge-requests/7/head",
            GitRepository(tmp_path / "repo").head_commit(),
        ],
    )
    run_git(alternate, ["update-server-info"])
    first, same = await asyncio.gather(service.start(request), service.start(request))
    assert first["checkoutId"] == same["checkoutId"]
    second = await service.start(
        {
            **request,
            "cloneUrl": request["cloneUrl"].replace("/group/project.git", "/other/repo.git"),
        }
    )
    assert first["cacheRepoPath"] != second["cacheRepoPath"]
    assert first["worktreePath"] != second["worktreePath"]
    assert len(await service.list(url=request["cloneUrl"])) == 1
    assert len(await service.list()) == 2


@pytest.mark.asyncio
async def test_checkout_api_auth_validation_and_identifier_scoped_cleanup(checkout, tmp_path):
    service, request, _ = checkout
    app = FastAPI()
    app.state.expected_auth_token = "transport-test-token"
    app.dependency_overrides[get_workspace_store] = lambda: service.store
    app.dependency_overrides[get_settings] = lambda: SimpleNamespace(
        resolved_data_dir=service.root.parent
    )
    app.dependency_overrides[get_session_manager_optional] = lambda: None

    async def dispose(*args):
        return False

    app.dependency_overrides[get_workspace_registry] = lambda: SimpleNamespace(dispose=dispose)
    app.include_router(catalog_router, dependencies=[Depends(require_auth_token)])
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://runtime.test"
    ) as client:
        assert (await client.post("/api/git/mr-checkouts", json=request)).status_code == 401
        client.headers["Authorization"] = "Bearer transport-test-token"
        assert (
            await client.post("/api/git/mr-checkouts", json={**request, "projectId": True})
        ).status_code == 422
        assert (
            await client.post("/api/git/mr-checkouts", json={**request, "args": ["--force"]})
        ).status_code == 422
        created = await client.post("/api/git/mr-checkouts", json=request)
        assert created.status_code == 200, created.text
        assert (
            await client.post(
                "/api/git/mr-checkouts/remove", json={"path": created.json()["worktreePath"]}
            )
        ).status_code == 422
        assert (
            await client.post(
                "/api/git/mr-checkouts/remove", json={"checkoutId": created.json()["checkoutId"]}
            )
        ).status_code == 204


@pytest.mark.asyncio
async def test_invalid_branch_and_managed_symlink_do_not_create_checkouts(checkout, tmp_path):
    service, request, _ = checkout
    with pytest.raises(ValueError, match="branch"):
        await service.start({**request, "sourceBranch": "HEAD"})
    assert not service.root.exists()
    outside = tmp_path / "outside"
    outside.mkdir()
    service.root.mkdir(parents=True)
    (service.root / "wt").symlink_to(outside, target_is_directory=True)
    with pytest.raises(GitError, match="symlink"):
        await service.start(request)
    assert not list(outside.iterdir())


@pytest.mark.asyncio
async def test_reopen_registration_failure_preserves_existing_history_and_new_files(
    checkout, monkeypatch
):
    service, request, _ = checkout
    first = await service.start(request)
    await service.remove(first["checkoutId"])

    async def fail(*args):
        raise RuntimeError("metadata commit failed")

    original = service.store.set_worktree
    monkeypatch.setattr(service.store, "set_worktree", fail)
    with pytest.raises(GitError, match="history were preserved"):
        await service.start(request)
    assert (await service.store.get(first["workspaceId"])).workspace_root == first["worktreePath"]
    assert (Path(first["worktreePath"]) / "hello.py").exists()

    monkeypatch.setattr(service.store, "set_worktree", original)
    recovered = await service.start(request)
    assert recovered["workspaceId"] == first["workspaceId"]
