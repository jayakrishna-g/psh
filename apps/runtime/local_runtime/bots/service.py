"""Runtime-owned, account-scoped replies that survive renderer navigation."""

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from collections.abc import AsyncIterator
from contextlib import aclosing
from dataclasses import dataclass, field, replace
from typing import Any

from local_runtime.auth.facade import AuthenticatedAccount
from local_runtime.bots.a2a_client import A2AClient
from local_runtime.bots.a2a_endpoints import reply_snapshots
from local_runtime.bots.catalog import load_bot_catalog
from local_runtime.bots.config import A2ABot, ChatCompletionsBot
from local_runtime.bots.errors import BotError
from local_runtime.bots.store import ATTEMPT_VERSION_GAP, BotTurn, SqliteBotConversationStore
from local_runtime.settings import RuntimeSettings

StreamedBot = ChatCompletionsBot | A2ABot

MAX_ACTIVE_REPLIES = 32
MAX_SUBSCRIBERS = 8


@dataclass
class BotReply:
    turn: BotTurn
    account: AuthenticatedAccount
    bot: StreamedBot
    condition: asyncio.Condition = field(default_factory=asyncio.Condition)
    task: asyncio.Task[None] | None = None
    terminal: bool = False
    subscribers: int = 0
    cancellation: str = "bots_reply_cancelled"
    pending_text: str = ""
    finalization: asyncio.Task[None] | None = None
    background_error: str | None = None
    finish_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    publish_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    protocol_client: A2AClient | None = None

    @property
    def key(self) -> tuple[str, str, str]:
        return self.turn.account_id, self.turn.bot_id, self.turn.binding_id

    def snapshot(self) -> dict[str, Any]:
        return {"request_id": self.turn.request_id, "messages": self.turn.messages()}


@dataclass
class BotSubscription:
    reply: BotReply
    closed: bool = False

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self.reply.subscribers -= 1


class BotCompletionsService:
    def __init__(
        self, *, settings: RuntimeSettings, auth: Any, store: SqliteBotConversationStore
    ) -> None:
        self.settings = settings
        self.auth = auth
        self.store = store
        self.owner_id = uuid.uuid4().hex
        self._lock = asyncio.Lock()
        self._initialization = asyncio.Lock()
        self._initialized = False
        self._closed = False
        self._replies: dict[tuple[str, str, str], BotReply] = {}

    async def initialize(self) -> None:
        async with self._initialization:
            if not self._initialized:
                await self.store.recover(self.owner_id)
                self._initialized = True

    async def _current(self, account: AuthenticatedAccount, bot: StreamedBot) -> bool:
        if not await self.auth.authenticated_account_is_current(account):
            return False
        config = await load_bot_catalog(self.settings, self.auth, account)
        return config.find(bot.id, account.user_id) == bot

    async def history(
        self, account: AuthenticatedAccount, bot: StreamedBot, cursor: str | None
    ) -> dict[str, Any]:
        await self.initialize()
        before = None
        if cursor is not None:
            if (
                not cursor.isascii()
                or not cursor.isdecimal()
                or len(cursor) > 19
                or not 0 < int(cursor) < 2**63
            ):
                raise BotError(
                    400,
                    "bots_cursor_invalid",
                    "The bot history cursor is invalid. Refresh the conversation.",
                )
            before = int(cursor)
        turns = await self.store.history(
            account.user_id, bot.id, bot.conversation_key, before=before
        )
        has_more = len(turns) > 25
        turns = turns[:25]
        if not await self._current(account, bot):
            raise BotError(
                409,
                "bots_account_changed",
                "Your account or bot configuration changed. Refresh before continuing.",
            )
        return {
            "items": [message for turn in reversed(turns) for message in turn.messages()],
            "has_more": has_more,
            "page_token": str(turns[-1].id) if has_more else None,
            "chat_url": None,
        }

    async def start(
        self, account: AuthenticatedAccount, bot: StreamedBot, text: str, request_id: str
    ) -> BotReply:
        await self.initialize()
        key = (account.user_id, bot.id, bot.conversation_key)
        async with self._lock:
            if self._closed:
                raise BotError(
                    503, "bots_runtime_stopping", "The Runtime is restarting. Try again shortly."
                )
            existing = self._replies.get(key)
            if existing:
                if not await self.auth.authenticated_account_is_current(existing.account):
                    raise BotError(
                        409,
                        "bots_account_changed",
                        "The previous account's reply is stopping. Refresh before continuing.",
                    )
                if existing.turn.request_id == request_id and existing.turn.user_text == text:
                    return existing
                raise BotError(
                    409,
                    "bots_reply_active",
                    "Wait for the current reply or stop it before sending another message.",
                )
            if len(self._replies) >= MAX_ACTIVE_REPLIES:
                raise BotError(
                    429,
                    "bots_endpoint_rate_limited",
                    "Too many bot replies are active. Try again shortly.",
                )
            if not await self._current(account, bot):
                raise BotError(
                    409,
                    "bots_account_changed",
                    "Your account or bot configuration changed. Refresh before sending.",
                )
            saved = await self.store.get(*key, request_id)
            if saved is not None and saved.user_text != text:
                raise BotError(
                    409,
                    "bots_request_conflict",
                    "This request already belongs to a different message.",
                )
            if saved is not None and saved.status == "complete":
                return BotReply(turn=saved, account=account, bot=bot, terminal=True)
            api_key = os.environ.get(bot.api_key_env) if bot.api_key_env else None
            if bot.api_key_env and not api_key:
                raise BotError(
                    503,
                    "bots_credentials_missing",
                    "This bot's credentials are unavailable. Ask your administrator to check its configuration.",
                )
            turn = await self.store.begin(
                account.user_id, bot.id, bot.conversation_key, request_id, text, self.owner_id
            )
            reply = BotReply(
                turn=turn, account=account, bot=bot, terminal=turn.status == "complete"
            )
            if reply.terminal:
                return reply
            self._replies[key] = reply
            reply.task = asyncio.create_task(
                self._produce(reply, api_key), name=f"bot-reply:{bot.id}"
            )
            return reply

    async def existing(
        self, account: AuthenticatedAccount, bot: StreamedBot, request_id: str
    ) -> BotReply:
        await self.initialize()
        key = (account.user_id, bot.id, bot.conversation_key)
        async with self._lock:
            reply = self._replies.get(key)
            if reply and reply.turn.request_id == request_id:
                return reply
            turn = await self.store.get(*key, request_id)
            if turn is None:
                raise BotError(
                    404,
                    "bots_reply_not_found",
                    "This bot reply is unavailable. Refresh the conversation.",
                )
            if turn.status == "streaming":
                turn = replace(
                    turn,
                    status="interrupted",
                    error_code="bots_reply_interrupted",
                    version=turn.version + ATTEMPT_VERSION_GAP,
                )
                await self.store.save(turn)
            return BotReply(turn=turn, account=account, bot=bot, terminal=True)

    async def cancel(self, reply: BotReply) -> dict[str, Any]:
        if reply.task and not reply.task.done():
            state = json.loads(reply.turn.protocol_state or "{}")
            if reply.protocol_client is not None and state.get("task_id"):
                await reply.protocol_client.cancel(state["task_id"])
            reply.cancellation = "bots_reply_cancelled"
            if not reply.finalization and not reply.task.cancelling():
                reply.task.cancel()
            await asyncio.gather(reply.task, return_exceptions=True)
        if not reply.terminal:
            await self._finish(reply, "cancelled", reply.cancellation)
        return reply.snapshot()

    async def _guard(self, reply: BotReply) -> None:
        while not reply.terminal:
            await asyncio.sleep(1)
            try:
                current = await self._current(reply.account, reply.bot)
            except Exception:
                current = False
            if not current:
                reply.cancellation = "bots_account_changed"
                if reply.task:
                    reply.task.cancel()
                return

    async def _publish(
        self,
        reply: BotReply,
        *,
        text: str | None = None,
        status: str = "streaming",
        error_code: str | None = None,
        persist: bool = False,
        protocol_state: str | None = None,
    ) -> None:
        async with reply.publish_lock:
            turn = replace(
                reply.turn,
                assistant_text=reply.turn.assistant_text if text is None else text,
                status=status,
                error_code=error_code,
                version=reply.turn.version + 1,
                updated_at=int(time.time() * 1000),
                protocol_state=protocol_state
                if protocol_state is not None
                else reply.turn.protocol_state,
            )
            if persist:
                await self.store.save(turn)
            async with reply.condition:
                reply.turn = turn
                reply.condition.notify_all()

    async def _flush(self, reply: BotReply) -> None:
        last_save = time.monotonic()
        saved_text = reply.turn.assistant_text
        while True:
            await asyncio.sleep(0.05)
            now = time.monotonic()
            save = reply.pending_text != saved_text and now - last_save >= 0.25
            if reply.pending_text != reply.turn.assistant_text or save:
                try:
                    await self._publish(reply, text=reply.pending_text, persist=save)
                except BotError as error:
                    reply.background_error = error.code
                    if reply.task:
                        reply.task.cancel()
                    return
                if save:
                    last_save = now
                    saved_text = reply.turn.assistant_text

    async def _finish(self, reply: BotReply, status: str, error_code: str | None) -> None:
        async with reply.finish_lock:
            if reply.terminal:
                return
            try:
                await self._publish(
                    reply,
                    text=reply.pending_text,
                    status=status,
                    error_code=error_code,
                    persist=True,
                )
            except BotError:
                await self._publish(
                    reply,
                    text=reply.pending_text,
                    status="error",
                    error_code="bots_storage_unavailable",
                )
            async with reply.condition:
                reply.terminal = True
                reply.condition.notify_all()
            async with self._lock:
                if self._replies.get(reply.key) is reply:
                    self._replies.pop(reply.key, None)

    async def _produce(self, reply: BotReply, api_key: str | None) -> None:
        guard = asyncio.create_task(self._guard(reply))
        flush = asyncio.create_task(self._flush(reply))
        final_status, error_code = "complete", None
        try:
            async with asyncio.timeout(reply.bot.timeout_seconds):
                if not await self._current(reply.account, reply.bot):
                    raise BotError(
                        409, "bots_account_changed", "Your account or bot configuration changed."
                    )
                async with aclosing(
                    reply_snapshots(reply, self.store, api_key, self._current)
                ) as snapshots:
                    async for snapshot in snapshots:
                        reply.pending_text = snapshot.text
                        await self._publish(
                            reply,
                            text=snapshot.text,
                            protocol_state=json.dumps(snapshot.state),
                            persist=True,
                        )
        except asyncio.CancelledError:
            if reply.background_error:
                final_status, error_code = "error", reply.background_error
            else:
                final_status, error_code = (
                    (
                        "interrupted"
                        if reply.cancellation == "bots_reply_interrupted"
                        else "cancelled"
                    ),
                    reply.cancellation,
                )
        except TimeoutError:
            final_status, error_code = "error", "bots_endpoint_timeout"
        except BotError as error:
            final_status, error_code = "error", error.code
            if error.code == "bots_reply_cancelled":
                final_status = "cancelled"
            elif error.code == "bots_a2a_input_required":
                final_status = "interrupted"
        except Exception:
            final_status, error_code = "error", "bots_endpoint_unavailable"
        finally:
            guard.cancel()
            flush.cancel()

            async def settle() -> None:
                await asyncio.gather(guard, flush, return_exceptions=True)
                await self._finish(reply, final_status, error_code)

            reply.finalization = asyncio.create_task(settle())
            try:
                await asyncio.shield(reply.finalization)
            except asyncio.CancelledError:
                await reply.finalization

    def subscribe(self, reply: BotReply) -> BotSubscription:
        if reply.subscribers >= MAX_SUBSCRIBERS:
            raise BotError(
                429, "bots_endpoint_rate_limited", "Too many clients are watching this bot reply."
            )
        reply.subscribers += 1
        return BotSubscription(reply)

    async def events(
        self, reply: BotReply, subscription: BotSubscription | None = None
    ) -> AsyncIterator[str]:
        subscription = subscription or self.subscribe(reply)
        seen = -1
        try:
            while True:
                if not await self.auth.authenticated_account_is_current(reply.account):
                    return
                heartbeat = False
                async with reply.condition:
                    if seen == reply.turn.version and not reply.terminal:
                        try:
                            await asyncio.wait_for(reply.condition.wait(), timeout=15)
                        except TimeoutError:
                            heartbeat = True
                    snapshot = reply.snapshot()
                    terminal = reply.terminal
                    seen = reply.turn.version
                if heartbeat:
                    yield ": keepalive\n\n"
                    continue
                event = "done" if terminal else "snapshot"
                yield f"event: {event}\ndata: {json.dumps(snapshot, ensure_ascii=False)}\n\n"
                if terminal:
                    return
        finally:
            subscription.close()

    async def close(self) -> None:
        async with self._lock:
            self._closed = True
            replies = list(self._replies.values())
        for reply in replies:
            reply.cancellation = "bots_reply_interrupted"
            if reply.task and not reply.finalization and not reply.task.cancelling():
                reply.task.cancel()
        await asyncio.gather(
            *(reply.task for reply in replies if reply.task), return_exceptions=True
        )
        for reply in replies:
            if not reply.terminal:
                await self._finish(reply, "interrupted", "bots_reply_interrupted")
