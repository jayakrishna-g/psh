"""Coordinator history reads enforce the same canonical file boundary."""

from __future__ import annotations

import os
import sys
from contextlib import contextmanager
from pathlib import Path

import pytest
from local_runtime.persistence.files.file_layout import chat_pending_path
from local_runtime.schemas.storage import PendingApproval
from tests.manager import test_manager_transcripts as transcript_fixtures
from tests.manager.test_manager_transcripts import USER, first_ref, worker

runtime = transcript_fixtures.runtime


async def foreign_segment(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path / "owned")
    foreign_workspace, foreign = await worker(
        runtime, tmp_path / "foreign", owner="another-user", tool_output="FOREIGN-PRIVATE-EVIDENCE",
    )
    [path] = await runtime.message_store.transcript_files(workspace_id=workspace.id, chat_id=chat.chat_id)
    [other] = await runtime.message_store.transcript_files(workspace_id=foreign_workspace.id, chat_id=foreign.chat_id)
    return chat, path, other


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
@pytest.mark.parametrize("surface", ["read_chat", "search_transcript", "read_transcript"])
async def test_history_surfaces_reject_owned_segment_linked_to_foreign_chat(runtime, tmp_path, surface):
    chat, path, other = await foreign_segment(runtime, tmp_path)
    service = runtime.manager_thread
    ref = first_ref(await service.search_transcript(USER, "narwhal", chat_id=chat.chat_id))
    path.unlink()
    path.symlink_to(other)

    with pytest.raises(PermissionError):
        if surface == "read_chat":
            await service.read_chat(USER, chat.chat_id)
        elif surface == "search_transcript":
            await service.search_transcript(USER, "FOREIGN", chat_id=chat.chat_id)
        else:
            await service.read_transcript(USER, ref, chat_id=chat.chat_id)


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
async def test_read_chat_rechecks_canonical_files_after_read(runtime, tmp_path, monkeypatch):
    chat, path, other = await foreign_segment(runtime, tmp_path)
    read_history = runtime.message_store.read_ui_history

    async def replace_before_read(*, workspace_id, chat_id, **kwargs):
        path.unlink()
        path.symlink_to(other)
        return await read_history(workspace_id=workspace_id, chat_id=chat_id, **kwargs)

    monkeypatch.setattr(runtime.message_store, "read_ui_history", replace_before_read)
    with pytest.raises(PermissionError):
        await runtime.manager_thread.read_chat(USER, chat.chat_id)


async def test_read_chat_preserves_owned_history_and_source_paths(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    result = await runtime.manager_thread.read_chat(USER, chat.chat_id)

    assert result["chat_id"] == chat.chat_id
    assert result["workspace_id"] == workspace.id
    assert result["messages"][0]["content"] == "Why is CI red?"
    assert result["messages"][-1]["content"] == "The zebra suite failed."
    assert "okapi traceback" in result["messages"][-1]["details"]
    assert len(result["transcript_paths"]) == 1
    source = Path(result["transcript_paths"][0])
    assert source.name == "segment-000.jsonl"
    assert source.parent.name == chat.chat_id


def symlink_or_skip(path, target):
    try:
        path.symlink_to(target, target_is_directory=target.is_dir())
    except OSError as error:
        if os.name == "nt" and error.winerror == 1314:
            pytest.skip("Creating symlinks requires Windows Developer Mode or privilege")
        raise


def swap_only_during_open(monkeypatch, path, other, *, skip_opens=0):
    """The pathname is restored before the caller can validate it again."""
    opened = []
    skipped = 0

    @contextmanager
    def swapped():
        saved = path.with_suffix(".original")
        path.rename(saved)
        try:
            symlink_or_skip(path, other)
            opened.append(path)
            yield
        finally:
            path.unlink(missing_ok=True)
            saved.rename(path)

    open_path, open_descriptor = Path.open, os.open

    def path_open(source, *args, **kwargs):
        if source == path:
            with swapped():
                return open_path(source, *args, **kwargs)
        return open_path(source, *args, **kwargs)

    def descriptor_open(source, flags, *args, **kwargs):
        nonlocal skipped
        parent = kwargs.get("dir_fd")
        matches = Path(source) == path if parent is None else (
            Path(source).name == path.name
            and os.path.samestat(os.fstat(parent), path.parent.stat())
        )
        if matches and skipped < skip_opens:
            skipped += 1
        elif matches:
            with swapped():
                return open_descriptor(source, flags, *args, **kwargs)
        return open_descriptor(source, flags, *args, **kwargs)

    monkeypatch.setattr(Path, "open", path_open)
    monkeypatch.setattr(os, "open", descriptor_open)
    return opened


async def test_search_validates_parser_open_even_after_safe_size_read(runtime, tmp_path, monkeypatch):
    chat, path, other = await foreign_segment(runtime, tmp_path)
    await runtime.chat_context_index.close()
    attempts = swap_only_during_open(monkeypatch, path, other, skip_opens=1)
    with pytest.raises(PermissionError):
        await runtime.manager_thread.search_transcript(USER, "FOREIGN-PRIVATE-EVIDENCE", chat_id=chat.chat_id)
    assert attempts
    assert not path.is_symlink()


@pytest.mark.parametrize("surface", ["read_chat", "search_transcript", "read_transcript"])
async def test_history_reads_reject_segment_swapped_only_while_opening(runtime, tmp_path, monkeypatch, surface):
    chat, path, other = await foreign_segment(runtime, tmp_path)
    service = runtime.manager_thread
    ref = first_ref(await service.search_transcript(USER, "okapi", chat_id=chat.chat_id))
    await runtime.chat_context_index.close()
    attempts = swap_only_during_open(monkeypatch, path, other)

    with pytest.raises(PermissionError):
        if surface == "read_chat":
            await service.read_chat(USER, chat.chat_id)
        elif surface == "search_transcript":
            await service.search_transcript(USER, "FOREIGN-PRIVATE-EVIDENCE", chat_id=chat.chat_id)
        else:
            await service.read_transcript(USER, ref, chat_id=chat.chat_id)
    assert attempts, "The swap must happen at the actual file open"
    assert not path.is_symlink(), "Post-read pathname checks alone cannot catch this swap"


@pytest.mark.parametrize("temporary", [False, True], ids=["persistent-link", "open-only-link"])
async def test_read_chat_rejects_foreign_pending_interaction(runtime, tmp_path, monkeypatch, temporary):
    workspace, chat = await worker(runtime, tmp_path / "owned")
    foreign_workspace, foreign = await worker(runtime, tmp_path / "foreign", owner="another-user")
    for target_workspace, target_chat, label in (
        (workspace, chat, "owned"), (foreign_workspace, foreign, "FOREIGN-PRIVATE-EVIDENCE"),
    ):
        await runtime.message_store.write_pending_approval(
            workspace_id=target_workspace.id, chat_id=target_chat.chat_id,
            pending=PendingApproval(request_id=label, wire_tool_calls=[{"tool_name": "execute", "args": label}]),
        )
    root = runtime.settings.resolved_data_dir
    path = chat_pending_path(root, workspace.id, chat.chat_id)
    other = chat_pending_path(root, foreign_workspace.id, foreign.chat_id)
    await runtime.chat_context_index.close()
    if temporary:
        attempts = swap_only_during_open(monkeypatch, path, other)
    else:
        path.unlink()
        symlink_or_skip(path, other)

    with pytest.raises(PermissionError):
        await runtime.manager_thread.read_chat(USER, chat.chat_id)
    if temporary:
        assert attempts
        assert not path.is_symlink()


@pytest.mark.parametrize("sidecar", ["owned", "missing", "malformed"])
async def test_read_chat_preserves_pending_interaction_semantics(runtime, tmp_path, sidecar):
    workspace, chat = await worker(runtime, tmp_path)
    if sidecar == "owned":
        await runtime.message_store.write_pending_approval(
            workspace_id=workspace.id, chat_id=chat.chat_id,
            pending=PendingApproval(request_id="owned-approval", wire_tool_calls=[{"tool_name": "execute", "args": "owned command"}]),
        )
    elif sidecar == "malformed":
        chat_pending_path(runtime.settings.resolved_data_dir, workspace.id, chat.chat_id).write_bytes(b'{"partial":')
    result = await runtime.manager_thread.read_chat(USER, chat.chat_id)
    if sidecar == "owned":
        assert result["pending_approval"]["request_id"] == "owned-approval"
        assert "owned command" in result["pending_approval"]["details"]
    else:
        assert result["pending_approval"] is None


async def test_confined_chat_read_keeps_compaction_ownership_and_ignores_unindexed_files(runtime, tmp_path):
    workspace, chat = await worker(runtime, tmp_path)
    store = runtime.message_store
    prompt = await store.append_user_turn(
        workspace_id=workspace.id, chat_id=chat.chat_id, content="retained prompt must stay truncated",
    )
    await store.rotate_segment(
        workspace_id=workspace.id, chat_id=chat.chat_id, summary="saved progress",
        tokens_summarized=5, carry_message_id=prompt,
    )
    await store.truncate_from_message(workspace_id=workspace.id, chat_id=chat.chat_id, message_id=prompt)
    await runtime.chat_context_index.close()
    paths = await store.transcript_files(workspace_id=workspace.id, chat_id=chat.chat_id)
    # The old physical prompt remains, but the indexed compaction marker owns
    # its visibility. A preparation file must never make it visible again.
    assert b"retained prompt must stay truncated" in paths[0].read_bytes()
    paths[0].with_name("segment-099.jsonl").write_bytes(paths[0].read_bytes())
    with paths[-1].open("ab") as handle:
        handle.write(b'\nnot-json\n[]\n{"partial":')

    result = await runtime.manager_thread.read_chat(USER, chat.chat_id)
    contents = [message["content"] for message in result["messages"]]
    assert "Why is CI red?" in contents
    assert "The zebra suite failed." in contents
    assert "retained prompt must stay truncated" not in contents
    assert len(result["transcript_paths"]) == 2
