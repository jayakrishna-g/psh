"""Which chat a scheduled run works in, and what that chat carries over.

One of the parts ``SchedulerService`` is assembled from, the way
``persistence/chat``'s ``MessageStore`` is assembled from its own bases.

A task chooses per run: a fresh chat (``new``, the behaviour every task had
before the choice existed), the one chat the task appends to (``same``), or a
fork of the previous run's chat (``branch``). Each mode has its own failure to
avoid, and they are most of what this module is about:

* ``same`` must not start a turn beside a person typing in that chat.
* ``branch`` must never write into the chat it forks -- the fork is the point.
* A reused or branched chat carries its own composer preferences, so the
  task's pinned posture is written onto it. A pinned "Auto" is what lets an
  unattended run finish instead of waiting for an approval nobody gives.
* A chat belongs to one workspace and a run works in its own, so a chat left in
  another workspace is not reusable: continuing it would send the run's writes
  back to the folder a worktree exists to keep it out of.

It reads the service's ``_manager``; it does not touch the schedule, the store,
the trigger loop, or the turn itself.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Any

import structlog

from local_runtime.scheduled_tasks import ownership
from local_runtime.scheduled_tasks.service_base import SchedulerServiceBase
from local_runtime.schemas.scheduler import ScheduledTaskRow

logger = structlog.get_logger(__name__)


class _ChatUnavailable(Exception):
    """A run cannot safely start in the chat it was told to use.

    Recorded as a skip rather than a failure: nothing is wrong with the task,
    a person simply has that chat open.
    """


class ScheduledTaskChats(SchedulerServiceBase):
    """Where a run works: a new chat, the task's own, or a fork of the last."""

    def _chat_busy(self, chat_id: str) -> bool:
        is_busy = getattr(self._chat_stream, "is_busy", None)
        return bool(is_busy is not None and is_busy(chat_id))

    # ── where the run works ──────────────────────────────────────────────

    def _run_chat_title(self, task: ScheduledTaskRow) -> str:
        """`[Scheduled] <task> · <HH:MM>`.

        The sidebar reads this prefix to show the task's name on a run's chat
        (`scheduled-chat-groups.ts`), so the format lives here and nowhere
        else. Short on purpose: sidebar rows show relative time already, so
        only a clock time disambiguates same-day runs.
        """
        local_time = datetime.now(self._timezone_for(task)).strftime("%H:%M")
        return f"[Scheduled] {task.title} · {local_time}"

    async def _chat_for_run(
        self, task: ScheduledTaskRow, workspace_id: str, preferences: dict[str, Any]
    ) -> str:
        """The chat this run works in, opened or reused per the task's mode.

        ``workspace_id`` is the workspace the run actually writes in, which is
        the task's own checkout when it has one — not always the task's
        workspace. A new chat must be created there or it would point the run
        at the folder the worktree setting exists to keep it out of.

        Raises :class:`_ChatUnavailable` when a "same chat" run cannot safely
        start, which the caller records as a skip rather than a failure.
        """
        if task.chat_mode == "same":
            return await self._same_chat(task, workspace_id, preferences)
        if task.chat_mode == "branch":
            return await self._branch_chat(task, workspace_id, preferences)
        return await self._new_chat(task, workspace_id, preferences)

    async def _new_chat(
        self, task: ScheduledTaskRow, workspace_id: str, preferences: dict[str, Any]
    ) -> str:
        # A task Space Assistant created runs as its owner, admitted again at creation.
        chat = await ownership.create_scheduled_chat(
            self._manager, task, workspace_id, preferences, self._run_chat_title(task)
        )
        return chat.chat_id

    async def _same_chat(
        self, task: ScheduledTaskRow, workspace_id: str, preferences: dict[str, Any]
    ) -> str:
        """The one chat this task keeps, made on first use and reused after.

        A run must not start a turn in a chat a person is typing in: the two
        turns would interleave in one transcript, each answering the other's
        half. That is the one thing this mode cannot arrange for itself, so it
        declines the fire and says why.
        """
        existing = await self._living_run_chat(task, workspace_id)
        if existing is None:
            return await self._new_chat(task, workspace_id, preferences)
        if self._chat_busy(existing):
            raise _ChatUnavailable(
                "Skipped — this task's chat is in use, and a run must not start "
                "a turn beside yours."
            )
        await self._apply_pins(existing, task, preferences)
        return existing

    async def _apply_pins(
        self, chat_id: str, task: ScheduledTaskRow, preferences: dict[str, Any]
    ) -> None:
        """Put the task's own posture and model on a chat it did not create.

        A turn reads its mode and model from the chat's composer preferences,
        not from the call (``SessionManager.run_prompt`` says so and ignores
        both arguments). A reused or branched chat therefore runs under its own
        settings unless the task's pins are written onto it -- and a pinned
        "Auto" is exactly what makes an unattended run finish instead of
        waiting an hour for an approval nobody is there to give.

        Only what the task pins is written, and it is written *onto* the chat's
        own preferences. They are one stored set, replaced whole rather than
        merged field by field, so sending the pins alone cleared everything
        beside them -- the model included, which left the turn with none and
        failed that run and every run after it with "No LLM selected". A task
        that pins a posture and no model is the ordinary case: the agent tool
        always sends the first and never sends the second.

        Anything the task leaves unpinned therefore stays whatever the chat
        has, which for "same chat" is the model the user may have picked there
        themselves -- with one exception, the model. A chat the earlier
        whole-set write already cleared carries ``llm_id`` as an empty value
        rather than as no value, so merging onto it would preserve the
        emptiness and the turn would still have no model to run under. Those
        chats exist already, and nothing else would ever repair them, so the
        run's own resolved model fills that hole: ``preferences`` has a model
        or the caller would not have started the run. A model the task pins
        wins over it, and a model the chat still has is left alone.
        """
        pinned: dict[str, Any] = {}
        if task.llm_id:
            pinned["llm_id"] = task.llm_id
        if task.permission_mode:
            pinned["mode"] = task.permission_mode
            pinned["auto_mode"] = task.auto_mode
        elif task.auto_mode:
            pinned.update({"mode": "edit", "auto_mode": True})
        async def write() -> None:
            carried = await self._chat_preferences(chat_id)
            if not pinned and carried.get("llm_id"):
                # Nothing to pin and the chat can still run: leave it alone.
                return
            model = (
                pinned.get("llm_id") or carried.get("llm_id") or preferences.get("llm_id")
            )
            if model:
                pinned["llm_id"] = model
            if not pinned:
                return
            await self._manager.chat_repository.update_chat(
                chat_id, composer_preferences={**carried, **pinned}
            )

        try:
            await self._serialized_chat_write(chat_id, write)
        except Exception:
            # Nothing is written when the chat's own preferences cannot be
            # read: a run under the chat's posture is recoverable, a run with
            # no model at all is not.
            logger.warning(
                "Could not apply a task's pinned settings to its chat",
                task_id=task.id,
                chat_id=chat_id,
                exc_info=True,
            )

    async def _serialized_chat_write(
        self, chat_id: str, write: Callable[[], Awaitable[None]]
    ) -> None:
        """Run ``write`` under the chat's own admission lock.

        Reading the chat's preferences and writing them back is a
        read-modify-write over one stored set, and the composer save behind
        ``PATCH /chats/{id}`` is another over the same set. It takes this lock
        (``run_chat_metadata_operation``), so taking it here is what stops the
        two interleaving and reverting each other -- ``is_busy`` says nothing
        about a save, only about a turn.

        A stand-in manager with no lock runs the write directly, the way the
        other optional collaborators in this module are treated.
        """
        serialize = getattr(self._manager, "run_chat_metadata_operation", None)
        if serialize is None:  # pragma: no cover - the real manager has one
            await write()
            return
        await serialize(chat_id, write)

    async def _chat_preferences(self, chat_id: str) -> dict[str, Any]:
        """The composer preferences a chat carries now, as a plain dict.

        Read rather than assumed, because the task's pins are merged onto them
        before the whole set is written back.
        """
        chat = await self._manager.chat_repository.get_chat(chat_id)
        metadata = getattr(chat, "metadata", None)
        carried = metadata.get("composer_preferences") if isinstance(metadata, dict) else None
        return dict(carried) if isinstance(carried, dict) else {}

    async def _branch_chat(
        self, task: ScheduledTaskRow, workspace_id: str, preferences: dict[str, Any]
    ) -> str:
        """A fork of the previous run's chat, so the run reads but never writes it.

        With nothing to branch from -- the first run, or its parent deleted --
        the run starts a fresh chat, which is the same thing the mode would do
        on its own if there were no history worth carrying.
        """
        parent = await self._living_run_chat(task, workspace_id)
        if parent is None:
            return await self._new_chat(task, workspace_id, preferences)
        fork_point = await self._last_message_id(parent)
        if fork_point is None:
            # An empty parent carries no history to branch; forking it would
            # only copy an empty transcript under a new id.
            return await self._new_chat(task, workspace_id, preferences)
        try:
            fork = await self._manager.chat_repository.fork_chat(parent, fork_point)
        except Exception:
            # A fork that cannot be made must not fail the run: the work the
            # task asks for is the same either way, only the history differs.
            logger.warning(
                "Could not branch a scheduled run's chat; starting fresh instead",
                task_id=task.id,
                chat_id=parent,
                exc_info=True,
            )
            return await self._new_chat(task, workspace_id, preferences)
        chat_id = fork.chat_id
        # The fork copies the parent's title, so two chats would read alike in
        # the sidebar; name it as this run's, which is also the only title the
        # sidebar can attribute to the task.
        try:
            await self._manager.chat_repository.update_chat(
                chat_id, title=self._run_chat_title(task)
            )
        except Exception:  # pragma: no cover - the chat itself is what matters
            logger.warning("Could not retitle a branch chat", chat_id=chat_id)
        await self._apply_pins(chat_id, task, preferences)
        return chat_id

    async def _living_run_chat(self, task: ScheduledTaskRow, workspace_id: str) -> str | None:
        """The chat this task's last run worked in, if it still exists there.

        A chat belongs to one workspace and a run works in its own, which is
        the task's checkout when it has one. A chat left by an earlier run in
        the project folder is therefore not reusable: continuing in it would
        send this run's writes back to the folder `worktree_enabled` exists to
        keep it out of. Returning None starts a fresh chat in the run's own
        workspace instead.
        """
        candidate = task.last_chat_id
        if not candidate:
            return None
        try:
            await self._manager.chat_repository.get_chat(candidate)
        except KeyError:
            return None
        except Exception:  # pragma: no cover - defensive
            logger.warning(
                "Could not read the chat a task last ran in",
                task_id=task.id,
                chat_id=candidate,
                exc_info=True,
            )
            return None
        reader = getattr(self._manager.chat_repository, "get_chat_workspace_id", None)
        if reader is not None:
            try:
                owner = await reader(candidate)
            except Exception:  # pragma: no cover - defensive
                owner = None
            if owner is not None and owner != workspace_id:
                logger.info(
                    "A task's previous run chat belongs to another workspace; "
                    "starting this run in its own",
                    task_id=task.id,
                    chat_id=candidate,
                )
                return None
        return candidate

    async def _last_message_id(self, chat_id: str) -> str | None:
        """Where a fork of ``chat_id`` should end: its newest message."""
        reader = getattr(self._manager.chat_repository, "last_message_id", None)
        if reader is None:  # pragma: no cover - the real repository has it
            return None
        try:
            return await reader(chat_id)
        except Exception:  # pragma: no cover - defensive
            logger.warning("Could not find the fork point of a run chat", chat_id=chat_id)
            return None
