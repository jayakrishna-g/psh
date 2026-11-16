"""The worktree settings survive the API and the store.

A setting a client sends, the store writes and the list returns has three
chances to lose a field, and each loss looks the same from the panel: the
toggle quietly reads off. These cover the round trip rather than the run.
"""

from __future__ import annotations

import subprocess

import pytest
from local_runtime.scheduled_tasks.operations import create_task
from local_runtime.schemas.scheduler import ScheduledTaskCreate, ScheduledTaskUpdate


@pytest.fixture
async def git_env(scheduler_env, tmp_path):
    """The shared env, but with a real Git repository as the workspace.

    A worktree only exists for a repository, so the round-trip tests that store
    the setting need one; the fixture's plain folder is correctly refused.

    It is given an ``origin/master`` because the base ref these tests store is
    one, and a base ref now has to resolve before it can be saved. Written with
    ``update-ref`` rather than fetched: that is what a fetch would have left.
    """
    repo = tmp_path / "settings-repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "t"], cwd=repo, check=True)
    (repo / "README.md").write_text("hello\n")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo, check=True)
    subprocess.run(
        ["git", "update-ref", "refs/remotes/origin/master", "HEAD"], cwd=repo, check=True
    )

    env = scheduler_env
    env.workspace = await env.manager.workspace_store.upsert(str(repo))
    return env


def _body(**overrides) -> ScheduledTaskCreate:
    fields = {
        "workspace_id": "ignored",
        "title": "Nightly report",
        "prompt": "Write the report",
        "schedule_type": "interval",
        "interval_seconds": 3600,
    }
    fields.update(overrides)
    return ScheduledTaskCreate(**fields)


async def test_create_keeps_the_worktree_settings(git_env):
    env = git_env

    task = await create_task(
        env.service,
        _body(
            workspace_id=env.workspace.id,
            worktree_enabled=True,
            worktree_branch="feat/nightly",
            worktree_base_ref="origin/master",
        ),
    )

    assert task.worktree_enabled is True
    assert task.worktree_branch == "feat/nightly"
    assert task.worktree_base_ref == "origin/master"
    # Nothing has run, so no checkout exists yet.
    assert task.worktree_workspace_id is None

    reread = await env.store.get(task.id)
    assert reread.worktree_enabled is True
    assert reread.worktree_branch == "feat/nightly"


async def test_a_task_created_without_the_setting_reads_as_off(scheduler_env):
    env = scheduler_env

    task = await create_task(env.service, _body(workspace_id=env.workspace.id))

    assert task.worktree_enabled is False
    assert task.worktree_branch is None
    assert task.worktree_base_ref is None


async def test_the_setting_can_be_turned_off_again(git_env):
    env = git_env
    task = await create_task(
        env.service, _body(workspace_id=env.workspace.id, worktree_enabled=True)
    )

    # The panel sends the setting every time, so `False` has to travel as a
    # value rather than reading as "not mentioned" and staying on.
    updated = await env.store.update(task.id, worktree_enabled=False)

    assert updated is not None
    assert updated.worktree_enabled is False


def test_the_update_schema_carries_the_worktree_fields():
    update = ScheduledTaskUpdate(
        worktree_enabled=True,
        worktree_branch="feat/x",
        worktree_base_ref="main",
    )

    assert update.model_dump(exclude_unset=True) == {
        "worktree_enabled": True,
        "worktree_branch": "feat/x",
        "worktree_base_ref": "main",
    }


def test_the_checkout_id_is_not_client_writable():
    # Where the checkout landed is the runtime's fact, not a setting: a client
    # naming a workspace id would point runs at a folder it never made. The
    # update model does not carry the field, so it is dropped rather than set.
    update = ScheduledTaskUpdate(
        **{"worktree_workspace_id": "ws_someone_elses", "worktree_enabled": True}
    )

    assert update.model_dump(exclude_unset=True) == {"worktree_enabled": True}


async def test_a_new_task_has_no_checkout_until_a_run_makes_one(scheduler_env):
    env = scheduler_env

    task = await create_task(env.service, _body(workspace_id=env.workspace.id))

    assert task.worktree_workspace_id is None
