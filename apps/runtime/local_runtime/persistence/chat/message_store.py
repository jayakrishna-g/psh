"""Chat message persistence — JSONL segments on disk + SQLite index.

Bodies live on disk as append-only JSONL. Each chat has one or more
``segment-NNN.jsonl`` files; a new segment opens every time context is
compacted. The SQLite ``chat_segment`` table just indexes the files —
message bodies are never written to it.

JSONL line schema
-----------------
Three ``kind`` values:

``model_message`` (payload is a native pydantic-ai ``ModelMessage`` dump)

    {"kind":"model_message","id":"msg_...","ts":"...",
     "payload": <ModelMessage dict>, "ui": {...}}

``compaction`` (first line of a non-zero segment)

    {"kind":"compaction","id":"cmp_...","ts":"...",
     "summary":"<LLM-written>","previous_segment":"segment-000.jsonl",
     "tokens_summarized": 42,"scratch_refs":[...],
     "carried_context":"<capability state shown to the model after the summary>"}

``turn_meta`` (optional — bookkeeping line per turn)

    {"kind":"turn_meta","ts":"...","mode":"edit","llm_id":"...",
     "capabilities":[...]}

Two read paths
--------------
``read_agent_history`` — latest segment only, decoded via
``ModelMessagesTypeAdapter`` into ``list[ModelMessage]``. If the latest
segment opens with a ``compaction`` line, the summary is surfaced to the
model as a synthetic ``UserPromptPart`` opening the first request. Notes on
how earlier turns ended join the request with the next prompt
(``history_codec.load_for_agent``).

``read_ui_history`` — every segment, in order, raw dicts so the UI can
render compaction markers and ``ui`` metadata as it sees fit.

Concurrency
-----------
All writes go through a per-chat ``asyncio.Lock`` so concurrent turns on
the same chat serialise. File writes are append-only within a segment;
a crash leaves at most one partial JSONL line, which the reader skips.
"""

from __future__ import annotations

from typing import Any

import structlog
from pydantic_ai.messages import ModelMessage
from sqlalchemy import delete, select

from local_runtime.persistence.chat.message_store_lines import (
    _dump_messages,
    _load_messages,
    _now_iso,
    _segment_context_info,
)
from local_runtime.persistence.chat.message_store_reads import MessageStoreReads
from local_runtime.persistence.chat.message_store_segments import (
    MessageStoreSegments,
    PreparedChatFork,
    PreparedForkSegment,
    SegmentRotation,
)
from local_runtime.persistence.chat.message_store_writes import MessageStoreWrites
from local_runtime.persistence.chat.ui_index import is_ui_index
from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.persistence.files.confined_read import UnsafeReadError
from local_runtime.persistence.files.file_layout import (
    chat_dir,
    chat_pending_path,
    segment_filename,
)
from local_runtime.persistence.sql.models import ChatSegmentModel
from local_runtime.runtime.cancellation import run_blocking
from local_runtime.schemas.storage import PendingApproval

logger = structlog.get_logger(__name__)


class MessageStore(MessageStoreWrites, MessageStoreSegments, MessageStoreReads):
    """File-backed message store with a SQLite index for segment discovery.

    Each base class owns one part of it (see ``message_store_base.py``); this
    class adds chat lifecycle, message (de)serialization and the pending
    approval sidecar.
    """

    async def init_chat(self, *, workspace_id: str, chat_id: str) -> None:
        """Create the chat folder + empty segment-000.jsonl + index row.

        Idempotent: if segment 0 already exists the method self-heals a
        missing folder/file and returns.
        """
        async with self._lock_for(chat_id):
            async with self._sessionmaker() as session:
                existing = await session.execute(
                    select(ChatSegmentModel).where(
                        ChatSegmentModel.chat_id == chat_id,
                        ChatSegmentModel.seq == 0,
                    )
                )
                if existing.scalar_one_or_none() is not None:
                    await run_blocking(self._ensure_segment_file, workspace_id, chat_id, 0)
                    return

                await run_blocking(self._ensure_segment_file, workspace_id, chat_id, 0)
                session.add(
                    ChatSegmentModel(
                        chat_id=chat_id,
                        seq=0,
                        path=segment_filename(0),
                        first_line_kind="turn_meta",
                        context_info=_segment_context_info(source="initial"),
                        is_active=1,
                        created_at=_now_iso(),
                    )
                )
                await session.commit()

    @staticmethod
    def dump_messages(messages: list[ModelMessage]) -> list[dict[str, Any]]:
        """Serialize ModelMessages to JSON-safe dicts (native adapter)."""
        return _dump_messages(messages)

    @staticmethod
    def load_messages(payloads: list[dict[str, Any]]) -> list[ModelMessage]:
        """Decode JSON dicts back into ModelMessages (native adapter)."""
        return _load_messages(payloads)

    async def write_pending_approval(
        self, *, workspace_id: str, chat_id: str, pending: PendingApproval
    ) -> None:
        """Persist the suspended-approval sidecar atomically."""
        async with self._lock_for(chat_id):
            # Written on the loop on purpose: request_approval publishes the
            # request and then calls this, and nothing else may run in between,
            # so the checkpoint exists before any consumer can act on the
            # request (a shutdown right after it must still resume). The file
            # is small and written once per approval.
            path = chat_pending_path(self._data_root, workspace_id, chat_id)
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".json.tmp")
            tmp.write_text(pending.model_dump_json())
            atomic_replace(tmp, path)

    async def read_pending_approval(
        self, *, workspace_id: str, chat_id: str, confined: bool = False,
    ) -> PendingApproval | None:
        """Load the suspended-approval sidecar, or ``None`` if absent/corrupt."""
        path = chat_pending_path(self._data_root, workspace_id, chat_id)
        try:
            source = self._history_file(path, confined)
            return PendingApproval.model_validate_json(source.read_text())
        except UnsafeReadError:
            raise
        except FileNotFoundError:
            return None
        except Exception:
            logger.warning(
                "Ignoring unreadable pending-approval sidecar",
                chat_id=chat_id,
                exc_info=True,
            )
            return None

    async def clear_pending_approval(self, *, workspace_id: str, chat_id: str) -> None:
        """Remove the suspended-approval sidecar (idempotent)."""
        async with self._lock_for(chat_id):
            path = chat_pending_path(self._data_root, workspace_id, chat_id)
            path.unlink(missing_ok=True)

    def find_pending_approval(self, request_id: str) -> tuple[str, str, PendingApproval] | None:
        """Locate the chat holding a suspended approval for ``request_id``.

        Used on the reconnect path: after a restart the socket's sid→chat map is
        empty, so we resolve the chat by scanning the (rare) sidecar files.
        Returns ``(workspace_id, chat_id, pending)`` or ``None``.
        """
        root = self._data_root / "workspaces"
        if not root.exists():
            return None
        for path in root.glob("*/chats/*/pending_interaction.json"):
            try:
                pending = PendingApproval.model_validate_json(path.read_text())
            except Exception:
                continue
            if pending.request_id == request_id:
                return path.parent.parent.parent.name, path.parent.name, pending
        return None

    async def delete_chat(self, *, workspace_id: str, chat_id: str) -> None:
        """Remove all segment files and index rows for a chat."""
        async with self._lock_for(chat_id):
            folder = chat_dir(self._data_root, workspace_id, chat_id)
            pending = chat_pending_path(self._data_root, workspace_id, chat_id)

            def remove_files() -> None:
                pending.unlink(missing_ok=True)
                if folder.exists():
                    for p in sorted(folder.glob("segment-*.jsonl")):
                        p.unlink(missing_ok=True)
                    for p in folder.glob(".segment-*"):
                        if is_ui_index(p):
                            p.unlink(missing_ok=True)
                    meta = folder / "meta.json"
                    meta.unlink(missing_ok=True)
                    try:
                        folder.rmdir()
                    except OSError:
                        pass

            await run_blocking(remove_files)
            self._revisions.pop(chat_id, None)
            async with self._sessionmaker() as session:
                await session.execute(
                    delete(ChatSegmentModel).where(ChatSegmentModel.chat_id == chat_id)
                )
                await session.commit()


__all__ = ["MessageStore", "PreparedChatFork", "PreparedForkSegment", "SegmentRotation"]
