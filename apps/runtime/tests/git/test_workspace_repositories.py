from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from local_runtime.deps import get_workspace_store
from local_runtime.git.discovery import workspace_repositories
from local_runtime.git.http_router import router
from local_runtime.git.service import run_git


def init_repo(path):
    path.mkdir(parents=True)
    run_git(path, ["init", "-b", "main"])
    (path / "file.txt").write_text(path.name)


@pytest.mark.asyncio
async def test_nested_repositories_are_selected_without_cross_repository_mutations(tmp_path):
    root = tmp_path / "workspace"
    init_repo(root / "one")
    init_repo(root / "nested" / "two")
    outside = tmp_path / "outside"
    init_repo(outside)
    (root / "escape").symlink_to(outside, target_is_directory=True)

    class Store:
        async def get(self, workspace_id):
            return SimpleNamespace(workspace_root=str(root))

    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_workspace_store] = Store
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        base = "/api/workspaces/ws/git"
        listing = await client.get(base + "/repositories")
        assert listing.status_code == 200, listing.text
        assert {r["path"] for r in listing.json()["repositories"]} == {"one"}
        listing = await client.get(base + "/repositories", params={"maxDepth": 2})
        assert {r["path"] for r in listing.json()["repositories"]} == {"one", "nested/two"}
        explicit = await client.get(
            base + "/repositories",
            params=[
                ("maxDepth", "0"),
                ("ignoredFolders", ""),
                ("scanRepositories", "nested/two"),
            ],
        )
        assert explicit.status_code == 200, explicit.text
        assert [r["path"] for r in explicit.json()["repositories"]] == ["nested/two"]
        invalid_depth = await client.get(base + "/repositories", params={"maxDepth": -2})
        assert invalid_depth.status_code == 422
        response = await client.post(
            base + "/stage", params={"repositoryPath": "nested/two"}, json={"files": ["file.txt"]}
        )
        assert response.status_code == 204, response.text
        assert run_git(root / "one", ["diff", "--cached", "--name-only"])[0] == ""
        assert (
            run_git(root / "nested/two", ["diff", "--cached", "--name-only"])[0].strip()
            == "file.txt"
        )
        for invalid in ("../outside", str(outside), "escape", "nested"):
            response = await client.post(
                base + "/stage", params={"repositoryPath": invalid}, json={"files": ["file.txt"]}
            )
            assert response.status_code in (400, 403, 409), (invalid, response.text)
        assert run_git(outside, ["diff", "--cached", "--name-only"])[0] == ""


def test_default_scan_is_shallow_and_does_not_reach_dependency_git_markers(tmp_path):
    init_repo(tmp_path / "app")
    broken = tmp_path / "desktop-stack/.build-venv/lib/site-packages/sdk-core"
    broken.mkdir(parents=True)
    (broken / ".git").write_text("gitdir: ../../../.git/modules/sdk-core\n")
    result = workspace_repositories(str(tmp_path))
    assert [r["path"] for r in result["repositories"]] == ["app"]
    assert result["errors"] == []
    assert not result["truncated"]


def test_depth_exclusions_and_explicit_paths(tmp_path):
    for path in ("direct", "packages/deep", "node_modules/dependency", "vendor/ignored"):
        init_repo(tmp_path / path)
    result = workspace_repositories(str(tmp_path), 2, ["node_modules", "vendor"], [])
    assert {r["path"] for r in result["repositories"]} == {"direct", "packages/deep"}
    # Explicit paths are inspected even when automatic traversal excludes them.
    result = workspace_repositories(
        str(tmp_path), 0, ["node_modules"], ["packages/deep", "node_modules/dependency"]
    )
    assert {r["path"] for r in result["repositories"]} == {
        "packages/deep",
        "node_modules/dependency",
    }
    result = workspace_repositories(str(tmp_path), -1, [], [])
    assert len(result["repositories"]) == 4


def test_explicit_paths_cannot_escape_workspace(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    init_repo(tmp_path / "outside")
    (root / "escape").symlink_to(tmp_path / "outside", target_is_directory=True)
    paths = ["../outside", str(tmp_path / "outside"), "escape"]
    result = workspace_repositories(str(root), 0, [], paths)
    assert result["repositories"] == []
    assert {error["path"] for error in result["errors"]} == set(paths)


def test_posix_repository_names_with_colons_are_selectable(tmp_path):
    import os

    from local_runtime.git.discovery import select_repository

    if os.name == "nt":
        pytest.skip("Colons are not valid Windows file names")
    path = tmp_path / "folder:repo"
    init_repo(path)
    assert select_repository(str(tmp_path), "folder:repo").root == path
    with pytest.raises(ValueError):
        select_repository(str(tmp_path), "C:outside")


def test_nested_repository_status_reports_workspace_relative_paths(tmp_path):
    from local_runtime.git.discovery import select_repository

    root = tmp_path / "workspace"
    init_repo(root)
    nested = root / "services" / "api"
    init_repo(nested)
    (nested / "handler.py").write_text("print(1)\n")
    repo = select_repository(str(root), "services/api")
    files = {file["path"]: file for file in repo.status()["files"]}
    # Git actions stay repository-relative; Explorer/annotations are workspace-relative.
    assert files["handler.py"]["workspacePath"] == "services/api/handler.py"
    assert repo.workspace_root == root.resolve()
