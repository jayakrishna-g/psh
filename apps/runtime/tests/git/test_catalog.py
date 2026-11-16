from types import SimpleNamespace

import pytest
from local_runtime.git.catalog import repository_catalog
from local_runtime.git.service import run_git


@pytest.mark.asyncio
async def test_catalog_distinguishes_independent_clones_and_groups_linked_worktrees(repo, tmp_path):
    (repo.root / "file").write_text("base\n")
    repo.commit("seed", all_files=True)
    linked = tmp_path / "linked"
    repo.run(["worktree", "add", "-b", "linked", str(linked)])
    clone = tmp_path / "clone"
    run_git(tmp_path, ["clone", "--", str(repo.root), str(clone)])
    for path in [repo.root, clone]:
        run_git(path, ["remote", "remove", "origin"], allowed=(0, 2, 128))
        run_git(
            path, ["remote", "add", "origin", "https://oauth2:secret@git.example/group/repo.git"]
        )
    plain = tmp_path / "plain"
    plain.mkdir()
    paths = [repo.root, linked, clone, plain, tmp_path / "missing"]

    class Store:
        async def list(self, *, include_internal=False):
            return [
                SimpleNamespace(id=str(i), workspace_root=str(path)) for i, path in enumerate(paths)
            ]

    catalog = await repository_catalog(Store())
    assert len(catalog["repositories"]) == 2
    original, independent = catalog["repositories"]
    assert original["workspaceIds"] == ["0", "1"]
    assert independent["workspaceIds"] == ["2"]
    assert original["repositoryId"] != independent["repositoryId"]
    assert original["remotes"] == independent["remotes"]
    assert "secret" not in str(catalog)
    assert len(original["worktrees"]) == 2
    assert catalog["workspaces"][3]["identity"] is None
    assert catalog["workspaces"][3]["error"] is None
    assert catalog["workspaces"][4]["error"]
    assert len((await repository_catalog(Store(), ["1"]))["workspaces"]) == 1
    mixed = await repository_catalog(Store(), ["unknown", "0"])
    states = {row["workspaceId"]: row for row in mixed["workspaces"]}
    assert states["unknown"]["error"] == "Workspace not found"
    assert states["0"]["identity"]["repositoryId"] == original["repositoryId"]
    assert len(mixed["repositories"]) == 1
