from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from threading import Event, current_thread, main_thread
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Depends, FastAPI
from local_runtime.deps import get_workspace_store, require_auth_token
from local_runtime.git.gitlab import GitLab
from local_runtime.git.http_router import router
from local_runtime.git.service import GitError, GitRepository, repository_locks, run_git
from local_runtime.git.ship import GitShip, GitShipError
from local_runtime.git.worktrees import GitWorktrees


@pytest.fixture
def shipping_repo(repo, tmp_path):
    (repo.root / "file.txt").write_text("initial\n")
    repo.commit("initial", all_files=True)
    bare = tmp_path / "remote.git"
    run_git(tmp_path, ["clone", "--bare", "--", str(repo.root), str(bare)])
    repo.run(["remote", "add", "origin", str(bare)])
    (repo.root / "file.txt").write_text("changed\n")
    return repo, bare


@pytest.mark.parametrize("action", ["commit", "push", "commit_push", "create_mr", "commit_push_mr"])
def test_ship_actions_keep_existing_commit_push_and_mr_behavior(shipping_repo, monkeypatch, action):
    repo, bare = shipping_repo
    before = repo.head_commit()
    requests = []

    def create(self, request):
        assert run_git(bare, ["rev-parse", "main"])[0].strip() == repo.head_commit()
        requests.append(request)
        return {"url": "https://gitlab.test/group/repo/-/merge_requests/1", "output": "Created"}

    monkeypatch.setattr(GitLab, "create", create)
    result = GitShip(repo).run({"action": action, "commitMessage": "Ship the change"})
    commits = action in {"commit", "commit_push", "commit_push_mr"}
    pushes = action != "commit"
    creates_mr = action in {"create_mr", "commit_push_mr"}
    assert (repo.head_commit() != before) == commits
    assert ("commitSha" in result) == commits
    assert result["pushed"] == pushes
    assert [step["status"] for step in result["steps"]] == [
        "success",
        "success" if commits else "skipped",
        "success" if pushes else "skipped",
        "success" if creates_mr else "skipped",
    ]
    assert bool(repo.status()["files"]) != commits
    if pushes:
        assert run_git(bare, ["rev-parse", "main"])[0].strip() == repo.head_commit()
        assert repo.status()["hasUpstream"]
    else:
        assert run_git(bare, ["rev-parse", "main"])[0].strip() == before
    if creates_mr:
        assert requests == [{"title": "Ship the change", "sourceBranch": "main", "draft": True}]
        assert result["mergeRequestUrl"].endswith("/merge_requests/1")
    else:
        assert requests == []


def test_ship_clean_repo_skips_commit_and_preserves_explicit_mr_options(shipping_repo, monkeypatch):
    repo, _ = shipping_repo
    repo.commit("already committed", all_files=True)
    before = repo.head_commit()
    requests = []
    monkeypatch.setattr(
        GitLab, "create", lambda self, request: requests.append(request) or {"output": "Created"}
    )
    options = {
        "title": "Explicit title",
        "description": "Body",
        "targetBranch": "release",
        "draft": False,
    }
    result = GitShip(repo).run({"action": "commit_push_mr", "mergeRequest": options})
    assert result["steps"][1]["status"] == "skipped"
    assert result["steps"][1]["detail"] == "No working tree changes."
    assert "commitSha" not in result
    assert repo.head_commit() == before
    assert requests == [{**options, "sourceBranch": "main"}]


def test_ship_commits_selected_files_without_staging_unselected_changes(shipping_repo):
    repo, _ = shipping_repo
    (repo.root / "other.txt").write_text("leave this untracked\n")
    result = GitShip(repo).run({"action": "commit", "files": ["file.txt"], "all": False})
    assert result["commitSha"] == repo.head_commit()[:12]
    assert [file["path"] for file in repo.status()["files"]] == ["other.txt"]


@pytest.mark.parametrize("failure", ["push", "mr"])
def test_ship_reports_completed_steps_and_preserves_changes_after_failure(
    shipping_repo, monkeypatch, failure
):
    repo, bare = shipping_repo
    before = repo.head_commit()

    def fail(self, request):
        raise GitError("Merge request failed")

    monkeypatch.setattr(GitLab, "create", fail)
    request = {"action": "commit_push_mr"}
    if failure == "push":
        request["push"] = {"remote": "missing"}
    with pytest.raises(GitShipError) as raised:
        GitShip(repo).run(request)
    result = raised.value.result
    assert repo.head_commit() != before
    assert result["commitSha"] == repo.head_commit()[:12]
    assert result["pushed"] == (failure == "mr")
    assert [step["status"] for step in result["steps"]] == [
        "success",
        "success",
        "failed" if failure == "push" else "success",
        "skipped" if failure == "push" else "failed",
    ]
    expected_remote = before if failure == "push" else repo.head_commit()
    assert run_git(bare, ["rev-parse", "main"])[0].strip() == expected_remote
    assert not repo.status()["files"]


def test_ship_holds_common_directory_lock_across_commit_push_and_mr(
    shipping_repo, tmp_path, monkeypatch
):
    repo, _ = shipping_repo
    linked_path = tmp_path / "linked"
    GitWorktrees(repo).create(str(linked_path), "topic", "HEAD")
    linked = GitRepository(linked_path)
    linked.create_branch("next")
    waiting, done = Event(), Event()
    calls = []
    original_hold = repository_locks.hold
    original_commit = repo.commit
    original_push = repo.push

    @contextmanager
    def observed_hold(common_dir):
        if current_thread() is not main_thread():
            assert common_dir == repo.common_dir
            waiting.set()
        with original_hold(common_dir):
            yield

    monkeypatch.setattr(repository_locks, "hold", observed_hold)

    def checkout():
        linked.checkout("next")
        calls.append("checkout")
        done.set()

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = None

        def commit(*args):
            nonlocal future
            sha = original_commit(*args)
            calls.append("commit")
            future = pool.submit(checkout)
            assert waiting.wait(3)
            return sha

        def push(*args):
            assert not done.wait(0.05), "Another workspace mutated the Git family between steps"
            original_push(*args)
            calls.append("push")

        def create(self, request):
            assert not done.is_set()
            assert linked.status()["branch"] == "topic"
            calls.append("mr")
            return {"output": "Created"}

        monkeypatch.setattr(repo, "commit", commit)
        monkeypatch.setattr(repo, "push", push)
        monkeypatch.setattr(GitLab, "create", create)
        GitShip(repo).run({"action": "commit_push_mr"})
        future.result(timeout=3)
    assert calls == ["commit", "push", "mr", "checkout"]
    assert linked.status()["branch"] == "next"


@pytest.mark.asyncio
async def test_ship_http_auth_strict_contract_and_partial_failure(shipping_repo):
    repo, _ = shipping_repo

    async def get(workspace_id):
        if workspace_id != "registered":
            raise KeyError(workspace_id)
        return SimpleNamespace(workspace_root=str(repo.root))

    app = FastAPI()
    app.state.expected_auth_token = "ship-test-token"
    app.dependency_overrides[get_workspace_store] = lambda: SimpleNamespace(get=get)
    app.include_router(router, dependencies=[Depends(require_auth_token)])
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://runtime.test"
    ) as client:
        url = "/api/workspaces/registered/git/ship"
        assert (await client.post(url, json={"action": "commit"})).status_code == 401
        client.headers["Authorization"] = "Bearer ship-test-token"
        for request in [
            {"action": "shell"},
            {"action": "commit", "root": str(repo.root)},
            {"action": "push", "push": {"args": ["--force"]}},
            {"action": "create_mr", "mergeRequest": {"command": "arbitrary"}},
        ]:
            assert (await client.post(url, json=request)).status_code == 422
        assert repo.status()["files"]
        missing = await client.post("/api/workspaces/missing/git/ship", json={"action": "commit"})
        assert missing.status_code == 404
        failed = await client.post(
            url, json={"action": "commit_push", "push": {"remote": "missing"}}
        )
        assert failed.status_code == 409
        body = failed.json()
        assert body["code"] == "git_ship_failed"
        assert "Unknown Git remote" in body["message"]
        assert body["details"]["gitShipResult"]["commitSha"] == repo.head_commit()[:12]
        assert body["details"]["gitShipResult"]["pushed"] is False
        result = await client.post(url, json={"action": "push"})
        assert result.status_code == 200
        assert result.json()["pushed"] is True


@pytest.mark.parametrize("action", ["push", "commit_push", "commit_push_mr"])
def test_ship_refuses_push_branch_that_differs_from_checked_out_branch(shipping_repo, action):
    repo, bare = shipping_repo
    before = repo.head_commit()
    repo.create_branch("other")
    with pytest.raises(GitShipError, match="does not match the checked-out branch") as info:
        GitShip(repo).run({"action": action, "commitMessage": "Ship", "push": {"branch": "other"}})
    steps = {step["id"]: step["status"] for step in info.value.result["steps"]}
    assert steps == {"validate": "failed", "commit": "skipped", "push": "skipped", "mr": "skipped"}
    assert repo.head_commit() == before  # Nothing was committed before the refusal.
    assert run_git(bare, ["rev-parse", "main"])[0].strip() == before
    assert not info.value.result["pushed"]
