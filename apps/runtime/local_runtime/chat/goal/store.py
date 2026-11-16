"""Where a goal is kept, and the rule that two writers cannot clobber it.

Chat metadata, through the store's own merge path, so a goal survives resume,
fork and restart without a migration -- and so compaction cannot drop it, which
is the failure that matters most: the one thing that must outlive a long run is
the definition of when it ends.

Every mutation names the revision it read. A write whose revision has moved is
refused rather than applied, so a second window, or a resume racing a turn in
flight, cannot silently overwrite the other's answer.
"""

from __future__ import annotations

import asyncio
import logging
import weakref
from typing import Any, Protocol

from local_runtime.chat.goal.models import GoalRecord

logger = logging.getLogger(__name__)

__all__ = ["GoalConflict", "GoalStore", "StaleGoalRevision", "METADATA_KEY"]

METADATA_KEY = "goal"


class GoalConflict(RuntimeError):
    """The goal is not in a state this change applies to (a client answers 409)."""


class StaleGoalRevision(GoalConflict):
    """Raised when a write names a revision, or a goal, that is no longer current."""


class _ChatStore(Protocol):
    async def get_chat_by_id(self, chat_id: str) -> Any: ...
    async def get_chat_ownership(self, chat_id: str) -> tuple[str, str]: ...
    async def update_chat(
        self, chat_id: str, user_id: str, *, metadata_updates: dict[str, Any] | None = None
    ) -> Any: ...


class GoalStore:
    """Reads and writes the goal on a chat. Never raises on a read."""

    def __init__(self, store: _ChatStore) -> None:
        self._store = store
        # One writer per chat at a time. The check and the write are separate
        # awaits, so without this a checkpoint that passed its check could
        # land after a replacement committed and bring the old goal back.
        self._write_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = (
            weakref.WeakValueDictionary()
        )

    def _write_lock(self, chat_id: str) -> asyncio.Lock:
        lock = self._write_locks.get(chat_id)
        if lock is None:
            lock = asyncio.Lock()
            self._write_locks[chat_id] = lock
        return lock

    async def get(self, chat_id: str) -> GoalRecord | None:
        """The current goal, or None. A read failure is "no goal", never an error.

        A goal that cannot be read must not stop the chat working, and must not
        become a running goal either -- so both failures land on None.
        """

        try:
            chat = await self._store.get_chat_by_id(chat_id)
        except Exception:  # a goal is never worth failing a turn for
            logger.debug("goal.read_failed", exc_info=True)
            return None
        metadata = getattr(chat, "metadata", None)
        if not isinstance(metadata, dict):
            return None
        try:
            return GoalRecord.from_json(metadata.get(METADATA_KEY))
        except Exception:  # a corrupt record is no goal, not a failed turn
            logger.warning("goal.record_unreadable", exc_info=True)
            return None

    async def put(
        self,
        chat_id: str,
        record: GoalRecord,
        *,
        expect_revision: int | None,
        replace: bool = False,
    ) -> GoalRecord:
        """Write ``record``, provided the stored goal is still the one we read.

        ``expect_revision`` is the revision the caller based its change on, or
        None when creating a goal where there was none. Compare-and-set is the
        whole point: without it, a resume that restores a goal and a turn that
        has just finished a round both write, and whichever lands second wins
        by accident.

        The goal's id is compared too, unless ``replace`` says the write is a
        new goal taking the old one's place. A new goal starts again at
        revision 1, so a revision alone cannot tell "the goal I read" from "a
        goal set since": a round of the old goal could otherwise land on top of
        its replacement and bring the old condition back.
        """

        async with self._write_lock(chat_id):
            current = await self.get(chat_id)
            current_revision = current.revision if current else None
            if current_revision != expect_revision:
                raise StaleGoalRevision(
                    f"goal revision moved: expected {expect_revision}, found {current_revision}"
                )
            if current is not None and not replace and current.id != record.id:
                raise StaleGoalRevision(
                    f"goal replaced: expected {record.id}, found {current.id}"
                )
            _owner, _workspace = await self._store.get_chat_ownership(chat_id)
            await self._store.update_chat(
                chat_id, _owner, metadata_updates={METADATA_KEY: record.as_json()}
            )
            return record

    async def clear(self, chat_id: str) -> None:
        """Remove the goal.

        Written as an empty dict rather than None: the metadata normaliser
        drops None values, which would leave the previous goal in place -- a
        clear that silently did nothing.
        """

        try:
            async with self._write_lock(chat_id):
                _owner, _workspace = await self._store.get_chat_ownership(chat_id)
                await self._store.update_chat(
                    chat_id, _owner, metadata_updates={METADATA_KEY: {}}
                )
        except Exception:
            logger.warning("goal.clear_failed", exc_info=True)
