"""Resolve configured providers to A2A endpoints; callers use only A2A."""

import json
from collections.abc import AsyncGenerator
from contextlib import aclosing
from typing import Any

from local_runtime.bots.a2a_client import A2AClient
from local_runtime.bots.adapters.completions import CompletionA2AAdapter
from local_runtime.bots.config import A2ABot
from local_runtime.bots.errors import BotError


async def reply_snapshots(
    reply: Any, store: Any, api_key: str | None, is_current: Any
) -> AsyncGenerator[Any, None]:
    """Provider selection is confined here; every reply is consumed as A2A."""
    bot = reply.bot

    async def validate() -> None:
        if not await is_current(reply.account, bot):
            raise BotError(
                409, "bots_account_changed", "Your account or bot configuration changed."
            )

    if isinstance(bot, A2ABot):
        previous = await store.history(*reply.key, limit=1, before=reply.turn.id)
        saved = json.loads(reply.turn.protocol_state or "{}")
        prior = json.loads(previous[0].protocol_state or "{}") if previous else {}
        client = A2AClient(bot, api_key, authorize=validate)
    else:
        previous = await store.history(*reply.key, limit=bot.context_turns, before=reply.turn.id)
        adapter = CompletionA2AAdapter(bot, previous, api_key, validate)
        spec = A2ABot(
            id=bot.id,
            name=bot.name,
            kind="a2a",
            agent_card_url=adapter.url + "/.well-known/agent-card.json",
            timeout_seconds=bot.timeout_seconds,
        )
        client = A2AClient(spec, None, local_app=adapter.app, authorize=validate)
        # Explicit retries of a stateless completion create a fresh task;
        # native A2A agents instead retain/resume the remote task above.
        saved, prior = {}, {}
    reply.protocol_client = client
    async with aclosing(
        client.snapshots(reply.turn.user_text, reply.turn.request_id, saved, prior)
    ) as snapshots:
        async for snapshot in snapshots:
            yield snapshot
