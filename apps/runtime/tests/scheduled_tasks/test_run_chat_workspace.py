"""A run row says which workspace its chat is in, so the client can open it.

A run of a worktree task makes its chat in the task's checkout, which is a
workspace of its own. The client only had the task's workspace to route with,
so "Open this run's chat" asked for a chat that workspace does not hold and
the route was refused -- dead on every worktree task.

The id is read from the chat rather than stored on the run, which is what
makes it right for history too: a run from before the task had a checkout has
its chat in the project and reports that, not wherever the task points now.
"""

from __future__ import annotations

from local_runtime.persistence.sql.models import ChatModel
from local_runtime.persistence.sql.workspace_store import WorkspaceStore

from tests.scheduled_tasks.fakes import _make_task


async def _chat_in(session_factory, chat_id: str, workspace_id: str | None) -> None:
    """A real chat row, the way a run's chat exists in the database."""
    async with session_factory() as session:
        session.add(
            ChatModel(id=chat_id, user_id="u", workspace_id=workspace_id, status="active")
        )
        await session.commit()


async def test_a_runs_chat_workspace_is_the_checkout_not_the_project(
    scheduler_env, tmp_session_factory, tmp_path
):
    env = scheduler_env
    checkout_root = tmp_path / "checkout"
    checkout_root.mkdir()
    checkout = await WorkspaceStore(tmp_session_factory).upsert(str(checkout_root))
    task = await _make_task(env, worktree_enabled=True)
    await _chat_in(tmp_session_factory, "chat_in_checkout", checkout.id)
    await env.store.start_run(task.id, chat_id="chat_in_checkout")

    (run,) = await env.store.list_runs(task.id)

    assert run.chat_workspace_id == checkout.id
    # The point of the field: it is not the workspace the task belongs to.
    assert checkout.id != task.workspace_id


async def test_a_run_whose_chat_is_in_the_project_reports_the_project(
    scheduler_env, tmp_session_factory
):
    """History must not be dragged into the checkout.

    A run made before the setting was turned on has its chat in the project,
    and reporting the task's current checkout for it would break a link that
    worked.
    """
    env = scheduler_env
    task = await _make_task(env, worktree_enabled=True)
    await _chat_in(tmp_session_factory, "chat_in_project", env.workspace.id)
    await env.store.start_run(task.id, chat_id="chat_in_project")

    (run,) = await env.store.list_runs(task.id)

    assert run.chat_workspace_id == env.workspace.id


async def test_a_run_with_no_chat_reports_nothing(scheduler_env):
    """A skipped fire has no chat, and the outer join must still yield the run."""
    env = scheduler_env
    task = await _make_task(env)
    await env.store.start_run(task.id, chat_id=None, outcome="skipped_missed")

    (run,) = await env.store.list_runs(task.id)

    assert run.chat_id is None
    assert run.chat_workspace_id is None


async def test_a_run_whose_chat_was_deleted_still_lists(scheduler_env):
    """The join is outer on purpose: a chat deleted from the desktop leaves the
    run row behind, and losing it from the history would be worse than a link
    the client falls back on."""
    env = scheduler_env
    task = await _make_task(env)
    await env.store.start_run(task.id, chat_id="chat_never_created")

    (run,) = await env.store.list_runs(task.id)

    assert run.chat_id == "chat_never_created"
    assert run.chat_workspace_id is None


async def test_the_workspace_listing_filters_by_task_but_reports_the_chat(
    scheduler_env, tmp_session_factory, tmp_path
):
    """The two workspaces in that query are different things.

    ``list_runs_for_workspace`` is asked for one project's runs, so it filters
    on the *task's* workspace -- while the id it reports per run is wherever
    that run's chat was made. A run in a checkout has to stay in its project's
    listing, or the sidebar loses it.
    """
    env = scheduler_env
    checkout_root = tmp_path / "checkout-2"
    checkout_root.mkdir()
    checkout = await WorkspaceStore(tmp_session_factory).upsert(str(checkout_root))
    task = await _make_task(env, worktree_enabled=True)
    await _chat_in(tmp_session_factory, "chat_elsewhere", checkout.id)
    await env.store.start_run(task.id, chat_id="chat_elsewhere")

    rows = await env.store.list_runs_for_workspace(env.workspace.id)

    assert [r.chat_workspace_id for r in rows] == [checkout.id]
    # And asking for the checkout returns nothing: no task belongs to it.
    assert await env.store.list_runs_for_workspace(checkout.id) == []


# ── the HTTP contract ────────────────────────────────────────────────────


async def test_the_api_returns_the_chat_workspace_on_a_run(
    api, tmp_session_factory, tmp_path
):
    """The field has to reach the client, which is the only consumer.

    The router's field names are the desktop's ``types.ts``, so this is what
    pins the name the renderer reads off a run.
    """
    client, env = api.client, api.env
    checkout_root = tmp_path / "checkout-api"
    checkout_root.mkdir()
    checkout = await WorkspaceStore(tmp_session_factory).upsert(str(checkout_root))
    task = await _make_task(env, worktree_enabled=True)
    await _chat_in(tmp_session_factory, "chat_over_http", checkout.id)
    await env.store.start_run(task.id, chat_id="chat_over_http")

    rows = (await client.get(f"/api/scheduler/tasks/{task.id}/runs")).json()

    assert [r["chat_workspace_id"] for r in rows] == [checkout.id]

    listing = (
        await client.get(
            "/api/scheduler/runs", params={"workspace_id": env.workspace.id}
        )
    ).json()
    assert [r["chat_workspace_id"] for r in listing] == [checkout.id]


async def test_a_run_reports_the_checkout_folder_as_well_as_its_id(
    scheduler_env, tmp_session_factory, tmp_path
):
    """The id alone cannot be opened.

    A checkout the Runtime made on its own is not one of the Desktop's
    projects, and the Desktop registers a project by folder -- so the path has
    to travel with the id or the link still goes nowhere.
    """
    env = scheduler_env
    checkout_root = tmp_path / "checkout-root"
    checkout_root.mkdir()
    checkout = await WorkspaceStore(tmp_session_factory).upsert(str(checkout_root))
    task = await _make_task(env, workspace_id=env.workspace.id, worktree_enabled=True)
    await _chat_in(tmp_session_factory, "chat_with_root", checkout.id)
    await env.store.start_run(task.id, chat_id="chat_with_root")

    (run,) = await env.store.list_runs(task.id)

    assert run.chat_workspace_id == checkout.id
    assert run.chat_workspace_root == str(checkout_root.resolve())


async def test_a_run_with_no_chat_reports_no_folder(scheduler_env):
    """Both joins are outer, so the row survives with neither field set."""
    env = scheduler_env
    task = await _make_task(env)
    await env.store.start_run(task.id, chat_id=None, outcome="skipped_missed")

    (run,) = await env.store.list_runs(task.id)

    assert run.chat_workspace_id is None
    assert run.chat_workspace_root is None
