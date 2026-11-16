"""Persist agent request claims before egress so replay never sends twice."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import cast

from sqlalchemy import select, update
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from local_runtime.bots.errors import BotError
from local_runtime.persistence.sql.models import BotRequestModel


@dataclass(frozen=True)
class BotRequest:
    account_id: str
    request_id: str
    bot_id: str
    revision: str
    prompt: str
    message_id: str | None
    created_at: int


def _request(row: BotRequestModel) -> BotRequest:
    return BotRequest(**{key: getattr(row, key) for key in BotRequest.__dataclass_fields__})


class BotRequestStore:
    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._sf = session_factory

    async def reserve(
        self, account_id: str, bot_id: str, request_id: str, revision: str, prompt: str
    ) -> tuple[BotRequest, bool]:
        try:
            async with self._sf() as session:
                result = await session.execute(
                    insert(BotRequestModel)
                    .values(
                        account_id=account_id,
                        bot_id=bot_id,
                        request_id=request_id,
                        revision=revision,
                        prompt=prompt,
                        created_at=int(time.time() * 1000),
                    )
                    .on_conflict_do_nothing(index_elements=["account_id", "request_id"])
                )
                created = cast(CursorResult, result).rowcount == 1
                row = (
                    await session.execute(
                        select(BotRequestModel).where(
                            BotRequestModel.account_id == account_id,
                            BotRequestModel.request_id == request_id,
                        )
                    )
                ).scalar_one()
                saved = _request(row)
                if (saved.bot_id, saved.revision, saved.prompt) != (bot_id, revision, prompt):
                    raise BotError(
                        409,
                        "bots_request_conflict",
                        "This request already belongs to a different message or bot configuration.",
                    )
                await session.commit()
                return saved, created
        except SQLAlchemyError:
            raise BotError(
                503,
                "bots_storage_unavailable",
                "The bot request could not be saved. No message was sent.",
            ) from None

    async def sent(self, account_id: str, request_id: str, message_id: str) -> None:
        try:
            async with self._sf() as session:
                await session.execute(
                    update(BotRequestModel)
                    .where(
                        BotRequestModel.account_id == account_id,
                        BotRequestModel.request_id == request_id,
                    )
                    .values(message_id=message_id)
                )
                await session.commit()
        except SQLAlchemyError:
            raise BotError(
                503,
                "bots_delivery_unknown",
                "Delivery was confirmed but the receipt could not be saved. Check the bot conversation before sending again.",
            ) from None

    async def get(self, account_id: str, bot_id: str, request_id: str) -> BotRequest:
        try:
            async with self._sf() as session:
                row = (
                    await session.execute(
                        select(BotRequestModel).where(
                            BotRequestModel.account_id == account_id,
                            BotRequestModel.bot_id == bot_id,
                            BotRequestModel.request_id == request_id,
                        )
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise BotError(
                        404,
                        "bots_reply_not_found",
                        "This bot request is unavailable to your account.",
                    )
                return _request(row)
        except SQLAlchemyError:
            raise BotError(
                503, "bots_storage_unavailable", "Bot requests are temporarily unavailable."
            ) from None
