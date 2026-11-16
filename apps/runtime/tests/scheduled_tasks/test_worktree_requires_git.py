"""What a worktree setting has to satisfy before it can be saved.

Every refusal here prevents the same thing: a stored setting that fails
``git worktree add`` on every fire, so the task burns its failure budget and
auto-pauses with the reason only in its run log. A plain folder is one way to
get there; a base ref that does not resolve and a branch already checked out
somewhere else are the others, and they were previously only found at run time.

Both save doors go through ``ensure_worktree_settings``, so these hold however
the task is asked for -- the form, the PATCH route, or an agent.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from local_runtime.scheduled_tasks.operations import (
    WorkspaceNotRepository,
    WorktreeRefUnusable,
    _inspect_worktree_settings,
    create_task,
)
from local_runtime.schemas.scheduler import ScheduledTaskCreate


def _inspect(root, branch=None, base_ref=None, *, branch_is_free=True):
    """The blocking inspector, called directly: it is what both doors share."""
    _inspect_worktree_settings(
        str(root) if root is not None else None,
        branch,
        base_ref,
        branch_is_free=branch_is_free,
    )


def _body(workspace_id: str, **overrides) -> ScheduledTaskCreate:
    fields = {
        "workspace_id": workspace_id,
        "title": "Nightly report",
        "prompt": "Write the report",
        "schedule_type": "interval",
        "interval_seconds": 3600,
    }
    fields.update(overrides)
    return ScheduledTaskCreate(**fields)


@pytest.fixture
def plain_folder(tmp_path) -> Path:
    folder = tmp_path / "plain"
    folder.mkdir()
    (folder / "notes.md").write_text("not a repo\n")
    return folder


@pytest.fixture
def git_folder(tmp_path) -> Path:
    folder = tmp_path / "repo"
    folder.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=folder, check=True)
    subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=folder, check=True)
    subprocess.run(["git", "config", "user.name", "t"], cwd=folder, check=True)
    (folder / "README.md").write_text("hello\n")
    subprocess.run(["git", "add", "-A"], cwd=folder, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=folder, check=True)
    return folder


@pytest.fixture
def repo_branch(git_folder) -> str:
    """The branch `git init` left checked out -- master or main, by config."""
    done = subprocess.run(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"],
        cwd=git_folder, check=True, capture_output=True, text=True,
    )
    return done.stdout.strip()


def test_a_repository_with_no_branch_or_base_asked_for_is_fine(git_folder):
    _inspect(git_folder)


def test_a_plain_folder_is_refused(plain_folder):
    with pytest.raises(WorkspaceNotRepository):
        _inspect(plain_folder)


def test_a_missing_or_unknown_folder_is_refused(tmp_path):
    with pytest.raises(WorkspaceNotRepository):
        _inspect(tmp_path / "gone")
    with pytest.raises(WorkspaceNotRepository):
        _inspect(None)


def test_a_base_ref_the_project_does_not_have_is_refused(git_folder):
    """The run-time failure this replaces: `git worktree add` cannot resolve it,
    so every fire fails with a message only the run log carries."""
    with pytest.raises(WorktreeRefUnusable) as refusal:
        _inspect(git_folder, base_ref="release/does-not-exist")
    assert "release/does-not-exist" in str(refusal.value)


def test_a_base_ref_git_would_not_accept_as_a_name_is_refused(git_folder):
    with pytest.raises(WorktreeRefUnusable):
        _inspect(git_folder, base_ref="bad ref~1")


def test_an_existing_base_ref_is_allowed(git_folder, repo_branch):
    _inspect(git_folder, base_ref=repo_branch)
    _inspect(git_folder, base_ref="HEAD")


def test_a_branch_name_git_would_not_accept_is_refused(git_folder):
    with pytest.raises(WorktreeRefUnusable):
        _inspect(git_folder, branch="nightly report")


@pytest.mark.parametrize("name", ["HEAD", "-start", "feat/", "a..b"])
def test_a_name_git_refuses_as_a_branch_is_refused(git_folder, name):
    """`check-ref-format --branch` is stricter than a general ref check, and it
    is what `GitWorktrees.add` enforces, so anything it refuses has to be
    refused here. `HEAD` is the one that gets furthest: the branch is created
    and the checkout comes back detached, complaining the name is ambiguous.

    `@` is deliberately not in this list. It reads like a pseudo-ref, but git
    2.54 takes it as a branch name (`check-ref-format --branch @` exits 0,
    while `HEAD` exits 128), and the point of asking git is to match git rather
    than to be stricter than it."""
    with pytest.raises(WorktreeRefUnusable):
        _inspect(git_folder, branch=name)


def test_a_branch_already_checked_out_elsewhere_is_refused(git_folder, repo_branch):
    """Git cannot check one branch out twice, so `allowExistingBranch` does not
    save this: the branch is live in the project's own worktree."""
    with pytest.raises(WorktreeRefUnusable) as refusal:
        _inspect(git_folder, branch=repo_branch)
    assert repo_branch in str(refusal.value)


def test_that_branch_is_allowed_when_it_is_the_task_s_own(git_folder, repo_branch):
    """The one case the in-use refusal has to skip: the branch asked for is the
    one this task's own checkout sits on, so "in use" is its own reflection."""
    _inspect(git_folder, branch=repo_branch, branch_is_free=False)


def test_a_free_branch_name_is_allowed(git_folder):
    _inspect(git_folder, branch="task-nightly-report")


async def test_creating_a_worktree_task_on_a_plain_folder_is_refused(
    scheduler_env, plain_folder
):
    env = scheduler_env
    workspace = await env.manager.workspace_store.upsert(str(plain_folder))

    with pytest.raises(WorkspaceNotRepository):
        await create_task(env.service, _body(workspace.id, worktree_enabled=True))

    # Nothing was saved: a task row here would fail every run.
    assert await env.store.list() == []


async def test_creating_a_worktree_task_on_a_repository_is_allowed(
    scheduler_env, git_folder
):
    env = scheduler_env
    workspace = await env.manager.workspace_store.upsert(str(git_folder))

    task = await create_task(env.service, _body(workspace.id, worktree_enabled=True))

    assert task.worktree_enabled is True


async def test_creating_with_a_bad_base_ref_is_refused(scheduler_env, git_folder):
    env = scheduler_env
    workspace = await env.manager.workspace_store.upsert(str(git_folder))

    with pytest.raises(WorktreeRefUnusable):
        await create_task(
            env.service,
            _body(workspace.id, worktree_enabled=True, worktree_base_ref="nope"),
        )

    assert await env.store.list() == []


async def test_turning_the_setting_on_over_http_makes_the_same_check(api, git_folder):
    """The PATCH route and create share one function, so a branch the project
    already has checked out is refused on both doors rather than one."""
    env = api.env
    workspace = await env.manager.workspace_store.upsert(str(git_folder))
    created = await create_task(env.service, _body(workspace.id))

    response = await api.client.patch(
        f"/api/scheduler/tasks/{created.id}",
        json={"worktree_enabled": True, "worktree_base_ref": "no-such-ref"},
    )

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "worktree_ref_unusable"
    # Refused before the write, so the row is untouched.
    assert (await env.store.get(created.id)).worktree_enabled is False


async def test_an_edit_that_touches_nothing_about_the_worktree_is_not_revalidated(
    api, git_folder, repo_branch
):
    """Renaming a worktree task must not re-open the repository and re-check a
    setting nobody touched. It used to, so an edit was refused outright while
    the stored base ref -- or the project folder -- was unavailable."""
    env = api.env
    workspace = await env.manager.workspace_store.upsert(str(git_folder))
    created = await create_task(
        env.service,
        _body(workspace.id, worktree_enabled=True, worktree_base_ref=repo_branch),
    )
    # The base ref the task stored stops resolving, the way a deleted branch or
    # an unfetched remote would.
    subprocess.run(
        ["git", "branch", "-m", repo_branch, "renamed"], cwd=git_folder, check=True
    )

    response = await api.client.patch(
        f"/api/scheduler/tasks/{created.id}", json={"title": "Morning report"}
    )

    assert response.status_code == 200, response.text
    assert (await env.store.get(created.id)).title == "Morning report"


async def test_re_enabling_with_a_different_branch_is_still_checked(
    api, git_folder, repo_branch
):
    """Turning the setting off leaves the checkout's workspace id on the row, so
    "this task has a checkout" alone would wave through a re-enable naming a
    branch another worktree holds -- the case this check exists for."""
    env = api.env
    workspace = await env.manager.workspace_store.upsert(str(git_folder))
    created = await create_task(
        env.service,
        _body(workspace.id, worktree_enabled=True, worktree_branch="task-own-branch"),
    )
    await env.store.set_worktree_workspace(created.id, "ws_checkout")

    response = await api.client.patch(
        f"/api/scheduler/tasks/{created.id}",
        json={"worktree_enabled": True, "worktree_branch": repo_branch},
    )

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "worktree_ref_unusable"
    assert (await env.store.get(created.id)).worktree_branch == "task-own-branch"


async def test_a_task_without_a_worktree_is_still_allowed_on_a_plain_folder(
    scheduler_env, plain_folder
):
    env = scheduler_env
    workspace = await env.manager.workspace_store.upsert(str(plain_folder))

    task = await create_task(env.service, _body(workspace.id))

    assert task.worktree_enabled is False


def test_a_repository_with_no_commits_is_refused(tmp_path):
    # `git init` and nothing else. The folder is a real repository, so the
    # Git-only check passes it, and nothing asked for a base ref -- but the run
    # branches from HEAD, and there is no HEAD here. It failed on every fire
    # inside `git worktree add`, which is what this door exists to prevent.
    empty = tmp_path / "no-commits"
    empty.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=empty, check=True)

    with pytest.raises(WorktreeRefUnusable) as caught:
        _inspect(empty)

    assert "no commits yet" in str(caught.value)
    assert caught.value.code == "worktree_ref_unusable"


def test_the_first_commit_makes_it_savable(git_folder):
    # The same path with a commit: nothing is refused, and no base ref is
    # needed to say so. Guards the check above against refusing every project.
    _inspect(git_folder)
