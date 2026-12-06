"""Live integration observers over the Runtime's durable prompt queue.

Only callbacks live here. Queue rows, steering identities, and removals remain
in SQLite so a connector replay cannot silently create another model turn.
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from cairnly_sdk.client.ws_protocol import PromptMessage

if TYPE_CHECKING:
    from local_runtime.main import RuntimeSocketIOServer


@dataclass
class _Pending:
    message: PromptMessage
    runner: Callable[[str | None], Awaitable[None]]
    on_event: Callable[[dict[str, Any]], Awaitable[None]]
    result: asyncio.Future[str]
    admitted: bool = False
    task: asyncio.Task | None = None
    signature: tuple | None = None


class ExternalPromptQueue:
    def __init__(self, server: RuntimeSocketIOServer) -> None:
        self.server = server
        self.pending: dict[str, _Pending] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._cancelled: OrderedDict[str, None] = OrderedDict()

    def admission_lock(self, chat_id: str) -> asyncio.Lock:
        return self._locks.setdefault(chat_id, asyncio.Lock())

    async def run(self, owner: str, message: PromptMessage, runner: Callable[[str | None], Awaitable[None]], on_event: Callable[[dict[str, Any]], Awaitable[None]]) -> None:
        key = message.submission_id
        existing = self.pending.get(key)
        if existing is not None:
            if existing.message != message:
                raise ValueError("Submission ID was already used for a different prompt")
            outcome = await asyncio.shield(existing.result)
        else:
            entry = _Pending(message, runner, on_event, asyncio.get_running_loop().create_future())
            self.pending[key] = entry
            try:
                async with self.admission_lock(message.chat_id):
                    outcome = await self._previous_outcome(message)
                    if outcome is None:
                        ack = await self.server._submit_prompt(owner, message)
                        if not ack.accepted:
                            raise RuntimeError(ack.error or "The message could not be queued.")
                        if ack.disposition != "queued":
                            raise RuntimeError("This task already started; it was not replayed.")
                        entry.admitted = True
                        await self.updated(message.chat_id)
                        # The SDK's duplicate-queued ACK intentionally does not
                        # start work. A recovered queue still obeys its Stop hold.
                        self.server._spawn_task(
                            self.server._start_next_queued_prompt, owner, message.chat_id
                        )
                if outcome is None:
                    outcome = await asyncio.shield(entry.result)
            except asyncio.CancelledError:
                await self._detach_waiter(entry)
                raise
            finally:
                if self.pending.get(key) is entry:
                    self.pending.pop(key, None)
                if not entry.result.done():
                    entry.result.cancel()
        if outcome in {"removed", "steered"}:
            await on_event(
                {
                    "type": "done",
                    "finish_reason": "steered" if outcome == "steered" else "user_stopped",
                }
            )

    async def _previous_outcome(self, message: PromptMessage) -> str | None:
        if message.submission_id in self._cancelled:
            return "removed"
        queue = self.server.prompt_queue_store
        if queue is not None and await queue.was_removed(message.chat_id, message.submission_id):
            return "removed"
        steering = getattr(self.server.manager, "steering_queue", None)
        if steering is not None and message.queue_id:
            state = await steering.promoted_state(message.chat_id, message.queue_id)
            if state == "failed":
                raise RuntimeError("This steered message was rejected. Send it again if needed.")
            if state is not None:
                return "steered"
        return None

    async def execute(self, message: PromptMessage, stream_id: str | None) -> None:
        entry = self.pending.get(message.submission_id)
        if entry is None or entry.message.queue_id != message.queue_id:
            raise RuntimeError(
                "The integration is not ready. Reconnect it, then resume the queue."
            )
        entry.task = asyncio.current_task()
        try:
            await entry.on_event({"type": "prompt_running"})
            await entry.runner(stream_id)
        except asyncio.CancelledError:
            if not entry.result.done():
                entry.result.set_result("removed")
            raise
        except Exception as exc:
            # Execution failed before the user commit: report failure once,
            # rather than leaving an orphan claim that could replay actions.
            if message.queue_id and self.server.prompt_queue_store is not None:
                await self.server.prompt_queue_store.complete_claim(
                    message.chat_id, message.queue_id
                )
            self.server.hold_prompt_queue(message.chat_id)
            await self.server.publish_prompt_queue(message.chat_id)
            if not entry.result.done():
                entry.result.set_exception(exc)
            raise
        else:
            if not entry.result.done():
                entry.result.set_result("completed")

    async def updated(self, chat_id: str) -> None:
        entries = [
            entry
            for entry in self.pending.values()
            if entry.message.chat_id == chat_id
            and entry.admitted
            and entry.task is None
            and not entry.result.done()
        ]
        if not entries or self.server.prompt_queue_store is None:
            return
        queue = self.server.prompt_queue_store
        items = {item.submission_id: item for item in await queue.list(chat_id)}
        claimed = await queue.get_claimed(chat_id)
        for entry in entries:
            if entry.task is not None or entry.result.done():
                continue
            item = items.get(entry.message.submission_id)
            if item is None:
                if claimed and claimed.submission_id == entry.message.submission_id:
                    continue
                outcome = await self._previous_outcome(entry.message) or "removed"
                if entry.task is None and not entry.result.done():
                    entry.result.set_result(outcome)
                continue
            held = chat_id in self.server._held_queues
            can_steer = chat_id in self.server._active_chats and not held
            signature = (item.position, held, can_steer)
            if signature != entry.signature:
                entry.signature = signature
                await entry.on_event(
                    {
                        "type": "prompt_queued",
                        "queue_id": item.queue_id,
                        "position": item.position,
                        "held": held,
                        "can_steer": can_steer,
                    }
                )

    async def control(self, chat_id: str, submission_id: str, action: str) -> dict[str, str]:
        server = self.server
        if action == "resume":
            started = await server.resume_prompt_queue("external", chat_id)
            return {"status": "resumed" if started else "not_queued"}
        if action == "steer":
            items = (
                await server.prompt_queue_store.list(chat_id) if server.prompt_queue_store else []
            )
            item = next((item for item in items if item.submission_id == submission_id), None)
            if item is None or chat_id not in server._active_chats:
                return {"status": "not_queued"}
            result = await server.steer_queued_prompt(chat_id, item.queue_id)
            return {"status": "steered" if result.get("steered") else "not_queued"}
        if action != "stop":
            raise ValueError("Unsupported queue action")
        async with self.admission_lock(chat_id):
            lock = server._prompt_locks.setdefault(chat_id, asyncio.Lock())
            queue = server.prompt_queue_store
            async with lock:
                items = await queue.list(chat_id) if queue is not None else []
                item = next((item for item in items if item.submission_id == submission_id), None)
                if item is not None:
                    assert queue is not None  # the item came from it
                    await queue.remove(chat_id, item.queue_id)
                    await server._emit_prompt_queue_updated(chat_id)
                    return {"status": "removed"}
                entry = self.pending.get(submission_id)
                if entry is not None and entry.message.chat_id != chat_id:
                    return {"status": "not_running"}
                own_task = entry.task if entry else None
                # A claimed task may not have entered its runner yet.
                claimed = await queue.get_claimed(chat_id) if queue is not None else None
                if claimed and claimed.submission_id == submission_id:
                    own_task = server._active_chats.get(chat_id)
                if own_task is None:
                    self._cancelled[submission_id] = None
                    while len(self._cancelled) > 256:
                        self._cancelled.popitem(last=False)
                    if entry and not entry.result.done():
                        entry.result.set_result("removed")
                    return {"status": "removed"}
                if server._active_chats.get(chat_id) is not own_task:
                    return {"status": "not_running"}
            manager = server.manager
            assert manager is not None  # set before the server serves
            workspace_id = await manager.chat_repository.get_chat_workspace_id(chat_id)
            if workspace_id is None or server._active_chats.get(chat_id) is not own_task:
                return {"status": "not_running"}
            held = server.hold_prompt_queue(chat_id)
            try:
                stopped = await server.stop_external_prompt(workspace_id, chat_id)
                if not stopped and server._active_chats.get(chat_id) is own_task:
                    # Cold initialization has not installed an agent Stop
                    # handler yet. Cancel only this exact task and retire its
                    # uncommitted claim so it cannot run later.
                    if queue is not None and claimed and claimed.submission_id == submission_id:
                        await queue.complete_claim(chat_id, claimed.queue_id)
                    own_task.cancel()
                    if entry and not entry.result.done():
                        entry.result.set_result("removed")
            finally:
                if held:
                    await server.publish_prompt_queue(chat_id)
            return {"status": "stopping"}

    async def _detach_waiter(self, entry: _Pending) -> None:
        server = self.server
        lock = server._prompt_locks.setdefault(entry.message.chat_id, asyncio.Lock())
        async with lock:
            # Session shutdown is not a user Remove. Preserve waiting rows and
            # pause them until the connector replays and the user resumes.
            server.hold_prompt_queue(entry.message.chat_id)
            if entry.task and server._active_chats.get(entry.message.chat_id) is entry.task:
                entry.task.cancel()
            await server.publish_prompt_queue(entry.message.chat_id)
