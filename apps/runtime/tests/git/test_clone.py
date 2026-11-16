import asyncio
import base64
from pathlib import Path

import httpx
import pytest
from fastapi import Depends, FastAPI
from local_runtime.deps import get_workspace_store, require_auth_token
from local_runtime.git.catalog import repository_catalog
from local_runtime.git.clone import CloneLifecycle, clone_root, clone_url, project_path
from local_runtime.git.http_router import catalog_router
from local_runtime.git.service import GitError, GitRepository
from local_runtime.persistence.sql.workspace_store import WorkspaceStore


@pytest.fixture
async def store(tmp_session_factory):
    return WorkspaceStore(tmp_session_factory)


@pytest.mark.asyncio
async def test_real_authenticated_clone_registers_and_discovers_without_persisting_credentials(
    gitlab, store, tmp_path, monkeypatch
):
    request, requests, _ = gitlab
    trace = tmp_path / "git-trace"
    monkeypatch.setenv("GIT_TRACE_CURL", str(trace))
    result = await CloneLifecycle(store).create(request)
    root = Path(result["workspaceRoot"])
    assert (root / "hello.py").read_text() == "print('hello')\n"
    assert requests and all(auth for _, auth in requests)
    assert not trace.exists()
    config = (root / ".git/config").read_text()
    assert request["cloneUrl"] in config
    assert request["token"] not in config and "Authorization" not in config
    assert "extraheader" not in config.lower()
    row = await store.get(result["workspaceId"])
    assert (await store.upsert(str(root))).id == row.id
    catalog = await repository_catalog(store)
    assert catalog["workspaces"][0]["identity"]["root"] == str(root)
    assert catalog["repositories"][0]["remotes"][0]["projectPath"] == "group/project"
    assert request["token"] not in str(catalog) + str(row)


@pytest.mark.asyncio
async def test_clone_does_not_forward_credentials_to_redirect(gitlab, store):
    request, requests, redirect = gitlab
    redirect.append(True)
    with pytest.raises(GitError):
        await CloneLifecycle(store).create(request)
    assert requests and not any(path == "/redirected" for path, _ in requests)
    assert not await store.list()


@pytest.mark.asyncio
async def test_concurrent_import_reserves_destination_once(gitlab, store):
    request, _, _ = gitlab
    service = CloneLifecycle(store)
    results = await asyncio.gather(
        service.create(request), service.create(request), return_exceptions=True
    )
    assert len([result for result in results if isinstance(result, dict)]) == 1
    failures = [result for result in results if isinstance(result, GitError)]
    assert len(failures) == 1 and "already exists" in str(failures[0])
    assert len(await store.list()) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("after_commit", [False, True])
async def test_registration_failure_keeps_successful_clone_for_reopening(
    gitlab, store, monkeypatch, after_commit
):
    request, _, _ = gitlab
    upsert = store.upsert

    async def fail(*args):
        if after_commit:
            await upsert(*args)
        raise RuntimeError("Database reply failed")

    monkeypatch.setattr(store, "upsert", fail)
    with pytest.raises(GitError, match="Reopen that folder"):
        await CloneLifecycle(store).create(request)
    root = Path(request["cloneRoot"]) / request["projectPath"]
    assert GitRepository(root).status()["is_repo"]
    recovered = await upsert(str(root))
    assert (await store.list())[0].id == recovered.id
    assert len(await store.list()) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("partial", [False, True])
async def test_failed_clone_removes_only_empty_reservation_and_redacts_credentials(
    store, tmp_path, monkeypatch, partial
):
    token = "arbitrary-private-credential"
    encoded = base64.b64encode(f"oauth2:{token}".encode()).decode()
    destination = tmp_path / "group" / "repo"

    def fail(*args, **kwargs):
        if partial:
            (destination / "valuable").write_text("concurrent content")
        raise GitError(f"network failed {token} Authorization: Basic {encoded}")

    monkeypatch.setattr("local_runtime.git.clone.run_git", fail)
    with pytest.raises(GitError) as error:
        await CloneLifecycle(store).create(
            {
                "configuredGitlabUrl": "https://gitlab.test",
                "cloneUrl": "https://gitlab.test/group/repo.git",
                "projectPath": "group/repo",
                "cloneRoot": str(tmp_path),
                "token": token,
            }
        )
    assert token not in str(error.value) and encoded not in str(error.value)
    assert destination.exists() is partial
    if partial:
        assert (destination / "valuable").read_text() == "concurrent content"
        assert "preserved" in str(error.value)
    assert not await store.list()


@pytest.mark.asyncio
async def test_existing_path_registration_and_namespace_symlink_are_preserved(store, tmp_path):
    request = {
        "configuredGitlabUrl": "https://gitlab.test",
        "cloneUrl": "https://gitlab.test/group/repo.git",
        "projectPath": "group/repo",
        "cloneRoot": str(tmp_path),
        "token": "test-credential",
    }
    destination = tmp_path / "group/repo"
    destination.parent.mkdir()
    destination.write_text("existing")
    with pytest.raises(GitError, match="already exists"):
        await CloneLifecycle(store).create(request)
    assert destination.read_text() == "existing"
    destination.unlink()
    row = await store.upsert(str(destination))
    with pytest.raises(GitError, match="already registered"):
        await CloneLifecycle(store).create(request)
    assert not destination.exists()
    await store.delete(row.id)
    destination.parent.rmdir()
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    destination.parent.symlink_to(elsewhere, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        await CloneLifecycle(store).create(request)
    assert not list(elsewhere.iterdir())


@pytest.mark.parametrize(
    "url,configured",
    [
        ("https://evil.test/group/repo.git", "https://gitlab.test"),
        ("http://gitlab.test/group/repo.git", "https://gitlab.test"),
        ("https://gitlab.test/different/repo.git", "https://gitlab.test"),
        ("https://oauth2:secret@gitlab.test/group/repo.git", "https://gitlab.test"),
        ("https://gitlab.test/group/repo.git?token=secret", "https://gitlab.test"),
        ("file:///group/repo.git", "https://gitlab.test"),
        ("https://gitlab.test/group/%XXrepo.git", "https://gitlab.test"),
        ("https://gitlab.test/group/repo.git", "https://gitlab.test/gitlab"),
    ],
)
def test_clone_url_validation(url, configured):
    with pytest.raises(ValueError):
        clone_url(url, configured, "group/repo")


def test_namespace_basepath_and_host_local_home_validation(tmp_path):
    url = "https://gitlab.test/gitlab/group/repo.git"
    assert clone_url(url, "https://gitlab.test/gitlab", "group/repo") == url
    for value in ["group/../repo", "group//repo", "group/.git", "-option/repo", "group/r\\e"]:
        with pytest.raises(ValueError):
            project_path(value)
    assert clone_root("~/Code", tmp_path) == tmp_path / "Code"
    with pytest.raises(ValueError, match="absolute"):
        clone_root("relative/Code", tmp_path)


@pytest.mark.asyncio
async def test_authenticated_clone_api_rejects_arbitrary_arguments(gitlab, store):
    request, _, _ = gitlab
    app = FastAPI()
    app.state.expected_auth_token = "transport-test-token"
    app.dependency_overrides[get_workspace_store] = lambda: store
    app.include_router(catalog_router, dependencies=[Depends(require_auth_token)])
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://runtime.test"
    ) as client:
        assert (await client.post("/api/git/clone", json=request)).status_code == 401
        client.headers["Authorization"] = "Bearer transport-test-token"
        assert (
            await client.post("/api/git/clone", json={**request, "args": ["--mirror"]})
        ).status_code == 422
        result = await client.post("/api/git/clone", json=request)
        assert result.status_code == 200, result.text
        assert (await store.get(result.json()["workspaceId"])).workspace_root == result.json()[
            "workspaceRoot"
        ]
