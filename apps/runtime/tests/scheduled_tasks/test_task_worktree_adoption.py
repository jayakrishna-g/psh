"""A task keeps running when its checkout loses its workspace row.

Real sequence this covers: the task has made its worktree, then the workspace
row for that checkout is deleted (Storage cleanup, or a client re-registering
the folder). The task's branch is still attached to the worktree on disk, so
git refuses to check it out a second time — the task would fail on every run
after. It must adopt the folder it already has instead.

The mirror case is the folder going and the registration staying: deleted in
Explorer rather than through Cairnly. Git then refuses to make anything at that
path at all, so the task needs the dead registration pruned.

Both recoveries have to survive the task being renamed, because the folder is
named partly after the title and the title stays editable afterwards. Finding
the checkout by a name recomputed from the current title meant a renamed task
looked for a folder that never existed — so it neither adopted nor pruned, and
asked git for a branch its own dead registration still held.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest
from local_runtime.git.lifecycle import WorktreeLifecycle
from local_runtime.git.service import GitRepository
from local_runtime.git.worktrees import GitWorktrees, safe_segment
from local_runtime.scheduled_tasks.service import SchedulerService
from local_runtime.scheduled_tasks.worktree_errors import WorktreeUnavailable

from tests.scheduled_tasks.fakes import _make_task


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()


@pytest.fixture
def repo(tmp_path, monkeypatch):
    """A real repository, with Cairnly's home pointed at the test's tmp_path.

    `GitWorktrees` resolves the managed root from `Path.home()`, so the home is
    patched rather than passed: this is what proves the adoption finds a
    checkout under the managed root without being told where it is.
    """
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))

    source = tmp_path / "source"
    source.mkdir()
    _git(source, "init", "-q")
    _git(source, "config", "user.email", "t@example.com")
    _git(source, "config", "user.name", "t")
    (source / "README.md").write_text("hello\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-q", "-m", "init")
    return source, home


async def test_a_checkout_whose_workspace_row_vanished_is_adopted(scheduler_env, repo):
    env = scheduler_env
    source, _home = repo
    # Point the task at a real repository rather than the fixture's empty folder.
    workspace = await env.manager.workspace_store.upsert(str(source))
    task = await _make_task(env, workspace_id=workspace.id, worktree_enabled=True)
    service: SchedulerService = env.service

    # The first run makes the checkout, exactly as production would.
    lifecycle = WorktreeLifecycle(env.manager.workspace_store, None)
    created = await lifecycle.create(workspace.id, service._worktree_request(task))
    await env.store.set_worktree_workspace(task.id, created["workspaceId"])
    checkout = Path(created["workspaceRoot"])
    assert checkout.is_dir()

    # Now the checkout loses its workspace row, while the folder and its branch
    # stay behind — what a Storage removal that misses the folder leaves.
    await env.manager.workspace_store.delete(created["workspaceId"])
    with pytest.raises(KeyError):
        await env.manager.workspace_store.get(created["workspaceId"])

    recorded = await env.store.get(task.id)
    reused = await service.task_run_workspace(recorded)

    # It adopted the folder it already had instead of failing on its own branch.
    adopted = await env.manager.workspace_store.get(reused)
    assert Path(adopted.workspace_root).resolve() == checkout.resolve()
    reread = await env.store.get(task.id)
    assert reread.worktree_workspace_id == reused
    assert reread.worktree_workspace_id != created["workspaceId"]


async def _first_checkout(env, service, task) -> dict[str, str]:
    """Make the task's checkout the way its first run would, and record it."""
    lifecycle = WorktreeLifecycle(env.manager.workspace_store, None)
    created = await lifecycle.create(task.workspace_id, service._worktree_request(task))
    await env.store.set_worktree_workspace(task.id, created["workspaceId"])
    return created


async def test_a_run_recovers_from_a_checkout_folder_deleted_by_hand(
    scheduler_env, repo
):
    env = scheduler_env
    source, _home = repo
    workspace = await env.manager.workspace_store.upsert(str(source))
    task = await _make_task(env, workspace_id=workspace.id, worktree_enabled=True)
    service: SchedulerService = env.service
    created = await _first_checkout(env, service, task)
    checkout = Path(created["workspaceRoot"])

    # Deleted in Explorer, or by a cleanup script: the folder goes, git's
    # registration of it stays. Nothing in Cairnly deleted anything, so the
    # workspace row stays too, owning a path with nothing at it.
    shutil.rmtree(checkout)
    assert not checkout.exists()

    recorded = await env.store.get(task.id)
    rebuilt = await service.task_run_workspace(recorded)

    # A fresh checkout at the same path, on the same branch: the run works
    # rather than failing on a path git still holds a dead registration for.
    assert checkout.is_dir()
    made = await env.manager.workspace_store.get(rebuilt)
    assert Path(made.workspace_root).resolve() == checkout.resolve()
    assert _git(checkout, "rev-parse", "--abbrev-ref", "HEAD") == (
        service._worktree_request(recorded)["branchName"]
    )
    # The same registration, taken back rather than duplicated: a second row
    # for the path would have been refused, and anything made in the old
    # workspace -- the task's own chats -- still points somewhere real.
    assert rebuilt == created["workspaceId"]
    reread = await env.store.get(task.id)
    assert reread.worktree_workspace_id == rebuilt


async def test_without_the_prune_the_deleted_folder_ends_the_task(
    scheduler_env, repo, monkeypatch
):
    # The same sequence with the prune taken out, to show what it is holding
    # up: the destination stays registered to the folder that is gone, and a
    # checkout there is refused for good -- every later run of the task fails,
    # not just the one that lost its folder.
    env = scheduler_env
    source, _home = repo
    workspace = await env.manager.workspace_store.upsert(str(source))
    task = await _make_task(env, workspace_id=workspace.id, worktree_enabled=True)
    service: SchedulerService = env.service
    created = await _first_checkout(env, service, task)
    shutil.rmtree(Path(created["workspaceRoot"]))

    monkeypatch.setattr(GitWorktrees, "prune", lambda self: [])

    recorded = await env.store.get(task.id)
    with pytest.raises(WorktreeUnavailable) as caught:
        await service.task_run_workspace(recorded)

    assert "Worktree destination is already registered" in str(caught.value.reason)


async def test_without_the_reopen_the_stale_workspace_row_ends_the_task(
    scheduler_env, repo, monkeypatch
):
    # The other half. Git's registration is not the only thing left pointing at
    # the folder: the workspace row is too, and a second row for that path is
    # refused -- so the run has to take the old one back, not make a new one.
    env = scheduler_env
    source, _home = repo
    workspace = await env.manager.workspace_store.upsert(str(source))
    task = await _make_task(env, workspace_id=workspace.id, worktree_enabled=True)
    service: SchedulerService = env.service
    created = await _first_checkout(env, service, task)
    shutil.rmtree(Path(created["workspaceRoot"]))

    passes_through = WorktreeLifecycle.create

    async def without_reopen(self, source_id, request, *, reopen_workspace_id=None):
        return await passes_through(self, source_id, request)

    monkeypatch.setattr(WorktreeLifecycle, "create", without_reopen)

    recorded = await env.store.get(task.id)
    with pytest.raises(WorktreeUnavailable) as caught:
        await service.task_run_workspace(recorded)

    assert "already registered at the destination" in str(caught.value.reason)


async def test_adoption_still_prefers_a_checkout_that_answers(scheduler_env, repo):
    env = scheduler_env
    source, _home = repo
    workspace = await env.manager.workspace_store.upsert(str(source))
    task = await _make_task(env, workspace_id=workspace.id, worktree_enabled=True)
    service: SchedulerService = env.service

    lifecycle = WorktreeLifecycle(env.manager.workspace_store, None)
    created = await lifecycle.create(workspace.id, service._worktree_request(task))
    await env.store.set_worktree_workspace(task.id, created["workspaceId"])

    recorded = await env.store.get(task.id)
    calls: list[object] = []

    async def spy(_task, **_kwargs):
        calls.append(_task)
        raise AssertionError("a live checkout must not be rebuilt or re-adopted")

    service._make_worktree = spy  # type: ignore[method-assign]
    assert await service.task_run_workspace(recorded) == created["workspaceId"]
    assert calls == []


async def test_a_renamed_task_recovers_from_a_deleted_checkout_folder(
    scheduler_env, repo
):
    """Renaming a task must not strand the checkout it already made.

    The folder name carries the title, so a rename changes what the name
    would be recomputed to -- and the checkout on disk keeps the old one.
    Looked up by that recomputed name, a renamed task found nothing, skipped
    the prune that lives on that path, and then asked git for a second
    checkout of a branch its dead registration still held. Git refuses that,
    so every run after the rename failed rather than just the one that lost
    its folder.
    """
    env = scheduler_env
    source, _home = repo
    workspace = await env.manager.workspace_store.upsert(str(source))
    # An explicit branch, which a rename does not change: that is what makes
    # the old registration's hold on it outlive the rename.
    task = await _make_task(
        env,
        workspace_id=workspace.id,
        title="Before",
        worktree_enabled=True,
        worktree_branch="task-branch",
    )
    service: SchedulerService = env.service
    created = await _first_checkout(env, service, task)
    checkout = Path(created["workspaceRoot"])
    assert "Before" in checkout.name

    shutil.rmtree(checkout)
    await env.store.update(task.id, title="After the rename")

    recorded = await env.store.get(task.id)
    rebuilt = await service.task_run_workspace(recorded)

    # The run works, on the branch the task was given.
    made = await env.manager.workspace_store.get(rebuilt)
    root = Path(made.workspace_root)
    assert root.is_dir()
    assert _git(root, "rev-parse", "--abbrev-ref", "HEAD") == "task-branch"
    # Nothing is left registered at the folder that was deleted.
    trees = GitWorktrees(GitRepository(str(source)))
    assert checkout.resolve() not in [Path(e["path"]).resolve() for e in trees.list()]


async def test_matching_on_the_whole_name_breaks_a_renamed_task(
    scheduler_env, repo, monkeypatch
):
    # The same sequence with the id-prefix match taken back out, to show what
    # it holds up: matching the recomputed name means the renamed task never
    # finds its own checkout, and git refuses the branch it still holds.
    env = scheduler_env
    source, _home = repo
    workspace = await env.manager.workspace_store.upsert(str(source))
    task = await _make_task(
        env,
        workspace_id=workspace.id,
        title="Before",
        worktree_enabled=True,
        worktree_branch="task-branch",
    )
    service: SchedulerService = env.service
    created = await _first_checkout(env, service, task)
    shutil.rmtree(Path(created["workspaceRoot"]))
    await env.store.update(task.id, title="After the rename")

    monkeypatch.setattr(
        type(service),
        "_names_this_task",
        staticmethod(lambda folder, prefix: folder == prefix),
    )

    recorded = await env.store.get(task.id)
    with pytest.raises(WorktreeUnavailable) as caught:
        await service.task_run_workspace(recorded)

    assert "already used by worktree" in str(caught.value.reason)


async def test_a_renamed_task_adopts_the_checkout_it_already_has(scheduler_env, repo):
    """A rename with the folder still there keeps the task's own history.

    Not just a failure to recover: a renamed task that minted a second
    checkout would leave the commits its earlier runs made in a folder it no
    longer looks at, which is the continuity the one-checkout-per-task rule
    exists for.
    """
    env = scheduler_env
    source, _home = repo
    workspace = await env.manager.workspace_store.upsert(str(source))
    task = await _make_task(
        env, workspace_id=workspace.id, title="Before", worktree_enabled=True
    )
    service: SchedulerService = env.service
    created = await _first_checkout(env, service, task)
    checkout = Path(created["workspaceRoot"])

    # The row goes, the folder stays -- and the title changes.
    await env.manager.workspace_store.delete(created["workspaceId"])
    await env.store.update(task.id, title="After the rename")

    recorded = await env.store.get(task.id)
    reused = await service.task_run_workspace(recorded)

    adopted = await env.manager.workspace_store.get(reused)
    assert Path(adopted.workspace_root).resolve() == checkout.resolve()


async def test_the_folder_name_is_unchanged_by_prefix_matching(scheduler_env):
    """The checkout folders already on disk must keep the names they have.

    Deriving the name through the prefix rather than in one call has to be a
    refactor and nothing more: a different name would orphan every checkout
    an earlier build made.
    """
    env = scheduler_env
    service: SchedulerService = env.service
    for title in ("MR summary", "", "...", "-leading", "x" * 300):
        task = await _make_task(env, title=title, worktree_enabled=True)
        name = service._worktree_request(task)["workspaceName"]
        assert name == safe_segment(f"task-{task.id}-{title}")[:200]
        assert service._names_this_task(name, service._worktree_folder_prefix(task))
