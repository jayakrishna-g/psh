"""Daily rotation waits for real FIFO admissions without consuming retry tombstones."""

from pathlib import Path

import pytest
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from tests.manager import test_manager_daily as fixtures
from cairnly_sdk.client.ws_protocol import PromptMessage

runtime = fixtures.runtime
daily_env = fixtures.daily_env


@pytest.mark.parametrize("state", ["queued", "starting"])
async def test_outstanding_manager_prompt_defers_daily_rotation_without_live_admission(
    runtime, daily_env, state,
):
    await fixtures.append(runtime, daily_env)
    session = daily_env.session
    chat_id = session["chat_id"]
    queue = SqlitePromptQueueStore(runtime.session_factory)
    item = await queue.enqueue(PromptMessage(chat_id=chat_id, prompt="Pending Manager work"))
    if state == "starting":
        claimed = await queue.claim_next(chat_id, "daily-admission-stream")
        assert claimed is not None
        assert claimed.queue_id == item.queue_id
        assert claimed.state == "starting"
        assert await queue.list(chat_id) == []
    else:
        assert [pending.queue_id for pending in await queue.list(chat_id)] == [item.queue_id]

    # The persisted queue entry must defer rollover even between claim and live admission.
    assert runtime.chat_agents.get(chat_id) is None
    assert chat_id not in runtime.workspace_pending_chat_ids()
    assert not runtime.holding_new_turns
    source = segment_path(
        runtime.settings.resolved_data_dir, session["workspace_id"], chat_id, 0,
    )
    original = source.read_bytes()
    result = await daily_env.service().run_due(fixtures.USER, now=fixtures.MIDNIGHT)
    assert result["status"] == "deferred"
    assert daily_env.calls == []
    assert source.read_bytes() == original
    assert len(await runtime.message_store.list_segments(chat_id=chat_id)) == 1
    assert not list(Path(session["workspace_root"]).glob("day-summaries/**/*.md"))

    if state == "starting":
        assert await queue.complete_claim(chat_id, item.queue_id)
    else:
        assert await queue.remove(chat_id, item.queue_id)
    resumed = await daily_env.service().run_due(fixtures.USER, now=fixtures.MIDNIGHT)
    assert resumed["status"] == "completed"
    assert len(daily_env.calls) == 1
    assert source.read_bytes() == original
    assert len(await runtime.message_store.list_segments(chat_id=chat_id)) == 2


async def test_removed_manager_prompt_tombstone_does_not_block_daily_rotation(runtime, daily_env):
    await fixtures.append(runtime, daily_env)
    chat_id = daily_env.session["chat_id"]
    queue = SqlitePromptQueueStore(runtime.session_factory)
    message = PromptMessage(
        chat_id=chat_id, prompt="Removed Manager work", queue_id="external:daily-removed-prompt",
    )
    item = await queue.enqueue(message)
    assert await queue.remove(chat_id, item.queue_id)
    assert await queue.was_removed(chat_id, message.submission_id)
    assert await queue.list(chat_id) == []
    assert await queue.get_claimed(chat_id) is None

    result = await daily_env.service().run_due(fixtures.USER, now=fixtures.MIDNIGHT)
    assert result["status"] == "completed"
    assert len(daily_env.calls) == 1
    assert "Yesterday's evidence" in Path(result["summary_path"]).read_text()
    assert len(await runtime.message_store.list_segments(chat_id=chat_id)) == 2
    assert await queue.was_removed(chat_id, message.submission_id)
    assert await queue.claim_next(chat_id, "daily-removed-stream") is None
