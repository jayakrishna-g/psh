"""Transcript calls own their file worker through cancellation and shutdown."""

from __future__ import annotations

import asyncio
import json
from threading import Event

import anyio
import pytest
from local_runtime.harness.capabilities.transcript.search import search
from local_runtime.harness.capabilities.transcript.work import run_retrieval


@pytest.mark.parametrize("cancel_scope", [False, True], ids=["task-cancel", "anyio-scope"])
async def test_cancelled_retrieval_signals_and_joins_the_file_worker(tmp_path, cancel_scope):
    path = tmp_path / "segment-000.jsonl"
    path.write_text(json.dumps({"kind": "model_message", "payload": {
        "kind": "request", "parts": [{"part_kind": "user-prompt", "content": "zebra"}],
    }}) + "\n")
    entered, finished, scope_ready = asyncio.Event(), asyncio.Event(), asyncio.Event()
    release = Event()
    loop = asyncio.get_running_loop()
    seen = {}

    def held_search(paths, query, *, _work):
        seen["work"] = _work
        loop.call_soon_threadsafe(entered.set)
        try:
            assert release.wait(5), "file worker barrier timed out"
            return search(paths, query, _work=_work)
        finally:
            loop.call_soon_threadsafe(finished.set)

    async def call():
        with anyio.CancelScope() as scope:
            seen["scope"] = scope
            scope_ready.set()
            return await run_retrieval(held_search, [path], "zebra")

    task = asyncio.create_task(call())
    try:
        await asyncio.wait_for(entered.wait(), 2)
        await scope_ready.wait()
        if cancel_scope:
            seen["scope"].cancel()
        else:
            task.cancel()
        for _ in range(10):
            await asyncio.sleep(0)
        assert seen["work"].cancelled.is_set(), "The worker must be signalled to stop"
        assert not task.done(), "Caller returned before its worker finished"
        if not cancel_scope:
            task.cancel()
            for _ in range(10):
                await asyncio.sleep(0)
            assert not task.done(), "Repeated cancellation must still join"
        release.set()
        if cancel_scope:
            await asyncio.wait_for(task, 2)
        else:
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 2)
        assert finished.is_set()
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 5)
        await asyncio.wait_for(finished.wait(), 5)


@pytest.mark.parametrize("stop", ["cancel", "deadline"])
def test_stopped_search_does_not_stat_transcript_files(tmp_path, stop):
    from local_runtime.harness.capabilities.transcript.work import SearchWork, TranscriptQueryError

    work = SearchWork()
    if stop == "cancel":
        work.cancelled.set()
    else:
        work.deadline = 0
    inspected = []

    class Source:
        name = "segment-000.jsonl"

        def stat(self):
            inspected.append(self.name)
            return tmp_path.stat()

    with pytest.raises(TranscriptQueryError):
        search([Source()] * 100, "zebra", _work=work)
    assert inspected == [], "A cancelled/expired call must not start filesystem work"


def test_cancellation_during_metadata_selection_stops_before_the_next_file(tmp_path):
    from local_runtime.harness.capabilities.transcript.work import SearchWork, TranscriptQueryError

    work = SearchWork()
    inspected = []

    class Source:
        name = "segment-000.jsonl"

        def stat(self):
            inspected.append(self.name)
            work.cancelled.set()
            return tmp_path.stat()

    with pytest.raises(TranscriptQueryError):
        search([Source()] * 100, "zebra", _work=work)
    assert len(inspected) == 1, "Cancellation must stop remaining stat calls"


async def test_anyio_cancelled_drain_suspends_instead_of_busy_retrying(monkeypatch):
    entered, finished = asyncio.Event(), asyncio.Event()
    release = Event()
    loop = asyncio.get_running_loop()
    shield = asyncio.shield
    waits = 0

    def observed_shield(*args, **kwargs):
        nonlocal waits
        waits += 1
        return shield(*args, **kwargs)

    def worker(*, _work):
        loop.call_soon_threadsafe(entered.set)
        try:
            assert release.wait(5)
            _work.check()
            return "done"
        finally:
            loop.call_soon_threadsafe(finished.set)

    scope_holder = {}

    async def call():
        with anyio.CancelScope() as scope:
            scope_holder["scope"] = scope
            return await run_retrieval(worker)

    monkeypatch.setattr(asyncio, "shield", observed_shield)
    task = asyncio.create_task(call())
    try:
        await asyncio.wait_for(entered.wait(), 2)
        scope_holder["scope"].cancel()
        # The thread is still blocked. Waiting for it must suspend instead of
        # taking thousands of immediately cancelled waits on the event loop.
        await asyncio.sleep(0.1)
        assert not task.done()
        assert waits < 20, f"Cancelled drain busy-retried {waits} times"
        release.set()
        await asyncio.wait_for(task, 2)
        assert finished.is_set()
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 5)
        await asyncio.wait_for(finished.wait(), 5)


async def test_a_time_limit_is_a_result_not_a_retry_that_spends_the_budget(monkeypatch, tmp_path):
    from local_runtime.harness.capabilities.transcript import capability as module
    from local_runtime.harness.capabilities.transcript.work import TranscriptTimeLimit
    from pydantic_ai.models.test import TestModel
    from pydantic_ai.tools import RunContext
    from pydantic_ai.usage import RunUsage

    def out_of_time(*_args, **_kwargs):
        raise TranscriptTimeLimit("Transcript retrieval reached its time limit; narrow the search.")

    async def segments():
        return [tmp_path / "segment-000.jsonl"]

    monkeypatch.setattr(module, "search", out_of_time)
    monkeypatch.setattr(module, "read", out_of_time)
    toolset = module.TranscriptCapability(segments=segments).get_toolset()
    context = RunContext(deps=None, model=TestModel(), usage=RunUsage())
    tools = await toolset.get_tools(context)
    for name, args in (("search_transcript", {"query": "zebra"}), ("read_transcript", {"ref": "0:1:0:0"})):
        result = await toolset.call_tool(name, args, context, tools[name])
        assert result == "Transcript retrieval reached its time limit; narrow the search."
