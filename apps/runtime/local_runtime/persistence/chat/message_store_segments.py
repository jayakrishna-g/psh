"""Segment rotation, context info and chat forks."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from sqlalchemy import delete, select, update

from local_runtime.persistence.chat.message_store_base import MessageStoreBase
from local_runtime.persistence.chat.message_store_lines import (
    _clear_segment_files,
    _is_fork_point,
    _new_id,
    _now_iso,
    _publish_and_read,
    _scratch_refs_surviving_summary,
    _segment_context_info,
    _validated_scratch_refs_from_lines,
)
from local_runtime.persistence.files.file_layout import (
    chat_dir,
    segment_filename,
    segment_path,
)
from local_runtime.persistence.files.segment_publication import publish_segment
from local_runtime.persistence.sql.models import ChatSegmentModel
from local_runtime.runtime.cancellation import run_blocking

_AUTHORITATIVE_CONTEXT_SOURCES = frozenset({"pydantic_summarization"})
_PROVIDER_USAGE_CONTEXT_SOURCES = frozenset({"usage", "usage_boundary"})


@dataclass(frozen=True, slots=True)
class PreparedForkSegment:
    """One fully written segment awaiting atomic Chat/index publication."""

    seq: int
    path: str
    first_line_kind: str | None
    context_info: dict[str, Any]
    is_active: int
    created_at: str

    def as_insert_values(self) -> dict[str, Any]:
        """Return a detached SQL payload for the final visibility commit."""

        return {
            "seq": self.seq,
            "path": self.path,
            "first_line_kind": self.first_line_kind,
            "context_info": dict(self.context_info),
            "is_active": self.is_active,
            "created_at": self.created_at,
        }


@dataclass(frozen=True, slots=True)
class PreparedChatFork:
    """Invisible file snapshot produced before the target Chat is published."""

    segments: tuple[PreparedForkSegment, ...]
    scratch_refs: tuple[dict[str, Any], ...]


@dataclass(frozen=True, slots=True)
class SegmentRotation:
    """A rotation with the UI history fingerprinted immediately around it."""

    seq: int
    before: str
    after: str


class MessageStoreSegments(MessageStoreBase):
    """Opening new segments, their context info, and forking chats."""

    async def rotate_segment(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        summary: str,
        tokens_summarized: int,
        context_info: dict[str, Any] | None = None,
        carry_message_id: str | None = None,
        background_work: bool = False,
        carried_context: str | None = None,
    ) -> int:
        """Open a new segment whose first line is a ``compaction`` marker.

        Returns the new segment's ``seq``. The previous segment stays on
        disk for UI history; the agent's view reads only from this new
        segment going forward.  When ``carry_message_id`` is provided, that
        message line is copied into the new segment after the compaction
        marker. The old bytes remain recoverable; the marker transfers visible
        ownership so UI history and forks expose the carried turn only once.

        The marker also keeps what the notes before the next prompt need from
        the old segment (``history_codec.compaction_boundary``);
        ``background_work`` says a turn still running started some.

        ``carried_context`` is model-only text (e.g. the unfinished todo list)
        that the agent sees after the summary; the UI card shows only the
        summary.
        """
        async with self._lock_for(chat_id):
            return await self._rotate_segment_locked(
                workspace_id=workspace_id, chat_id=chat_id, summary=summary,
                tokens_summarized=tokens_summarized, context_info=context_info,
                carry_message_id=carry_message_id, background_work=background_work,
                carried_context=carried_context,
            )

    async def rotate_segment_fingerprinted(
        self, *, fingerprint: Callable[[list[dict[str, Any]]], str],
        workspace_id: str, chat_id: str, summary: str, tokens_summarized: int,
        context_info: dict[str, Any] | None = None, carry_message_id: str | None = None,
        background_work: bool = False, carried_context: str | None = None,
    ) -> SegmentRotation:
        """Rotate with both history fingerprints under the same chat lock."""
        async with self._lock_for(chat_id):
            before = await run_blocking(fingerprint, await self._read_ui_history_locked(workspace_id, chat_id))
            seq = await self._rotate_segment_locked(
                workspace_id=workspace_id, chat_id=chat_id, summary=summary,
                tokens_summarized=tokens_summarized, context_info=context_info,
                carry_message_id=carry_message_id, background_work=background_work,
                carried_context=carried_context,
            )
            after = await run_blocking(fingerprint, await self._read_ui_history_locked(workspace_id, chat_id))
        return SegmentRotation(seq=seq, before=before, after=after)

    async def _rotate_segment_locked(
        self, *, workspace_id: str, chat_id: str, summary: str,
        tokens_summarized: int, context_info: dict[str, Any] | None,
        carry_message_id: str | None, background_work: bool, carried_context: str | None,
    ) -> int:
        from local_runtime.persistence.chat.history_codec import compaction_boundary

        async with self._sessionmaker() as session:
            latest = await session.execute(
                select(ChatSegmentModel.seq)
                .where(ChatSegmentModel.chat_id == chat_id)
                .order_by(ChatSegmentModel.seq.desc())
                .limit(1)
            )
            prev_seq = latest.scalar_one_or_none()
            if prev_seq is None:
                raise RuntimeError(f"Cannot rotate — chat {chat_id!r} has no segments yet.")
            prev_seq = int(prev_seq)
            prev_file = segment_path(self._data_root, workspace_id, chat_id, prev_seq)
            previous_lines = await run_blocking(_publish_and_read, prev_file)
            carried_scratch_refs = _scratch_refs_surviving_summary(previous_lines, summary)
            carried: list[dict[str, Any]] = []
            if carry_message_id:
                for line in previous_lines:
                    if (
                        not carried
                        and line.get("kind") == "model_message"
                        and line.get("id") == carry_message_id
                    ):
                        carried.append(line)
            new_seq = int(prev_seq) + 1
            new_file = segment_path(self._data_root, workspace_id, chat_id, new_seq)
            compaction_line: dict[str, Any] = {
                "kind": "compaction",
                "id": _new_id("cmp"),
                "ts": _now_iso(),
                "summary": summary,
                "previous_segment": segment_filename(prev_seq),
                "tokens_summarized": tokens_summarized,
            }
            if carried_scratch_refs:
                compaction_line["scratch_refs"] = carried_scratch_refs
            if carried:
                compaction_line["carried_message_id"] = carry_message_id
            compaction_line.update(
                compaction_boundary(
                    previous_lines, carried=bool(carried), background_work=background_work
                )
            )
            if carried_context:
                compaction_line["carried_context"] = carried_context
            # Prepare a complete, synced file before the index can expose
            # it. Replacing an unpublished retry candidate avoids appending
            # duplicate markers after a failed commit. Never rewrite the
            # source: SQL rollback/process death cannot restore its bytes.
            await run_blocking(self._prepare_and_replace, new_file, [compaction_line, *carried])
            await session.execute(
                update(ChatSegmentModel)
                .where(ChatSegmentModel.chat_id == chat_id)
                .values(is_active=0)
            )
            session.add(
                ChatSegmentModel(
                    chat_id=chat_id,
                    seq=new_seq,
                    path=segment_filename(new_seq),
                    first_line_kind="compaction",
                    context_info=context_info or _segment_context_info(source="compaction"),
                    is_active=1,
                    created_at=_now_iso(),
                )
            )
            await session.commit()
            await run_blocking(publish_segment, new_file)
            return new_seq

    async def latest_segment_context_info(self, *, chat_id: str) -> dict[str, Any] | None:
        async with self._sessionmaker() as session:
            result = await session.execute(
                select(ChatSegmentModel.context_info)
                .where(
                    ChatSegmentModel.chat_id == chat_id,
                    ChatSegmentModel.is_active == 1,
                )
                .order_by(ChatSegmentModel.seq.desc())
                .limit(1)
            )
            value = result.scalar_one_or_none()
            if value is None:
                result = await session.execute(
                    select(ChatSegmentModel.context_info)
                    .where(ChatSegmentModel.chat_id == chat_id)
                    .order_by(ChatSegmentModel.seq.desc())
                    .limit(1)
                )
                value = result.scalar_one_or_none()
            return dict(value) if isinstance(value, dict) else None

    async def update_latest_segment_context(
        self,
        *,
        chat_id: str,
        tokens: int | None,
        context_window: int | None,
        llm_id: str | None,
        harness_mode: str | None,
        source: str,
        breakdown: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        """Record the active segment's context size.

        ``breakdown`` is the chat's ``ContextTokenLedger.snapshot``; an update
        without one keeps the segment's last (live usage events carry none).
        """
        context_info = _segment_context_info(
            tokens=tokens,
            context_window=context_window,
            llm_id=llm_id,
            harness_mode=harness_mode,
            source=source,
        )
        async with self._lock_for(chat_id):
            async with self._sessionmaker() as session:
                result = await session.execute(
                    select(ChatSegmentModel)
                    .where(
                        ChatSegmentModel.chat_id == chat_id,
                        ChatSegmentModel.is_active == 1,
                    )
                    .order_by(ChatSegmentModel.seq.desc())
                    .limit(1)
                )
                row = result.scalar_one_or_none()
                if row is None:
                    result = await session.execute(
                        select(ChatSegmentModel)
                        .where(ChatSegmentModel.chat_id == chat_id)
                        .order_by(ChatSegmentModel.seq.desc())
                        .limit(1)
                    )
                    row = result.scalar_one_or_none()
                if row is None:
                    return None
                existing = row.context_info if isinstance(row.context_info, dict) else None
                try:
                    existing_tokens = int((existing or {}).get("tokens") or 0)
                except (TypeError, ValueError):
                    existing_tokens = 0
                if (
                    existing is not None
                    and existing_tokens > 0
                    and context_info["tokens"] == 0
                    and source != "initial"
                ):
                    return dict(existing)
                existing_source = str((existing or {}).get("source") or "")
                if (
                    existing
                    and existing_source in _AUTHORITATIVE_CONTEXT_SOURCES
                    and source in _PROVIDER_USAGE_CONTEXT_SOURCES
                ):
                    return dict(existing)
                if breakdown is None:
                    breakdown = (existing or {}).get("breakdown")
                if breakdown is not None:
                    context_info["breakdown"] = breakdown
                row.context_info = context_info
                await session.commit()
                return context_info

    async def fork_segments(
        self,
        *,
        workspace_id: str,
        source_chat_id: str,
        target_chat_id: str,
        fork_at_message_id: str,
    ) -> None:
        """Copy ``source_chat_id``'s segments into ``target_chat_id`` up to
        ``fork_at_message_id`` inclusive.

        The target chat must already have ``segment-000.jsonl`` initialized
        (via :meth:`init_chat`). Segments are copied whole up to the one
        containing the fork point; that segment is copied truncated at the
        fork line. A ``chat_segment`` index row is written per copied
        segment.

        Raises ``KeyError`` if ``fork_at_message_id`` isn't found in any
        source segment. Raises ``RuntimeError`` if the target already has
        segments beyond ``seq=0`` (not an empty chat).
        """
        async with self._lock_for(target_chat_id):
            source_segments = await self.list_segments(chat_id=source_chat_id)
            if not source_segments:
                raise RuntimeError(f"Source chat {source_chat_id!r} has no segments to fork.")

            source_lines = await run_blocking(
                self._segment_views, workspace_id, source_chat_id, source_segments
            )
            # Locate the visible source occurrence, including carried prompts.
            fork_seg_idx = -1
            fork_line_idx = -1
            for i, src_lines in enumerate(source_lines):
                for j, line in enumerate(src_lines):
                    if _is_fork_point(line, fork_at_message_id):
                        fork_seg_idx = i
                        fork_line_idx = j
                        break
                if fork_seg_idx >= 0:
                    break
            if fork_seg_idx < 0:
                raise KeyError(f"fork_at_message_id {fork_at_message_id!r} not in source chat.")

            # Replace the target's placeholder segment-000 with the forked
            # content. Drop any target rows first to keep the index clean.
            async with self._sessionmaker() as session:
                await session.execute(
                    delete(ChatSegmentModel).where(ChatSegmentModel.chat_id == target_chat_id)
                )
                await session.commit()

            target_folder = chat_dir(self._data_root, workspace_id, target_chat_id)
            await run_blocking(_clear_segment_files, target_folder)

            for new_seq, seg in enumerate(source_segments[: fork_seg_idx + 1]):
                src_lines = source_lines[new_seq]
                if new_seq == fork_seg_idx:
                    src_lines = await self._fork_prefix(src_lines, fork_line_idx, fork_at_message_id)
                await run_blocking(self._write_new_segment, workspace_id, target_chat_id, new_seq, src_lines)
                async with self._sessionmaker() as session:
                    session.add(
                        ChatSegmentModel(
                            chat_id=target_chat_id,
                            seq=new_seq,
                            path=segment_filename(new_seq),
                            first_line_kind=seg.first_line_kind,
                            context_info=seg.context_info or _segment_context_info(source="fork"),
                            is_active=1 if new_seq == fork_seg_idx else 0,
                            created_at=_now_iso(),
                        )
                    )
                    await session.commit()

    async def prepare_fork_segments(
        self,
        *,
        workspace_id: str,
        source_chat_id: str,
        target_chat_id: str,
        fork_at_message_id: str,
    ) -> PreparedChatFork:
        """Write an unpublished fork snapshot without creating index rows.

        ``ChatRepository`` uses this before the target Chat exists.  The
        returned rows are inserted together with the Chat in one SQLite
        transaction only after every file and Scratchpad object has been
        prepared.  A failed preparation can therefore leave unreachable
        files, but never a partially visible Chat.

        The target ID must be fresh.  Existing segment rows or files are
        rejected instead of overwritten; Scratchpad has no physical cleanup
        policy for abandoned prepared snapshots.
        """

        if source_chat_id == target_chat_id:
            raise ValueError("Fork source and target Chats must differ")

        # The source lock prevents a concurrent edit/compaction from changing
        # the indexed segment set while it is copied.  The target is not yet a
        # Chat, but its lock still protects against accidental duplicate use of
        # a pre-generated ID inside this process.
        async with self._lock_for(source_chat_id):
            async with self._lock_for(target_chat_id):
                if await self.list_segments(chat_id=target_chat_id):
                    raise RuntimeError(
                        f"Target chat {target_chat_id!r} already has indexed segments."
                    )

                source_segments = await self.list_segments(chat_id=source_chat_id)
                if not source_segments:
                    raise RuntimeError(f"Source chat {source_chat_id!r} has no segments to fork.")

                source_lines = await run_blocking(
                    self._segment_views, workspace_id, source_chat_id, source_segments
                )
                fork_seg_idx = -1
                fork_line_idx = -1
                for index, lines in enumerate(source_lines):
                    if fork_seg_idx >= 0:
                        continue
                    for line_index, line in enumerate(lines):
                        if _is_fork_point(line, fork_at_message_id):
                            fork_seg_idx = index
                            fork_line_idx = line_index
                            break

                if fork_seg_idx < 0:
                    raise KeyError(f"fork_at_message_id {fork_at_message_id!r} not in source chat.")

                target_folder = chat_dir(
                    self._data_root,
                    workspace_id,
                    target_chat_id,
                )
                if any(target_folder.glob("segment-*.jsonl")):
                    raise RuntimeError(f"Target chat {target_chat_id!r} already has segment files.")
                target_folder.mkdir(parents=True, exist_ok=True)

                prepared: list[PreparedForkSegment] = []
                active_lines: list[dict[str, Any]] = []
                for new_seq, segment in enumerate(source_segments[: fork_seg_idx + 1]):
                    lines = source_lines[new_seq]
                    if new_seq == fork_seg_idx:
                        lines = await self._fork_prefix(lines, fork_line_idx, fork_at_message_id)
                        active_lines = lines

                    destination = segment_path(
                        self._data_root,
                        workspace_id,
                        target_chat_id,
                        new_seq,
                    )
                    await run_blocking(self._replace_lines, destination, lines)
                    prepared.append(
                        PreparedForkSegment(
                            seq=new_seq,
                            path=segment_filename(new_seq),
                            first_line_kind=str(segment.first_line_kind),
                            context_info=dict(
                                segment.context_info or _segment_context_info(source="fork")
                            ),
                            is_active=1 if new_seq == fork_seg_idx else 0,
                            created_at=_now_iso(),
                        )
                    )

                return PreparedChatFork(
                    segments=tuple(prepared),
                    scratch_refs=tuple(_validated_scratch_refs_from_lines(active_lines)),
                )
