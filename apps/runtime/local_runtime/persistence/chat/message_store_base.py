"""State and segment-file plumbing every part of ``MessageStore`` shares."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from local_runtime.persistence.chat.message_store_lines import (
    _iter_jsonl,
    _load_messages,
    _new_id,
    _now_iso,
    _steering_entries_for_line,
    _steering_for_message,
    _steering_prefix,
    _submission_candidate,
)
from local_runtime.persistence.files.confined_read import ConfinedFile
from local_runtime.persistence.files.file_layout import (
    chat_dir,
    chat_submission_ledger_path,
    segment_filename,
    segment_path,
)
from local_runtime.persistence.files.jsonl import (
    append_jsonl_dicts,
    replace_jsonl_dicts,
)
from local_runtime.persistence.files.segment_publication import prepare_segment, publish_segment
from local_runtime.persistence.sql.models import ChatSegmentModel
from local_runtime.runtime.cancellation import run_blocking


class MessageStoreBase:
    """Construction, per-chat locks, the segment index and line writes."""

    def __init__(
        self,
        *,
        data_root: Path,
        sessionmaker: async_sessionmaker[AsyncSession],
    ) -> None:
        self._data_root = data_root
        self._sessionmaker = sessionmaker
        self._chat_locks: dict[str, asyncio.Lock] = {}
        # chat_id -> (segment file identities, history revision); see history_revision.
        self._revisions: dict[str, tuple[tuple[Any, ...], str]] = {}
        # Segments whose UI index is being built, and the tasks building them.
        self._indexing: set[Path] = set()
        self._index_tasks: set[asyncio.Task[None]] = set()

    def _lock_for(self, chat_id: str) -> asyncio.Lock:
        lock = self._chat_locks.get(chat_id)
        if lock is None:
            lock = asyncio.Lock()
            self._chat_locks[chat_id] = lock
        return lock

    def _ensure_segment_file(self, workspace_id: str, chat_id: str, seq: int) -> Path:
        folder = chat_dir(self._data_root, workspace_id, chat_id)
        folder.mkdir(parents=True, exist_ok=True)
        file = folder / segment_filename(seq)
        if not file.exists():
            file.touch()
        return file

    async def list_segments(self, *, chat_id: str) -> list[ChatSegmentModel]:
        async with self._sessionmaker() as session:
            rows = await session.execute(
                select(ChatSegmentModel)
                .where(ChatSegmentModel.chat_id == chat_id)
                .order_by(ChatSegmentModel.seq)
            )
            return list(rows.scalars().all())

    async def latest_segment_seq(self, *, chat_id: str) -> int | None:
        async with self._sessionmaker() as session:
            active = await session.execute(
                select(ChatSegmentModel.seq)
                .where(
                    ChatSegmentModel.chat_id == chat_id,
                    ChatSegmentModel.is_active == 1,
                )
                .order_by(ChatSegmentModel.seq.desc())
                .limit(1)
            )
            active_row = active.scalar_one_or_none()
            if active_row is not None:
                return int(active_row)
            result = await session.execute(
                select(ChatSegmentModel.seq)
                .where(ChatSegmentModel.chat_id == chat_id)
                .order_by(ChatSegmentModel.seq.desc())
                .limit(1)
            )
            row = result.scalar_one_or_none()
            return int(row) if row is not None else None

    def transcript_dir(self, workspace_id: str, chat_id: str) -> Path:
        """The folder holding the chat's transcript: one JSONL segment per
        compaction (``segment-000.jsonl`` …), next to runtime-only state."""
        return chat_dir(self._data_root, workspace_id, chat_id)

    async def transcript_files(self, *, workspace_id: str, chat_id: str) -> list[Path]:
        """The chat's transcript segments, oldest first."""
        segments = await self.list_segments(chat_id=chat_id)
        return [
            segment_path(self._data_root, workspace_id, chat_id, segment.seq)
            for segment in sorted(segments, key=lambda segment: segment.seq)
        ]

    async def _with_partial_turn_meta(
        self, kept: list[dict[str, Any]], dropped: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Close the retained assistant prefix using the same projector as resume."""
        from cairnly_sdk.client.event_translator import StreamEventTranslator

        start = next((i + 1 for i in range(len(kept) - 1, -1, -1) if kept[i].get("kind") in {"turn_meta", "compaction"}), 0)
        models = [line for line in kept[start:] if line.get("kind") == "model_message"]
        responses = [line for line in models if line["payload"].get("kind") == "response"]
        if not responses:
            return kept
        original = next((line for line in dropped if line.get("kind") == "turn_meta"), {})
        original_ui = original.get("ui") or {}
        translator = StreamEventTranslator(original.get("harness_mode") or "edit")
        await translator.restore_completed_messages(_load_messages([line["payload"] for line in models]))
        content, parts = translator.build_committed_parts()
        # Preserve existing tool display metadata, while reconstructing text and
        # reasoning only from retained model parts (not the dropped final reply).
        def tool_key(part: dict[str, Any]) -> tuple[str, Any]:
            return part.get("type", "").replace("_", "-"), part.get("toolCallId") or part.get("id")

        saved_parts = {
            tool_key(part): part
            for part in original_ui.get("content_parts") or []
            if isinstance(part, dict) and tool_key(part)[0] in {"tool-call", "tool-result"}
        }
        parts = [
            {**part, **{key: saved_parts[tool_key(part)][key] for key in (
                "state", "context_policy", "context_summary", "artifact_meta", "shell_id",
            ) if key in saved_parts.get(tool_key(part), {})}}
            for part in parts
        ]
        last_response = responses[-1]
        meta = {
            "kind": "turn_meta", "id": _new_id("turn"), "ts": last_response.get("ts") or _now_iso(),
            "committed_msg_id": last_response["id"],
            "mode": original.get("mode", "append"), "llm_id": original.get("llm_id", ""),
            "capabilities": original.get("capabilities", []),
            **({"harness_mode": original["harness_mode"]} if "harness_mode" in original else {}),
            "ui": {
                **{key: original_ui[key] for key in ("service_name", "model_name", "request_params") if key in original_ui},
                "content": content, "content_parts": parts,
            },
        }
        return [*kept, meta]

    async def _fork_prefix(
        self, lines: list[dict[str, Any]], index: int, message_id: str,
    ) -> list[dict[str, Any]]:
        line = lines[index]
        if _steering_for_message(line, message_id) is not None:
            prefix = _steering_prefix(line, message_id, inclusive=True)
            assert prefix is not None
            return await self._with_partial_turn_meta([*lines[:index], prefix], lines[index + 1:])
        end = index
        if (self.extract_user_prompt_content(line) is None and end + 1 < len(lines)
            and lines[end + 1].get("kind") == "turn_meta"):
            end += 1
        return lines[:end + 1]

    async def _append_lines(
        self,
        workspace_id: str,
        chat_id: str,
        lines: list[dict[str, Any]],
    ) -> None:
        if not lines:
            return
        async with self._lock_for(chat_id):
            latest_seq = await self._latest_seq_unlocked(chat_id)
            if latest_seq is None:
                raise RuntimeError(f"No segments for chat {chat_id!r} — call init_chat first.")
            file = segment_path(self._data_root, workspace_id, chat_id, latest_seq)
            await run_blocking(self._publish_and_write, file, lines)

    def _write_new_segment(
        self, workspace_id: str, chat_id: str, seq: int, lines: list[dict[str, Any]],
    ) -> None:
        self._write_lines(self._ensure_segment_file(workspace_id, chat_id, seq), lines)

    def _publish_and_write(self, file: Path, lines: list[dict[str, Any]]) -> None:
        # Segment file work runs through run_blocking, never on the event
        # loop: an fsync is a full device flush on Windows (11-17 ms per
        # append, measured) and antivirus scans each write. run_blocking
        # finishes the write before the chat lock is released, even when the
        # caller is cancelled, so writers under one lock never interleave.
        publish_segment(file)
        self._write_lines(file, lines)

    def _prepare_and_replace(self, file: Path, lines: list[dict[str, Any]]) -> None:
        prepare_segment(file)
        self._replace_lines(file, lines)

    def _publish_and_replace(
        self,
        workspace_id: str,
        chat_id: str,
        file: Path,
        dropped: list[dict[str, Any]],
        kept: list[dict[str, Any]],
    ) -> None:
        publish_segment(file)
        self._preserve_submission_records(workspace_id, chat_id, dropped)
        self._replace_lines(file, kept)

    async def _latest_seq_unlocked(self, chat_id: str) -> int | None:
        async with self._sessionmaker() as session:
            result = await session.execute(
                select(ChatSegmentModel.seq)
                .where(ChatSegmentModel.chat_id == chat_id)
                .order_by(ChatSegmentModel.seq.desc())
                .limit(1)
            )
            row = result.scalar_one_or_none()
            return int(row) if row is not None else None

    @staticmethod
    def _write_lines(file: Path, lines: list[dict[str, Any]]) -> None:
        append_jsonl_dicts(file, lines)

    @staticmethod
    def _replace_lines(file: Path, lines: list[dict[str, Any]]) -> None:
        replace_jsonl_dicts(file, lines)

    def _preserve_submission_records(
        self,
        workspace_id: str,
        chat_id: str,
        lines: list[dict[str, Any]],
    ) -> None:
        """Persist accepted identities before an active segment is rewritten.

        The ledger is written first. If the following atomic segment replace
        fails, the duplicate record still describes an already-durable user
        line and is therefore safe. Repeated identical ledger rows are also
        harmless and are reconciled by :meth:`find_submission`.
        """

        records: list[dict[str, Any]] = []
        seen: set[tuple[str, str, str]] = set()
        for line in lines:
            candidate = _submission_candidate(line)
            if candidate is None or candidate in seen:
                continue
            seen.add(candidate)
            submission_id, message_id, payload_hash = candidate
            records.append(
                {
                    "kind": "submission",
                    "submission_id": submission_id,
                    "user_message_id": message_id,
                    "submission_payload_hash": payload_hash,
                    "recorded_at": _now_iso(),
                }
            )
        if records:
            append_jsonl_dicts(
                chat_submission_ledger_path(self._data_root, workspace_id, chat_id),
                records,
            )

    @staticmethod
    def extract_user_prompt_content(line: dict[str, Any], *, message_id: str | None = None) -> str | None:
        """Pull the user-prompt text out of a stored ``model_message`` line."""
        if message_id is not None and _steering_entries_for_line(line):
            entry = _steering_for_message(line, message_id)
            if entry is None or entry.get("source") != "user":
                return None
            content = (entry.get("record") or {}).get("content")
            return content if isinstance(content, str) else None
        payload = line.get("payload") or {}
        for part in payload.get("parts") or []:
            if part.get("part_kind") == "user-prompt":
                content = part.get("content")
                if isinstance(content, str):
                    return content
        return None

    @staticmethod
    def extract_user_scratch_refs(line: dict[str, Any], *, message_id: str) -> list[dict[str, Any]]:
        """Read only the selected user's trusted attachment projection."""
        entry = _steering_for_message(line, message_id)
        if entry is not None:
            if entry.get("source") != "user":
                return []
            parts = (entry.get("record") or {}).get("content_parts") or []
            return [part for part in parts if isinstance(part, dict) and part.get("type") == "scratch_ref"]
        refs = (line.get("ui") or {}).get("scratch_refs")
        return refs if isinstance(refs, list) else []

    def _segment_views(
        self, workspace_id: str, chat_id: str, segments: list[ChatSegmentModel],
        confined: bool = False,
    ) -> list[list[dict[str, Any]]]:
        """Project carried ownership from indexed compaction markers.

        The marker survives a later edit/truncate of its carried prompt, so
        removing that prompt cannot resurrect the retained pre-compaction copy.
        Unindexed preparation files never participate in this projection.
        """
        sources = [
            _iter_jsonl(self._history_file(segment_path(self._data_root, workspace_id, chat_id, int(seg.seq)), confined))
            for seg in segments
        ]
        owners: dict[str, int] = {}
        for seg, lines in zip(segments, sources, strict=True):
            if lines and lines[0].get("kind") == "compaction":
                moved = lines[0].get("carried_message_id")
                if isinstance(moved, str) and moved:
                    owners[moved] = max(owners.get(moved, -1), int(seg.seq))
        return [
            [line for line in lines if not (
                line.get("kind") == "model_message"
                and owners.get(str(line.get("id")), -1) > int(seg.seq)
            )]
            for seg, lines in zip(segments, sources, strict=True)
        ]

    def _history_file(self, path: Path, confined: bool) -> Path | ConfinedFile:
        return ConfinedFile(self._data_root, path.relative_to(self._data_root)) if confined else path

    async def _read_ui_history_locked(
        self, workspace_id: str, chat_id: str, *, confined: bool = False,
    ) -> list[dict[str, Any]]:
        segments = await self.list_segments(chat_id=chat_id)
        views = await run_blocking(self._segment_views, workspace_id, chat_id, segments, confined)
        out: list[dict[str, Any]] = []
        for seg, lines in zip(segments, views, strict=True):
            for line in lines:
                enriched = dict(line)
                enriched["_segment_seq"] = int(seg.seq)
                enriched["_segment_is_active"] = bool(seg.is_active)
                out.append(enriched)
        return out
