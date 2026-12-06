"""Durable request-boundary queue, shared by Runtime and user steering."""

from __future__ import annotations

import builtins
import hashlib
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from cairnly_sdk.client.ws_protocol import PromptMessage

from local_runtime.persistence.sql.models import ChatModel, PromptQueueModel, SteeringQueueModel


class SqliteSteeringQueueStore:
    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._sf = session_factory
        self._revisions: dict[str, int] = {}
        self._rows_cache: dict[str, tuple[int, builtins.list[SteeringQueueModel]]] = {}

    def _invalidate(self, chat_id: str) -> None:
        self._revisions[chat_id] = self._revisions.get(chat_id, 0) + 1
        self._rows_cache.pop(chat_id, None)

    @staticmethod
    def view(row: SteeringQueueModel) -> dict:
        from local_runtime.chat.steering import steering_record

        event = row.payload.get("runtime_event")
        refs = [] if event else row.payload.get("scratch_refs") or []
        return {
            "steering_id": row.id,
            "source": row.payload["steering_source"],
            "state": row.state,
            "created_at": row.created_at,
            "prompt": event["summary"] if event else row.payload.get("prompt", ""),
            # A user's steered message keeps its attachments, so clients can
            # show them before the message reaches the transcript.
            **(
                {"scratch_draft_id": row.payload.get("scratch_draft_id"), "scratch_refs": refs}
                if refs else {}
            ),
            **({"message": steering_record(row)} if row.state == "applied" else {}),
        }

    async def _insert(self, session: AsyncSession, chat_id: str, payload: dict[str, Any], identity: str) -> SteeringQueueModel:
        key = "steer_" + hashlib.sha256(f"{chat_id}\0{identity}".encode()).hexdigest()[:24]
        existing = await session.get(SteeringQueueModel, key)
        if existing is not None:
            if existing.payload != payload:
                raise ValueError("Steering identity was already used for different content")
            return existing
        sequence = await session.scalar(
            select(func.max(SteeringQueueModel.sequence)).where(
                SteeringQueueModel.chat_id == chat_id
            )
        )
        row = SteeringQueueModel(
            id=key,
            chat_id=chat_id,
            sequence=int(sequence or 0) + 1,
            payload=payload,
            state="pending",
            created_at=datetime.now(UTC).isoformat(),
        )
        session.add(row)
        return row

    async def enqueue(self, message: PromptMessage, *, source: str = "system") -> dict:
        payload = message.model_dump(mode="json")
        payload["steering_source"] = source
        async with self._sf() as session:
            row = await self._insert(
                session, message.chat_id, payload, message.submission_id or uuid.uuid4().hex
            )
            await session.commit()
            self._invalidate(message.chat_id)
            return self.view(row)

    async def promote(self, chat_id: str, queue_id: str) -> bool:
        """Atomically transfer an unstarted user prompt out of the turn queue."""
        async with self._sf() as session:
            queued = await session.scalar(
                select(PromptQueueModel).where(
                    PromptQueueModel.id == queue_id,
                    PromptQueueModel.chat_id == chat_id,
                    PromptQueueModel.state == "queued",
                )
            )
            if queued is None:
                # A lost acknowledgement must not make a successful transfer
                # look like a failed action when the client retries it.
                key = "steer_" + hashlib.sha256(f"{chat_id}\0{queue_id}".encode()).hexdigest()[:24]
                return await session.get(SteeringQueueModel, key) is not None
            payload = dict(queued.payload)
            payload.update(steering_source="user", original_queue_id=queue_id)
            await self._insert(session, chat_id, payload, queue_id)
            await session.delete(queued)
            await session.commit()
            self._invalidate(chat_id)
            return True

    async def promoted_state(self, chat_id: str, queue_id: str) -> str | None:
        """Retain transfer identity even after steering delivery is acknowledged."""
        key = "steer_" + hashlib.sha256(f"{chat_id}\0{queue_id}".encode()).hexdigest()[:24]
        async with self._sf() as session:
            row = await session.get(SteeringQueueModel, key)
            return row.state if row is not None else None

    async def rows(self, chat_id: str) -> builtins.list[SteeringQueueModel]:
        revision = self._revisions.get(chat_id, 0)
        cached = self._rows_cache.get(chat_id)
        if cached is not None and cached[0] == revision:
            return list(cached[1])
        async with self._sf() as session:
            rows = list(
                (
                    await session.scalars(
                        select(SteeringQueueModel)
                        .where(
                            SteeringQueueModel.chat_id == chat_id,
                            SteeringQueueModel.state.in_(("pending", "applied")),
                        )
                        .order_by(SteeringQueueModel.sequence)
                    )
                ).all()
            )
        # A mutation during the query invalidates this snapshot for the next
        # request. Only this Runtime owns writes to the delivery queue.
        self._rows_cache[chat_id] = (revision, rows)
        return list(rows)

    async def list(self, chat_id: str) -> builtins.list[dict]:
        return [self.view(row) for row in await self.rows(chat_id)]

    async def pending_chats(self) -> builtins.list[str]:
        async with self._sf() as session:
            return list(
                await session.scalars(
                    select(SteeringQueueModel.chat_id)
                    .join(ChatModel)
                    .where(
                        ChatModel.status == "active",
                        SteeringQueueModel.state.in_(("pending", "applied")),
                    )
                    .distinct()
                )
            )

    async def prepare_content(self, row: SteeringQueueModel, parts: builtins.list[dict]) -> None:
        """Publish canonical attachment metadata before finalizing a claim."""
        row.payload = {**row.payload, "steering_content_parts": parts}
        async with self._sf() as session:
            await session.execute(
                update(SteeringQueueModel)
                .where(
                    SteeringQueueModel.chat_id == row.chat_id,
                    SteeringQueueModel.id == row.id,
                )
                .values(payload=row.payload)
            )
            await session.commit()

        self._invalidate(row.chat_id)

    async def has_prepared_input(self, workspace_id: str, chat_id: str, message_id: str) -> bool:
        async with self._sf() as session:
            row = await session.scalar(
                select(SteeringQueueModel)
                .join(ChatModel)
                .where(
                    ChatModel.workspace_id == workspace_id,
                    SteeringQueueModel.chat_id == chat_id,
                    SteeringQueueModel.id == message_id,
                    SteeringQueueModel.state != "failed",
                )
            )
            return row is not None and bool(row.payload.get("steering_content_parts"))

    async def mark_failed(self, chat_id: str, steering_id: str) -> None:
        """Retain a rejected input's identity while removing it from delivery."""
        async with self._sf() as session:
            await session.execute(
                update(SteeringQueueModel)
                .where(
                    SteeringQueueModel.chat_id == chat_id,
                    SteeringQueueModel.id == steering_id,
                )
                .values(state="failed")
            )
            await session.commit()
        self._invalidate(chat_id)

    async def mark_applied(self, chat_id: str, ids: builtins.list[str]) -> None:
        async with self._sf() as session:
            await session.execute(
                update(SteeringQueueModel)
                .where(SteeringQueueModel.chat_id == chat_id, SteeringQueueModel.id.in_(ids))
                .values(state="applied")
            )
            await session.commit()
        self._invalidate(chat_id)

    async def acknowledge(self, chat_id: str, ids: builtins.list[str]) -> None:
        async with self._sf() as session:
            await session.execute(
                update(SteeringQueueModel)
                .where(SteeringQueueModel.chat_id == chat_id, SteeringQueueModel.id.in_(ids))
                .values(state="delivered")
            )
            await session.commit()
        self._invalidate(chat_id)
