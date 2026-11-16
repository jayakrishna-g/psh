from __future__ import annotations

import concurrent.futures
import os
import threading
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Depends, FastAPI
from local_runtime.deps import get_workspace_store, require_auth_token
from local_runtime.git.http_router import router
from local_runtime.git.service import (
    GitError,
    GitRepository,
    normalize_remote,
    repository_locks,
    run_git,
)


def seed(repo: GitRepository):
    (repo.root / "base.txt").write_text("base\n")
    repo.commit("initial | message", all_files=True)


def test_unborn_repository_status_stage_unstage_and_commit(repo):
    assert repo.status()["branch"] == "main"
    assert repo.log() == []
    assert repo.identity()["detached"] is False
    path = repo.root / "new.txt"
    path.write_text("new\n")
    assert repo.status()["files"][0]["status"] == "?"
    repo.stage([path.name])
    assert repo.status()["diffStats"] == {"additions": 1, "deletions": 0}
    repo.unstage([path.name])
    assert path.read_text() == "new\n"
    assert repo.status()["files"][0]["status"] == "?"
    sha = repo.commit("first | commit", [path.name])
    assert len(sha) == 12
    assert repo.status()["files"] == []
    assert repo.log()[0]["message"] == "first | commit"


@pytest.mark.parametrize(
    "name",
    [
        " leading.txt",
        "trailing .txt",
        "unicode-🎉.txt",
        "[literal].txt",
        "semi; & space.txt",
        *[
            pytest.param(
                name,
                marks=pytest.mark.skipif(
                    os.name == "nt", reason="Windows filesystems forbid this filename"
                ),
            )
            for name in ("arrow -> name.txt", "line\nbreak.txt", "star*.txt", ":(glob)*")
        ],
    ],
)
def test_paths_remain_literal_and_round_trip(repo, name):
    seed(repo)
    (repo.root / name).write_text("content\n")
    (repo.root / "unselected.txt").write_text("not staged\n")
    repo.stage([name])
    files = {file["path"]: file for file in repo.status()["files"]}
    assert files[name]["staged"] is True
    assert files["unselected.txt"]["staged"] is False
    assert "+content" in repo.file_patch(name, "A")["patch"]


def test_rename_paths_and_conflict_flags(repo):
    seed(repo)
    name = " renamed [file] & 🎉.txt" if os.name == "nt" else " renamed -> file\n.txt"
    repo.run(["mv", "base.txt", name])
    renamed = repo.status()["files"][0]
    assert renamed["path"] == name
    assert renamed["old_path"] == "base.txt"
    assert renamed["status"] == "R"
    assert renamed["staged"]


def test_identity_sanitizes_credentials_and_distinguishes_topology(repo, tmp_path):
    seed(repo)
    repo.run(
        [
            "remote",
            "add",
            "origin",
            "https://oauth2:private-token@Example.TEST:443/group/repo.git?private=1#token",
        ]
    )
    identity = repo.identity()
    assert identity["remotes"] == [
        {
            "name": "origin",
            "url": "https://example.test/group/repo.git",
            "host": "example.test",
            "projectPath": "group/repo",
        }
    ]
    assert "private-token" not in str(identity)
    linked = tmp_path / "linked"
    repo.run(["worktree", "add", "-b", "feature", str(linked)])
    other = GitRepository(linked)
    assert other.identity()["repositoryId"] == identity["repositoryId"]
    assert other.identity()["isWorktree"] is True
    assert other.identity()["branch"] == "feature"
    repo.run(["checkout", "--detach"])
    assert repo.identity()["branch"] is None
    assert repo.status()["branch"] == "HEAD"


@pytest.mark.parametrize("value", ["C:\\repo", "/local/repo", "file:///local/repo", "ext::sh bad"])
def test_local_or_executable_remote_is_not_a_network_identity(value):
    assert normalize_remote("origin", value) is None


@pytest.mark.parametrize(
    "path", ["../outside", "/tmp/outside", "C:/outside", "a/../../b", ".git/config", "a\\b", "\0"]
)
def test_repository_path_boundary(repo, path):
    with pytest.raises(ValueError):
        repo.stage([path])


def test_directory_symlink_and_patch_cannot_escape(repo, tmp_path):
    seed(repo)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "file").write_text("private")
    (repo.root / "escape").symlink_to(outside, target_is_directory=True)
    with pytest.raises(PermissionError):
        repo.stage(["escape/file"])
    malicious = "diff --git a/../outside/file b/../outside/file\n--- a/../outside/file\n+++ b/../outside/file\n@@ -1 +1 @@\n-private\n+changed\n"
    # Path validation now rejects the escape before Git ever sees the patch.
    with pytest.raises((GitError, ValueError)):
        repo.stage_hunk(malicious)
    assert (outside / "file").read_text() == "private"


def test_discard_checks_current_status_and_preserves_unselected_files(repo):
    seed(repo)
    (repo.root / "base.txt").write_text("modified\n")
    (repo.root / "new.txt").write_text("new")
    with pytest.raises(GitError, match="status changed"):
        repo.discard([{"path": "base.txt", "status": "?"}])
    assert (repo.root / "base.txt").read_text() == "modified\n"
    repo.discard([{"path": "base.txt", "status": "M"}])
    assert (repo.root / "base.txt").read_text() == "base\n"
    assert (repo.root / "new.txt").exists()


def test_linked_worktrees_share_mutation_lock(repo, tmp_path):
    seed(repo)
    root = tmp_path / "linked"
    repo.run(["worktree", "add", "-b", "linked", str(root)])
    linked = GitRepository(root)
    entered = threading.Event()
    waiting = threading.Event()

    def contender():
        waiting.set()
        with repository_locks.hold(linked.common_dir):
            entered.set()

    with concurrent.futures.ThreadPoolExecutor() as pool:
        with repository_locks.hold(repo.common_dir):
            future = pool.submit(contender)
            assert waiting.wait(1)
            assert not entered.wait(0.05)
        future.result(timeout=1)
    assert entered.is_set()
    assert not repository_locks._entries


def test_git_output_is_bounded(repo):
    seed(repo)
    with pytest.raises(GitError, match="size limit"):
        run_git(repo.root, ["log"], max_output=1)


@pytest.mark.asyncio
async def test_api_auth_workspace_boundary_and_mutation_contract(repo):
    class Store:
        async def get(self, workspace_id):
            if workspace_id != "registered":
                raise KeyError(workspace_id)
            return SimpleNamespace(workspace_root=str(repo.root))

    app = FastAPI()
    app.state.expected_auth_token = "test-git-token"
    app.include_router(router, dependencies=[Depends(require_auth_token)])
    app.dependency_overrides[get_workspace_store] = Store
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        base = "/api/workspaces/registered/git"
        assert (await client.get(base + "/identity")).status_code == 401
        client.headers["Authorization"] = "Bearer test-git-token"
        assert (
            await client.get(base.replace("registered", "unknown") + "/identity")
        ).status_code == 404
        assert (await client.get(base + "/status")).json()["is_repo"] is True
        (repo.root / "file.txt").write_text("hello\n")
        assert (await client.post(base + "/stage", json={"files": ["file.txt"]})).status_code == 204
        assert (
            await client.post(base + "/stage", json={"files": [], "root": "/elsewhere"})
        ).status_code == 422
        assert (
            await client.post(base + "/stage", json={"files": ["../elsewhere"]})
        ).status_code == 400
        assert (
            await client.post(base + "/checkout", json={"branch": "--orphan"})
        ).status_code == 400
        commit = await client.post(base + "/commit", json={"message": "commit over API"})
        assert commit.status_code == 200, commit.text
        assert (
            commit.json()["commitSha"] == repo.run(["rev-parse", "--short=12", "HEAD"])[0].strip()
        )
        assert (await client.get(base + "/log", params={"count": -1})).status_code == 422
        assert (await client.post(base + "/execute", json={"args": ["status"]})).status_code == 404


def test_status_expands_untracked_directories_and_strict_status_includes_ignored(repo):
    seed(repo)
    (repo.root / "nested").mkdir()
    (repo.root / "nested/file.py").write_text("file")
    (repo.root / ".gitignore").write_text("private\n")
    (repo.root / "private").write_text("ignored content")
    assert "nested/file.py" in [file["path"] for file in repo.status()["files"]]
    assert "private" not in [file["path"] for file in repo.status()["files"]]
    assert "private" in [file["path"] for file in repo.status(True)["files"]]


def test_stage_commit_and_discard_tracked_and_untracked_files(repo):
    seed(repo)
    (repo.root / "base.txt").write_text("changed\n")
    (repo.root / "scratch.txt").write_text("scratch\n")
    repo.stage(["base.txt"])
    assert repo.status()["files"][0]["staged"]
    repo.discard([{"path": "base.txt", "status": "M"}, {"path": "scratch.txt", "status": "?"}])
    assert (repo.root / "base.txt").read_text() == "base\n"
    assert not (repo.root / "scratch.txt").exists()
    (repo.root / "base.txt").write_text("committed\n")
    repo.commit("update", ["base.txt"])
    assert repo.status()["files"] == []


def test_hunk_stage_unstage_and_comparison_diff(repo):
    seed(repo)
    (repo.root / "base.txt").write_text("changed\n")
    patch = repo.file_patch("base.txt", "M")["patch"]
    repo.stage_hunk(patch)
    assert repo.status()["files"][0]["staged"]
    repo.stage_hunk(patch, True)
    assert not repo.status()["files"][0]["staged"]
    repo.create_branch("compare")
    repo.commit("update", all_files=True)
    assert repo.file_patch("base.txt", "M")["patch"] == ""
    assert "+changed" in repo.file_patch("base.txt", "M", ref="compare")["patch"]
    with pytest.raises(ValueError):
        repo.file_patch("base.txt", "M", ref="--output=/tmp/leak")


def test_unborn_sha256_repository_and_first_commit(tmp_path):
    root = tmp_path / "sha256"
    root.mkdir()
    run_git(root, ["init", "--object-format=sha256", "--initial-branch=main"])
    run_git(root, ["config", "user.email", "test@example.test"])
    run_git(root, ["config", "user.name", "Test"])
    repo = GitRepository(root)
    assert repo.log() == []
    (root / "file").write_text("hello\n")
    repo.stage(["file"])
    assert repo.status()["diffStats"] == {"additions": 1, "deletions": 0}
    repo.unstage(["file"])
    repo.commit("first", all_files=True)
    assert len(repo.head_commit()) == 64


def test_push_uses_configured_remote_and_updates_upstream(repo, tmp_path):
    seed(repo)
    bare = tmp_path / "remote.git"
    run_git(tmp_path, ["init", "--bare", str(bare)])
    repo.run(["remote", "add", "origin", str(bare)])
    repo.push()
    status = repo.status()
    assert status["hasUpstream"]
    assert status["upstream"] == "origin/main"
    (repo.root / "base.txt").write_text("next\n")
    repo.commit("next", all_files=True)
    assert repo.status()["ahead"] == 1
    repo.push()
    assert repo.status()["ahead"] == 0
    assert run_git(bare, ["rev-parse", "main"])[0].strip() == repo.head_commit()
    with pytest.raises(ValueError):
        repo.push(remote="unknown")


def test_conflict_status_preserves_unmerged_index_state(repo):
    seed(repo)
    repo.create_branch("side")
    (repo.root / "base.txt").write_text("main change\n")
    repo.commit("main", all_files=True)
    repo.checkout("side")
    (repo.root / "base.txt").write_text("side change\n")
    repo.commit("side", all_files=True)
    repo.checkout("main")
    repo.run(["merge", "side"], allowed=(0, 1))
    file = repo.status()["files"][0]
    assert file["path"] == "base.txt"
    assert file["status"] == "U"
    assert file["conflicted"]
    assert file["indexStatus"] == file["workingTreeStatus"] == "U"


def test_nested_workspace_status_maps_explorer_paths_without_changing_git_paths(repo):
    nested = repo.root / "packages" / "app"
    nested.mkdir(parents=True)
    (repo.root / "same.txt").write_text("outside\n")
    (nested / "same.txt").write_text("inside\n")
    repo.commit("seed nested workspace", all_files=True)
    (repo.root / "same.txt").write_text("outside changed\n")
    (nested / "same.txt").write_text("inside changed\n")
    scoped = GitRepository(nested)
    files = {file["path"]: file for file in scoped.status()["files"]}
    assert files["same.txt"]["workspacePath"] is None
    assert files["packages/app/same.txt"]["workspacePath"] == "same.txt"
    scoped.stage(["packages/app/same.txt"])
    files = {file["path"]: file for file in scoped.status()["files"]}
    assert files["packages/app/same.txt"]["staged"]
    assert not files["same.txt"]["staged"]


@pytest.mark.skipif(__import__("os").name == "nt", reason="POSIX process groups")
def test_group_signal_permission_failure_stops_child_and_preserves_output_limit(repo, monkeypatch):
    import subprocess
    import sys

    from local_runtime.git.service import run_program

    children = []
    popen = subprocess.Popen

    def start(*args, **kwargs):
        child = popen(*args, **kwargs)
        children.append(child)
        return child

    def deny_group(*args):
        raise PermissionError("group signals unavailable")

    monkeypatch.setattr("local_runtime.git.service.subprocess.Popen", start)
    monkeypatch.setattr("local_runtime.git.service.os.killpg", deny_group)
    with pytest.raises(GitError, match="size limit"):
        run_program(
            repo.root,
            [sys.executable, "-c", "import time; print('output', flush=True); time.sleep(30)"],
            max_output=1,
        )
    assert children[0].poll() is not None
