"""Shared transcript retrieval, scoped to Space Assistant and its readable workers.

Callers choose a chat, never a file. Authorization is checked before and after
reading, and file opens are confined to the canonical target. Parsing, ranking
and reference pagination come from the same engine ordinary chats use.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from local_runtime.chat.links import chat_url
from local_runtime.harness.capabilities.transcript import search as transcript_search
from local_runtime.harness.capabilities.transcript.work import run_retrieval
from local_runtime.manager.context import is_manager_chat_id
from local_runtime.manager.evidence import READ_BUDGET
from local_runtime.persistence.files.confined_read import ConfinedFile, UnsafeReadError
from local_runtime.persistence.files.file_layout import segment_path

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager
    from local_runtime.manager.service import ManagerService

_SEGMENT_NAME = re.compile(r"segment-\d+\.jsonl")
_REFUSED = "Only Space Assistant's own history and active workers owned by this user are available"


async def transcript_paths(runtime: SessionManager, workspace_id: str, chat_id: str) -> list[str]:
    """Preserve source paths in chat reads and FTS discovery results."""
    segments = await runtime.message_store.list_segments(chat_id=chat_id)
    root = runtime.settings.resolved_data_dir
    return [str(segment_path(root, workspace_id, chat_id, int(row.seq))) for row in segments]


async def checked_transcript_files(runtime: SessionManager, workspace_id: str, chat_id: str) -> list[ConfinedFile]:
    """Restrict every history reader to the target's canonical segment files."""
    paths = await runtime.message_store.transcript_files(workspace_id=workspace_id, chat_id=chat_id)
    root = runtime.settings.resolved_data_dir.resolve()
    checked = []
    for path in paths:
        resolved = path.resolve()
        expected = root / "workspaces" / workspace_id / "chats" / chat_id / path.name
        if not _SEGMENT_NAME.fullmatch(path.name) or not resolved.is_relative_to(root) or resolved != expected:
            raise PermissionError(_REFUSED)
        checked.append(ConfinedFile(root, expected.relative_to(root)))
    return checked


async def _history_files(service: ManagerService, user_id: str, chat_id: str | None) -> tuple[str, str, list[ConfinedFile]]:
    own_id = service.chat_id(user_id)
    target = own_id if chat_id is None else chat_id
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", target):
        raise ValueError("Use a chat ID, not a file path")
    runtime = service.runtime
    if target == own_id:
        await service.require_enabled(user_id)
        chat = await runtime.store.get_chat_by_id(target)
        if chat.user_id != user_id or chat.status == "archived":
            raise PermissionError(_REFUSED)
        await service.validate_manager_chat(chat)
        _, workspace_id = await runtime.store.get_chat_ownership(target)
    elif is_manager_chat_id(target):
        await service.require_enabled(user_id)
        raise PermissionError(_REFUSED)
    else:
        _, workspace_id = await service._worker(user_id, target)
    return target, workspace_id, await checked_transcript_files(runtime, workspace_id, target)


def _source_result(chat_id: str, workspace_id: str, text: str) -> str:
    result = f"Chat {chat_id} ({chat_url(workspace_id, chat_id)})\n{text}"
    if len(result) > READ_BUDGET:
        notice = "\n[Transcript output truncated; narrow the query or lower limit.]"
        return result[:READ_BUDGET - len(notice)] + notice
    return result


async def search_transcript(
    service: ManagerService, user_id: str, query: str, *, chat_id: str | None = None,
    scope: transcript_search.Scope = "all", regex: bool = False, limit: int = 20,
) -> str:
    if not query.strip() or len(query) > transcript_search.MAX_QUERY_CHARS:
        raise ValueError(f"Use a query of 1 to {transcript_search.MAX_QUERY_CHARS} characters")
    if scope not in {"all", "conversation"} or not 1 <= limit <= transcript_search.MAX_RESULTS:
        raise ValueError("Use scope all/conversation and a limit of 1 to 50")
    target, workspace_id, paths = await _history_files(service, user_id, chat_id)
    try:
        result = await run_retrieval(transcript_search.search, paths, query, scope=scope, regex=regex, limit=limit)
    except UnsafeReadError as error:
        raise PermissionError(_REFUSED) from error
    await _history_files(service, user_id, chat_id)
    return _source_result(target, workspace_id, result)


async def read_transcript(
    service: ManagerService, user_id: str, ref: str, *, chat_id: str | None = None,
    chars: int = transcript_search.DEFAULT_READ_CHARS,
) -> str:
    if not 200 <= chars <= transcript_search.MAX_READ_CHARS:
        raise ValueError(f"Read 200 to {transcript_search.MAX_READ_CHARS} characters at a time")
    target, workspace_id, paths = await _history_files(service, user_id, chat_id)
    try:
        result = await run_retrieval(transcript_search.read, paths, ref, chars=chars)
    except UnsafeReadError as error:
        raise PermissionError(_REFUSED) from error
    await _history_files(service, user_id, chat_id)
    return _source_result(target, workspace_id, result)
