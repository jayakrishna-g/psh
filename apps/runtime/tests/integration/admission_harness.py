"""Shared harness for chat admission integration suites.

Only hosted authentication, model responses and default MCP discovery are
substituted. Agent construction, turn streaming and JSONL persistence are real.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.llm.schemas import LlmModelConfig
from local_runtime.persistence.sql.engine import open_db
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.plugins.api import CHATS
from local_runtime.settings import RuntimeSettings
from local_runtime.workspace.capabilities import CapabilityRegistry
from local_runtime.workspace.watch import WorkspaceWatchLoop
from pydantic_ai.messages import ModelRequest, UserPromptPart
from pydantic_ai.models.function import FunctionModel

from tests.integration.conftest import SeededStore


@asynccontextmanager
async def open_admission_manager(
    seeded: SeededStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[SessionManager]:
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(seeded.data_root))
    # No hosted services or MCP processes are needed to exercise admission.
    monkeypatch.setattr(
        "local_runtime.harness.capabilities.builder.build_runtime_default_mcp_capabilities",
        lambda **kwargs: [],
    )
    # Keep local skill discovery and native watches independent of the test
    # runner's home directory; neither participates in turn admission.
    monkeypatch.setattr(CapabilityRegistry, "_resolve_directories", lambda self: [])
    monkeypatch.setattr(WorkspaceWatchLoop, "start", lambda self: None)
    settings = RuntimeSettings(
        dev_mode=True,
        default_cwd=tmp_path,
        db_path=tmp_path / "index.db",
        api_gateway_url="http://gateway.invalid",
        supabase_url="http://auth.invalid",
    )
    async with AsyncExitStack() as cleanup:
        db = await open_db(settings.db_path)
        cleanup.push_async_callback(db.close)
        events = RuntimeEventApp()
        cleanup.push_async_callback(events.close)
        manager = SessionManager(
            settings,
            db,
            session_factory=seeded.session_factory,
            runtime_events=events,
        )

        # The built-in plugins, started as the runtime starts them.
        await manager.plugins.start(cleanup, services={CHATS: manager.chat_service})

        async def close_manager() -> None:
            # Bounded so a turn that never ends fails the test instead of stalling the run.
            await asyncio.wait_for(manager.close_all(), 10)

        cleanup.push_async_callback(close_manager)
        monkeypatch.setattr(
            manager.auth, "effective_identity", AsyncMock(return_value=("user1", None))
        )
        monkeypatch.setattr(manager.auth, "get_authenticated_user", AsyncMock(return_value=None))
        monkeypatch.setattr(
            manager.llm_registry, "get_context_window", AsyncMock(return_value=200_000)
        )
        monkeypatch.setattr(
            manager.llm_registry, "get_input_capabilities", AsyncMock(return_value=(False, False))
        )
        monkeypatch.setattr(
            manager.llm_registry, "is_user_configured_model", AsyncMock(return_value=False)
        )
        yield manager



def latest_prompt(messages) -> str:
    # Runtime notes may precede the live prompt in the same request.
    return next(
        part.content
        for message in reversed(messages)
        if isinstance(message, ModelRequest)
        for part in reversed(message.parts)
        if isinstance(part, UserPromptPart)
    )


def use_model(manager: SessionManager, monkeypatch: pytest.MonkeyPatch, respond) -> None:
    monkeypatch.setattr(
        manager.llm_registry,
        "build_model_with_config",
        AsyncMock(
            return_value=(
                FunctionModel(stream_function=respond),
                LlmModelConfig(llm_id="test-model", model_name="test-model"),
            )
        ),
    )


async def seed_chats(
    seeded: SeededStore,
    tmp_path: Path,
    chat_ids: list[str],
    workspace_ids: list[str],
    owners: list[str] | None = None,
) -> None:
    async with seeded.session_factory() as session:
        for workspace_id in sorted(set(workspace_ids)):
            root = tmp_path / workspace_id
            root.mkdir()
            session.add(
                WorkspaceModel(id=workspace_id, workspace_root=str(root), client_context={})
            )
        await session.flush()
        owners = owners or ["user1"] * len(chat_ids)
        for chat_id, workspace_id, owner in zip(chat_ids, workspace_ids, owners, strict=True):
            session.add(
                ChatModel(
                    id=chat_id,
                    user_id=owner,
                    workspace_id=workspace_id,
                    title=chat_id,
                    metadata_={
                        "composer_preferences": {"mode": "dangerous-edit", "llm_id": "test-model"}
                    },
                )
            )
        await session.commit()


async def run_turn(manager: SessionManager, chat_id: str, prompt: str) -> list[dict]:
    return [event async for event in manager.run_prompt(chat_id, prompt=prompt)]


def assert_completed(events: list[dict]) -> None:
    assert events[-1]["type"] == "done"
    assert not any(event.get("type") == "error" for event in events), events
