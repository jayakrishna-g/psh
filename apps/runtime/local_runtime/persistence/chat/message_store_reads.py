"""Reading chat history for the agent and the UI, and looking messages up."""

from __future__ import annotations

import asyncio
from collections.abc import Collection, Iterator
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog
from pydantic_ai.messages import ModelMessage

from local_runtime.persistence.chat.message_store_base import MessageStoreBase
from local_runtime.persistence.chat.message_store_lines import (
    _file_identity,
    _find_submission_in,
    _iter_jsonl,
    _message_line_matches,
    _submission_candidate,
    _validated_scratch_refs_from_lines,
)
from local_runtime.persistence.chat.request_recovery import history_revision
from local_runtime.persistence.chat.steering_metadata import metadata_steering_entries
from local_runtime.persistence.chat.ui_index import UiIndexBuild, build_ui_index_step
from local_runtime.persistence.chat.ui_window import (
    HistoryCursor,
    HistoryWindow,
    SegmentFile,
    read_history_window,
)
from local_runtime.persistence.files.file_layout import (
    chat_submission_ledger_path,
    segment_path,
)
from local_runtime.persistence.sql.models import ChatSegmentModel
from local_runtime.runtime.cancellation import run_blocking

if TYPE_CHECKING:
    from local_runtime.persistence.chat.history_codec import TurnContext


logger = structlog.get_logger(__name__)

# How long after the read that found a segment unindexed its index is built.
_INDEX_DELAY_S = 0.5
# Bytes of a segment each background index step scans under the chat's lock.
_INDEX_STEP_BYTES = 4 * 1024 * 1024


class MessageStoreReads(MessageStoreBase):
    """History reads, message and submission lookups, and revisions."""

    async def read_active_segment_lines(
        self,
        *,
        workspace_id: str,
        chat_id: str,
    ) -> list[dict[str, Any]]:
        """Return the active segment's lines as written (the agent's view)."""

        async with self._lock_for(chat_id):
            latest_seq = await self._latest_seq_unlocked(chat_id)
            if latest_seq is None:
                return []
            return await run_blocking(
                _iter_jsonl, segment_path(self._data_root, workspace_id, chat_id, latest_seq)
            )

    async def read_active_message_line(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        message_id: str,
    ) -> dict[str, Any] | None:
        """Return a line by its physical ID or an embedded steering delivery ID."""

        async with self._lock_for(chat_id):
            latest_seq = await self._latest_seq_unlocked(chat_id)
            if latest_seq is None:
                return None
            file = segment_path(self._data_root, workspace_id, chat_id, latest_seq)
            lines = await run_blocking(_iter_jsonl, file)
            return next(
                (line for line in lines if _message_line_matches(line, message_id)),
                None,
            )

    async def read_agent_history(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        current: TurnContext | None = None,
        prompt_id: str | None = None,
    ) -> list[ModelMessage]:
        """Return the latest segment decoded as pydantic-ai ``ModelMessage``s.

        Delegates to :func:`local_runtime.persistence.chat.history_codec.load_for_agent` so
        live and replay paths share the same conversion logic. ``current``
        describes the turn being started, for the notes placed before it, and
        ``prompt_id`` its prompt, which the run sends itself and so is left out.
        """
        from local_runtime.persistence.chat.history_codec import load_for_agent

        # A long chat takes a while to decode, and every turn reads it: off the
        # loop, under the chat's write lock so it never lands mid-append.
        async with self._lock_for(chat_id):
            latest_seq = await self.latest_segment_seq(chat_id=chat_id)
            if latest_seq is None:
                return []
            file = segment_path(self._data_root, workspace_id, chat_id, latest_seq)
            return await asyncio.to_thread(
                lambda: load_for_agent(_iter_jsonl(file), current=current, prompt_id=prompt_id)
            )

    async def read_agent_message(
        self, *, workspace_id: str, chat_id: str, message_id: str,
    ) -> list[ModelMessage]:
        """Decode one line of the latest segment, unmerged with its neighbours."""
        from local_runtime.persistence.chat.history_codec import load_for_agent

        latest_seq = await self.latest_segment_seq(chat_id=chat_id)
        if latest_seq is None:
            return []
        file = segment_path(self._data_root, workspace_id, chat_id, latest_seq)
        return load_for_agent(line for line in _iter_jsonl(file) if line.get("id") == message_id)

    async def has_message_id(
        self,
        workspace_id: str,
        chat_id: str,
        message_id: str,
    ) -> bool:
        """Return whether any durable segment contains ``message_id``.

        Startup Scratchpad recovery checks all segments rather than only the
        active branch because edit/compaction can move the active boundary
        after a claim was committed.
        """

        async with self._lock_for(chat_id):
            segments = await self.list_segments(chat_id=chat_id)
            files = [
                segment_path(self._data_root, workspace_id, chat_id, int(segment.seq))
                for segment in segments
            ]

            ledger = chat_submission_ledger_path(self._data_root, workspace_id, chat_id)

            def contains_message() -> bool:
                if any(
                    line.get("kind") == "model_message" and line.get("id") == message_id
                    for file in files
                    for line in _iter_jsonl(file)
                ):
                    return True
                return any(
                    candidate is not None and candidate[1] == message_id
                    for candidate in (_submission_candidate(line) for line in _iter_jsonl(ledger))
                )

            return await run_blocking(contains_message)

    async def find_submission(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        submission_id: str,
    ) -> tuple[str, str] | None:
        """Find a durable user line by its client idempotency key.

        Every segment is searched, not just the current model-visible branch.
        An idempotency key names one logical network submission for the life of
        a Chat; compaction or a later edit must not make that key reusable.
        Returns ``(user_message_id, server_payload_hash)``.
        """

        async with self._lock_for(chat_id):
            segments = await self.list_segments(chat_id=chat_id)
            files = [
                chat_submission_ledger_path(self._data_root, workspace_id, chat_id),
                *[
                    segment_path(self._data_root, workspace_id, chat_id, int(segment.seq))
                    for segment in segments
                ],
            ]
            # Every prompt runs this over the chat's whole history, so it runs
            # off the event loop and parses only lines naming the submission.
            return await asyncio.to_thread(_find_submission_in, files, submission_id)

    async def read_active_scratch_ref_parts(
        self, *, workspace_id: str, chat_id: str
    ) -> list[dict[str, Any]]:
        """Return trusted Scratchpad metadata reachable from the active segment.

        Scratchpad tokens in prompt text are deliberately insufficient.  Only
        structured ``ui.scratch_refs`` metadata attached to user messages and
        published ``scratch_ref`` assistant content parts are considered, and
        every entry is revalidated before it crosses into an agent run.
        Reading only the active segment mirrors
        :meth:`read_agent_history`, so edit, regenerate, compaction, replay, and
        forks all project the same branch-visible reference set.
        """
        latest_seq = await self.latest_segment_seq(chat_id=chat_id)
        if latest_seq is None:
            return []
        file = segment_path(self._data_root, workspace_id, chat_id, latest_seq)
        return _validated_scratch_refs_from_lines(await run_blocking(_iter_jsonl, file))

    async def find_steering_event_ids(
        self, *, workspace_id: str, chat_id: str, wanted: Collection[str],
    ) -> set[str]:
        """Which of ``wanted`` steering events committed history holds.

        Queued steering normally sits in the newest segment, so segments are
        read newest first, stopping once every event is found. Reading runs
        off the event loop; a partially written trailing line is skipped.
        """
        wanted = set(wanted)
        if not wanted:
            return set()
        segments = await self.list_segments(chat_id=chat_id)
        paths = [
            segment_path(self._data_root, workspace_id, chat_id, int(seg.seq))
            for seg in reversed(segments)
        ]

        def scan() -> set[str]:
            found: set[str] = set()
            for path in paths:
                for line in _iter_jsonl(path):
                    payload = line.get("payload")
                    if line.get("kind") != "model_message" or not isinstance(payload, dict):
                        continue
                    if payload.get("kind") != "request":
                        continue
                    found.update(
                        entry["event_id"]
                        for entry in metadata_steering_entries(payload.get("metadata"))
                        if entry.get("event_id") in wanted
                    )
                if found >= wanted:
                    break
            return found

        return await asyncio.to_thread(scan)

    async def read_ui_history(
        self, *, workspace_id: str, chat_id: str, confined: bool = False,
    ) -> list[dict[str, Any]]:
        """Return visible JSONL records in order, tagged with segment sequence."""
        # Reading and parsing every segment is file I/O that grows with the
        # chat; a long one would stall every other chat's stream on the loop,
        # so it runs on a thread. The chat's write lock keeps the read whole:
        # off the loop it could otherwise land midway through an append or a
        # segment rotation. Waiting on the lock never blocks the loop.
        async with self._lock_for(chat_id):
            return await self._read_ui_history_locked(workspace_id, chat_id, confined=confined)

    async def read_ui_window(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        turns: int | None,
        before: str | None = None,
    ) -> HistoryWindow:
        """The UI lines of the newest ``turns`` turns, or of those before ``before``.

        What a transcript needs to open: ``load_for_ui`` of the lines gives the
        same records as the tail of the whole history, read in time that grows
        with the turns asked for rather than with the chat. ``turns=None``
        reads everything. Raises :class:`StaleHistoryCursor` for a cursor that
        no longer names a turn start (the history was edited or truncated).
        """
        cursor = HistoryCursor.decode(before) if before is not None else None
        async with self._lock_for(chat_id):
            segments = await self.list_segments(chat_id=chat_id)
            files = [
                SegmentFile(
                    seq=int(segment.seq),
                    is_active=bool(segment.is_active),
                    path=segment_path(self._data_root, workspace_id, chat_id, int(segment.seq)),
                )
                for segment in segments
            ]
            window = await run_blocking(read_history_window, files, turns=turns, before=cursor)
        self._index_soon(chat_id, window.unindexed)
        return window

    def _index_soon(self, chat_id: str, segments: Collection[Path]) -> None:
        """Index segments a window had to scan, so the next read of them doesn't.

        Once per segment, after the read that asked has answered. Under the
        chat's lock like any read: a file held open cannot be replaced or
        truncated on Windows, and edits do both.
        """
        for segment in segments:
            if segment in self._indexing:
                continue
            self._indexing.add(segment)
            task = asyncio.get_running_loop().create_task(self._index_segment(chat_id, segment))
            self._index_tasks.add(task)
            task.add_done_callback(self._index_tasks.discard)

    async def _index_segment(self, chat_id: str, segment: Path) -> None:
        try:
            await asyncio.sleep(_INDEX_DELAY_S)
            # A step at a time, so a send to this chat waits for one bounded
            # scan at most, never for the whole segment.
            build: UiIndexBuild | None = None
            finished = False
            while not finished:
                async with self._lock_for(chat_id):
                    build, finished = await run_blocking(
                        build_ui_index_step, segment, build, budget=_INDEX_STEP_BYTES,
                    )
        except Exception as exc:  # a cache; the scanning read still works
            logger.warning("chat_ui_index_failed", chat_id=chat_id, segment=segment.name, error=str(exc))
        finally:
            self._indexing.discard(segment)

    async def history_revision(self, *, workspace_id: str, chat_id: str) -> str:
        """Fingerprint the durable history :meth:`read_ui_history` returns.

        Model-switch markers are left out: a fallback must not invalidate the
        request it switches. Every model request checks this, so the digest is
        kept per chat and reused while each indexed segment file keeps its
        identity, size and mtime; any append, rewrite or rotation changes one
        of them. A long chat then costs a few ``stat`` calls per check instead
        of re-reading and re-hashing every segment. A recompute reads, encodes
        and hashes in a worker thread under the chat lock, like the read it
        mirrors.
        """
        async with self._lock_for(chat_id):
            segments = await self.list_segments(chat_id=chat_id)
            return await run_blocking(self._history_revision, workspace_id, chat_id, segments)

    def _history_revision(
        self, workspace_id: str, chat_id: str, segments: list[ChatSegmentModel],
    ) -> str:
        identity = tuple(
            (
                int(segment.seq),
                bool(segment.is_active),
                *_file_identity(segment_path(self._data_root, workspace_id, chat_id, int(segment.seq))),
            )
            for segment in segments
        )
        cached = self._revisions.get(chat_id)
        if cached is not None and cached[0] == identity:
            return cached[1]
        views = self._segment_views(workspace_id, chat_id, segments)
        def tagged_lines() -> Iterator[dict[str, Any]]:
            for segment, segment_lines in zip(segments, views, strict=True):
                for line in segment_lines:
                    yield {**line, "_segment_seq": int(segment.seq), "_segment_is_active": bool(segment.is_active)}

        revision = history_revision(tagged_lines())
        self._revisions[chat_id] = (identity, revision)
        return revision
