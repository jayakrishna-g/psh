"""Bot history uses the Runtime's owned SQLite engine, not renderer storage."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, cast

from sqlalchemy import func, select, update
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.sql.elements import ColumnElement

from local_runtime.bots.errors import BotError
from local_runtime.persistence.sql.models import BotTurnModel

# Each attempt emits at most 6,000 updates (300 seconds, 20 updates/second).
# Reserve a larger gap so recovery/retry beats snapshots not yet saved to disk.
ATTEMPT_VERSION_GAP = 1_000_000


@dataclass(frozen=True)
class BotTurn:
    id: int
    account_id: str
    bot_id: str
    binding_id: str
    request_id: str
    user_text: str
    assistant_text: str
    status: str
    error_code: str | None
    owner_id: str
    version: int
    created_at: int
    updated_at: int
    protocol_state: str | None = None

    def messages(self) -> list[dict[str, Any]]:
        shared = {"deleted": False, "request_id": self.request_id}
        return [
            {
                **shared,
                "id": f"bc_{self.request_id}_user",
                "text": self.user_text,
                "kind": "text",
                "is_mine": True,
                "created_at": self.created_at,
                "status": "complete",
                "version": 0,
            },
            {
                **shared,
                "id": f"bc_{self.request_id}_assistant",
                "text": self.assistant_text,
                "kind": "markdown",
                "is_mine": False,
                "created_at": self.created_at + 1,
                "status": self.status,
                "error_code": self.error_code,
                "version": self.version,
            },
        ]


def _turn(model: BotTurnModel) -> BotTurn:
    return BotTurn(**{field: getattr(model, field) for field in BotTurn.__dataclass_fields__})


def _scope(account_id: str, bot_id: str, binding_id: str) -> tuple[ColumnElement[bool], ...]:
    return (
        BotTurnModel.account_id == account_id,
        BotTurnModel.bot_id == bot_id,
        BotTurnModel.binding_id == binding_id,
    )


def _unavailable() -> BotError:
    return BotError(
        503, "bots_storage_unavailable", "Bot history could not be saved. Try again shortly."
    )


class SqliteBotConversationStore:
    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._sf = session_factory

    async def recover(self, owner_id: str) -> None:
        try:
            async with self._sf() as session:
                await session.execute(
                    update(BotTurnModel)
                    .where(BotTurnModel.status == "streaming", BotTurnModel.owner_id != owner_id)
                    .values(
                        status="interrupted",
                        error_code="bots_reply_interrupted",
                        version=BotTurnModel.version + ATTEMPT_VERSION_GAP,
                    )
                )
                await session.commit()
        except SQLAlchemyError:
            raise _unavailable() from None

    async def get(
        self, account_id: str, bot_id: str, binding_id: str, request_id: str
    ) -> BotTurn | None:
        try:
            async with self._sf() as session:
                model = (
                    await session.execute(
                        select(BotTurnModel).where(
                            *_scope(account_id, bot_id, binding_id),
                            BotTurnModel.request_id == request_id,
                        )
                    )
                ).scalar_one_or_none()
                return _turn(model) if model else None
        except SQLAlchemyError:
            raise _unavailable() from None

    async def history(
        self,
        account_id: str,
        bot_id: str,
        binding_id: str,
        *,
        limit: int = 26,
        before: int | None = None,
    ) -> list[BotTurn]:
        try:
            async with self._sf() as session:
                statement = select(BotTurnModel).where(*_scope(account_id, bot_id, binding_id))
                if before is not None:
                    statement = statement.where(BotTurnModel.id < before)
                models = (
                    (await session.execute(statement.order_by(BotTurnModel.id.desc()).limit(limit)))
                    .scalars()
                    .all()
                )
                return [_turn(model) for model in models]
        except SQLAlchemyError:
            raise _unavailable() from None

    async def begin(
        self,
        account_id: str,
        bot_id: str,
        binding_id: str,
        request_id: str,
        text: str,
        owner_id: str,
    ) -> BotTurn:
        try:
            async with self._sf() as session:
                model = (
                    await session.execute(
                        select(BotTurnModel).where(
                            *_scope(account_id, bot_id, binding_id),
                            BotTurnModel.request_id == request_id,
                        )
                    )
                ).scalar_one_or_none()
                if model is not None:
                    if model.user_text != text:
                        raise BotError(
                            409,
                            "bots_request_conflict",
                            "This request already belongs to a different message.",
                        )
                    if model.status == "complete":
                        return _turn(model)
                    model.assistant_text = ""
                    model.status = "streaming"
                    model.error_code = None
                    model.owner_id = owner_id
                    model.version += ATTEMPT_VERSION_GAP
                    model.updated_at = int(time.time() * 1000)
                else:
                    latest = (
                        await session.execute(
                            select(func.max(BotTurnModel.created_at)).where(
                                *_scope(account_id, bot_id, binding_id)
                            )
                        )
                    ).scalar_one()
                    now = max(int(time.time() * 1000), (latest or 0) + 2)
                    model = BotTurnModel(
                        account_id=account_id,
                        bot_id=bot_id,
                        binding_id=binding_id,
                        request_id=request_id,
                        user_text=text,
                        assistant_text="",
                        status="streaming",
                        error_code=None,
                        owner_id=owner_id,
                        version=0,
                        created_at=now,
                        updated_at=now,
                    )
                    session.add(model)
                await session.commit()
                return _turn(model)
        except SQLAlchemyError:
            raise _unavailable() from None

    async def save(self, turn: BotTurn) -> None:
        try:
            async with self._sf() as session:
                result = await session.execute(
                    update(BotTurnModel)
                    .where(
                        BotTurnModel.id == turn.id,
                        BotTurnModel.owner_id == turn.owner_id,
                        BotTurnModel.version <= turn.version,
                    )
                    .values(
                        assistant_text=turn.assistant_text,
                        status=turn.status,
                        error_code=turn.error_code,
                        version=turn.version,
                        updated_at=turn.updated_at,
                        protocol_state=turn.protocol_state,
                    )
                )
                if cast(CursorResult, result).rowcount != 1:
                    raise BotError(
                        409,
                        "bots_request_conflict",
                        "This bot reply no longer belongs to the active Runtime.",
                    )
                await session.commit()
        except SQLAlchemyError:
            raise _unavailable() from None
