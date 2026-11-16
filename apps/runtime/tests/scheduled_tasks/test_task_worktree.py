"""A task whose runs get a checkout of their own.

The setting exists for one reason: a run creates a chat in the task's
workspace and the agent works in that folder, so a task that writes files
edits what a person is working on. These tests hold that line — a run of such
a task happens in its worktree, a run that cannot get one does not quietly
happen in the project folder instead, and the checkout is made once and
reused, so each run sees what the last one did.
"""

from __future__ import annotations

import hashlib
from typing import Any

import pytest

from tests.scheduled_tasks.fakes import DEFAULT_PREFS, _make_task


class FakeWorktrees:
    """Stands in for WorktreeLifecycle.create, registered as a real workspace.

    Registering the row matters: the run's chat is created against whatever id
    comes back, and a fake id would let a bug pass that points the chat at a
    workspace no one made.
    """

    def __init__(self, env: Any, root) -> None:
        self.env = env
        self.calls: list[dict[str, Any]] = []
        self.root = root
        self.error: Exception | None = None

    async def __call__(self, task, *, reopen: str | None = None) -> dict[str, Any]:
        self.calls.append(
            {
                "task_id": task.id,
                "request": self.env.service._worktree_request(task),
                "reopen": reopen,
            }
        )
        if self.error is not None:
            raise self.error
        self.root.mkdir(parents=True, exist_ok=True)
        workspace = await self.env.manager.workspace_store.upsert(str(self.root))
        return {"workspaceId": workspace.id, "workspaceRoot": workspace.workspace_root}


@pytest.fixture
def fake_worktrees(scheduler_env, tmp_path, monkeypatch):
    trees = FakeWorktrees(scheduler_env, tmp_path / "task-worktree")
    monkeypatch.setattr(scheduler_env.service, "_make_worktree", trees)
    return trees


async def test_enabled_task_runs_in_its_worktree(scheduler_env, fake_worktrees):
    env = scheduler_env
    task = await _make_task(env, worktree_enabled=True)

    await env.service._run_chat_turn(task)

    assert len(fake_worktrees.calls) == 1
    created = env.manager.chat_repository.created
    assert len(created) == 1
    # The chat — and so the agent's working folder — is the checkout, not the
    # project. This is the whole point of the setting.
    assert created[0]["workspace_id"] != env.workspace.id
    checkout = await env.manager.workspace_store.get(created[0]["workspace_id"])
    assert checkout.workspace_root == str(fake_worktrees.root)


async def test_a_worktree_run_takes_its_model_from_the_project_not_the_checkout(
    scheduler_env, fake_worktrees
):
    """A checkout is made empty, and the model a run inherits is "the most
    recent one picked in this workspace". Asked of the checkout, that is None,
    so the run failed with "No model configured for this workspace yet" before
    it could create the chat that would have given the checkout a model --
    leaving every later run to fail the same way until the task auto-paused.
    The project the user configured is what has a model, so it is asked."""
    env = scheduler_env
    task = await _make_task(env, worktree_enabled=True)

    await env.service._run_chat_turn(task)

    runs = await env.store.list_runs(task.id)
    assert [run.outcome for run in runs] == ["success"], (
        f"the run did not complete: {runs[0].error_message if runs else 'no run'}"
    )
    created = env.manager.chat_repository.created
    assert created[0]["workspace_id"] != env.workspace.id
    assert created[0]["composer_preferences"]["llm_id"] == DEFAULT_PREFS["llm_id"]


async def test_the_checkout_is_made_once_and_reused(scheduler_env, fake_worktrees):
    env = scheduler_env
    task = await _make_task(env, worktree_enabled=True)

    await env.service._run_chat_turn(task)
    first_chat_workspace = env.manager.chat_repository.created[0]["workspace_id"]
    # Re-read the row: the first run recorded the checkout on it, and the next
    # run must work from what was stored, not from the row the caller held.
    stored = await env.store.get(task.id)
    assert stored.worktree_workspace_id == first_chat_workspace

    await env.service._run_chat_turn(stored)

    assert len(fake_worktrees.calls) == 1, "a second checkout is disk spent on nothing"
    assert env.manager.chat_repository.created[1]["workspace_id"] == first_chat_workspace


async def test_a_task_without_the_setting_still_uses_its_workspace(
    scheduler_env, fake_worktrees
):
    env = scheduler_env
    task = await _make_task(env)

    await env.service._run_chat_turn(task)

    assert fake_worktrees.calls == []
    assert env.manager.chat_repository.created[0]["workspace_id"] == env.workspace.id


async def test_a_checkout_that_cannot_be_made_fails_the_run_instead_of_writing_to_the_project(
    scheduler_env, fake_worktrees
):
    env = scheduler_env
    fake_worktrees.error = OSError("no space left on device")
    task = await _make_task(env, worktree_enabled=True)

    await env.service._run_chat_turn(task)

    # No chat: the run never started, because starting it anywhere else would
    # be exactly the write to the project folder the setting forbids.
    assert env.manager.chat_repository.created == []
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "error"
    assert "worktree" in (runs[0].error or "")
    assert "no space left on device" in (runs[0].error or "")


async def test_a_removed_checkout_is_replaced_rather_than_run_in(scheduler_env, fake_worktrees, tmp_path):
    env = scheduler_env
    task = await _make_task(
        env, worktree_enabled=True, worktree_workspace_id="ws_gone"
    )

    # Settings → Storage removed it: the row is gone, so the id names nothing.
    await env.service._run_chat_turn(task)

    assert len(fake_worktrees.calls) == 1
    stored = await env.store.get(task.id)
    assert stored.worktree_workspace_id not in (None, "ws_gone")


async def test_the_default_branch_is_derived_from_the_task_and_unique_to_it(scheduler_env):
    env = scheduler_env
    one = await _make_task(env, worktree_enabled=True, title="Morning MR summary")
    two = await _make_task(env, worktree_enabled=True, title="Morning MR summary")

    first = env.service._worktree_request(one)["branchName"]
    second = env.service._worktree_request(two)["branchName"]

    assert first.startswith("task-morning-mr-summary")
    # Same title, so the id is what keeps two tasks from sharing a branch and
    # quietly mixing their commits.
    assert first != second


async def test_an_explicit_branch_and_base_travel_to_the_checkout(scheduler_env):
    env = scheduler_env
    task = await _make_task(
        env,
        worktree_enabled=True,
        worktree_branch="feat/nightly-report",
        worktree_base_ref="origin/master",
    )

    request = env.service._worktree_request(task)

    assert request["branchName"] == "feat/nightly-report"
    assert request["baseRef"] == "origin/master"
    # A branch left over from an earlier checkout is what the task keeps
    # working on, not a name collision to refuse.
    assert request["allowExistingBranch"] is True


async def test_a_title_with_nothing_usable_in_it_still_yields_a_branch(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, worktree_enabled=True, title="!!!")

    branch = env.service._worktree_request(task)["branchName"]

    # Whatever the title, the name is a ref git will accept.
    assert branch.startswith("task-")
    assert branch.endswith(hashlib.sha256(task.id.encode()).hexdigest()[:6])


# ── where the run works, with a chat mode of its own ─────────────────────
#
# The two settings answer different questions — "which folder does this run
# write in?" and "which conversation does it continue?" — but they meet in one
# place: a chat belongs to a workspace. A run that continues an earlier chat
# therefore runs wherever *that* chat lives, so a chat left in the project
# folder would quietly undo the worktree.


async def test_a_same_chat_task_with_a_worktree_puts_its_first_chat_in_the_checkout(
    scheduler_env, fake_worktrees
):
    env = scheduler_env
    task = await _make_task(env, worktree_enabled=True, chat_mode="same")

    await env.service._run_chat_turn(task)

    created = env.manager.chat_repository.created
    assert len(created) == 1
    assert created[0]["workspace_id"] != env.workspace.id
    checkout = await env.manager.workspace_store.get(created[0]["workspace_id"])
    assert checkout.workspace_root == str(fake_worktrees.root)


async def test_a_same_chat_task_with_a_worktree_keeps_running_there(
    scheduler_env, fake_worktrees
):
    env = scheduler_env
    task = await _make_task(env, worktree_enabled=True, chat_mode="same")

    await env.service._run_chat_turn(task)
    stored = await env.store.get(task.id)
    await env.service._run_chat_turn(stored)

    # One checkout, one chat: the second run continues the conversation, and
    # that conversation is in the run's own folder.
    assert len(fake_worktrees.calls) == 1
    assert len(env.manager.chat_repository.created) == 1


async def test_a_chat_left_in_the_project_folder_is_not_continued_in_a_worktree_run(
    scheduler_env, fake_worktrees
):
    """A task that turns the setting on must not inherit its old chat.

    The chat from a run before the setting existed belongs to the project
    folder, and continuing it would send this run's writes exactly where the
    setting exists to keep them out of. The chat mode says "same", so the
    honest answer is a chat in the checkout, not the old conversation.
    """
    env = scheduler_env
    task = await _make_task(env, chat_mode="same")
    # A real run before the setting existed: its chat is in the project folder
    # and the task now points at it.
    await env.service._run_chat_turn(task)
    old_chat = env.manager.chat_repository.created[0]
    assert old_chat["workspace_id"] == env.workspace.id
    env.manager.chat_repository.created.clear()

    # The person turns the setting on; the next run must not continue that chat.
    await env.store.update(task.id, worktree_enabled=True)
    stored = await env.store.get(task.id)

    await env.service._run_chat_turn(stored)

    created = env.manager.chat_repository.created
    assert len(created) == 1, "the old chat must not be reused"
    assert created[0]["chat_id"] != old_chat["chat_id"]
    assert created[0]["workspace_id"] != env.workspace.id
    checkout = await env.manager.workspace_store.get(created[0]["workspace_id"])
    assert checkout.workspace_root == str(fake_worktrees.root)
