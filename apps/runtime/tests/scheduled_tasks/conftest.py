"""The one fixture the scheduler tests share.

It lives here so pytest injects it into every module in this package. It
used to sit in test_scheduler_service.py and be imported by the others,
which ruff reads as a redefinition at each call site that names it as a
parameter (F811) and which needed a noqa on the import besides.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from local_runtime.persistence.sql.scheduler_store import SchedulerTaskStore
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.scheduled_tasks.http_router import router as scheduler_router
from local_runtime.scheduled_tasks.service import SchedulerService

from tests.scheduled_tasks.fakes import FakePublisher, FakeSessionManager


@pytest.fixture
async def scheduler_env(tmp_session_factory, runtime_settings, tmp_path):
    workspace_store = WorkspaceStore(tmp_session_factory)
    # A real directory: the service refuses to run a task whose local
    # workspace folder has gone, so a fake path would fail every run.
    root = tmp_path / "sched-ws"
    root.mkdir()
    workspace = await workspace_store.upsert(str(root))
    manager = FakeSessionManager(workspace_store)
    store = SchedulerTaskStore(tmp_session_factory)
    publisher = FakePublisher()
    service = SchedulerService(
        store=store,
        session_manager=manager,
        settings=runtime_settings,
        publisher=publisher,
    )
    service._scheduler.start(paused=True)  # trigger engine alive, nothing fires
    service._started = True
    # A chat not created by a run is taken to belong to the task's workspace,
    # so "same chat" finds its previous run's chat unless a test says otherwise.
    manager.chat_repository.home_workspace_id = workspace.id
    yield SimpleNamespace(
        service=service,
        store=store,
        manager=manager,
        workspace=workspace,
        publisher=publisher,
    )
    await service.stop()


@pytest.fixture
async def api(scheduler_env):
    """The ``/api/scheduler`` router over the shared env, for contract tests.

    Shared with every module in this package: the router's field names are the
    desktop's ``types.ts``, so a test of one is a test of the other.
    """
    app = FastAPI()
    app.include_router(scheduler_router)
    app.state.scheduler = scheduler_env.service
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield SimpleNamespace(client=client, env=scheduler_env)
