"""Declarative runner for self-contained integration test cases.

Each case is a folder under the runtime-root ``test_cases/`` and runs through the
REAL ``SessionManager.run_prompt`` pipeline (scripted LLM -> StreamEventTranslator
-> wire events -> persistence -> lifecycle). Adding a case = adding a folder.

Case folder layout
------------------
    test_cases/<name>/
      main.yaml      # REQUIRED — the current user message + LLM script + expectations
      turns.yaml     # optional — prior conversation ("old messages"), pre-seeded
      data/          # optional — files copied into the workspace .cairnly/ folder
      workspace/     # optional — files copied into the workspace root

main.yaml schema
----------------
    description: str                          # what the case verifies (human-readable)
    mode: dangerous-edit | edit | plan         # default dangerous-edit
    message: str                               # the current user message
    model:                                     # the LLM's scripted steps this turn
      - {text: str, chunks?: int, block?: bool}
      - {tool: name, args: {...}, call_id?: str}
      - {tools: [ {tool, args, call_id?} ]}
    stop: bool                                 # stop the turn after first delta
    approve: true | "deny"                     # resolve any approval_request
    setup:                                     # optional inline alternative to data/workspace
      files: {relpath: content}
      permissions: [ {tool, pattern, action} ]
    expect:
      wire_types: [str]                        # wire-event types that must appear
      no_wire_types: [str]                     # wire-event types that must NOT appear
      state: IDLE | ERROR | ...
      files: {relpath: content}                # exact on-disk content
      files_contain: {relpath: substring}      # substring of on-disk content
      no_files: [relpath]                      # must NOT exist
      llm_user_prompts: [str]                  # exact user prompts the LLM saw (prior + current)
      llm_assistant_contains: [str]            # assistant texts the LLM saw (substring)
      llm_tool_results_contain: [str]          # tool results fed back (substring)
      history_contains: [str]                  # persisted UI history (substring)

turns.yaml schema
-----------------
    messages:
      - {role: user, content: str}
      - {role: assistant, content: str}
"""

from __future__ import annotations

import asyncio
import json
import shutil
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import yaml
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.services import ChatServices
from local_runtime.chat.sessions import SessionManager
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend, build_capabilities
from local_runtime.harness.tools.approval import resolve_approval
from local_runtime.persistence.chat.chat_metadata import (
    ChatMetadataFileStore as ChatMetaStore,
)
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.engine import open_db
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from local_runtime.persistence.workspace.workspace_memory import (
    WorkspaceMemoryFileStore as MemoryStore,
)
from pydantic_ai import Agent, DeferredToolRequests
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    UserPromptPart,
)
from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage

from tests.builtin_plugins import builtin_snapshot
from tests.integration.conftest import SeededStore, build_seeded_manager, close_seeded_store
from tests.integration.llm_mock import (
    ScriptedLLM,
    Step,
    assistant_texts,
    error_step,
    text_step,
    tool,
    tool_returns,
    tool_step,
    tools_step,
    user_prompts,
)

_WS_ID = "ws1"
_CHAT_ID = "chat1"


def _parse_step(raw: dict[str, Any]) -> Step:
    if "tools" in raw:
        return tools_step(
            *[
                tool(t["tool"], t.get("args", {}), t.get("call_id", f"call-{i}"))
                for i, t in enumerate(raw["tools"])
            ]
        )
    if "tool" in raw:
        return tool_step(raw["tool"], raw.get("args", {}), raw.get("call_id", "call-1"))
    if raw.get("error"):
        message = raw["error"] if isinstance(raw["error"], str) else "scripted model failure"
        return error_step(message, text=raw.get("text", ""))
    return text_step(
        raw.get("text", ""),
        chunks=int(raw.get("chunks", 1)),
        block=bool(raw.get("block", False)),
    )


def _to_model_messages(prior: list[dict]) -> list[ModelMessage]:
    """Convert turns.yaml ``messages`` into pydantic-ai ModelMessages to pre-seed
    the chat history (so the current turn's LLM sees the prior conversation)."""
    out: list[ModelMessage] = []
    for msg in prior:
        role = msg.get("role")
        content = msg.get("content", "")
        if role == "user":
            out.append(ModelRequest(parts=[UserPromptPart(content=content)]))
        elif role == "assistant":
            out.append(ModelResponse(parts=[TextPart(content=content)]))
        else:
            raise ValueError(f"turns.yaml: unknown role {role!r}")
    return out


async def _seed_store(
    tmp_path: Path, workspace_root: Path
) -> SeededStore:
    engine = await create_engine(tmp_path / "index.db")
    await init_tables(engine)
    session_factory = create_session_factory(engine)
    async with session_factory() as session:
        session.add(
            WorkspaceModel(id=_WS_ID, workspace_root=str(workspace_root), client_context={})
        )
        await session.flush()
        session.add(
            ChatModel(id=_CHAT_ID, user_id="user1", workspace_id=_WS_ID, title="Test")
        )
        await session.commit()
    data_root = tmp_path / "store"
    message_store = MessageStore(data_root=data_root, sessionmaker=session_factory)
    meta_store = ChatMetaStore(data_root)
    await message_store.init_chat(workspace_id=_WS_ID, chat_id=_CHAT_ID)
    meta_store.init_chat(workspace_id=_WS_ID, chat_id=_CHAT_ID)
    return SeededStore(
        data_root=data_root, session_factory=session_factory,
        message_store=message_store, meta_store=meta_store,
        db=await open_db(tmp_path / "index.db"), engine=engine,
    )


def _build_agent(
    message_store: MessageStore,
    meta_store: ChatMetaStore,
    workspace_root: Path,
    llm: ScriptedLLM,
    mode: str,
) -> ChatAgent:
    chat_service = MagicMock()
    chat_service.get_chat = AsyncMock(return_value=SimpleNamespace(extra={}))
    chat_service.update_chat = AsyncMock()
    runtime_events = RuntimeEventApp()
    agent = ChatAgent(
        chat_id=_CHAT_ID,
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=chat_service,
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=message_store,
            chat_meta_store=meta_store,
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
            lifecycle_publisher=ChatLifecyclePublisher(runtime_events),
            lifecycle_snapshot_reader=ChatLifecycleSnapshotReader(runtime_events),
        ),
    )
    capabilities, permissions = build_capabilities(
        mode,
        workspace_root=workspace_root,
        memory_store=MemoryStore(workspace_root / ".cairnly" / "memory"),
        plan_store=PlanStore(meta_store.data_root),
        meta_store=meta_store,
        message_store=message_store,
        workspace_id=_WS_ID,
        chat_id=_CHAT_ID,
        plugins=builtin_snapshot(),
    )
    backend = build_backend(workspace_root)
    real_agent = Agent(
        llm.model,
        capabilities=capabilities,
        deps_type=HarnessDeps,
        output_type=[str, DeferredToolRequests],
    )

    async def fake_build(self: ChatAgent) -> None:
        self.workspace_id = _WS_ID
        self._user_id = "user1"
        self._llm_id = "mock-llm"
        self._harness_mode = mode
        self._agent = real_agent
        self._model = object()
        self._backend = backend
        self._permissions = permissions or []
        self._context_window = 200_000
        self._capabilities = capabilities

    agent._build = fake_build.__get__(agent, ChatAgent)
    return agent


def _resolve_approval(event: dict, approve: Any) -> None:
    approved = approve != "deny"
    decisions = {
        call["tool_call_id"]: ApprovalDecision(approved=approved)
        for call in event["tool_calls"]
    }
    resolve_approval(
        event["request_id"],
        ApprovalResponseMessage(request_id=event["request_id"], decisions=decisions),
    )


async def _run_turn(
    manager: SessionManager, agent: ChatAgent, message: str, *, stop: bool, approve: Any
) -> list[dict]:
    events: list[dict] = []

    if approve == "never":
        # The user never responds to the approval prompt: the turn must NOT
        # proceed (the tool stays unexecuted) until we abandon it via stop.
        async def _consume() -> None:
            async for ev in manager.run_prompt(_CHAT_ID, prompt=message):
                events.append(ev)

        task = asyncio.create_task(_consume())
        for _ in range(400):
            if any(e.get("type") == "approval_request" for e in events):
                break
            await asyncio.sleep(0.01)
        assert any(e.get("type") == "approval_request" for e in events), (
            "expected an approval_request"
        )
        await asyncio.sleep(0.2)
        assert not any(e.get("type") == "done" for e in events), (
            "turn completed without the pending approval being resolved"
        )
        await agent.request_stop()
        await asyncio.wait_for(task, timeout=15.0)
        return events

    if stop:
        async def _consume() -> None:
            async for ev in manager.run_prompt(_CHAT_ID, prompt=message):
                events.append(ev)

        task = asyncio.create_task(_consume())
        for _ in range(400):
            if any(e.get("type") == "text_delta" for e in events):
                break
            await asyncio.sleep(0.01)
        await agent.request_stop()
        await asyncio.wait_for(task, timeout=15.0)
        return events

    async def _consume() -> None:
        async for ev in manager.run_prompt(_CHAT_ID, prompt=message):
            events.append(ev)
            if approve is not None and ev.get("type") == "approval_request":
                _resolve_approval(ev, approve)

    await asyncio.wait_for(_consume(), timeout=20.0)
    return events


async def _assert_expectations(
    expect: dict,
    events: list[dict],
    agent: ChatAgent,
    workspace_root: Path,
    llm: ScriptedLLM,
    message_store: MessageStore,
) -> None:
    types = [e.get("type") for e in events]
    for wire_type in expect.get("wire_types", []):
        assert wire_type in types, f"missing wire type {wire_type!r}; got {types}"
    for wire_type in expect.get("no_wire_types", []):
        assert wire_type not in types, f"unexpected wire type {wire_type!r}; got {types}"
    if "state" in expect:
        assert agent.state.name == expect["state"], (
            f"state {agent.state.name} != {expect['state']}"
        )
    for rel, content in (expect.get("files") or {}).items():
        path = workspace_root / rel
        assert path.exists(), f"expected file {rel} to exist"
        assert path.read_text() == content, f"{rel} content mismatch"
    for rel, sub in (expect.get("files_contain") or {}).items():
        path = workspace_root / rel
        assert path.exists(), f"expected file {rel} to exist"
        assert sub in path.read_text(), f"{sub!r} not found in {rel}"
    for rel in expect.get("no_files", []):
        assert not (workspace_root / rel).exists(), f"{rel} should not exist"

    # The first model call of the (current) turn — what the LLM saw entering it.
    seen = llm.received[0] if llm.received else []
    if "llm_user_prompts" in expect:
        assert user_prompts(seen) == expect["llm_user_prompts"], (
            f"user prompts seen by LLM: {user_prompts(seen)}"
        )
    for sub in expect.get("llm_assistant_contains", []):
        assert any(sub in t for t in assistant_texts(seen)), (
            f"{sub!r} not in assistant texts {assistant_texts(seen)}"
        )
    if expect.get("llm_tool_results_contain"):
        joined = " ".join(r for rec in llm.received for r in tool_returns(rec))
        for sub in expect["llm_tool_results_contain"]:
            assert sub in joined, f"{sub!r} not in tool results {joined!r}"

    if expect.get("history_contains"):
        ui = await message_store.read_ui_history(workspace_id=_WS_ID, chat_id=_CHAT_ID)
        blob = " ".join(str(line) for line in ui)
        for sub in expect["history_contains"]:
            assert sub in blob, f"{sub!r} not in persisted history"


async def run_case(case_dir: Path, tmp_path: Path) -> None:
    """Execute one self-contained test-case folder end to end."""
    main = yaml.safe_load((case_dir / "main.yaml").read_text())

    prior: list[dict] = []
    turns_path = case_dir / "turns.yaml"
    if turns_path.is_file():
        prior = (yaml.safe_load(turns_path.read_text()) or {}).get("messages") or []

    mode = main.get("mode", "dangerous-edit")
    workspace_root = tmp_path / "ws"
    workspace_root.mkdir()

    # workspace/ -> workspace root; data/ -> workspace .cairnly/
    if (case_dir / "workspace").is_dir():
        shutil.copytree(case_dir / "workspace", workspace_root, dirs_exist_ok=True)
    if (case_dir / "data").is_dir():
        cairnly = workspace_root / ".cairnly"
        cairnly.mkdir(parents=True, exist_ok=True)
        shutil.copytree(case_dir / "data", cairnly, dirs_exist_ok=True)

    # optional inline setup (alternative to the data/ and workspace/ folders)
    setup = main.get("setup") or {}
    for rel, content in (setup.get("files") or {}).items():
        path = workspace_root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    if setup.get("permissions"):
        cairnly = workspace_root / ".cairnly"
        cairnly.mkdir(parents=True, exist_ok=True)
        (cairnly / "permissions.json").write_text(json.dumps({"rules": setup["permissions"]}))

    seeded = await _seed_store(tmp_path, workspace_root)
    try:
        message_store, meta_store = seeded.message_store, seeded.meta_store
        if prior:
            await message_store.append_model_messages(
                workspace_id=_WS_ID, chat_id=_CHAT_ID, messages=_to_model_messages(prior)
            )

        llm = ScriptedLLM([_parse_step(s) for s in main.get("model", [])])
        agent = _build_agent(message_store, meta_store, workspace_root, llm, mode)
        manager = build_seeded_manager(seeded, tmp_path)

        async def _factory(chat_id: str) -> ChatAgent:
            return agent

        manager._get_or_build_agent = _factory

        expect = main.get("expect") or {}
        events = await _run_turn(
            manager,
            agent,
            main["message"],
            stop=bool(main.get("stop")),
            approve=main.get("approve"),
        )
        await _assert_expectations(expect, events, agent, workspace_root, llm, message_store)
    finally:
        await close_seeded_store(seeded)
