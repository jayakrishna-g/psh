"""Coordinator distinguishes retrieval deadlines from queries the model can fix."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from local_runtime.harness.capabilities.transcript import work
from local_runtime.harness.deps import HarnessDeps
from local_runtime.manager.agent import manager_toolset
from pydantic_ai import ModelRetry, RunContext
from pydantic_ai.models.test import TestModel
from pydantic_ai.usage import RunUsage
from tests.manager import test_manager_transcripts as fixtures

runtime = fixtures.runtime


@pytest.mark.parametrize("tool_name", ["search_transcript", "read_transcript"])
@pytest.mark.parametrize("failure", ["deadline", "query"])
async def test_transcript_deadlines_return_notices_while_invalid_queries_retry(
    runtime, tmp_path, monkeypatch, tool_name, failure,
):
    _, chat = await fixtures.worker(runtime, tmp_path)
    service = runtime.manager_thread
    found = await service.search_transcript(fixtures.USER, "okapi", chat_id=chat.chat_id)
    arguments = {"chat_id": chat.chat_id}
    if tool_name == "search_transcript":
        arguments.update(query="okapi" if failure == "deadline" else "(", regex=failure == "query")
    else:
        arguments["ref"] = fixtures.first_ref(found) if failure == "deadline" else "invalid-ref"
    if failure == "deadline":
        # Expire the real shared reader's work token, without bypassing the
        # Coordinator's authorization, file selection, or tool wrappers.
        monkeypatch.setattr(work, "SEARCH_SECONDS", -1)
    context = RunContext(
        deps=HarnessDeps(
            backend=SimpleNamespace(workspace_root=tmp_path),
            user_id=fixtures.USER, chat_id=service.chat_id(fixtures.USER),
        ),
        model=TestModel(), usage=RunUsage(),
    )
    toolset = manager_toolset(service)
    tools = await toolset.get_tools(context)
    if failure == "query":
        with pytest.raises(ModelRetry):
            await toolset.call_tool(tool_name, arguments, context, tools[tool_name])
    else:
        notice = await toolset.call_tool(tool_name, arguments, context, tools[tool_name])
        assert isinstance(notice, str)
        assert "time limit" in notice
