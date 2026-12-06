"""Account-bound search, request and response operations for chat agents."""

from __future__ import annotations

import asyncio
from typing import Any
from uuid import UUID

from local_runtime.auth.facade import AuthenticatedAccount, AuthFacade
from local_runtime.bots.catalog import load_bot_catalog
from local_runtime.bots.config import (
    A2ABot,
    BotsConfig,
    BotsConfigError,
    ChatCompletionsBot,
    ConfiguredBot,
)
from local_runtime.bots.errors import BotError
from local_runtime.bots.request_store import BotRequest, BotRequestStore
from local_runtime.bots.service import BotCompletionsService
from local_runtime.settings import RuntimeSettings


class BotInteractions:
    def __init__(
        self,
        *,
        settings: RuntimeSettings,
        auth: AuthFacade,
        completions: BotCompletionsService,
        store: BotRequestStore,
    ) -> None:
        self.settings, self.auth = settings, auth
        self.completions, self.store = completions, store

    async def _account(self, account_id: str) -> AuthenticatedAccount:
        account = await self.auth.capture_authenticated_account(expected_user_id=account_id)
        if account is None:
            raise BotError(412, "bots_sign_in_required", "Sign in to Cairnly to use company bots.")
        return account

    async def _catalog(self, account: AuthenticatedAccount) -> BotsConfig:
        try:
            return await load_bot_catalog(self.settings, self.auth, account)
        except BotsConfigError as error:
            raise BotError(error.status, error.code, str(error)) from None

    async def _current(self, account: AuthenticatedAccount, bot: ConfiguredBot) -> None:
        if (await self._catalog(account)).find(bot.id, account.user_id) != bot:
            raise BotError(
                409,
                "bots_account_changed",
                "The bot configuration changed. Search again before continuing.",
            )

    async def _target(
        self, account_id: str, bot_id: str
    ) -> tuple[AuthenticatedAccount, BotsConfig, ConfiguredBot]:
        account = await self._account(account_id)
        config = await self._catalog(account)
        bot = config.find(bot_id, account.user_id)
        if bot is None:
            raise BotError(
                404,
                "bots_unavailable",
                "This bot is unavailable to your account. Search the bot catalog again.",
            )
        return account, config, bot

    async def search(self, account_id: str, query: str = "") -> list[dict[str, Any]]:
        if len(query) > 200:
            raise BotError(
                400, "bots_query_invalid", "Use a search query of at most 200 characters."
            )
        account = await self._account(account_id)
        config = await self._catalog(account)
        query = query.strip().casefold()
        configured = [
            bot.public_metadata()
            for bot in config.bots
            if bot.visible_to(account_id)
            and query in f"{bot.id} {bot.name} {bot.description}".casefold()
        ][:50]
        return configured[:50]

    @staticmethod
    def _receipt(receipt: BotRequest) -> dict[str, Any]:
        return {
            "request_id": receipt.request_id,
            "bot_id": receipt.bot_id,
            "status": "sent" if receipt.message_id else "delivery_unknown",
            "message_id": receipt.message_id,
            **(
                {"message": "Delivery is uncertain. Do not resend; inspect the bot conversation."}
                if not receipt.message_id
                else {}
            ),
        }

    async def request(
        self, account_id: str, bot_id: str, text: str, request_id: str
    ) -> dict[str, Any]:
        UUID(request_id)
        text = text.strip()
        if not 1 <= len(text) <= 4000:
            raise BotError(
                400, "bots_message_invalid", "Bot requests must contain 1–4,000 characters."
            )
        account, _, bot = await self._target(account_id, bot_id)
        if isinstance(bot, (ChatCompletionsBot, A2ABot)):
            _, created = await self.store.reserve(
                account_id, bot_id, request_id, bot.revision, text
            )
            if created:
                reply = await self.completions.start(account, bot, text, request_id)
            else:
                try:
                    reply = await self.completions.existing(account, bot, request_id)
                except BotError as error:
                    if error.status != 404:
                        raise
                    # Egress requires a persisted turn. A claim without one can
                    # safely join/start creation under the reply service lock.
                    reply = await self.completions.start(account, bot, text, request_id)
            await self._current(account, bot)
            return {"request_id": request_id, "bot_id": bot_id, "status": reply.turn.status}
        raise BotError(400, "bots_wrong_transport", "This bot type is no longer supported.")

    async def response(
        self, account_id: str, bot_id: str, request_id: str, *, wait_seconds: float = 0
    ) -> dict[str, Any]:
        UUID(request_id)
        wait_seconds = min(30, max(0, wait_seconds))
        account, _, bot = await self._target(account_id, bot_id)
        receipt = await self.store.get(account_id, bot_id, request_id)
        if receipt.revision != bot.revision:
            raise BotError(
                409, "bots_account_changed", "This request used a previous bot configuration."
            )
        if isinstance(bot, (ChatCompletionsBot, A2ABot)):
            try:
                reply = await self.completions.existing(account, bot, request_id)
            except BotError as error:
                if error.status == 404:
                    return self._receipt(receipt)
                raise
            if not reply.terminal and wait_seconds:
                try:
                    async with asyncio.timeout(wait_seconds), reply.condition:
                        await reply.condition.wait_for(lambda: reply.terminal)
                except TimeoutError:
                    pass
            await self._current(account, bot)
            return {
                "request_id": request_id,
                "bot_id": bot_id,
                "status": reply.turn.status,
                "messages": [reply.turn.messages()[-1]],
                "error_code": reply.turn.error_code,
            }
        raise BotError(400, "bots_wrong_transport", "This bot type is no longer supported.")
