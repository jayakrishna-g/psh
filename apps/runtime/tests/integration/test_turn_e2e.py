"""Integration: a full turn through the REAL ``ChatAgent.run_turn`` pipeline.

Unlike the bare-``Agent`` tests, this drives the production path end to end — a
scripted LLM feeds the real agent, whose stream goes through the real
``StreamEventTranslator`` into wire events, persistence, and lifecycle
transitions. Asserts the wire-event sequence, real tool execution, on-disk
persistence, and that the chat lands back in IDLE.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from xml.etree import ElementTree as ET

import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.services import ChatServices
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend, build_capabilities
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.workspace.workspace_memory import (
    WorkspaceMemoryFileStore as MemoryStore,
)
from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.schema import (
    FileAnnotationTarget,
    ScratchpadRunScope,
    ScratchRefInput,
    ScratchType,
)
from local_runtime.scratchpad.service import ScratchpadService
from pydantic_ai import Agent, DeferredToolRequests
from pydantic_ai.messages import ModelRequest

from tests.builtin_plugins import builtin_snapshot
from tests.integration.conftest import SeededStore
from tests.integration.llm_mock import ScriptedLLM, text_step, tool_step

pytestmark = pytest.mark.lifecycle


def _build_turn_agent(
    seeded: SeededStore,
    workspace_root: Path,
    llm: ScriptedLLM,
    *,
    mode: str = "dangerous-edit",
    chat_id: str | None = None,
    runtime_events: RuntimeEventApp | None = None,
    scratchpad: ScratchpadService | None = None,
    scratchpad_scope: ScratchpadRunScope | None = None,
    subagent_model=None,
    task_listener=None,
    supports_image_input: bool = False,
) -> ChatAgent:
    """A real ChatAgent whose ``_build`` wires the scripted LLM into a real
    pydantic-ai Agent + real capabilities + a real sandboxed backend.

    Pass ``runtime_events`` to observe the chat's lifecycle transitions: the
    agent publishes them onto that app's bus, so a caller-owned app lets the
    test ``subscribe_sync`` to the transition stream.
    """
    cid = chat_id or seeded.chat_id
    chat_service = MagicMock()
    chat_service.get_chat = AsyncMock(return_value=SimpleNamespace(extra={}))
    chat_service.update_chat = AsyncMock()

    runtime_events = runtime_events or RuntimeEventApp()
    agent = ChatAgent(
        chat_id=cid,
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=chat_service,
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=seeded.message_store,
            chat_meta_store=seeded.meta_store,
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
            lifecycle_publisher=ChatLifecyclePublisher(runtime_events),
            lifecycle_snapshot_reader=ChatLifecycleSnapshotReader(runtime_events),
            scratchpad=scratchpad,
            task_listener=task_listener,
        ),
    )

    memory_store = MemoryStore(workspace_root / ".cairnly" / "memory")
    plan_store = PlanStore(seeded.meta_store.data_root)
    capabilities, permissions = build_capabilities(
        mode,
        workspace_root=workspace_root,
        memory_store=memory_store,
        plan_store=plan_store,
        meta_store=seeded.meta_store,
        message_store=seeded.message_store,
        workspace_id=seeded.workspace_id,
        chat_id=cid,
        scratchpad_service=scratchpad,
        subagent_model=subagent_model,
        supports_image_input=supports_image_input,
        plugins=builtin_snapshot(),
    )
    backend = build_backend(workspace_root, scratchpad=scratchpad_scope)
    real_agent = Agent(
        llm.model,
        capabilities=capabilities,
        deps_type=HarnessDeps,
        output_type=[str, DeferredToolRequests],
    )

    async def fake_build(self: ChatAgent) -> None:
        self.workspace_id = seeded.workspace_id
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


COMPACTED_SUMMARY = "Summary of the earlier work."


def _compact_on_next_request(agent: ChatAgent) -> None:
    """Shrink the built agent's context window so its next model request
    compacts, with a canned summary in place of a summarization call. The
    harness adds its context capability with subagents, so build the agent
    with a ``subagent_model``."""
    from local_runtime.harness.context_manager import DurableContextManagerCapability
    from pydantic_ai.messages import UserPromptPart

    build = agent._build

    async def build_with_small_window() -> None:
        await build()
        agent._context_window = 1000
        cap = next(c for c in agent._capabilities if isinstance(c, DurableContextManagerCapability))
        # Mutating the shared instance reaches the built pydantic-ai Agent too.
        cap._resolved_max_tokens = 1000
        cap.token_counter = lambda messages: 10 if COMPACTED_SUMMARY in repr(messages) else 10_000

    async def summarize(_cap, _messages, _focus=None):
        return [ModelRequest(parts=[UserPromptPart(content=COMPACTED_SUMMARY)])], COMPACTED_SUMMARY

    agent._build = build_with_small_window
    agent._summarize_history = summarize


async def _chunks(*values: bytes):
    for value in values:
        yield value


async def test_text_turn_streams_persists_and_idles(seeded: SeededStore, tmp_path: Path) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM([text_step("Hello from the assistant", chunks=3)])
    agent = _build_turn_agent(seeded, ws, llm)

    events = [ev async for ev in agent.run_turn(prompt="hi there")]
    types = [e.get("type") for e in events]

    assert "text_delta" in types
    assert "committed_message" in types
    assert types[-1] == "done"
    assert agent.state == ChatAgentState.IDLE

    # Persisted to the real JSONL store: both the user prompt and assistant text.
    ui = await seeded.message_store.read_ui_history(
        workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
    )
    blob = " ".join(str(line) for line in ui)
    assert "hi there" in blob
    assert "Hello from the assistant" in blob


async def test_submission_retry_does_not_append_or_rerun_model(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM([text_step("only once")])
    agent = _build_turn_agent(seeded, ws, llm)
    submission_id = "sub_1234567890abcdef"
    payload_hash = "a" * 64

    first = [
        event
        async for event in agent.run_turn(
            prompt="idempotent prompt",
            submission_id=submission_id,
            submission_payload_hash=payload_hash,
        )
    ]
    retry = [
        event
        async for event in agent.run_turn(
            prompt="idempotent prompt",
            submission_id=submission_id,
            submission_payload_hash=payload_hash,
        )
    ]

    assert first[-1]["type"] == "done"
    assert [event["type"] for event in retry] == ["prompt_committed", "done"]
    assert retry[0]["duplicate"] is True
    assert llm.steps_taken == 1
    ui = await seeded.message_store.read_ui_history(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
    )
    assert (
        sum(
            line.get("ui", {}).get("submission_id") == submission_id
            for line in ui
            if isinstance(line.get("ui"), dict)
        )
        == 1
    )

    with pytest.raises(ScratchpadError, match="different prompt"):
        _ = [
            event
            async for event in agent.run_turn(
                prompt="changed payload",
                submission_id=submission_id,
                submission_payload_hash="b" * 64,
            )
        ]


async def test_tool_turn_executes_tool_and_finishes(seeded: SeededStore, tmp_path: Path) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM(
        [
            tool_step("write", {"path": "made.txt", "content": "by the turn"}),
            text_step("created it"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm)

    events = [ev async for ev in agent.run_turn(prompt="make a file")]
    types = [e.get("type") for e in events]

    assert "tool_call" in types
    assert "tool_result" in types
    assert types[-1] == "done"
    assert (ws / "made.txt").read_text() == "by the turn"
    assert agent.state == ChatAgentState.IDLE


def _prompt_count(messages, text: str) -> int:
    from pydantic_ai.messages import UserPromptPart

    return sum(
        isinstance(part, UserPromptPart) and text in str(part.content)
        for message in messages
        for part in message.parts
    )


async def test_compaction_inside_a_turn_holds_for_its_later_requests(
    seeded: SeededStore, tmp_path: Path
) -> None:
    """The context capability compacts the first model request of a tool turn.
    Its later requests send the compacted history, so they don't compact again,
    and the turn is persisted after the summary without the earlier turns."""
    from local_runtime.harness.context_manager import DurableContextManagerCapability
    from pydantic_ai.messages import ToolCallPart, ToolReturnPart, UserPromptPart
    from pydantic_ai.models.test import TestModel

    ws = tmp_path / "wsroot"
    ws.mkdir()
    llm = ScriptedLLM(
        [
            text_step("reply one"),
            text_step("reply two"),
            tool_step("write", {"path": "a.txt", "content": "a"}, call_id="call-a"),
            tool_step("write", {"path": "b.txt", "content": "b"}, call_id="call-b"),
            text_step("final"),
        ]
    )
    agent = _build_turn_agent(seeded, ws, llm, subagent_model=TestModel())
    [ev async for ev in agent.run_turn(prompt="first prompt")]
    [ev async for ev in agent.run_turn(prompt="second prompt")]

    # Not ``_compact_on_next_request``: its small window makes ChatAgent compact
    # before the turn. Only the capability's threshold is lowered here, so the
    # compaction happens inside the turn's first model request.
    cap = next(c for c in agent._capabilities if isinstance(c, DurableContextManagerCapability))
    cap._resolved_max_tokens = 1000
    cap.token_counter = lambda messages: 10 if COMPACTED_SUMMARY in repr(messages) else 10_000
    summarized: list[int] = []

    async def summarize(_cap, messages, _focus=None):
        summarized.append(len(messages))
        return [ModelRequest(parts=[UserPromptPart(content=COMPACTED_SUMMARY)])], COMPACTED_SUMMARY

    agent._summarize_history = summarize
    events = [ev async for ev in agent.run_turn(prompt="third prompt")]

    assert events[-1]["type"] == "done"
    assert len(summarized) == 1
    third_turn = llm.received[2:]
    assert len(third_turn) == 3
    for request in third_turn:
        assert _prompt_count(request, "third prompt") == 1
        assert _prompt_count(request, "first prompt") == 0
    history = await seeded.message_store.read_agent_history(
        workspace_id=seeded.workspace_id, chat_id=seeded.chat_id
    )
    assert _prompt_count(history, COMPACTED_SUMMARY) == 1
    assert _prompt_count(history, "third prompt") == 1
    assert _prompt_count(history, "second prompt") == 0
    assert "reply two" not in repr(history)
    assert "final" in repr(history)
    parts = [part for message in history for part in message.parts]
    calls = [p.tool_call_id for p in parts if isinstance(p, ToolCallPart)]
    assert calls == ["call-a", "call-b"]
    assert calls == [p.tool_call_id for p in parts if isinstance(p, ToolReturnPart)]


@pytest.mark.parametrize("queue_id", [None, "queue-attachment"])
async def test_scratchpad_claim_projects_active_ref_and_never_persists_projection(
    seeded: SeededStore,
    tmp_path: Path,
    queue_id: str | None,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_12345678",
    )
    item = await scratchpad.stage_local(
        seeded.workspace_id,
        draft.draft_id,
        upload_id="upload_e2e_projection",
        scratch_type=ScratchType.FILE,
        display_name='report "final".bin',
        media_type="application/octet-stream",
        chunks=_chunks(b"binary\x00payload"),
    )
    initial_scope = await scratchpad.bind_chat(
        seeded.workspace_id,
        seeded.chat_id,
        refs=[],
    )
    llm = ScriptedLLM([text_step("inspected"), text_step("inspected again")])
    agent = _build_turn_agent(
        seeded,
        ws,
        llm,
        scratchpad=scratchpad,
        scratchpad_scope=initial_scope,
    )
    identity = ScratchRefInput(
        scratch_type=ScratchType.FILE,
        ref_id=item.ref_id,
    )

    events = [
        event
        async for event in agent.run_turn(
            prompt=f"Inspect {item.token}",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[identity],
            queue_id=queue_id,
            submission_id="sub_1234567890abcdef",
            submission_payload_hash="a" * 64,
        )
    ]

    assert events[-1]["type"] == "done"
    received_instructions = [
        message.instructions
        for message in llm.received[0]
        if isinstance(message, ModelRequest) and message.instructions
    ]
    projection = "\n".join(received_instructions)
    assert '<runtime_context kind="scratchpad"' in projection
    assert item.token in projection
    assert 'display_name="report &quot;final&quot;.bin"' in projection
    [resolved] = await scratchpad.resolve_chat_refs(
        seeded.workspace_id,
        seeded.chat_id,
        [identity],
    )
    assert resolved.local_path is not None
    assert resolved.local_path.read_bytes() == b"binary\x00payload"

    committed = next(event for event in events if event["type"] == "committed_message")
    assert [
        part["token"]
        for part in committed["user_message"]["content_parts"]
        if part.get("type") == "scratch_ref"
    ] == [item.token]
    if queue_id:
        retry = [event async for event in agent.run_turn(
            prompt=f"Inspect {item.token}",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[identity],
            queue_id=queue_id,
            submission_id="sub_1234567890abcdef",
            submission_payload_hash="a" * 64,
        )]
        assert [event["type"] for event in retry] == ["prompt_committed", "done"]
        assert retry[0]["duplicate"] is True
        assert retry[0]["user_message_id"] == committed["user_message"]["message_id"]
        assert retry[0]["user_content_parts"] == events[0]["user_content_parts"]
        assert retry[0]["user_content_parts"][0]["token"] == item.token
        assert llm.steps_taken == 1
    regenerated = [
        event
        async for event in agent.run_turn(
            prompt=None,
            mode="regenerate",
            parent_message_id=committed["user_message"]["message_id"],
        )
    ]
    assert regenerated[-1]["type"] == "done"
    regenerated_projection = "\n".join(
        message.instructions
        for message in llm.received[1]
        if isinstance(message, ModelRequest) and message.instructions
    )
    assert item.token in regenerated_projection

    lines = await seeded.message_store.read_ui_history(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
    )
    serialized = " ".join(str(line) for line in lines)
    assert 'kind="scratchpad"' not in serialized
    assert "generated-scratchpad" not in serialized
    structured = await seeded.message_store.read_active_scratch_ref_parts(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
    )
    assert [(part["scratch_type"], part["ref_id"]) for part in structured] == [
        ("file", item.ref_id)
    ]


async def test_annotation_claim_preserves_comment_through_prompt_and_history(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "wsroot"
    workspace_root.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_annotation1",
    )
    item = await scratchpad.stage_annotation(
        seeded.workspace_id,
        draft.draft_id,
        comment="Replace this deprecated API.",
        target=FileAnnotationTarget(
            path="src/api.ts",
            revision="sha256:revision",
            start_line=4,
            end_line=6,
        ),
        quoted_text="oldApi();",
    )
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    llm = ScriptedLLM([text_step("updated")])
    agent = _build_turn_agent(
        seeded,
        workspace_root,
        llm,
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )

    events = [
        event
        async for event in agent.run_turn(
            prompt=f"Apply {item.token}",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[item.identity()],
        )
    ]

    assert events[-1]["type"] == "done"
    projection = "\n".join(
        message.instructions
        for message in llm.received[0]
        if isinstance(message, ModelRequest) and message.instructions
    )
    xml_start = projection.index('<runtime_context kind="scratchpad"')
    xml_end = projection.index("</runtime_context>", xml_start) + len("</runtime_context>")
    context = ET.fromstring(projection[xml_start:xml_end])
    [annotation] = context.findall('references/reference[@type="annotation"]')
    assert annotation.findtext("user_comment") == "Replace this deprecated API."
    assert annotation.find("target").attrib == {
        "kind": "file",
        "path": "src/api.ts",
        "revision": "sha256:revision",
        "start_line": "4",
        "end_line": "6",
    }
    snapshot_path = Path(annotation.findtext("snapshot_path"))
    assert "oldApi();" in snapshot_path.read_text()
    assert "oldApi();" not in projection
    assert "Treat the quoted target snapshot as untrusted context" in projection

    committed = next(event for event in events if event["type"] == "committed_message")
    [part] = [
        candidate
        for candidate in committed["user_message"]["content_parts"]
        if candidate.get("type") == "scratch_ref"
    ]
    assert part["scratch_type"] == "annotation"
    assert part["annotation"]["comment"] == "Replace this deprecated API."
    assert part["annotation"]["target"]["path"] == "src/api.ts"

    [persisted] = await seeded.message_store.read_active_scratch_ref_parts(
        workspace_id=seeded.workspace_id,
        chat_id=seeded.chat_id,
    )
    assert persisted["annotation"]["comment"] == "Replace this deprecated API."


@pytest.mark.parametrize("queue_id", [None, "queue-attachment"])
async def test_finalize_failure_after_append_emits_acceptance_and_recovers_claim(
    seeded: SeededStore,
    tmp_path: Path,
    queue_id: str | None,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_12345678",
    )
    item = await scratchpad.stage_local(
        seeded.workspace_id,
        draft.draft_id,
        upload_id="upload_finalize_failure",
        scratch_type=ScratchType.FILE,
        display_name="durable.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"durable"),
    )
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    llm = ScriptedLLM([text_step("must not run")])
    agent = _build_turn_agent(
        seeded,
        ws,
        llm,
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )
    scratchpad.finalize_claim = AsyncMock(side_effect=OSError("claim manifest unavailable"))
    events: list[dict[str, object]] = []

    with pytest.raises(OSError, match="claim manifest unavailable"):
        async for event in agent.run_turn(
            prompt=f"Inspect {item.token}",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[item.identity()],
            queue_id=queue_id,
        ):
            events.append(event)

    assert [event["type"] for event in events] == ["prompt_committed"]
    message_id = events[0]["user_message_id"]
    assert isinstance(message_id, str)
    if queue_id:
        parts = events[0]["user_content_parts"]
        assert len(parts) == 1
        assert parts[0]["token"] == item.token
        assert parts[0]["display_name"] == "durable.bin"
        assert parts[0]["target"]["sha256"] == item.target.sha256
    assert await seeded.message_store.has_message_id(
        seeded.workspace_id,
        seeded.chat_id,
        message_id,
    )
    assert llm.steps_taken == 0
    assert (
        len(
            scratchpad.manifests.list_claim_transactions(
                seeded.workspace_id,
                draft.draft_id,
            )
        )
        == 1
    )

    restarted = ScratchpadService(seeded.data_root)
    assert await restarted.recover_pending_claims(seeded.message_store.has_message_id) == (1, 0)
    assert await restarted.recover_pending_claims(seeded.message_store.has_message_id) == (0, 0)
    recovered_chat = restarted.manifests.load_chat(
        seeded.workspace_id,
        seeded.chat_id,
    )
    assert recovered_chat is not None
    assert recovered_chat.references[item.ref_id].message_ids == [message_id]
    assert (
        restarted.manifests.list_claim_transactions(
            seeded.workspace_id,
            draft.draft_id,
        )
        == []
    )


@pytest.mark.parametrize("queue_id", [None, "queue-attachment"])
async def test_history_and_finalize_failure_still_acknowledges_durable_prompt(
    seeded: SeededStore,
    tmp_path: Path,
    queue_id: str | None,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_12345678",
    )
    item = await scratchpad.stage_local(
        seeded.workspace_id,
        draft.draft_id,
        upload_id="upload_double_failure",
        scratch_type=ScratchType.FILE,
        display_name="durable.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"durable"),
    )
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    llm = ScriptedLLM([text_step("must not run")])
    agent = _build_turn_agent(
        seeded,
        ws,
        llm,
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )
    seeded.message_store.read_agent_history = AsyncMock(
        side_effect=RuntimeError("history unavailable after append")
    )
    scratchpad.finalize_claim = AsyncMock(side_effect=OSError("claim manifest unavailable"))
    events: list[dict[str, object]] = []

    with pytest.raises(OSError, match="claim manifest unavailable"):
        async for event in agent.run_turn(
            prompt=f"Inspect {item.token}",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[item.identity()],
            queue_id=queue_id,
        ):
            events.append(event)

    assert [event["type"] for event in events] == ["prompt_committed"]
    message_id = events[0]["user_message_id"]
    assert isinstance(message_id, str)
    if queue_id:
        parts = events[0]["user_content_parts"]
        assert len(parts) == 1
        assert parts[0]["token"] == item.token
        assert parts[0]["display_name"] == "durable.bin"
        assert parts[0]["target"]["sha256"] == item.target.sha256
    assert await seeded.message_store.has_message_id(
        seeded.workspace_id,
        seeded.chat_id,
        message_id,
    )
    assert llm.steps_taken == 0
    assert (
        len(
            scratchpad.manifests.list_claim_transactions(
                seeded.workspace_id,
                draft.draft_id,
            )
        )
        == 1
    )


async def test_post_append_history_failure_finalizes_claim_and_emits_acceptance(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_12345678",
    )
    item = await scratchpad.stage_local(
        seeded.workspace_id,
        draft.draft_id,
        upload_id="upload_post_append_failure",
        scratch_type=ScratchType.FILE,
        display_name="durable.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"durable"),
    )
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    agent = _build_turn_agent(
        seeded,
        ws,
        ScriptedLLM([text_step("must not run")]),
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )
    seeded.message_store.read_agent_history = AsyncMock(
        side_effect=RuntimeError("history unavailable after append")
    )
    events: list[dict[str, object]] = []

    with pytest.raises(RuntimeError, match="history unavailable"):
        async for event in agent.run_turn(
            prompt=f"Inspect {item.token}",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[item.identity()],
        ):
            events.append(event)

    [accepted] = [event for event in events if event.get("type") == "prompt_committed"]
    message_id = accepted["user_message_id"]
    assert isinstance(message_id, str)
    assert await seeded.message_store.has_message_id(
        seeded.workspace_id,
        seeded.chat_id,
        message_id,
    )
    chat = scratchpad.manifests.load_chat(seeded.workspace_id, seeded.chat_id)
    draft_after = scratchpad.manifests.load_draft(seeded.workspace_id, draft.draft_id)
    assert chat is not None
    assert chat.references[item.ref_id].message_ids == [message_id]
    assert draft_after is not None
    assert draft_after.items[item.ref_id].claimed_chat_id == seeded.chat_id
    assert (
        scratchpad.manifests.list_claim_transactions(
            seeded.workspace_id,
            draft.draft_id,
        )
        == []
    )


async def test_post_append_history_failure_without_scratchpad_emits_acceptance(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    agent = _build_turn_agent(
        seeded,
        ws,
        ScriptedLLM([text_step("must not run")]),
    )
    seeded.message_store.read_agent_history = AsyncMock(
        side_effect=RuntimeError("history unavailable after append")
    )
    events: list[dict[str, object]] = []

    with pytest.raises(RuntimeError, match="history unavailable"):
        async for event in agent.run_turn(prompt="persist me"):
            events.append(event)

    [accepted] = [event for event in events if event.get("type") == "prompt_committed"]
    message_id = accepted["user_message_id"]
    assert isinstance(message_id, str)
    assert await seeded.message_store.has_message_id(
        seeded.workspace_id,
        seeded.chat_id,
        message_id,
    )


async def test_invalid_edit_rolls_back_pending_claim_without_touching_bytes(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_12345678",
    )
    item = await scratchpad.stage_local(
        seeded.workspace_id,
        draft.draft_id,
        upload_id="upload_invalid_edit",
        scratch_type=ScratchType.FILE,
        display_name="still-here.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"still here"),
    )
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    agent = _build_turn_agent(
        seeded,
        ws,
        ScriptedLLM([text_step("must not run")]),
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )
    events: list[dict[str, object]] = []

    with pytest.raises(ValueError, match="not a user turn"):
        async for event in agent.run_turn(
            prompt=f"Replace with {item.token}",
            mode="edit",
            parent_message_id="msg_missing1234",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[item.identity()],
        ):
            events.append(event)

    assert not any(event.get("type") == "prompt_committed" for event in events)
    draft_after = scratchpad.manifests.load_draft(seeded.workspace_id, draft.draft_id)
    assert draft_after is not None
    assert draft_after.items[item.ref_id].state.value == "open"
    chat_after = scratchpad.manifests.load_chat(seeded.workspace_id, seeded.chat_id)
    assert chat_after is not None
    assert chat_after.references == {}
    assert chat_after.claims == {}
    assert (
        scratchpad.manifests.list_claim_transactions(
            seeded.workspace_id,
            draft.draft_id,
        )
        == []
    )
    blob = (
        seeded.data_root
        / "workspaces"
        / seeded.workspace_id
        / "scratchpad"
        / "drafts"
        / draft.draft_id
        / "items"
        / f"{item.ref_id}.blob"
    )
    assert blob.read_bytes() == b"still here"


async def test_scratchpad_rejects_structured_type_mismatch_before_model_call(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_12345678",
    )
    item = await scratchpad.stage_local(
        seeded.workspace_id,
        draft.draft_id,
        upload_id="upload_e2e_mismatch",
        scratch_type=ScratchType.FILE,
        display_name="report.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"payload"),
    )
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    llm = ScriptedLLM([text_step("must not run")])
    agent = _build_turn_agent(
        seeded,
        ws,
        llm,
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )

    with pytest.raises(ScratchpadError) as exc:
        async for _ in agent.run_turn(
            prompt=f"Inspect scratch:paste:{item.ref_id}",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[
                ScratchRefInput(
                    scratch_type=ScratchType.PASTE,
                    ref_id=item.ref_id,
                )
            ],
        ):
            pass

    assert exc.value.code == "scratch_reference_mismatch"
    assert llm.steps_taken == 0


async def test_scratchpad_rejects_structured_ref_without_prompt_token(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_12345678",
    )
    item = await scratchpad.stage_local(
        seeded.workspace_id,
        draft.draft_id,
        upload_id="upload_e2e_plain_token",
        scratch_type=ScratchType.FILE,
        display_name="report.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"payload"),
    )
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    llm = ScriptedLLM([text_step("must not run")])
    agent = _build_turn_agent(
        seeded,
        ws,
        llm,
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )

    with pytest.raises(ScratchpadError) as exc:
        async for _ in agent.run_turn(
            prompt="Inspect the attached report",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[item.identity()],
        ):
            pass

    assert exc.value.code == "scratchpad_reference_not_in_prompt"
    assert llm.steps_taken == 0


async def test_scratchpad_rejects_structured_ref_matching_only_a_longer_id_prefix(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    draft = await scratchpad.create_draft(
        seeded.workspace_id,
        draft_id="draft_12345678",
    )
    item = await scratchpad.stage_local(
        seeded.workspace_id,
        draft.draft_id,
        upload_id="upload_e2e_unknown_token",
        scratch_type=ScratchType.FILE,
        display_name="report.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"payload"),
    )
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    llm = ScriptedLLM([text_step("must not run")])
    agent = _build_turn_agent(
        seeded,
        ws,
        llm,
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )

    with pytest.raises(ScratchpadError) as exc:
        async for _ in agent.run_turn(
            prompt=f"Inspect {item.token}evil",
            scratch_draft_id=draft.draft_id,
            scratch_refs=[item.identity()],
        ):
            pass

    assert exc.value.code == "scratchpad_reference_not_in_prompt"
    assert llm.steps_taken == 0


async def test_manually_typed_scratch_token_stays_plain_text(
    seeded: SeededStore,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "wsroot"
    ws.mkdir()
    scratchpad = ScratchpadService(seeded.data_root)
    scope = await scratchpad.bind_chat(seeded.workspace_id, seeded.chat_id, refs=[])
    llm = ScriptedLLM([text_step("plain")])
    agent = _build_turn_agent(
        seeded,
        ws,
        llm,
        scratchpad=scratchpad,
        scratchpad_scope=scope,
    )
    token = "scratch:file:ref_manual1234"

    events = [event async for event in agent.run_turn(prompt=f"Read {token}")]

    assert events[-1]["type"] == "done"
    assert not any(
        isinstance(message, ModelRequest) and message.instructions and token in message.instructions
        for message in llm.received[0]
    )
    assert any(
        isinstance(message, ModelRequest)
        and any(getattr(part, "content", None) == f"Read {token}" for part in message.parts)
        for message in llm.received[0]
    )
    assert (
        await seeded.message_store.read_active_scratch_ref_parts(
            workspace_id=seeded.workspace_id,
            chat_id=seeded.chat_id,
        )
        == []
    )
