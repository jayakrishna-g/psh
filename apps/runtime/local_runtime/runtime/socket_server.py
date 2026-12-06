"""The runtime's Socket.IO server: prompts, approvals, elicitations and queues."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

import socketio
import socketio.exceptions
import structlog
from local_runtime.acp.admission import check_harness_prompt
from local_runtime.chat.external_prompts import ExternalPromptQueue
from local_runtime.chat.recovery_coordinator import RecoveryDeferred
from local_runtime.chat.sessions import SessionManager
from local_runtime.client_compat import check_client_compatibility
from local_runtime.error_messages import humanize_exception as _format_user_error
from local_runtime.filesystem.watch import FilesystemWatchService
from local_runtime.harness.task_listener import TaskWakeup
from local_runtime.harness.tools.approval import resolve_approval
from local_runtime.manager.archives import workspace_archived
from local_runtime.manager.context import is_manager_chat_id
from local_runtime.manager.events import retire_removed_watch
from local_runtime.network import errors as http_errors
from local_runtime.persistence.chat.request_recovery import PENDING_STATES, RecoveryCheckpoint
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.runtime import manager_controls as manager_socket_controls
from local_runtime.runtime import queue_draining
from local_runtime.runtime.queue_draining import _hand_to_scheduled_run as _hand_to_scheduled_run
from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.schema import ScratchRefInput as RuntimeScratchRefInput
from starlette.concurrency import run_in_threadpool
from cairnly_sdk.client import ws_protocol
from cairnly_sdk.client.session import (
    InMemoryStreamSessionStore,
    PendingInteractionKind,
    StreamSessionState,
    StreamStatus,
)
from cairnly_sdk.client.socketio import CairnlySocketIOServer
from cairnly_sdk.elicitation import ElicitationRequest
from cairnly_sdk.mcp.elicitation import find_handler as find_elicitation_handler

if TYPE_CHECKING:
    from local_runtime.mcp.desktop import DesktopMcpHost

logger = structlog.get_logger(__name__)


class RuntimeSocketIOServer(CairnlySocketIOServer):
    """Socket.IO server for the local runtime."""

    # The runtime's queue store (main.py installs it), with the reads the
    # SDK's PromptQueueStore protocol does not have.
    prompt_queue_store: SqlitePromptQueueStore | None

    def __init__(self, **kwargs: Any) -> None:
        store = InMemoryStreamSessionStore()
        super().__init__(stream_store=store, **kwargs)
        if isinstance(self.prompt_queue_store, SqlitePromptQueueStore) and self.prompt_queue_store.on_removed is None:
            self.prompt_queue_store.on_removed = retire_removed_watch
        self.manager: SessionManager | None = None
        self.expected_auth_token: str | None = None
        self.external_prompts = ExternalPromptQueue(self)
        self._resuming_elicitations: set[str] = set()
        self._filesystem_watch_lock = asyncio.Lock()
        self.filesystem_watches = FilesystemWatchService(
            lambda sid, data: self.sio.emit("workspace_files_changed", data, to=sid),
            lambda sid: self.sio.manager.is_connected(sid, "/"),
        )
        self._register_runtime_handlers()

    async def emit_stream_event(self, chat_id: str, event: str, data: dict) -> None:
        await super().emit_stream_event(chat_id, event, data)
        await manager_socket_controls.observe_worker_feedback(self, chat_id, event, data)

    async def submit_manager_feedback(self, chat_id: str, prompt: str, event: dict[str, Any]) -> dict[str, Any]:
        return await manager_socket_controls.submit_manager_feedback(self, chat_id, prompt, event)

    def _register_runtime_handlers(self) -> None:
        @self.sio.on("watch_workspace_files")
        async def watch_workspace_files(sid: str, data: dict) -> dict:
            workspace_id = data.get("workspace_id") if isinstance(data, dict) else None
            if not isinstance(workspace_id, str) or not workspace_id or self.manager is None:
                return {"status": "error"}
            async with self._filesystem_watch_lock:
                try:
                    row = await self.manager.workspace_store.get(workspace_id)
                    root = await run_in_threadpool(Path(row.workspace_root).resolve)
                except (KeyError, OSError, ValueError):
                    return {"status": "error"}
                await self.filesystem_watches.subscribe(sid, workspace_id, root)
                return {"status": "ok"}

        @self.sio.on("unwatch_workspace_files")
        async def unwatch_workspace_files(sid: str, data: dict) -> dict:
            workspace_id = data.get("workspace_id") if isinstance(data, dict) else None
            if isinstance(workspace_id, str) and workspace_id:
                async with self._filesystem_watch_lock:
                    await self.filesystem_watches.unsubscribe(sid, workspace_id)
            return {"status": "ok"}

        @self.sio.on("sync_background_tasks")
        async def sync_background_tasks(sid: str, data: dict) -> dict:
            """Push the chat's current background-task snapshot to one client.

            Background tasks change out-of-band and the periodic poll only emits
            on change, so a client that (re)opens an idle chat would otherwise
            see a stale/empty panel — especially for shells that already
            finished. Answering an explicit per-client request (fired on chat
            open) covers cold load, warm reopen, and reconnect uniformly."""
            chat_id = data.get("chat_id", "") if isinstance(data, dict) else ""
            if not chat_id or self.manager is None:
                return {"status": "ok"}
            await self.sio.emit(
                "background_tasks",
                {**self.manager.background_task_state_for_chat(chat_id), "chat_id": chat_id},
                to=sid,
            )
            await self._emit_steering_queue_updated(chat_id, to=sid)
            agent = self.manager.chat_agents.get(chat_id)
            snapshots = getattr(getattr(agent, "_backend", None), "foreground_snapshots", None)
            if callable(snapshots):
                for execution in snapshots():
                    await self.sio.emit("execute_output", {"chat_id": chat_id, **execution}, to=sid)
            return {"status": "ok"}

        @self.sio.on("background_foreground_task")
        async def background_foreground_task(sid: str, data: dict) -> dict:
            """Move a chat-owned live foreground execution to background."""
            chat_id = data.get("chat_id") if isinstance(data, dict) else None
            exec_id = data.get("exec_id") if isinstance(data, dict) else None
            if (
                not isinstance(chat_id, str) or not chat_id
                or not isinstance(exec_id, str) or not exec_id or self.manager is None
            ):
                return {"status": "ok", "backgrounded": False}
            moved = await self.manager.background_foreground_task(chat_id, exec_id)
            return {"status": "ok", "backgrounded": moved}

        @self.sio.on("steer_queued_prompt")
        async def steer_queued_prompt(sid: str, data: dict) -> dict:
            chat_id = data.get("chat_id") if isinstance(data, dict) else None
            queue_id = data.get("queue_id") if isinstance(data, dict) else None
            if not isinstance(chat_id, str) or not chat_id or not isinstance(queue_id, str) or not queue_id:
                return {"steered": False}
            return await self.steer_queued_prompt(chat_id, queue_id, sid=sid)

        @self.sio.on("cancel_task_monitor")
        async def cancel_task_monitor(sid: str, data: dict) -> dict:
            chat_id = data.get("chat_id", "") if isinstance(data, dict) else ""
            task_id = data.get("task_id", "") if isinstance(data, dict) else ""
            if (
                not isinstance(chat_id, str) or not chat_id
                or not isinstance(task_id, str) or not task_id or self.manager is None
            ):
                return {"cancelled": False}
            return {"cancelled": await self.manager.cancel_task_monitor(chat_id, task_id)}

        @self.sio.on("stop_task")
        async def stop_task(sid: str, data: dict) -> dict:
            chat_id = data.get("chat_id") if isinstance(data, dict) else None
            task_id = data.get("task_id") if isinstance(data, dict) else None
            if not isinstance(chat_id, str) or not chat_id or not isinstance(task_id, str) or not task_id or self.manager is None:
                return {"stopped": False}
            return {"stopped": await self.manager.stop_task(chat_id, task_id)}

        @self.sio.on("kill_background_task")
        async def kill_background_task(sid: str, data: dict) -> dict:
            """Kill one of the chat's background shells on user request.

            The panel's stop button calls this; the manager kills the process
            group and re-broadcasts the fresh snapshot to the chat room, so
            every client updates immediately (no wait for the next poll)."""
            chat_id = data.get("chat_id", "") if isinstance(data, dict) else ""
            shell_id = data.get("shell_id", "") if isinstance(data, dict) else ""
            if not chat_id or not shell_id or self.manager is None:
                return {"status": "ok", "killed": False}
            killed = await self.manager.kill_background_task(chat_id, shell_id)
            return {"status": "ok", "killed": killed}

    async def on_disconnect(self, sid: str) -> None:
        async with self._filesystem_watch_lock:
            await self.filesystem_watches.unsubscribe(sid)
        await super().on_disconnect(sid)

    async def close(self) -> None:
        await self.filesystem_watches.close()
        await super().close()

    async def recover_prompt_queue(self) -> None:
        """Resolve queue claims left behind by a previous runtime process.

        Queue ids are stamped onto durable user-message metadata. If that
        message exists, the claim crossed the handoff boundary and only its
        stale queue row needs cleanup. Otherwise the prompt returns to FIFO so
        the user can resume it without data loss.
        """
        store = self.prompt_queue_store
        manager = self.manager
        if store is None or manager is None:
            return
        for item in await store.list_claimed():
            committed = False
            try:
                await manager.store.get_chat_by_id(item.chat_id)
                # The chat row model carries no workspace; the repository
                # resolves it from the same row.
                workspace_id = await manager.chat_repository.get_chat_workspace_id(item.chat_id)
                if workspace_id:
                    history = await manager.message_store.read_ui_history(
                        workspace_id=workspace_id,
                        chat_id=item.chat_id,
                    )
                    committed = any(
                        isinstance(line.get("ui"), dict)
                        and line["ui"].get("queue_id") == item.queue_id
                        for line in history
                    )
            except KeyError:
                # A deleted chat cascades queue deletion; tolerate a stale read
                # during startup rather than preventing the runtime from booting.
                continue
            if committed:
                await store.complete_claim(item.chat_id, item.queue_id)
                logger.info(
                    "Cleaned committed prompt queue claim",
                    chat_id=item.chat_id,
                    queue_id=item.queue_id,
                )
            else:
                await store.release_claim(item.chat_id, item.queue_id)
                logger.info(
                    "Recovered prompt queue claim",
                    chat_id=item.chat_id,
                    queue_id=item.queue_id,
                )
        # A restart forgets which chats the user stopped, so it holds each waiting
        # queue for the user to resume, except Space Assistant's: it goes on to answer
        # people and handle its own updates, which no one could resume elsewhere.
        queued_chat_ids = getattr(store, "queued_chat_ids", None)
        if queued_chat_ids is not None:
            self._held_queues.update(chat for chat in await queued_chat_ids() if not is_manager_chat_id(chat))

    async def submit_task_wakeup(self, wakeup: TaskWakeup) -> bool:
        """Auto-steer a task notification at the next model-request boundary."""
        if is_manager_chat_id(wakeup.chat_id):
            return True  # Retire stale listeners without waking Coordinator.
        exited = wakeup.event == "exit" and isinstance(wakeup.exit_code, int) and not isinstance(
            wakeup.exit_code, bool
        )
        if not exited and wakeup.event != "question":
            return True  # Retire unsupported notifications without scheduling a turn.
        manager = self.manager
        if self._closing or manager is None or self.prompt_queue_store is None:
            return False
        if manager.holding_new_turns:
            return False
        agent = manager.chat_agents.get(wakeup.chat_id)
        if agent is None or getattr(agent, "_backend", None) is not wakeup.backend:
            return True  # The owning chat/backend was closed; discard its listener.
        try:
            chat = await manager.store.get_chat_by_id(wakeup.chat_id)
        except KeyError:
            return True
        if chat.status != "active":
            return True
        if self.stream_store is not None:
            session = await self.stream_store.load(wakeup.chat_id)
            if session is not None and session.status == StreamStatus.error:
                return False  # Preserve the queue's explicit-retry policy.
        lock = self._prompt_locks.setdefault(wakeup.chat_id, asyncio.Lock())
        async with lock:
            await manager.steering_queue.enqueue(ws_protocol.PromptMessage(
                chat_id=wakeup.chat_id, prompt=wakeup.prompt,
                runtime_event={"kind": "task_notification", "event_id": wakeup.submission_id,
                               "summary": wakeup.summary, "tasks": [wakeup.task_reference]},
                submission_id=wakeup.submission_id,
            ))
            await self._emit_steering_queue_updated(wakeup.chat_id)
        self._spawn_task(self._start_next_queued_prompt, "", wakeup.chat_id)
        return True

    async def _emit_steering_queue_updated(self, chat_id: str, *, to: str | None = None) -> None:
        if self.manager is not None:
            await self.sio.emit(
                "steering_queue_updated",
                {
                    "chat_id": chat_id,
                    "steering_prompts": await self.manager.steering_queue.list(chat_id),
                },
                **({"to": to} if to else {"room": f"chat:{chat_id}"}),
            )


    async def steer_queued_prompt(self, chat_id: str, queue_id: str, *, sid: str = "") -> dict:
        async with self.external_prompts.admission_lock(chat_id):
            return await self._steer_queued_prompt(chat_id, queue_id, sid=sid)

    async def steer_managed_prompt(
        self, chat_id: str, queue_id: str, *, promotion_scope: Callable[[], Any],
    ) -> dict:
        return await manager_socket_controls.steer_managed_prompt(self, chat_id, queue_id, promotion_scope=promotion_scope)

    async def _steer_queued_prompt(
        self, chat_id: str, queue_id: str, *, sid: str = "",
        promotion_scope: Callable[[], Any] | None = None, require_running: bool = False,
    ) -> dict:
        return await manager_socket_controls._steer_queued_prompt(
            self, chat_id, queue_id, sid=sid, promotion_scope=promotion_scope, require_running=require_running,
        )


    async def recover_idle_steering(self) -> None:
        """Resume admitted updates after restart without replacing recovery/approval turns."""
        if self.manager is None:
            return
        for chat_id in await self.manager.steering_queue.pending_chats():
            state = await self.stream_store.load(chat_id) if self.stream_store else None
            if state is None or state.status == StreamStatus.done:
                self._spawn_task(self._start_next_queued_prompt, "", chat_id)


    async def _start_next_queued_prompt(self, sid: str, chat_id: str) -> bool:
        if await self._start_queued_or_steered(sid, chat_id):
            return True
        # Nothing the user queued or steered is waiting, so a Resume the chat
        # was too busy to start gets its turn now.
        return await self._start_owed_goal_turn(sid, chat_id)

    async def _run_prompt_with_error_handling(self, sid: str, msg: ws_protocol.PromptMessage, *args: Any, **kwargs: Any) -> None:
        try:
            await super()._run_prompt_with_error_handling(sid, msg, *args, **kwargs)
        finally:
            # After the stream's own cleanup has finished -- a failed stream
            # can be finalized twice, and a turn started between the two would
            # be torn down by the second. A failed stream skips the queue's
            # hand-off, but a Resume pressed while it ended is still owed.
            if msg.chat_id and not self._closing:
                await self._start_owed_goal_turn("", msg.chat_id)

    async def _start_queued_or_steered(self, sid: str, chat_id: str) -> bool:
        handled = await queue_draining.start_steered_prompt(self, sid, chat_id)
        return handled if handled is not None else await super()._start_next_queued_prompt(sid, chat_id)

    def hand_off_owed_goal_turn(self, chat_id: str) -> None:
        """Start an owed goal turn in the background, after a stream's cleanup."""
        manager = self.manager
        if manager is not None and not self._closing and manager.goal_turn_owed(chat_id):
            self._spawn_task(self._start_owed_goal_turn, "", chat_id)

    async def _start_owed_goal_turn(self, sid: str, chat_id: str) -> bool:
        """Start the goal turn a refused Resume left owed, once the chat is idle.

        Called once the stream that turned it down has finished its cleanup.
        A user prompt queued before it, or a steered message waiting, goes
        first and carries the armed goal on: that turn's goal loop takes the
        owed turn as its own. A held queue (after a Stop) does not run, so the
        goal turn does. After a failed stream the queue waits for the user, and
        so does the goal.
        """
        manager = self.manager
        if manager is None or self._closing or not manager.goal_turn_owed(chat_id):
            return False
        lock = self._prompt_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            if await self._idle_chat_workspace(manager, chat_id, sid=sid, user_started=True) is None:
                return False
            if chat_id not in self._held_queues and (
                await manager.steering_queue.rows(chat_id)
                or (self.prompt_queue_store is not None and await self.prompt_queue_store.list(chat_id))
            ):
                return False
            goal_turn = await manager.claim_pending_goal_turn(chat_id)
            if goal_turn is None:
                return False
            await self._start_runtime_event_turn(sid, chat_id, *goal_turn)
            return True

    async def _idle_chat_workspace(
        self, manager: SessionManager, chat_id: str, *, sid: str, user_started: bool = False,
        allow_manager: bool = False,
    ) -> str | None:
        """The chat's workspace when a turn may start on it now, else None.

        Call under the chat's prompt lock: no turn or stream is running, no
        model recovery is pending, and no approval is waiting on the user.
        An unattended start (no ``sid``) leaves a failed stream for the user to
        retry; ``user_started`` is the user pressing a button, which may.
        """
        if (is_manager_chat_id(chat_id) and not allow_manager) or chat_id in self._active_chats:
            return None
        session = await self.stream_store.load(chat_id) if self.stream_store else None
        if session is not None and session.status not in (StreamStatus.done, StreamStatus.error):
            return None
        if not sid and not user_started and session is not None and session.status == StreamStatus.error:
            return None
        recovery = await manager.recovery_store.get(chat_id)
        if recovery is not None and recovery.state in PENDING_STATES:
            return None
        try:
            workspace_id = await manager.chat_repository.get_chat_workspace_id(chat_id)
        except KeyError:
            return None
        if workspace_id is None:  # the chat is gone
            return None
        if await manager.message_store.read_pending_approval(workspace_id=workspace_id, chat_id=chat_id):
            return None
        return workspace_id

    async def _start_runtime_event_turn(self, sid: str, chat_id: str, prompt: str, event: dict) -> None:
        """Start a turn the Runtime asked for, shown to clients as a queued item.

        ``prompt_started`` with the item is what lets a connected client attach
        to the new stream and show the event's status line before the reply.
        """
        from cairnly_sdk.client.ws_protocol import QueuedPrompt

        message = ws_protocol.PromptMessage(
            chat_id=chat_id,
            prompt=prompt,
            runtime_event=event,
            submission_id=f"sub_{uuid.uuid4().hex}",
        )
        stream_id = await self._activate_prompt(sid, message)
        item = QueuedPrompt(
            queue_id=event["event_id"],
            chat_id=chat_id,
            prompt=message.prompt,
            runtime_event=event,
            created_at=datetime.now(UTC).isoformat(),
            position=1,
        )
        if self.stream_store:
            state = await self.stream_store.load(chat_id)
            if state is not None:
                state.active_queue_item = item.model_dump(mode="json")
                await self.stream_store.save(state)
        await self.sio.emit(
            "prompt_started",
            {
                "chat_id": chat_id,
                "stream_id": stream_id,
                "queue_item": item.model_dump(mode="json"),
            },
            room=f"chat:{chat_id}",
        )

    async def start_runtime_turn(self, chat_id: str, prompt: str, event: dict) -> bool:
        """Start a model-only Runtime turn on an idle chat; False when it is not idle.

        Goal mode's Resume uses it: the user pressed play, so the goal starts
        working without a message being typed. A busy chat is left alone -- the
        turn running there carries the armed goal on when it ends.
        """
        manager = self.manager
        if self._closing or manager is None or manager.holding_new_turns:
            return False
        lock = self._prompt_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            if await self._idle_chat_workspace(manager, chat_id, sid="", user_started=True) is None:
                return False
            await self._start_runtime_event_turn("", chat_id, prompt, event)
            return True

    async def validate_auth(self, sid: str, environ: dict, auth: dict | None) -> bool:
        if isinstance(auth, dict):
            mismatch = check_client_compatibility(
                client_name=auth.get("clientName")
                if isinstance(auth.get("clientName"), str)
                else None,
                client_version=auth.get("clientVersion")
                if isinstance(auth.get("clientVersion"), str)
                else None,
                client_variant=auth.get("clientVariant")
                if isinstance(auth.get("clientVariant"), str)
                else None,
            )
            if mismatch is not None:
                envelope = mismatch.envelope()
                logger.warning("Socket.IO client version rejected", **envelope)
                # python-socketio serializes one argument into `message` via
                # str(). The second argument is the structured `data` consumed
                # by clients to distinguish sign-in/update from network loss.
                raise socketio.exceptions.ConnectionRefusedError(envelope["message"], envelope)
        if self.expected_auth_token is None:
            return True
        if auth is None:
            raise socketio.exceptions.ConnectionRefusedError(
                "Authentication required. Please sign in again.",
                {
                    "error": "unauthorized",
                    "code": "unauthorized",
                    "message": "Authentication required. Please sign in again.",
                    "status": 401,
                }
            )
        provided = auth.get("token") if isinstance(auth, dict) else None
        if isinstance(provided, str) and provided == self.expected_auth_token:
            return True
        raise socketio.exceptions.ConnectionRefusedError(
            "Authentication expired. Please sign in again.",
            {
                "error": "unauthorized",
                "code": "unauthorized",
                "message": "Authentication expired. Please sign in again.",
                "status": 401,
            }
        )

    async def _submit_prompt_locked(
        self, sid: str, msg: ws_protocol.PromptMessage, *, sent_after_stop: bool,
    ) -> ws_protocol.PromptAck:
        manager = self.manager
        if manager is None:
            return await super()._submit_prompt_locked(sid, msg, sent_after_stop=sent_after_stop)
        if (refused := await check_harness_prompt(manager, msg)) is not None:
            return refused
        try:
            owner_id, workspace_id = await manager.store.get_chat_ownership(msg.chat_id)
        except KeyError:
            return ws_protocol.PromptAck(accepted=False, submission_id=msg.submission_id,
                             error="Chat is unavailable", error_code="chat_unavailable")
        async with manager.workspace_lifecycle_lock(workspace_id):
            current_user_id, _ = await manager.auth.effective_identity()
            if current_user_id != owner_id:
                return ws_protocol.PromptAck(accepted=False, submission_id=msg.submission_id,
                                 error="Chat is unavailable", error_code="chat_unavailable")
            chat = await manager.chat_service.get_chat(msg.chat_id, owner_id)
            if chat.status != "active":
                return ws_protocol.PromptAck(accepted=False, submission_id=msg.submission_id,
                                 error="Chat is archived; restore it before sending messages",
                                 error_code="chat_archived")
            if await workspace_archived(manager, owner_id, workspace_id):
                return ws_protocol.PromptAck(accepted=False, submission_id=msg.submission_id,
                                 error="Workspace is archived; restore it before sending messages",
                                 error_code="workspace_archived")
            current_user_id, _ = await manager.auth.effective_identity()
            if current_user_id != owner_id:
                return ws_protocol.PromptAck(accepted=False, submission_id=msg.submission_id,
                                 error="Chat is unavailable", error_code="chat_unavailable")
            manager.active_prompt_chat_ids = lambda: set(self._active_chats)
            return await manager_socket_controls.answer_first(self, msg, await super()._submit_prompt_locked(sid, msg, sent_after_stop=sent_after_stop))

    async def submit_managed_prompt(self, chat_id: str, prompt: str, submission_id: str) -> dict[str, Any]:
        """Use the same admission, FIFO and stream persistence as user prompts."""
        ack = await self._submit_prompt(
            "manager-thread", ws_protocol.PromptMessage(
                chat_id=chat_id, prompt=prompt, enqueue=True, submission_id=submission_id,
            ),
        )
        return ack.model_dump(mode="json")

    async def handle_prompt(
        self,
        sid: str,
        msg: ws_protocol.PromptMessage,
        stream_id: str | None = None,
    ) -> None:
        if self.manager is None:
            await self.emit_stream_event(msg.chat_id, "error", {"error": "Runtime not initialized"})
            return

        if msg.queue_id and msg.queue_id.startswith("external:"):
            await self.external_prompts.execute(msg, stream_id)
            return

        try:
            if msg.image_urls:
                await self.emit_error(
                    msg.chat_id,
                    "URL image attachments are no longer supported. Attach the image through Scratchpad.",
                    code="legacy_image_attachments_unsupported",
                )
                return

            queue_handed_off = False
            async for event in self.manager.run_prompt(
                msg.chat_id,
                prompt=msg.prompt,
                submission_id=msg.submission_id,
                submission_payload_hash=msg.submission_payload_hash(),
                runtime_event=msg.runtime_event.model_dump(mode="json") if msg.runtime_event else None,
                mode=msg.mode,
                parent_message_id=msg.parent_message_id,
                harness_mode=msg.harness_mode,
                llm_id=msg.llm_id,
                extra_tool_server_ids=msg.extra_tool_server_ids or None,
                queue_id=msg.queue_id,
                scratch_draft_id=msg.scratch_draft_id,
                scratch_refs=[
                    RuntimeScratchRefInput(
                        scratch_type=ref.scratch_type,
                        ref_id=ref.ref_id,
                    )
                    for ref in msg.scratch_refs
                ],
            ):
                if msg.queue_id and not queue_handed_off:
                    user_message_id = event.get("user_message_id")
                    await self.mark_queued_prompt_started(
                        msg,
                        stream_id,
                        user_message_id=user_message_id if isinstance(user_message_id, str) else None,
                        user_content_parts=event.get("user_content_parts"),
                    )
                    queue_handed_off = True
                event_type = event.get("type", "unknown")
                await self.emit_to_chat(msg.chat_id, event_type, event)
        except KeyError:
            await self.emit_error(msg.chat_id, f"Unknown chat: {msg.chat_id}")
        except ScratchpadError as exc:
            await self.emit_error(msg.chat_id, exc.message, code=exc.code)
        except http_errors.HTTPStatusError as exc:
            logger.error(
                "Gateway request failed",
                status=exc.response.status_code,
                body=exc.response.text,
            )
            await self.emit_stream_event(msg.chat_id, "error", {"error": _format_user_error(exc)})
        except Exception as exc:
            logger.error("Prompt error", error=str(exc), exc_info=True)
            await self.emit_stream_event(msg.chat_id, "error", {"error": _format_user_error(exc)})

    async def resume_model_request(self, record: RecoveryCheckpoint) -> None:
        """Admit a durable turn through the same stream slot as user prompts."""
        if self.manager is None:
            raise RecoveryDeferred('Runtime is not initialized')
        chat_id = record.chat_id
        lock = self._prompt_locks.setdefault(chat_id, asyncio.Lock())
        task = asyncio.current_task()
        async with lock:
            if self._closing or chat_id in self._active_chats:
                raise RecoveryDeferred('Chat already has an active turn')
            # The base class only cancels and awaits these; their results are unused.
            self._active_chats[chat_id] = cast("asyncio.Task[None]", task)
            try:
                if self.stream_store:
                    await self.stream_store.create(StreamSessionState(
                        chat_id=chat_id, prompt_committed=True,
                        user_message_id=record.user_message_id,
                        mode=record.payload.get('mode', 'append'),
                    ))
            except BaseException:
                self._active_chats.pop(chat_id, None)
                raise
        succeeded = False
        try:
            async for event in self.manager.resume_model_request(record):
                await self.emit_stream_event(chat_id, event.get('type', 'unknown'), event)
            succeeded = True
        except RecoveryDeferred:
            raise
        except Exception as error:
            await self.emit_error(chat_id, _format_user_error(error))
            raise
        finally:
            await self.mark_stream_terminal(chat_id)
            if succeeded and not self._closing:
                await self._start_next_queued_prompt('', chat_id)
            elif not self._closing:
                await self._start_owed_goal_turn('', chat_id)

    async def publish_model_recovery_waiting(self, record: RecoveryCheckpoint) -> None:
        """Restore the durable turn's waiting snapshot before it can be sent again.

        It waits for its endpoint to come back, or for a rate limit to lift.
        """
        from local_runtime.chat.rate_limit_wait import RATE_LIMIT_STATUS, rate_limit_status_event
        from pydantic_ai.messages import ModelMessagesTypeAdapter
        from cairnly_sdk.client.event_translator import StreamEventTranslator

        if self.manager is None or self.stream_store is None:
            return
        chat_id = record.chat_id
        lock = self._prompt_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            if self._closing or chat_id in self._active_chats:
                return
            current = await self.manager.recovery_store.get(chat_id)
            if (
                current is None or current.request_id != record.request_id
                or not current.recoverable or current.claimed_by is not None
                or not await self.manager.validate_model_recovery(current)
            ):
                return
            if current.state == 'retry_wait' and current.error_kind == 'rate_limited':
                status = rate_limit_status_event(
                    current.next_attempt_at, current.payload.get('rate_limits') or [],
                    now=time.time(), user_message_id=record.user_message_id,
                )
            else:
                status = {
                    'status': 'waiting_for_connection', 'message': 'Waiting for network…',
                    'user_message_id': record.user_message_id,
                }
            existing = await self.stream_store.load(chat_id)
            if (
                existing is not None and existing.user_message_id == record.user_message_id
                and existing.status not in ('done', 'error')
                and existing.recovery_status is not None
                and existing.recovery_status.get('status') == status['status']
                and (status['status'] != RATE_LIMIT_STATUS
                     or existing.recovery_status.get('resume_at') == status['resume_at'])
            ):
                return
            # ``record`` may be a scheduling view without its history; ``current``
            # is the same request read in full.
            messages = ModelMessagesTypeAdapter.validate_python(current.payload['messages'])
            translator = StreamEventTranslator(current.payload.get('harness_mode', ''))
            reset = await translator.restore_completed_messages(
                messages[current.payload.get('pre_turn_count', 0):]
            )
            await self.stream_store.create(StreamSessionState(
                chat_id=chat_id, prompt_committed=True,
                user_message_id=record.user_message_id,
                mode=record.payload.get('mode', 'append'),
            ))
            await self.emit_stream_event(chat_id, 'model_request_reset', reset)
            await self.emit_stream_event(chat_id, 'status', status)

    async def run_external_prompt(
        self,
        owner_id: str,
        msg: ws_protocol.PromptMessage,
        on_event: Callable[[dict[str, Any]], Awaitable[None]],
        *,
        before_turn: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        """Run an integration prompt as a resumable Socket.IO stream."""
        manager = self.manager
        if manager is None:
            raise RuntimeError("Runtime not initialized")

        async def _run(_stream_id: str | None) -> None:
            if msg.image_urls:
                raise ValueError(
                    "URL image attachments are no longer supported. "
                    "Attach the image through Scratchpad."
                )

            prompt_announced = False
            async for event in manager.run_prompt(
                msg.chat_id,
                prompt=msg.prompt,
                submission_id=msg.submission_id,
                submission_payload_hash=msg.submission_payload_hash(),
                mode=msg.mode,
                parent_message_id=msg.parent_message_id,
                harness_mode=msg.harness_mode,
                llm_id=msg.llm_id,
                extra_tool_server_ids=msg.extra_tool_server_ids or None,
                queue_id=msg.queue_id,
                scratch_draft_id=msg.scratch_draft_id,
                scratch_refs=[
                    RuntimeScratchRefInput(
                        scratch_type=ref.scratch_type,
                        ref_id=ref.ref_id,
                    )
                    for ref in msg.scratch_refs
                ],
                before_turn=before_turn,
            ):
                if not prompt_announced:
                    user_message_id = event.get("user_message_id")
                    announce = (
                        self.mark_queued_prompt_started
                        if msg.enqueue else self.mark_external_prompt_started
                    )
                    await announce(
                        msg,
                        _stream_id,
                        user_message_id=(
                            user_message_id if isinstance(user_message_id, str) else None
                        ),
                    )
                    prompt_announced = True
                event_type = str(event.get("type") or "unknown")
                await self.emit_to_chat(msg.chat_id, event_type, event)
                await on_event(event)

        if msg.enqueue:
            await self.external_prompts.run(owner_id, msg, _run, on_event)
        else:
            await self.run_managed_prompt(owner_id, msg, _run)

    async def _emit_prompt_queue_updated(self, chat_id: str) -> None:
        await super()._emit_prompt_queue_updated(chat_id)
        await self.external_prompts.updated(chat_id)

    async def control_external_prompt(self, chat_id: str, submission_id: str, action: str) -> dict:
        return await self.external_prompts.control(chat_id, submission_id, action)

    def _desktop_mcp_host(self) -> DesktopMcpHost | None:
        """The global MCP service's desktop host, when this runtime has one."""
        global_mcp = getattr(self.manager, "global_mcp", None) if self.manager else None
        return getattr(global_mcp, "desktop", None) if global_mcp is not None else None

    async def handle_cancel(self, sid: str, data: dict) -> None:
        chat_id = data.get("chat_id") or self._sid_streams.get(sid, "")
        if not chat_id:
            return
        # Stop stops the chat, not just this reply: queued prompts wait for
        # Resume. Background tasks and their wakeups are left alone. Hold
        # before stopping and publish after, so the stop never waits on it.
        held = self.hold_prompt_queue(chat_id)
        try:
            await self._stop_chat(sid, chat_id, data)
        finally:
            if held:
                await self.publish_prompt_queue(chat_id)

    async def _stop_chat(self, sid: str, chat_id: str, data: dict) -> None:
        workspace_id = data.get("workspace_id")
        stopped = await self.stop_external_prompt(
            workspace_id=workspace_id if isinstance(workspace_id, str) else "",
            chat_id=chat_id,
        )
        if stopped:
            logger.info("Stop signal sent", chat_id=chat_id, sid=sid)
            return
        await super().handle_cancel(sid, data)

    async def stop_external_prompt(self, workspace_id: str, chat_id: str) -> bool:
        """Stop an integration turn through the same persistence-aware path as Desktop."""
        # Fire the desktop-MCP cancel concurrently: it is an independent HTTP
        # POST with its own timeout, so awaiting it here would delay the agent
        # stop signal by up to that timeout even when no desktop tool is running.
        desktop_mcp = self._desktop_mcp_host()
        if desktop_mcp is not None:
            asyncio.ensure_future(
                desktop_mcp.cancel_operations(
                    workspace_id=workspace_id or None,
                    chat_id=chat_id,
                )
            )
        if self.manager is not None and await self.manager.request_stop(chat_id):
            return True
        return False

    async def answer_managed_elicitation(
        self, chat_id: str, request_id: str, content: dict[str, Any] | None = None, *,
        answers: dict[str, list[str]] | None = None, action: str = "accept",
        response_scope: Callable[[], Any],
        persist_intent: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
        delivery_complete: Callable[..., Awaitable[None]], expected_stream_id: str | None = None,
        expected_nonce: str | None = None,
    ) -> dict[str, Any]:
        return await manager_socket_controls.answer_managed_elicitation(
            self, chat_id, request_id, content, answers=answers, action=action, response_scope=response_scope,
            persist_intent=persist_intent, delivery_complete=delivery_complete,
            expected_stream_id=expected_stream_id, expected_nonce=expected_nonce,
        )

    async def handle_elicitation_response(
        self,
        sid: str,
        msg: ws_protocol.ElicitationResponseMessage,
    ) -> None:
        response = msg.to_response()
        handler = find_elicitation_handler(msg.elicitation_id)
        if handler is not None and handler.resolve(msg.elicitation_id, response):
            logger.debug(
                "Elicitation resolved",
                elicitation_id=msg.elicitation_id,
                action=msg.action,
            )
            return
        if msg.elicitation_id in self._resuming_elicitations:
            logger.debug(
                "Duplicate elicitation response ignored during restart resume",
                elicitation_id=msg.elicitation_id,
            )
            return
        self._resuming_elicitations.add(msg.elicitation_id)
        # The suspended MCP coroutine is process-local. If it disappeared on a
        # Runtime restart, recover the durable stream checkpoint, replay the
        # already-committed user turn, and auto-answer the same elicitation.
        state = None
        try:
            finder = getattr(self.stream_store, "find_pending_interaction", None)

            async def find_resumable() -> StreamSessionState | None:
                found = await finder(msg.elicitation_id) if callable(finder) else None
                pending = found.pending_deferred if found is not None else None
                if (
                    found is not None
                    and pending is not None
                    and pending.kind == PendingInteractionKind.elicitation
                    and found.user_message_id
                ):
                    return found
                return None

            state = await find_resumable() if self.manager is not None else None
            if state is not None:
                claimed_chat_id = state.chat_id
                if not await self._claim_chat_for_resume(claimed_chat_id):
                    return
                resumed = False
                completed = False
                try:
                    # Waiting for a running turn may have superseded the
                    # checkpoint; resume only the interaction still pending.
                    state = await find_resumable()
                    if state is not None:
                        pending = state.pending_deferred
                        user_message_id = state.user_message_id
                        # find_resumable only returns checkpoints with both.
                        assert pending is not None and user_message_id
                        request = ElicitationRequest.model_validate(pending.payload)
                        manager = self.manager
                        assert manager is not None  # set before the socket server serves
                        async for event in manager.resume_pending_elicitation(
                            state.chat_id,
                            request,
                            response,
                            user_message_id=user_message_id,
                            mode=state.mode,
                        ):
                            resumed = True
                            await self.emit_to_chat(state.chat_id, event.get("type", "unknown"), event)
                    completed = True
                finally:
                    if completed and resumed:
                        await self.mark_stream_terminal(claimed_chat_id)
                    elif self._active_chats.get(claimed_chat_id) is asyncio.current_task():
                        self._active_chats.pop(claimed_chat_id, None)
                    if completed and resumed and not self._closing:
                        await self._start_next_queued_prompt("", claimed_chat_id)
                    elif not self._closing:
                        await self._start_owed_goal_turn("", claimed_chat_id)
                if resumed:
                    logger.info(
                        "Resumed suspended elicitation after restart",
                        elicitation_id=msg.elicitation_id,
                        chat_id=claimed_chat_id,
                    )
                    return
        except Exception as exc:
            logger.error(
                "Elicitation resume failed",
                elicitation_id=msg.elicitation_id,
                error=str(exc),
                exc_info=True,
            )
            if state is not None:
                await self.emit_error(
                    state.chat_id,
                    _format_user_error(exc),
                    code="elicitation_resume_failed",
                )
            return
        finally:
            self._resuming_elicitations.discard(msg.elicitation_id)
        logger.warning(
            "Elicitation response for unknown ID",
            elicitation_id=msg.elicitation_id,
        )

    async def _claim_chat_for_resume(self, chat_id: str) -> bool:
        """Claim the chat's turn slot for a restart resume, after any running turn.

        Racing a running turn would interleave two turns, and dropping the
        reply would lose an answer the client has already cleared. A turn that
        supersedes the interrupted one clears its checkpoint, so callers must
        re-validate the checkpoint after claiming. Returns ``False`` only when
        the Runtime is closing.
        """
        lock = self._prompt_locks.setdefault(chat_id, asyncio.Lock())
        waiting = False
        while True:
            async with lock:
                if self._closing:
                    return False
                if chat_id not in self._active_chats:
                    current = asyncio.current_task()
                    assert current is not None  # inside this coroutine's task
                    self._active_chats[chat_id] = cast("asyncio.Task[None]", current)
                    return True
                active = self._active_chats[chat_id]
            if not waiting:
                waiting = True
                logger.info("Restart resume is waiting for the chat's active turn", chat_id=chat_id)
            if isinstance(active, asyncio.Future) and not active.done():
                await asyncio.wait({active})
            else:
                # Admission reserves the slot before its task exists.
                await asyncio.sleep(0.05)

    async def claim_background_turn(self, chat_id: str) -> bool:
        """Reserve a chat's single turn slot for a turn the runtime drives.

        ``handle_prompt`` admits a prompt only when the chat has no active
        turn (``is_active = msg.chat_id in self._active_chats``). A turn the
        runtime starts by itself -- a scheduled run -- never passes through
        it, so without this the chat looks idle: a user who opens the run's
        chat and types starts a second, concurrent ``run_prompt``, whose
        activation re-creates the stream session and overwrites the run's
        ``stream_id``/``seq`` mid-flight.

        Returns False if the chat is already busy, leaving the existing turn
        alone.
        """
        lock = self._prompt_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            if self._closing or chat_id in self._active_chats:
                return False
            # The base class only cancels and awaits these; their results are unused.
            self._active_chats[chat_id] = cast("asyncio.Task[None]", asyncio.current_task())
            return True

    def chat_busy(self, chat_id: str) -> bool:
        """Whether a turn holds the chat's single turn slot."""
        return chat_id in self._active_chats

    def release_background_turn(self, chat_id: str) -> None:
        """Give the slot back, if this task is still the one holding it."""
        if self._active_chats.get(chat_id) is asyncio.current_task():
            self._active_chats.pop(chat_id, None)

    async def handle_approval_response(
        self,
        sid: str,
        msg: ws_protocol.ApprovalResponseMessage,
    ) -> None:
        if resolve_approval(msg.request_id, msg):
            logger.debug(
                "Approval response resolved",
                request_id=msg.request_id,
                decisions=len(msg.decisions),
            )
            return
        # No live future — the runtime likely restarted while awaiting this
        # approval. Try to resume the suspended turn from its durable checkpoint.
        # The request's durable sidecar names its chat; the socket's current
        # stream may belong to a different chat that the user is also using.
        chat_id = (
            await asyncio.to_thread(self.manager.locate_pending_approval, msg.request_id)
            if self.manager is not None
            else None
        )
        chat_id = chat_id or self._sid_streams.get(sid)
        if self.manager is not None and chat_id:
            resumed = False
            failed = False
            completed = False
            if not await self._claim_chat_for_resume(chat_id):
                return
            try:
                # Resume re-validates the durable checkpoint, so a turn that
                # superseded it while this reply waited resumes nothing.
                async for event in self.manager.resume_pending_approval(chat_id, msg):
                    resumed = True
                    await self.emit_to_chat(chat_id, event.get("type", "unknown"), event)
                completed = True
            except Exception as exc:
                failed = True
                logger.error(
                    "Approval resume failed",
                    request_id=msg.request_id,
                    error=str(exc),
                    exc_info=True,
                )
                return
            finally:
                if resumed:
                    await self.mark_stream_terminal(chat_id)
                elif self._active_chats.get(chat_id) is asyncio.current_task():
                    # Nothing resumed: a stale reply, or one refused before the
                    # turn started (held turns). Keep the durable interaction
                    # so a reconnect shows it again.
                    self._active_chats.pop(chat_id, None)
                if completed and not failed and not self._closing:
                    await self._start_next_queued_prompt("", chat_id)
                elif not self._closing:
                    await self._start_owed_goal_turn("", chat_id)
            if resumed:
                logger.info(
                    "Resumed suspended approval after restart",
                    request_id=msg.request_id,
                    chat_id=chat_id,
                )
                return
        logger.warning(
            "Approval response for unknown request",
            request_id=msg.request_id,
        )

    async def emit_workspace_config_changed(
        self,
        workspace_id: str,
        tools: list[dict[str, Any]] | None = None,
    ) -> None:
        await self.sio.emit(
            "workspace_config_changed",
            {
                "workspace_id": workspace_id,
                "tools": tools or [],
            },
        )


class SioSocketEmitter:
    """SocketEmitter port adapter over the runtime Socket.IO server."""

    def __init__(self, server: RuntimeSocketIOServer) -> None:
        self._server = server

    async def broadcast(self, event_type: str, payload: dict[str, Any]) -> None:
        await self._server.sio.emit(event_type, payload)

    async def emit_to_chat(self, chat_id: str, event_type: str, payload: dict[str, Any]) -> None:
        await self._server.emit_to_chat(chat_id, event_type, payload)




class SchedulerChatStream:
    """Streams a scheduled run's turn to its chat room.

    The interactive path gets this from ``handle_prompt``, which forwards
    every event ``run_prompt`` yields. A scheduled run drives the same
    generator inside the runtime, so without this adapter its events reach
    nobody and the chat stays empty until the turn ends.
    """

    def __init__(self, server: RuntimeSocketIOServer) -> None:
        self._server = server

    async def begin(
        self, chat_id: str, *, submission_id: str, submission_payload_hash: str
    ) -> None:
        # The slot first, and whether or not a stream session follows: it is
        # what makes the chat busy, so that someone who opens this chat and
        # types queues behind the run instead of racing it.
        if not await self._server.claim_background_turn(chat_id):
            logger.warning(
                "A scheduled run found its own chat already busy", chat_id=chat_id
            )
            return
        store = self._server.stream_store
        if store is None:
            return
        # Mirrors the SDK's _activate_prompt: the session is what stamps
        # stream_id/seq onto events and lets join_chat hand a pane that opens
        # mid-run the snapshot of what it missed.
        try:
            await store.create(
                StreamSessionState(
                    stream_id=uuid.uuid4().hex,
                    chat_id=chat_id,
                    submission_id=submission_id,
                    submission_payload_hash=submission_payload_hash,
                )
            )
        except BaseException:
            self._server.release_background_turn(chat_id)
            raise

    async def emit(self, chat_id: str, event_type: str, payload: dict[str, Any]) -> None:
        await self._server.emit_to_chat(chat_id, event_type, payload)

    def is_busy(self, chat_id: str) -> bool:
        return self._server.chat_busy(chat_id)

    async def end(self, chat_id: str) -> None:
        try:
            await self._server.mark_stream_terminal(chat_id)
        finally:
            # Even if marking the stream terminal fails: a slot never given
            # back locks that chat against prompts for the life of the
            # runtime.
            self._server.release_background_turn(chat_id)
            # A Resume the scheduled turn kept busy gets its turn now that
            # the slot is back.
            self._server.hand_off_owed_goal_turn(chat_id)
