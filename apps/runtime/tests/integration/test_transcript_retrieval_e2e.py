"""Ordinary chats recover pre-compaction evidence through real transcript tools."""

from __future__ import annotations

import asyncio
import json
import re
from unittest.mock import AsyncMock

import pytest
from local_runtime.llm.presets import provider_preset_catalog_json
from pydantic_ai.messages import ModelResponse, TextPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall

from tests.integration.test_parallel_chat_admission import (  # noqa: F401
    _assert_completed,
    _seed_chats,
    _use_model,
    admission_manager,
)


@pytest.mark.parametrize("regex", [False, True], ids=["ranked", "regex"])
async def test_normal_chat_searches_and_reads_saved_evidence_after_compaction(
    admission_manager, seeded, tmp_path, monkeypatch, regex,  # noqa: F811
):
    runtime = admission_manager
    await _seed_chats(seeded, tmp_path, ["history-chat"], ["history-workspace"])
    chat_id, workspace_id = "history-chat", "history-workspace"
    store = runtime.message_store
    await store.init_chat(workspace_id=workspace_id, chat_id=chat_id)
    await store.append_user_turn(workspace_id=workspace_id, chat_id=chat_id, content="Remember the service port")
    await store.append_model_messages(workspace_id=workspace_id, chat_id=chat_id,
                                     messages=[ModelResponse(parts=[TextPart("orchid-recovery-key: port 8123.")])])
    await store.rotate_segment(workspace_id=workspace_id, chat_id=chat_id,
                               summary="The endpoint was recorded earlier.", tokens_summarized=42)
    results = {}

    async def stream(messages, info):
        assert {"search_transcript", "read_transcript"} <= {tool.name for tool in info.function_tools}
        for message in messages:
            for part in message.parts:
                if isinstance(part, ToolReturnPart) and part.tool_name in {"search_transcript", "read_transcript"}:
                    results[part.tool_name] = part.content
        if "search_transcript" not in results:
            yield {0: DeltaToolCall(name="search_transcript", tool_call_id="search-history",
                                   json_args=json.dumps({"query": "orchid-recovery-key", "regex": regex}))}
        elif "read_transcript" not in results:
            match = re.search(r"^\[(\d+:\d+:\d+:\d+)\]", results["search_transcript"], re.M)
            assert match, results["search_transcript"]
            assert match[1].startswith("0:"), "Read the pre-compaction segment"
            yield {0: DeltaToolCall(name="read_transcript", tool_call_id="read-history",
                                   json_args=json.dumps({"ref": match[1], "chars": 500}))}
        else:
            yield "Recovered the saved port: 8123."

    monkeypatch.setattr("local_runtime.llm.registry_base.Marketplacer.get_llm_provider_presets",
                        AsyncMock(return_value=provider_preset_catalog_json()))
    _use_model(runtime, monkeypatch, stream)
    async with asyncio.timeout(20):
        events = [event async for event in runtime.run_prompt(chat_id, prompt="Recover the saved endpoint")]
    _assert_completed(events)
    assert not any(event["type"] == "approval_request" for event in events)
    assert set(results) == {"search_transcript", "read_transcript"}
    for text in results.values():
        assert "orchid-recovery-key: port 8123." in text
        assert len(text) < 1_000
    history = await store.read_ui_history(workspace_id=workspace_id, chat_id=chat_id)
    assert "Recovered the saved port: 8123." in str(history)
