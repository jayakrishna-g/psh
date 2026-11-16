"""Persistent discovery must obey the same file authority as history tools."""

from __future__ import annotations

import hashlib
import json

import pytest
from local_runtime.persistence.sql.models import ChatModel
from tests.manager import test_manager_transcripts as transcript_fixtures
from tests.manager.test_manager_transcript_authority import (
    foreign_segment,
    swap_only_during_open,
    symlink_or_skip,
)
from tests.manager.test_manager_transcripts import USER

runtime = transcript_fixtures.runtime
NEEDLE = "foreignconversationsecret"


async def test_index_requires_a_workspace_to_certify_a_transcript(runtime):
    chat = ChatModel(id="orphan", user_id=USER, workspace_id=None, title="No workspace")
    with pytest.raises(KeyError, match="workspace"):
        await runtime.chat_context_index.revision(chat)


async def test_index_coverage_excludes_chats_without_a_workspace(runtime):
    chat = ChatModel(id="orphan", user_id=USER, workspace_id=None, title="No workspace")
    assert await runtime.chat_context_index._current_revisions([chat]) == {}


async def index_sources(runtime, tmp_path):
    # Stop before creating the sources: on a fast worker the scheduler can
    # already certify them, making refresh skip the reader we intend to probe.
    await runtime.chat_context_index.close()
    chat, path, foreign = await foreign_segment(runtime, tmp_path)
    await runtime.message_store.append_user_turn(
        workspace_id=foreign.parents[2].name, chat_id=foreign.parent.name, content=NEEDLE,
    )
    return chat, path, foreign


@pytest.mark.parametrize("temporary", [False, True], ids=["persistent-link", "reader-only-link"])
async def test_index_does_not_project_foreign_transcript_content(runtime, tmp_path, monkeypatch, temporary):
    chat, path, foreign = await index_sources(runtime, tmp_path)
    attempts = []
    if temporary:
        read = runtime.message_store.read_ui_history

        async def swapped_read(**kwargs):
            with monkeypatch.context() as scoped:
                opened = swap_only_during_open(scoped, path, foreign)
                try:
                    return await read(**kwargs)
                finally:
                    attempts.extend(opened)

        monkeypatch.setattr(runtime.message_store, "read_ui_history", swapped_read)
    else:
        path.unlink()
        symlink_or_skip(path, foreign)
    await runtime.chat_context_index.refresh(USER)
    result = await runtime.manager_thread.search_chats(USER, NEEDLE)
    assert result["matches"] == []
    if temporary:
        assert attempts, "Swap the source during the projection, after revision validation"
        assert not path.is_symlink()


async def test_search_rejects_cached_chunks_with_a_foreign_symlink_revision(runtime, tmp_path):
    chat, path, foreign = await index_sources(runtime, tmp_path)
    path.unlink()
    symlink_or_skip(path, foreign)
    index = runtime.chat_context_index
    row = await index._validate_chat(USER, chat.chat_id)
    # Seed the exact cache format the old unconfined reader could produce.
    stat = path.stat()
    legacy_revision = hashlib.sha256(json.dumps([
        1, row.title, [(path.name, True, stat.st_size, stat.st_mtime_ns, stat.st_ino)],
    ], sort_keys=True).encode()).hexdigest()
    await index._io(index._replace, USER, row, legacy_revision, [("legacy", 0, "user", NEEDLE)])
    assert (await runtime.manager_thread.search_chats(USER, NEEDLE))["matches"] == []
