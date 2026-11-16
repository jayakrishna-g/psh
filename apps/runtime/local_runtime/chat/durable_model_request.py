"""Durable boundary around one model request, including connection waiting."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from typing import Any

import httpx2
from pydantic_ai.messages import ModelMessage

from local_runtime.chat.connection_wait import ModelConnectionWait, RecoveryAborted
from local_runtime.chat.recovery_coordinator import endpoint_reachable
from local_runtime.chat.stream.turn_context import publish_turn_event
from local_runtime.persistence.chat.message_dump import dump_messages
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint, RecoveryStore


class DurableModelRequest:
    def __init__(
        self,
        store: RecoveryStore,
        checkpoint: RecoveryCheckpoint,
        *,
        owner: str,
        resumed: bool = False,
        revision: Callable[[], Awaitable[str]] | None = None,
        validate: Callable[[RecoveryCheckpoint], Awaitable[bool]] | None = None,
        probe: Callable[[str], Awaitable[bool]] = endpoint_reachable,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        emit: Callable[[str, dict], Awaitable[None]] = publish_turn_event,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.store = store
        self.record = checkpoint
        self.owner = owner
        self.resumed = resumed
        self.revision = revision
        self.validate = validate
        self.connection_wait = ModelConnectionWait(probe=probe, sleep=sleep)
        self.connection_wait.needs_probe = resumed and checkpoint.state == "waiting_for_connection"
        self.emit = emit
        self.sleep = sleep
        self.clock = clock
        self.prepared = False

    async def prepare(
        self, messages: list[ModelMessage], *, replay_safe: bool = True,
        model_identity: dict[str, str] | None = None,
    ) -> None:
        if self.prepared:
            return
        if self.resumed and self.record.state == "switching_model":
            await self._update(
                state="ready", payload={**self.record.payload, "model_identity": model_identity},
            )
        elif self.resumed and self.record.payload.get("model_identity") != model_identity:
            await self._update(state="superseded")
            raise RecoveryAborted("Resolved model changed while the request was pending")
        if not self.resumed:
            self.record = self.record.model_copy(update={"replay_safe": replay_safe})
            if self.revision is not None:
                self.record = self.record.model_copy(
                    update={"history_revision": await self.revision()}
                )
            # The history is a private copy (the caller deep-copies it), so it can
            # be serialized off the loop; per message, so no single call holds
            # the GIL for the whole of a long chat.
            dumped = await asyncio.to_thread(
                lambda: [dump_messages([message])[0] for message in messages]
            )
            self.record = await self.store.create(
                self.record.model_copy(
                    update={
                        "claimed_by": self.owner,
                        "payload": {
                            **self.record.payload,
                            "model_identity": model_identity,
                            "messages": dumped,
                        },
                    }
                )
            )
        self.prepared = True

    def transport_failed(self, error: BaseException) -> None:
        self.connection_wait.transport_failed(error)

    async def _update(self, **changes: Any) -> None:
        record = await self.store.update(self.record.chat_id, self.record.request_id, **changes)
        if record is None:
            raise RecoveryAborted("Model request is no longer eligible for recovery")
        self.record = record

    async def _validate(self) -> None:
        if self.validate is not None and not await self.validate(self.record):
            await self._update(state="superseded")
            raise RecoveryAborted("Conversation configuration changed while waiting")

    async def validate_pending(self) -> None:
        """Raise unless this request is still the chat's one to send, and ours."""
        await self._validate()
        current = await self.store.get(self.record.chat_id)
        if (
            current is None
            or current.request_id != self.record.request_id
            or current.claimed_by != self.owner
            or not current.recoverable
        ):
            raise RecoveryAborted("Model request is no longer eligible for recovery")

    async def rate_limited(self, resume_at: float, rate_limits: list[dict]) -> None:
        """Park this request until a rate limit lifts, giving back its attempt."""
        record = await self.store.defer_for_rate_limit(
            self.record.chat_id, self.record.request_id, self.owner,
            resume_at=resume_at, rate_limits=rate_limits,
        )
        if record is None:
            raise RecoveryAborted("Model request is no longer eligible for recovery")
        self.record = record

    async def before_send(self, request: httpx2.Request, attempt: int) -> None:
        if not self.prepared:
            raise RecoveryAborted("Model request has no durable checkpoint")
        await self._validate()
        endpoint = str(request.url.copy_with(username="", password="", query=None, fragment=None))
        if self.record.endpoint is not None and self.record.endpoint != endpoint:
            await self._update(state="superseded")
            raise RecoveryAborted("Model endpoint changed while the request was pending")
        await self._update(endpoint=endpoint)
        # A request parked by a rate limit (and resumed early, e.g. by a
        # restart) still goes no sooner than the limit lifts.
        while self.record.state == "retry_wait" and (
            remaining := self.record.next_attempt_at - self.clock()
        ) > 0:
            await self.validate_pending()
            await self.sleep(min(remaining, 15.0))

        async def publish_wait() -> None:
            await self._update(state="waiting_for_connection")
            await self.emit(
                "status",
                {
                    "status": "waiting_for_connection",
                    "message": "Waiting for network…",
                    "user_message_id": self.record.user_message_id,
                },
            )

        waiting = await self.connection_wait.wait(
            endpoint, on_wait=publish_wait, validate=self.validate_pending
        )
        await self._validate()
        record = await self.store.reserve_attempt(
            self.record.chat_id, self.record.request_id, self.owner
        )
        if record is None:
            raise RecoveryAborted("Model request is no longer eligible for recovery")
        self.record = record
        if record.attempts != attempt:
            raise RecoveryAborted("Model request attempt changed concurrently")
        if waiting:
            await self.emit(
                "status",
                {
                    "status": "llm_retrying",
                    "message": f"Retrying {attempt - 1}/4…",
                    "retry_attempt": attempt - 1,
                    "max_retries": 4,
                    "user_message_id": self.record.user_message_id,
                },
            )

    async def model_completed(self) -> None:
        # Publish before entering the tool node. If the process dies inside a
        # tool, there is no safe automatic replay until its result is durable.
        await self._update(state="model_completed")
