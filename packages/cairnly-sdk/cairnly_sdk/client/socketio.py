"""Socket.IO server adapter for Cairnly outer agents.

Provides a standardized ``CairnlySocketIOServer`` base class that both
the local runtime and BFF subclass.  Handles:

- Auth on connection (subclass overrides ``validate_auth``)
- Room-based chat multiplexing (``join_chat`` / ``leave_chat``)
- Stream session bookkeeping (create, snapshot, resume, terminal)
- Typed event emission with automatic ``stream_id`` / ``seq`` tracking
- Prompt, elicitation, cancel, and resume_stream event routing
- Heartbeat and reconnection (built into Socket.IO protocol)

Usage::

    class MyServer(CairnlySocketIOServer):
        async def validate_auth(self, sid, environ, auth):
            return True  # or validate token

        async def handle_prompt(self, sid, msg, stream_id):
            async for event in agent.stream(...):
                await self.emit_stream_event(msg.chat_id, event["type"], event)
            await self.emit_stream_terminal(msg.chat_id)

    store = InMemoryStreamSessionStore()
    server = MyServer(stream_store=store)
    asgi_app = server.as_asgi(fastapi_app)
"""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any, Protocol

import socketio
import structlog

from cairnly_sdk.client.session import (
    StreamSessionState,
    StreamSessionStore,
    StreamStatus,
    apply_event,
    state_to_snapshot,
)
from cairnly_sdk.client.stream_batching import (
    STREAM_DELTA_FLUSH_INTERVAL_SECONDS,
    PendingDelta,
    coalescible,
)
from cairnly_sdk.client.stream_replay import (
    DEFAULT_REPLAY_MAX_BYTES,
    DEFAULT_REPLAY_MAX_EVENTS,
    StreamReplayRegistry,
)
from cairnly_sdk.client.ws_protocol import (
    ApprovalResponseMessage,
    ElicitationResponseMessage,
    JoinChatAck,
    PromptAck,
    PromptMessage,
    QueuedPrompt,
    ResumeStreamAck,
    ResumeStreamMessage,
    StreamSnapshotMessage,
)

logger = structlog.get_logger(__name__)

_DURABLE_STREAM_BOUNDARIES = {
    "prompt_committed",
    "approval_request",
    "external_call_request",
    "elicitation_request",
    "done",
    "error",
}


class PromptQueueStore(Protocol):
    """Durable per-chat prompt queue used by queue-capable runtimes."""

    async def enqueue(self, message: PromptMessage) -> QueuedPrompt: ...
    async def list(self, chat_id: str) -> list[QueuedPrompt]: ...
    async def remove(self, chat_id: str, queue_id: str) -> bool: ...
    async def claim_next(self, chat_id: str, stream_id: str | None) -> QueuedPrompt | None: ...
    async def get_claimed(self, chat_id: str) -> QueuedPrompt | None: ...
    async def list_claimed(self) -> list[QueuedPrompt]: ...
    async def release_claim(self, chat_id: str, queue_id: str) -> bool: ...
    async def complete_claim(self, chat_id: str, queue_id: str) -> bool: ...


class CairnlySocketIOServer:
    """Base Socket.IO server for Cairnly outer agents.

    Subclass and override:
    - ``validate_auth()`` — connection authentication
    - ``handle_prompt()`` — process a chat prompt
    - ``handle_elicitation_response()`` — process elicitation reply
    - ``handle_cancel()`` — cancel in-flight prompt
    - ``on_disconnect()`` — cleanup on disconnect
    """

    def __init__(
        self,
        cors_allowed_origins: str | list[str] = "*",
        stream_store: StreamSessionStore | None = None,
        prompt_queue_store: PromptQueueStore | None = None,
        prompt_queue_limit: int = 20,
        replay_max_events: int = DEFAULT_REPLAY_MAX_EVENTS,
        replay_max_bytes: int = DEFAULT_REPLAY_MAX_BYTES,
        delta_flush_interval: float = STREAM_DELTA_FLUSH_INTERVAL_SECONDS,
        **kwargs: Any,
    ) -> None:
        self.sio = socketio.AsyncServer(
            async_mode="asgi",
            cors_allowed_origins=cors_allowed_origins,
            logger=False,
            engineio_logger=False,
            **kwargs,
        )
        self.stream_store = stream_store
        self.prompt_queue_store = prompt_queue_store
        self.prompt_queue_limit = prompt_queue_limit
        # Recent emitted events per stream so a reconnecting client at a known
        # seq gets only what it missed instead of a full snapshot.
        self._replay = StreamReplayRegistry(
            max_events=replay_max_events, max_bytes=replay_max_bytes,
        )
        # Streamed-output deltas are batched per chat (0 disables): the first
        # delta after a quiet window goes out at once, later ones wait for the
        # window and leave as one event, and any other event flushes first.
        self.delta_flush_interval = delta_flush_interval
        self._pending_deltas: dict[str, PendingDelta] = {}
        self._delta_flush_tasks: dict[str, asyncio.Task[None]] = {}
        self._last_delta_emit: dict[str, float] = {}
        # Track which sid owns which active stream (sid → chat_id)
        self._sid_streams: dict[str, str] = {}
        # Track active chats → background task (for concurrent guard + cancel)
        self._active_chats: dict[str, asyncio.Task[None]] = {}
        # Serialize stream-store mutation per chat. The main model stream and
        # heartbeat task can emit concurrently; without a small lock, snapshots
        # can miss or reorder a single chunk around reconnect boundaries.
        self._stream_locks: dict[str, asyncio.Lock] = {}
        # Admission and idempotency checks must be one atomic decision.  This
        # lock is deliberately separate from ``_stream_locks`` because the
        # accepted background task emits events through that lock.
        self._prompt_locks: dict[str, asyncio.Lock] = {}
        # Chats whose queued prompts the user paused with Stop. Nothing starts
        # them again (end of a turn, a prompt queued just after the Stop)
        # until the user resumes the queue. A direct prompt still runs. In
        # memory; a restarted Runtime holds every waiting queue.
        self._held_queues: set[str] = set()
        self._background_tasks: set[asyncio.Task] = set()
        self._prompt_cleanup_tasks: set[asyncio.Task] = set()
        self._closing = False
        self._register_handlers()

    def as_asgi(self, app: Any) -> socketio.ASGIApp:
        """Wrap a FastAPI/Starlette app with Socket.IO ASGI middleware."""
        return socketio.ASGIApp(self.sio, app)

    # ------------------------------------------------------------------
    # Internal event registration
    # ------------------------------------------------------------------

    def _register_handlers(self) -> None:
        @self.sio.event
        async def connect(sid: str, environ: dict, auth: dict | None = None) -> bool | None:
            try:
                result = await self.validate_auth(sid, environ, auth)
                if result is False:
                    raise socketio.exceptions.ConnectionRefusedError("Auth failed")
                logger.debug("Socket.IO client connected", sid=sid)
                return True
            except socketio.exceptions.ConnectionRefusedError:
                raise
            except Exception as exc:
                logger.warning("Socket.IO auth failed", sid=sid, error=str(exc))
                raise socketio.exceptions.ConnectionRefusedError(str(exc)) from exc

        @self.sio.event
        async def disconnect(sid: str) -> None:
            logger.debug("Socket.IO client disconnected", sid=sid)
            # Release sid ownership but do NOT cancel the active stream.
            # The agent task continues running server-side so a reconnecting
            # client can resume via resume_stream.  The _active_chats guard
            # stays in place — it is cleared when the background task
            # finishes (_run_prompt_with_error_handling's finally block)
            # or when mark_stream_terminal is called.
            chat_id = self._sid_streams.pop(sid, None)
            if chat_id:
                logger.debug(
                    "Client disconnected with active stream (kept alive for resume)",
                    sid=sid,
                    chat_id=chat_id,
                )
            await self.on_disconnect(sid)

        @self.sio.on("join_chat")
        async def join_chat(sid: str, data: dict) -> dict:
            chat_id = data.get("chat_id", "")
            if not chat_id:
                return {"error": "chat_id required"}
            room = f"chat:{chat_id}"
            await self.sio.enter_room(sid, room)
            logger.debug("Client joined chat room", sid=sid, chat_id=chat_id)

            # Check for an active stream on this chat.
            active_stream_id: str | None = None
            active_queue_item: QueuedPrompt | None = None
            latest_snapshot: StreamSnapshotMessage | None = None
            if self.stream_store:
                # Flush pending debounced save so the snapshot is fresh.
                if hasattr(self.stream_store, "flush"):
                    await self.stream_store.flush(chat_id)
                lock = self._stream_locks.setdefault(chat_id, asyncio.Lock())
                async with lock:
                    session = await self.stream_store.load(chat_id)
                    # A client rejoining at a seq the replay buffer still
                    # covers will ask resume_stream for the missed events, so
                    # both full snapshots (emitted and in the ack) are skipped.
                    can_replay = data.get("accept_replay") is True and (
                        self._replay_events(
                            session, data.get("stream_id"), data.get("last_seq"),
                        )
                        is not None
                    )
                if session is not None and not can_replay:
                    latest_snapshot = StreamSnapshotMessage.model_validate(
                        state_to_snapshot(session)
                    )
                if session and session.status not in (StreamStatus.done, StreamStatus.error):
                    active_stream_id = session.stream_id
                    if session.active_queue_item:
                        active_queue_item = QueuedPrompt.model_validate(session.active_queue_item)
                    # Auto-emit a fresh snapshot to the joining client so it
                    # can immediately reconcile in-flight state without an
                    # extra resume_stream round-trip. Sent only to this sid
                    # (not the whole room) since other clients in the room
                    # already have the live event stream.
                    if can_replay:
                        logger.debug(
                            "Skipped join snapshot; client will replay",
                            sid=sid,
                            chat_id=chat_id,
                            stream_id=session.stream_id,
                            last_seq=data.get("last_seq"),
                            seq=session.seq,
                        )
                    else:
                        await self.sio.emit(
                            "stream_snapshot",
                            state_to_snapshot(session),
                            to=sid,
                        )
                        logger.debug(
                            "Auto-emitted stream_snapshot on join",
                            sid=sid,
                            chat_id=chat_id,
                            stream_id=session.stream_id,
                            seq=session.seq,
                        )

            queued_prompts = (
                await self.prompt_queue_store.list(chat_id)
                if self.prompt_queue_store is not None
                else []
            )
            return JoinChatAck(
                status="joined",
                active_stream_id=active_stream_id,
                queued_prompts=queued_prompts,
                queue_held=chat_id in self._held_queues,
                active_queue_item=active_queue_item,
                snapshot=latest_snapshot,
            ).model_dump()

        @self.sio.on("leave_chat")
        async def leave_chat(sid: str, data: dict) -> None:
            chat_id = data.get("chat_id", "")
            if chat_id:
                await self.sio.leave_room(sid, f"chat:{chat_id}")
                logger.debug("Client left chat room", sid=sid, chat_id=chat_id)

        @self.sio.on("prompt")
        async def on_prompt(sid: str, data: dict) -> dict:
            try:
                msg = PromptMessage.model_validate(data)
                if msg.runtime_event is not None:
                    raise ValueError("Runtime event metadata is server-owned.")
                return (await self._submit_prompt(sid, msg)).model_dump()
            except Exception as exc:
                logger.error("Prompt validation error", sid=sid, error=str(exc))
                return PromptAck(accepted=False, error=str(exc)).model_dump()

        @self.sio.on("remove_queued_prompt")
        async def remove_queued_prompt(sid: str, data: dict) -> dict:
            chat_id = data.get("chat_id", "") if isinstance(data, dict) else ""
            queue_id = data.get("queue_id", "") if isinstance(data, dict) else ""
            if not chat_id or not queue_id or self.prompt_queue_store is None:
                return {"removed": False}
            lock = self._prompt_locks.setdefault(chat_id, asyncio.Lock())
            async with lock:
                removed = await self.prompt_queue_store.remove(chat_id, queue_id)
                await self._emit_prompt_queue_updated(chat_id)
            return {"removed": removed}

        @self.sio.on("resume_prompt_queue")
        async def on_resume_prompt_queue(sid: str, data: dict) -> dict:
            chat_id = data.get("chat_id", "") if isinstance(data, dict) else ""
            if not chat_id:
                return {"started": False}
            return {"started": await self.resume_prompt_queue(sid, chat_id)}

        @self.sio.on("resume_stream")
        async def on_resume_stream(sid: str, data: dict) -> dict:
            try:
                msg = ResumeStreamMessage.model_validate(data)
                return await self._handle_resume_stream(sid, msg)
            except Exception as exc:
                logger.error("Resume stream error", sid=sid, error=str(exc))
                return ResumeStreamAck(status="no_active_stream").model_dump()

        @self.sio.on("elicitation_response")
        async def on_elicitation(sid: str, data: dict) -> None:
            try:
                msg = ElicitationResponseMessage.model_validate(data)
                await self.handle_elicitation_response(sid, msg)
            except Exception as exc:
                logger.error("Elicitation handler error", sid=sid, error=str(exc))

        @self.sio.on("approval_response")
        async def on_approval(sid: str, data: dict) -> None:
            try:
                msg = ApprovalResponseMessage.model_validate(data)
                await self.handle_approval_response(sid, msg)
            except Exception as exc:
                logger.error("Approval handler error", sid=sid, error=str(exc))

        @self.sio.on("cancel")
        async def on_cancel(sid: str, data: dict) -> None:
            await self.handle_cancel(sid, data)

    HEARTBEAT_INTERVAL_SECONDS = 5

    def _spawn_task(self, callback, *args):
        task = self.sio.start_background_task(callback, *args)
        if isinstance(task, asyncio.Task):
            self._background_tasks.add(task)
            task.add_done_callback(self._background_tasks.discard)
        return task

    async def close(self) -> None:
        """Join prompt/queue writers before their storage owner is released."""
        self._closing = True
        for lock in list(self._prompt_locks.values()):
            async with lock:
                pass
        for task in self._delta_flush_tasks.values():
            task.cancel()
        tasks = list(self._background_tasks)
        for task in tasks:
            if not task.cancelling():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        # A task cancelled before its first step cannot run its finally block.
        # Its done callback schedules cleanup; join that storage work as well.
        if self._prompt_cleanup_tasks:
            await asyncio.gather(*self._prompt_cleanup_tasks)

    async def _submit_prompt(self, sid: str, msg: PromptMessage) -> PromptAck:
        """Start an idle chat immediately or durably enqueue an append prompt."""
        # A connection delivers in send order: a prompt that arrives after a
        # Stop was sent after it, so it is a new message, not part of what the
        # user stopped. Read before any await.
        sent_after_stop = msg.chat_id in self._held_queues
        lock = self._prompt_locks.setdefault(msg.chat_id, asyncio.Lock())
        async with lock:
            return await self._submit_prompt_locked(sid, msg, sent_after_stop=sent_after_stop)

    async def _submit_prompt_locked(
        self, sid: str, msg: PromptMessage, *, sent_after_stop: bool,
    ) -> PromptAck:
        """Apply subclass admission inside the arrival-ordered prompt lock.

        The caller captures Stop ordering before any await. Async policy
        checks must extend this method so they cannot reorder arrivals or
        mistake a prompt already in flight for one sent after Stop.
        """
        if self._closing:
            return PromptAck(accepted=False, error="Runtime is shutting down; retry after reconnecting.")
        payload_hash = msg.submission_payload_hash()
        existing: StreamSessionState | None = None
        if self.stream_store:
            if hasattr(self.stream_store, "flush"):
                await self.stream_store.flush(msg.chat_id)
            existing = await self.stream_store.load(msg.chat_id)

        if existing is not None and existing.submission_id == msg.submission_id:
            if existing.submission_payload_hash != payload_hash:
                return PromptAck(
                    accepted=False,
                    submission_id=msg.submission_id,
                    error="Submission ID was already used for a different prompt",
                    error_code="submission_id_conflict",
                )
            if (
                existing.prompt_committed
                or existing.status not in (StreamStatus.done, StreamStatus.error)
                or msg.chat_id in self._active_chats
            ):
                self._sid_streams[sid] = msg.chat_id
                return PromptAck(
                    accepted=True,
                    disposition="started",
                    stream_id=existing.stream_id,
                    submission_id=existing.submission_id,
                    duplicate=True,
                    prompt_committed=existing.prompt_committed,
                    user_message_id=existing.user_message_id,
                    snapshot=StreamSnapshotMessage.model_validate(
                        state_to_snapshot(existing)
                    ),
                )

        queued = (
            await self.prompt_queue_store.list(msg.chat_id)
            if self.prompt_queue_store is not None
            else []
        )
        duplicate_queue_item = next(
            (item for item in queued if item.submission_id == msg.submission_id),
            None,
        )
        if duplicate_queue_item is not None:
            if duplicate_queue_item.submission_payload_hash != payload_hash:
                return PromptAck(
                    accepted=False,
                    submission_id=msg.submission_id,
                    error="Submission ID was already used for a different prompt",
                    error_code="submission_id_conflict",
                )
            return PromptAck(
                accepted=True,
                disposition="queued",
                submission_id=msg.submission_id,
                duplicate=True,
                queue_item=duplicate_queue_item,
            )

        has_waiting_prompts = bool(queued)
        is_active = msg.chat_id in self._active_chats
        # A held queue waits for Resume; a new message runs ahead of it.
        blocks_direct = is_active or (
            has_waiting_prompts and msg.chat_id not in self._held_queues
        )
        if blocks_direct and not msg.enqueue:
            logger.warning(
                "Prompt rejected: stream already active",
                sid=sid,
                chat_id=msg.chat_id,
            )
            return PromptAck(
                accepted=False,
                submission_id=msg.submission_id,
                error="A stream is already active for this chat",
            )

        if msg.enqueue:
            if self.prompt_queue_store is None:
                logger.warning(
                    "Prompt rejected: prompt queue is unavailable",
                    sid=sid,
                    chat_id=msg.chat_id,
                )
                return PromptAck(
                    accepted=False,
                    submission_id=msg.submission_id,
                    error="Prompt queue is unavailable",
                )
            if msg.mode != "append":
                return PromptAck(
                    accepted=False,
                    submission_id=msg.submission_id,
                    error="Only new messages can be queued while a turn is active",
                )
            if len(queued) >= self.prompt_queue_limit:
                return PromptAck(
                    accepted=False,
                    submission_id=msg.submission_id,
                    error=f"Prompt queue is full ({self.prompt_queue_limit} items)",
                )
            item = await self.prompt_queue_store.enqueue(msg)
            if sent_after_stop and not has_waiting_prompts:
                # The client still saw a turn running. Nothing the user
                # stopped is waiting, so this message runs as it would
                # have directly; a prompt already in flight at the Stop
                # arrived before it and stays held.
                self._held_queues.discard(msg.chat_id)
            await self._emit_prompt_queue_updated(msg.chat_id)
            if not is_active and not has_waiting_prompts:
                # The client intentionally chose the queue path while its
                # view of the prior turn was still busy. Start only after
                # this acknowledgement can return; ``prompt_started`` then
                # creates the next optimistic transcript slots client-side.
                self._spawn_task(
                    self._start_next_queued_prompt, sid, msg.chat_id
                )
            return PromptAck(
                accepted=True,
                disposition="queued",
                submission_id=msg.submission_id,
                queue_item=item,
            )

        stream_id = await self._activate_prompt(sid, msg)
        return PromptAck(
            accepted=True,
            disposition="started",
            stream_id=stream_id,
            submission_id=msg.submission_id,
        )

    async def _activate_prompt(
        self,
        sid: str,
        msg: PromptMessage,
        *,
        stream_id: str | None = None,
    ) -> str | None:
        """Create one stream session and schedule its prompt task."""
        self._active_chats[msg.chat_id] = None
        try:
            # After marking the chat active, so a Stop in between still
            # reaches this turn.
            await self._release_empty_hold(msg.chat_id)
            stream_id = await self._reserve_prompt(sid, msg, stream_id=stream_id)
            if self._closing:
                raise RuntimeError("Runtime is shutting down")
            started = False

            async def run_prompt(sid: str, msg: PromptMessage, stream_id: str | None) -> None:
                nonlocal started
                started = True
                await self._run_prompt_with_error_handling(sid, msg, stream_id)

            def completed(task: asyncio.Task) -> None:
                if not started:
                    cleanup = asyncio.create_task(self._cancel_unstarted_prompt(task, msg))
                    self._prompt_cleanup_tasks.add(cleanup)
                    cleanup.add_done_callback(self._prompt_cleanup_tasks.discard)

            task = self._spawn_task(run_prompt, sid, msg, stream_id)
            self._active_chats[msg.chat_id] = task
            if isinstance(task, asyncio.Task):
                task.add_done_callback(completed)
            return stream_id
        except Exception:
            self._active_chats.pop(msg.chat_id, None)
            raise

    async def _reserve_prompt(
        self,
        sid: str,
        msg: PromptMessage,
        *,
        stream_id: str | None = None,
    ) -> str | None:
        """Create the resumable stream session for an admitted prompt."""
        if self.stream_store:
            stream_id = stream_id or uuid.uuid4().hex
            await self.stream_store.create(
                StreamSessionState(
                    stream_id=stream_id,
                    chat_id=msg.chat_id,
                    submission_id=msg.submission_id,
                    submission_payload_hash=msg.submission_payload_hash(),
                    mode=msg.mode,
                )
            )
            self._sid_streams[sid] = msg.chat_id
        return stream_id

    async def _cancel_unstarted_prompt(self, task: asyncio.Task, msg: PromptMessage) -> None:
        lock = self._prompt_locks.setdefault(msg.chat_id, asyncio.Lock())
        async with lock:
            if self._active_chats.get(msg.chat_id) is not task:
                return
            if self.stream_store:
                await self.stream_store.cancel(msg.chat_id)
            if msg.queue_id and self.prompt_queue_store is not None:
                released = await self.prompt_queue_store.release_claim(msg.chat_id, msg.queue_id)
                if released:
                    await self._emit_prompt_queue_updated(msg.chat_id)
            await self.mark_stream_terminal(msg.chat_id)

    async def run_managed_prompt(
        self,
        sid: str,
        msg: PromptMessage,
        runner: Callable[[str | None], Awaitable[None]],
    ) -> str | None:
        """Run a non-Socket.IO producer through the normal stream lifecycle.

        Integrations such as chat bots initiate turns without a client ``prompt``
        event. They still need the same per-chat exclusion, resumable snapshot,
        heartbeat, terminal cleanup, and queued-prompt handoff as client-owned
        turns. ``runner`` owns producing events and should emit them through
        ``emit_stream_event``/``emit_to_chat``.
        """
        task = asyncio.current_task()
        if task is None:
            raise RuntimeError("Managed prompt requires an active asyncio task")

        reserved = False
        try:
            lock = self._prompt_locks.setdefault(msg.chat_id, asyncio.Lock())
            async with lock:
                if self._closing:
                    raise RuntimeError("Runtime is shutting down")
                has_waiting_prompts = bool(
                    self.prompt_queue_store and await self.prompt_queue_store.list(msg.chat_id)
                )
                if msg.chat_id in self._active_chats or has_waiting_prompts:
                    raise RuntimeError("A stream is already active for this chat")
                self._active_chats[msg.chat_id] = task
                try:
                    stream_id = await self._reserve_prompt(sid, msg)
                except BaseException:
                    self._active_chats.pop(msg.chat_id, None)
                    raise
                reserved = True

            await self._run_prompt_with_error_handling(
                sid,
                msg,
                stream_id,
                runner=runner,
                propagate_errors=True,
            )
            return stream_id
        except BaseException:
            if reserved and self._active_chats.get(msg.chat_id) is task:
                await self._cancel_unstarted_prompt(task, msg)
            raise

    async def mark_queued_prompt_started(
        self,
        msg: PromptMessage,
        stream_id: str | None,
        *,
        user_message_id: str | None,
        user_content_parts: list[dict[str, Any]] | None = None,
    ) -> None:
        """Complete a claimed queue row after its user turn is durable.

        Completing the claim is the commit point: after the user turn is
        durable, the queue row must not be released and replayed if a later
        snapshot or notification write fails. Reconnect recovery can still
        reconstruct the durable user turn from chat history.
        """
        if not msg.queue_id or self.prompt_queue_store is None:
            return
        claimed = await self.prompt_queue_store.get_claimed(msg.chat_id)
        if claimed is None or claimed.queue_id != msg.queue_id:
            return
        started_item = claimed.model_copy(
            update={
                "user_message_id": user_message_id,
                "user_content_parts": user_content_parts,
                "state": "starting",
            }
        )
        completed = await self.prompt_queue_store.complete_claim(msg.chat_id, msg.queue_id)
        if not completed:
            return
        await self._emit_prompt_queue_updated(msg.chat_id)
        await self._publish_prompt_started(msg.chat_id, stream_id, started_item)

    async def mark_external_prompt_started(
        self,
        msg: PromptMessage,
        stream_id: str | None,
        *,
        user_message_id: str | None,
    ) -> None:
        """Expose an integration-originated user turn to joined clients.

        The existing ``prompt_started`` payload is also carried in stream
        snapshots, allowing an already-open client and a client joining midway
        through the turn to reconstruct the same user message exactly once.
        """
        queue_id = msg.queue_id or f"external:{stream_id or uuid.uuid4().hex}"
        started_item = QueuedPrompt(
            queue_id=queue_id,
            chat_id=msg.chat_id,
            submission_id=msg.submission_id,
            submission_payload_hash=msg.submission_payload_hash(),
            prompt=msg.prompt,
            mode=msg.mode,
            parent_message_id=msg.parent_message_id,
            service=msg.service,
            harness_mode=msg.harness_mode,
            llm_id=msg.llm_id,
            extra_tool_server_ids=msg.extra_tool_server_ids,
            image_urls=msg.image_urls or [],
            scratch_draft_id=msg.scratch_draft_id,
            scratch_refs=msg.scratch_refs,
            created_at=datetime.now(UTC).isoformat(),
            position=0,
            state="starting",
            user_message_id=user_message_id,
        )
        await self._publish_prompt_started(msg.chat_id, stream_id, started_item)

    async def _publish_prompt_started(
        self,
        chat_id: str,
        stream_id: str | None,
        started_item: QueuedPrompt,
    ) -> None:
        if self.stream_store:
            session = await self.stream_store.load(chat_id)
            if session is not None:
                session.active_queue_item = started_item.model_dump(mode="json")
                await self.stream_store.save(session)
        await self.sio.emit(
            "prompt_started",
            {
                "type": "prompt_started",
                "chat_id": chat_id,
                "stream_id": stream_id,
                "queue_item": started_item.model_dump(mode="json"),
            },
            room=f"chat:{chat_id}",
        )

    async def _emit_prompt_queue_updated(self, chat_id: str) -> None:
        if self.prompt_queue_store is None:
            return
        items = await self.prompt_queue_store.list(chat_id)
        await self.sio.emit(
            "prompt_queue_updated",
            {
                "type": "prompt_queue_updated",
                "chat_id": chat_id,
                "queued_prompts": [item.model_dump(mode="json") for item in items],
                "held": chat_id in self._held_queues,
            },
            room=f"chat:{chat_id}",
        )

    async def resume_prompt_queue(self, sid: str, chat_id: str) -> bool:
        """Release a Stop's hold and start the next queued prompt.

        Returns whether the queue runs. Once the hold lifts, another start
        (such as a just-queued prompt's own) can claim the next prompt first;
        the queue still resumed.
        """
        released = chat_id in self._held_queues
        if released:
            self._held_queues.discard(chat_id)
            await self._emit_prompt_queue_updated(chat_id)
        started = await self._start_next_queued_prompt(sid, chat_id)
        return started or (released and chat_id in self._active_chats)

    def hold_prompt_queue(self, chat_id: str) -> bool:
        """Pause the chat's queued prompts after the user's Stop.

        Synchronous, so a Stop never waits on storage before reaching the
        turn. Returns whether the hold is new; then publish it.
        """
        if self.prompt_queue_store is None or chat_id in self._held_queues:
            return False
        self._held_queues.add(chat_id)
        return True

    async def publish_prompt_queue(self, chat_id: str) -> None:
        """Tell the chat's clients about its queue; never fails the caller."""
        try:
            await self._emit_prompt_queue_updated(chat_id)
        except Exception:
            logger.warning("Could not publish prompt queue state", chat_id=chat_id, exc_info=True)

    async def _release_empty_hold(self, chat_id: str) -> None:
        """End a Stop's hold once a new turn starts with nothing left queued.

        The hold covers what was queued when the user stopped, including a
        prompt whose enqueue was still in flight. Later prompts queue normally.
        """
        if chat_id not in self._held_queues or self.prompt_queue_store is None:
            return
        try:
            if await self.prompt_queue_store.list(chat_id):
                return
        except Exception:
            # Keep the hold: a paused queue is safe, a dropped one is not.
            logger.warning("Could not check a held prompt queue", chat_id=chat_id, exc_info=True)
            return
        self._held_queues.discard(chat_id)
        await self.publish_prompt_queue(chat_id)

    async def _start_next_queued_prompt(self, sid: str, chat_id: str) -> bool:
        """Atomically claim and start the next queued prompt for an idle chat."""
        if self._closing or self.prompt_queue_store is None:
            return False
        lock = self._prompt_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            if chat_id in self._active_chats or chat_id in self._held_queues:
                return False
            stream_id = uuid.uuid4().hex if self.stream_store else None
            item = await self.prompt_queue_store.claim_next(chat_id, stream_id)
            if item is None:
                return False
            prompt_data: dict[str, Any] = {
                "chat_id": item.chat_id,
                "prompt": item.prompt,
                "runtime_event": item.runtime_event,
                "enqueue": True,
                "queue_id": item.queue_id,
                "mode": item.mode,
                "parent_message_id": item.parent_message_id,
                "service": item.service,
                "harness_mode": item.harness_mode,
                "llm_id": item.llm_id,
                "extra_tool_server_ids": item.extra_tool_server_ids,
                "image_urls": item.image_urls,
                "scratch_draft_id": item.scratch_draft_id,
                "scratch_refs": item.scratch_refs,
            }
            if item.submission_id is not None:
                prompt_data["submission_id"] = item.submission_id
            msg = PromptMessage.model_validate(prompt_data)
            try:
                await self._activate_prompt(
                    sid,
                    msg,
                    stream_id=stream_id,
                )
            except Exception:
                await self.prompt_queue_store.release_claim(chat_id, item.queue_id)
                await self._emit_prompt_queue_updated(chat_id)
                raise
            return True

    async def _run_prompt_with_error_handling(
        self,
        sid: str,
        msg: PromptMessage,
        stream_id: str | None,
        *,
        runner: Callable[[str | None], Awaitable[None]] | None = None,
        propagate_errors: bool = False,
    ) -> None:
        """Run handle_prompt with error handling, heartbeat, and terminal cleanup."""
        # Store task reference so handle_cancel can abort this prompt.
        self._active_chats[msg.chat_id] = asyncio.current_task()

        heartbeat_task: asyncio.Task[None] | None = None
        failed = False
        try:

            async def _heartbeat() -> None:
                while True:
                    await asyncio.sleep(self.HEARTBEAT_INTERVAL_SECONDS)
                    await self.emit_stream_event(
                        msg.chat_id,
                        "status",
                        {"status": "processing", "message": "Still working..."},
                    )

            heartbeat_task = asyncio.create_task(_heartbeat())
            if runner is None:
                await self.handle_prompt(sid, msg, stream_id)
            else:
                await runner(stream_id)
        except asyncio.CancelledError:
            logger.info("Prompt cancelled", chat_id=msg.chat_id, sid=sid)
            if msg.chat_id:
                # `cancelled`: the turn ended without resolving what it waited
                # on - a shutdown keeps a durable approval for the restart.
                await self.emit_stream_event(
                    msg.chat_id,
                    "done",
                    {"cancelled": True},
                )
            if propagate_errors:
                raise
        except Exception as exc:
            # BrokenResourceError from anyio when cancel closes the stream —
            # treat as cancellation, not an error.
            exc_name = type(exc).__name__
            if exc_name == "BrokenResourceError" or "BrokenResource" in str(type(exc)):
                logger.info("Prompt cancelled (stream closed)", chat_id=msg.chat_id)
                if msg.chat_id:
                    await self.emit_stream_event(
                        msg.chat_id,
                        "done",
                        {"cancelled": True},
                    )
            else:
                failed = True
                logger.error("Prompt handler error", sid=sid, error=str(exc), exc_info=True)
                if msg.chat_id:
                    await self.emit_stream_event(
                        msg.chat_id,
                        "error",
                        {"error": str(exc)},
                    )
                if propagate_errors:
                    raise
        finally:
            if heartbeat_task is not None:
                heartbeat_task.cancel()
                await asyncio.gather(heartbeat_task, return_exceptions=True)
            if self.stream_store:
                session = await self.stream_store.load(msg.chat_id)
                failed = failed or bool(session and session.status == StreamStatus.error)
            await self.mark_stream_terminal(msg.chat_id)
            if msg.queue_id and self.prompt_queue_store is not None:
                released = await self.prompt_queue_store.release_claim(msg.chat_id, msg.queue_id)
                if released:
                    await self._emit_prompt_queue_updated(msg.chat_id)
            if not failed:
                await self._start_next_queued_prompt(sid, msg.chat_id)

    def _replay_events(
        self,
        session: StreamSessionState | None,
        stream_id: object,
        last_seq: object,
    ) -> list[dict[str, Any]] | None:
        """Events after ``last_seq`` when the replay buffer covers the gap.

        Call with the chat's stream lock held so the session seq and the
        buffer describe the same moment.
        """
        if (
            session is None
            or not isinstance(stream_id, str)
            or session.stream_id != stream_id
            or not isinstance(last_seq, int)
            or isinstance(last_seq, bool)
        ):
            return None
        return self._replay.events_after(
            session.chat_id,
            stream_id,
            last_seq,
            session.seq,
            terminal=session.status in (StreamStatus.done, StreamStatus.error),
        )

    async def _handle_resume_stream(
        self,
        sid: str,
        msg: ResumeStreamMessage,
    ) -> dict:
        """Handle a resume_stream request with missed events or a snapshot."""
        if not self.stream_store:
            return ResumeStreamAck(status="no_active_stream").model_dump()

        lock = self._stream_locks.setdefault(msg.chat_id, asyncio.Lock())
        async with lock:
            session = await self.stream_store.load(msg.chat_id)
            if session is None or session.stream_id != msg.stream_id:
                return ResumeStreamAck(status="no_active_stream").model_dump()

            # Built under the lock: every later event is emitted to the room
            # after this point, so the client sees a contiguous seq sequence.
            events = (
                self._replay_events(session, msg.stream_id, msg.last_seq)
                if msg.accept_replay
                else None
            )
            snapshot = (
                None
                if events is not None
                else StreamSnapshotMessage.model_validate(state_to_snapshot(session))
            )

        if events is not None:
            logger.debug(
                "Resumed stream by replay",
                sid=sid,
                chat_id=msg.chat_id,
                stream_id=msg.stream_id,
                last_seq=msg.last_seq,
                events=len(events),
            )
            return ResumeStreamAck(status="replay", events=events).model_dump()

        if session.status in (StreamStatus.done, StreamStatus.error):
            # Stream finished while client was disconnected.
            # Return the terminal snapshot so the client can recover
            # the final assistant content without a full history refetch.
            return ResumeStreamAck(
                status="completed",
                snapshot=snapshot,
            ).model_dump()

        # Return the current snapshot.
        return ResumeStreamAck(
            status="snapshot",
            snapshot=snapshot,
        ).model_dump()

    # ------------------------------------------------------------------
    # Subclass hooks (override these)
    # ------------------------------------------------------------------

    async def validate_auth(
        self,
        sid: str,
        environ: dict,
        auth: dict | None,
    ) -> bool:
        """Validate auth on connection. Return True to accept, False to reject."""
        return True

    async def on_disconnect(self, sid: str) -> None:
        """Called when a client disconnects."""
        pass

    async def handle_prompt(
        self,
        sid: str,
        msg: PromptMessage,
        stream_id: str | None = None,
    ) -> None:
        """Process a prompt. Override to run the outer agent and emit events.

        The ``stream_id`` is provided when a stream store is configured.
        Subclasses should call ``emit_stream_event`` for each event and
        ``mark_stream_terminal`` when the stream completes.
        """
        raise NotImplementedError

    async def handle_elicitation_response(
        self,
        sid: str,
        msg: ElicitationResponseMessage,
    ) -> None:
        """Process an elicitation response. Override to resolve pending futures."""
        pass

    async def handle_approval_response(
        self,
        sid: str,
        msg: ApprovalResponseMessage,
    ) -> None:
        """Process a tool-approval response. Override to resolve pending futures."""
        pass

    async def handle_cancel(self, sid: str, data: dict) -> None:
        """Cancel an in-flight prompt by cancelling its background task."""
        chat_id = data.get("chat_id") or self._sid_streams.get(sid, "")
        if not chat_id:
            return
        held = self.hold_prompt_queue(chat_id)
        task = self._active_chats.get(chat_id)
        if task and not task.done():
            task.cancel()
            logger.info("Cancel signal sent", chat_id=chat_id, sid=sid)
        if held:
            await self.publish_prompt_queue(chat_id)
        # Text the model already produced belongs to the stopped turn.
        lock = self._stream_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            await self._flush_pending_delta(chat_id)
        if self.stream_store:
            await self.stream_store.cancel(chat_id)

    # ------------------------------------------------------------------
    # Stream-aware emit helpers
    # ------------------------------------------------------------------

    async def emit_stream_event(
        self,
        chat_id: str,
        event: str,
        data: dict,
    ) -> None:
        """Emit a stream event with automatic ``stream_id`` / ``seq`` tracking.

        If a stream store is configured, applies the event to the session
        state (bumps seq) and includes stream metadata in the payload.
        Falls back to plain emit if no store is configured.
        """
        lock = self._stream_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            if self.delta_flush_interval > 0 and coalescible(event, data):
                await self._emit_or_hold_delta(chat_id, event, data)
                return
            # Anything else keeps its place after the deltas before it, and
            # the next delta (text after a tool result) leaves immediately.
            await self._flush_pending_delta(chat_id)
            self._last_delta_emit.pop(chat_id, None)
            await self._emit_stream_event_locked(chat_id, event, data)

    async def _emit_or_hold_delta(self, chat_id: str, event: str, data: dict) -> None:
        pending = self._pending_deltas.get(chat_id)
        if pending is not None:
            if pending.try_merge(event, data):
                return
            # A different kind or target: emit the held batch first, in order.
            await self._flush_pending_delta(chat_id)
        now = time.monotonic()
        last = self._last_delta_emit.get(chat_id)
        if last is None or now - last >= self.delta_flush_interval:
            self._last_delta_emit[chat_id] = now
            await self._emit_stream_event_locked(chat_id, event, data)
            return
        self._pending_deltas[chat_id] = PendingDelta(event, data)
        self._delta_flush_tasks[chat_id] = asyncio.create_task(
            self._flush_delta_after(chat_id, last + self.delta_flush_interval - now)
        )

    async def _flush_delta_after(self, chat_id: str, delay: float) -> None:
        await asyncio.sleep(delay)
        lock = self._stream_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            if self._delta_flush_tasks.get(chat_id) is not asyncio.current_task():
                return
            try:
                await self._flush_pending_delta(chat_id)
            except Exception as exc:
                logger.warning("Delta flush failed", chat_id=chat_id, error=str(exc))

    async def _flush_pending_delta(self, chat_id: str) -> None:
        """Emit the held delta batch now. Call with the chat's stream lock held."""
        task = self._delta_flush_tasks.pop(chat_id, None)
        if task is not None and task is not asyncio.current_task():
            task.cancel()
        pending = self._pending_deltas.pop(chat_id, None)
        if pending is None:
            return
        self._last_delta_emit[chat_id] = time.monotonic()
        await self._emit_stream_event_locked(chat_id, pending.event, pending.payload())

    async def _emit_stream_event_locked(self, chat_id: str, event: str, data: dict) -> None:
        payload = {**data, "chat_id": chat_id}

        if self.stream_store:
            session = await self.stream_store.load(chat_id)
            if session and session.status not in (StreamStatus.done, StreamStatus.error):
                event_data = dict(data)
                if session.submission_id is not None:
                    # Stream identity is server-owned metadata.  In
                    # particular, a prompt_committed event cannot claim a
                    # different submission by supplying its own value.
                    event_data["submission_id"] = session.submission_id
                    payload["submission_id"] = session.submission_id
                apply_event(session, event, event_data)
                payload["stream_id"] = session.stream_id
                payload["seq"] = session.seq
                await self.stream_store.save(session)
                self._replay.record(
                    chat_id, session.stream_id, session.seq, event, payload,
                )
                if event in _DURABLE_STREAM_BOUNDARIES and hasattr(
                    self.stream_store, "flush"
                ):
                    await self.stream_store.flush(chat_id)

        await self.sio.emit(event, payload, room=f"chat:{chat_id}")

    async def mark_stream_terminal(
        self,
        chat_id: str,
        cleanup: bool = False,
    ) -> None:
        """Mark the active stream as terminal and optionally delete it.

        Call this after emitting ``done`` or ``error`` to clean up
        the session state.
        """
        lock = self._stream_locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            await self._flush_pending_delta(chat_id)
            self._last_delta_emit.pop(chat_id, None)
            self._active_chats.pop(chat_id, None)
            if self.stream_store:
                await self.stream_store.mark_terminal(chat_id)
                if cleanup:
                    await self.stream_store.delete(chat_id)
                    self._replay.discard(chat_id)
        # Remove sid→chat mapping.
        to_remove = [sid for sid, cid in self._sid_streams.items() if cid == chat_id]
        for sid in to_remove:
            self._sid_streams.pop(sid, None)

    # ------------------------------------------------------------------
    # Convenience emit helpers (backward-compatible)
    # ------------------------------------------------------------------

    async def emit_to_chat(self, chat_id: str, event: str, data: dict) -> None:
        """Emit a typed event to all clients in a chat room.

        Delegates to ``emit_stream_event`` for automatic session tracking.
        """
        await self.emit_stream_event(chat_id, event, data)

    async def emit_text_delta(self, chat_id: str, text: str) -> None:
        await self.emit_stream_event(chat_id, "text_delta", {"text": text})

    async def emit_done(self, chat_id: str) -> None:
        await self.emit_stream_event(chat_id, "done", {})
        await self.mark_stream_terminal(chat_id)

    async def emit_error(
        self,
        chat_id: str,
        error: str,
        *,
        code: str | None = None,
    ) -> None:
        payload = {"error": error}
        if code is not None:
            payload["code"] = code
        await self.emit_stream_event(chat_id, "error", payload)
        await self.mark_stream_terminal(chat_id)

    async def emit_committed_message(
        self,
        chat_id: str,
        message: dict,
        user_message: dict | None = None,
        mode: str = "append",
    ) -> None:
        """Emit committed_message with the full persisted message payload."""
        await self.emit_stream_event(
            chat_id,
            "committed_message",
            {"mode": mode, "message": message, "user_message": user_message},
        )
