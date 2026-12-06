"""Fixtures for runtime integration tests.

``harness_world`` gives a real pydantic-ai ``Agent`` wired with the real
``dangerous-edit`` capability stack (file tools that execute for real against a
sandboxed workspace, no approval round-trip) driven by a scripted LLM. ``seeded``
gives a real SQLite index + ``MessageStore`` for persistence assertions.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path

import pytest
from aiosqlite import Connection
from local_runtime.chat.sessions import SessionManager
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend, build_capabilities
from local_runtime.persistence.chat.chat_metadata import (
    ChatMetadataFileStore as ChatMetaStore,
)
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.engine import open_db
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from local_runtime.settings import RuntimeSettings
from pydantic_ai import Agent, DeferredToolRequests
from sqlalchemy.ext.asyncio import AsyncEngine

from tests.builtin_plugins import builtin_snapshot
from tests.integration.llm_mock import ScriptedLLM


@dataclass
class HarnessWorld:
    """A real, sandboxed harness ready to run a scripted turn."""

    workspace_dir: Path
    deps: HarnessDeps
    capabilities: list

    def agent(self, llm: ScriptedLLM) -> Agent:
        return Agent(
            llm.model,
            capabilities=self.capabilities,
            deps_type=HarnessDeps,
            output_type=[str, DeferredToolRequests],
        )

    async def run(self, llm: ScriptedLLM, prompt: str, **kwargs):
        return await self.agent(llm).run(prompt, deps=self.deps, **kwargs)


@pytest.fixture
def workspace_dir(tmp_path: Path) -> Path:
    ws = tmp_path / "ws"
    ws.mkdir()
    return ws


@pytest.fixture
def harness_world(workspace_dir: Path) -> HarnessWorld:
    backend = build_backend(workspace_dir)
    capabilities, _permissions = build_capabilities(
        "dangerous-edit", workspace_root=workspace_dir, plugins=builtin_snapshot()
    )
    return HarnessWorld(
        workspace_dir=workspace_dir,
        deps=HarnessDeps(backend=backend),
        capabilities=capabilities,
    )


@dataclass
class SeededStore:
    data_root: Path
    session_factory: object
    message_store: MessageStore
    meta_store: ChatMetaStore
    workspace_id: str = "ws1"
    chat_id: str = "chat1"
    user_id: str = "user1"
    db: Connection | None = None
    engine: AsyncEngine | None = None
    managers: list[SessionManager] = field(default_factory=list)


def build_seeded_manager(seeded: SeededStore, tmp_path: Path) -> SessionManager:
    """Bind admission, actor and persistence to the same real fixture state."""
    settings = RuntimeSettings(
        dev_mode=True, default_cwd=tmp_path, db_path=tmp_path / "index.db",
        default_user_id=seeded.user_id, auth_path=seeded.data_root / "auth.json",
    )
    assert seeded.db is not None
    manager = SessionManager(settings, seeded.db, session_factory=seeded.session_factory)
    assert manager.settings.resolved_data_dir == seeded.data_root
    seeded.managers.append(manager)
    return manager


async def close_seeded_store(seeded: SeededStore) -> None:
    for manager in reversed(seeded.managers):
        await manager.close_all()
    if seeded.db is not None:
        await seeded.db.close()
    if seeded.engine is not None:
        await seeded.engine.dispose()


@pytest.fixture
async def seeded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[SeededStore]:
    """A real SQLite index + MessageStore with a seeded workspace + chat row."""
    engine = await create_engine(tmp_path / "index.db")
    await init_tables(engine)
    session_factory = create_session_factory(engine)

    async with session_factory() as session:
        session.add(
            WorkspaceModel(
                id="ws1",
                workspace_root=str(tmp_path / "ws1"),
                client_context={},
            )
        )
        await session.flush()
        session.add(
            ChatModel(id="chat1", user_id="user1", workspace_id="ws1", title="Test")
        )
        await session.commit()

    data_root = tmp_path / "data"
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(data_root))
    message_store = MessageStore(data_root=data_root, sessionmaker=session_factory)
    meta_store = ChatMetaStore(data_root)
    await message_store.init_chat(workspace_id="ws1", chat_id="chat1")
    meta_store.init_chat(workspace_id="ws1", chat_id="chat1")

    store = SeededStore(
        data_root=data_root, session_factory=session_factory,
        message_store=message_store, meta_store=meta_store,
        db=await open_db(tmp_path / "index.db"), engine=engine,
    )
    try:
        yield store
    finally:
        await close_seeded_store(store)


@pytest.fixture
async def admission_manager(
    seeded: SeededStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[SessionManager]:
    """A production SessionManager over the seeded store, for admission suites."""
    from tests.integration.admission_harness import open_admission_manager

    async with open_admission_manager(seeded, tmp_path, monkeypatch) as manager:
        yield manager
