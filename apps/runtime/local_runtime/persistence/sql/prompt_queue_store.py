"""SQLAlchemy-backed durable FIFO prompt queue."""

from __future__ import annotations

import builtins
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from cairnly_sdk.client.ws_protocol import PromptMessage, QueuedPrompt

from local_runtime.persistence.sql.models import PromptQueueModel
from local_runtime.persistence.sql.results import affected_rows

type PromptRemovalHook = Callable[[AsyncSession, str, str], Awaitable[None]]

# A wakeup the Runtime queued for itself, such as a worker update, rather than
# a person's message.
_RUNTIME_WAKEUP = func.json_extract(PromptQueueModel.payload, "$.runtime_event").is_not(None)


class SqlitePromptQueueStore:
    """Per-chat FIFO. In chats ``people_first`` selects, people's messages run
    before waiting Runtime wakeups, which keep their own order. With
    ``combine_wakeups``, a wakeup that starts there takes the ones waiting
    behind it, up to ``combined_chars`` of prompt, so they share one turn."""

    def __init__(
        self, session_factory: async_sessionmaker[AsyncSession], *, on_removed: PromptRemovalHook | None = None,
        people_first: Callable[[str], bool] = lambda _chat_id: False,
        combine_wakeups: Callable[[builtins.list[str]], str] | None = None, combined_chars: int = 96_000,
    ) -> None:
        self._sf = session_factory
        self.on_removed = on_removed
        self.people_first = people_first
        self.combine_wakeups = combine_wakeups
        self.combined_chars = combined_chars

    def _order(self, chat_id: str) -> tuple[Any, ...]:
        if self.people_first(chat_id):
            return (_RUNTIME_WAKEUP.asc(), PromptQueueModel.sequence.asc())
        return (PromptQueueModel.sequence.asc(),)

    @staticmethod
    def _to_item(model: PromptQueueModel, *, position: int) -> QueuedPrompt:
        payload = model.payload if isinstance(model.payload, dict) else {}
        return QueuedPrompt(
            queue_id=model.id,
            chat_id=model.chat_id,
            submission_id=(
                str(payload["submission_id"]) if payload.get("submission_id") is not None else None
            ),
            submission_payload_hash=(
                str(payload["submission_payload_hash"])
                if payload.get("submission_payload_hash") is not None
                else None
            ),
            prompt=str(payload.get("prompt") or ""),
            runtime_event=payload.get("runtime_event"),
            mode=str(payload.get("mode") or "append"),
            parent_message_id=(
                str(payload["parent_message_id"])
                if payload.get("parent_message_id") is not None
                else None
            ),
            service=(str(payload["service"]) if payload.get("service") is not None else None),
            harness_mode=(
                str(payload["harness_mode"]) if payload.get("harness_mode") is not None else None
            ),
            llm_id=(str(payload["llm_id"]) if payload.get("llm_id") is not None else None),
            extra_tool_server_ids=[
                str(value) for value in payload.get("extra_tool_server_ids") or []
            ],
            image_urls=[str(value) for value in payload.get("image_urls") or []],
            scratch_draft_id=(
                str(payload["scratch_draft_id"])
                if payload.get("scratch_draft_id") is not None
                else None
            ),
            scratch_refs=list(payload.get("scratch_refs") or []),
            created_at=model.created_at,
            position=position,
            state="starting" if model.state == "starting" else "queued",
        )

    async def enqueue(self, message: PromptMessage) -> QueuedPrompt:
        async with self._sf() as session:
            result = await session.execute(
                select(func.max(PromptQueueModel.sequence)).where(
                    PromptQueueModel.chat_id == message.chat_id
                )
            )
            sequence = int(result.scalar_one_or_none() or 0) + 1
            payload = message.model_dump(mode="json")
            payload["submission_payload_hash"] = message.submission_payload_hash()
            model = PromptQueueModel(
                id=message.queue_id or f"queue_{uuid.uuid4().hex[:16]}",
                chat_id=message.chat_id,
                sequence=sequence,
                payload=payload,
                state="queued",
                created_at=datetime.now(UTC).isoformat(),
            )
            # The new row is the newest, so only a person's message jumping
            # waiting wakeups changes how many items run first.
            jumps = message.runtime_event is None and self.people_first(message.chat_id)
            ahead = await session.scalar(
                select(func.count()).where(
                    PromptQueueModel.chat_id == message.chat_id,
                    PromptQueueModel.state == "queued",
                    PromptQueueModel.sequence < sequence,
                    *((~_RUNTIME_WAKEUP,) if jumps else ()),
                )
            )
            session.add(model)
            # Built from the row this transaction writes: once committed, a
            # Desktop remove or a start's claim may take it before any re-read.
            item = self._to_item(model, position=int(ahead or 0) + 1)
            await session.commit()
        return item

    async def list(self, chat_id: str) -> builtins.list[QueuedPrompt]:
        async with self._sf() as session:
            result = await session.execute(
                select(PromptQueueModel)
                .where(
                    PromptQueueModel.chat_id == chat_id,
                    PromptQueueModel.state == "queued",
                )
                .order_by(*self._order(chat_id))
            )
            models = list(result.scalars().all())
        return [self._to_item(model, position=index) for index, model in enumerate(models, start=1)]

    async def claim_next(self, chat_id: str, stream_id: str | None) -> QueuedPrompt | None:
        """Atomically move the next waiting item into the starting state."""
        async with self._sf() as session:
            result = await session.execute(
                select(PromptQueueModel)
                .where(
                    PromptQueueModel.chat_id == chat_id,
                    PromptQueueModel.state == "queued",
                )
                .order_by(*self._order(chat_id))
                .limit(1)
            )
            model = result.scalar_one_or_none()
            if model is None:
                return None
            claimed_at = datetime.now(UTC).isoformat()
            claimed = await session.execute(
                update(PromptQueueModel)
                .where(
                    PromptQueueModel.id == model.id,
                    PromptQueueModel.state == "queued",
                )
                .values(
                    state="starting",
                    claimed_at=claimed_at,
                    stream_id=stream_id,
                )
            )
            if not affected_rows(claimed):
                await session.rollback()
                return None
            await self._absorb_waiting_wakeups(session, model)
            await session.commit()
            await session.refresh(model)
            return self._to_item(model, position=1)

    async def _absorb_waiting_wakeups(self, session: AsyncSession, model: PromptQueueModel) -> None:
        payload = model.payload if isinstance(model.payload, dict) else {}
        if self.combine_wakeups is None or not payload.get("runtime_event") or not self.people_first(model.chat_id):
            return
        waiting = (await session.execute(
            select(PromptQueueModel).where(
                PromptQueueModel.chat_id == model.chat_id, PromptQueueModel.state == "queued",
                PromptQueueModel.id != model.id, _RUNTIME_WAKEUP,
            ).order_by(PromptQueueModel.sequence.asc())
        )).scalars().all()
        prompts, absorbed = [str(payload.get("prompt") or "")], []
        for other in waiting:
            prompt = str((other.payload or {}).get("prompt") or "")
            if sum(map(len, prompts)) + len(prompt) > self.combined_chars:
                break
            prompts.append(prompt)
            absorbed.append(other.id)
        if not absorbed:
            return
        await session.execute(
            update(PromptQueueModel).where(PromptQueueModel.id == model.id)
            .values(payload={**payload, "prompt": self.combine_wakeups(prompts)})
        )
        await session.execute(delete(PromptQueueModel).where(
            PromptQueueModel.id.in_(absorbed), PromptQueueModel.state == "queued",
        ))

    async def get_claimed(self, chat_id: str) -> QueuedPrompt | None:
        async with self._sf() as session:
            result = await session.execute(
                select(PromptQueueModel)
                .where(
                    PromptQueueModel.chat_id == chat_id,
                    PromptQueueModel.state == "starting",
                )
                .order_by(PromptQueueModel.sequence.asc())
                .limit(1)
            )
            model = result.scalar_one_or_none()
        return self._to_item(model, position=0) if model is not None else None

    async def queued_chat_ids(self) -> set[str]:
        """Chats with prompts still waiting, for restart recovery."""
        async with self._sf() as session:
            result = await session.execute(
                select(PromptQueueModel.chat_id)
                .where(PromptQueueModel.state == "queued")
                .distinct()
            )
            return set(result.scalars().all())

    async def list_claimed(self) -> builtins.list[QueuedPrompt]:
        async with self._sf() as session:
            result = await session.execute(
                select(PromptQueueModel)
                .where(PromptQueueModel.state == "starting")
                .order_by(
                    PromptQueueModel.chat_id.asc(),
                    PromptQueueModel.sequence.asc(),
                )
            )
            models = list(result.scalars().all())
        return [self._to_item(model, position=0) for model in models]

    async def release_claim(self, chat_id: str, queue_id: str) -> bool:
        async with self._sf() as session:
            result = await session.execute(
                update(PromptQueueModel)
                .where(
                    PromptQueueModel.chat_id == chat_id,
                    PromptQueueModel.id == queue_id,
                    PromptQueueModel.state == "starting",
                )
                .values(state="queued", claimed_at=None, stream_id=None)
            )
            await session.commit()
            return bool(affected_rows(result))

    async def complete_claim(self, chat_id: str, queue_id: str) -> bool:
        async with self._sf() as session:
            result = await session.execute(
                delete(PromptQueueModel).where(
                    PromptQueueModel.chat_id == chat_id,
                    PromptQueueModel.id == queue_id,
                    PromptQueueModel.state == "starting",
                )
            )
            await session.commit()
            return bool(affected_rows(result))

    async def remove(self, chat_id: str, queue_id: str) -> bool:
        async with self._sf() as session:
            on_removed = self.on_removed
            submission_id = await session.scalar(select(
                PromptQueueModel.payload["submission_id"].as_string(),
            ).where(
                PromptQueueModel.chat_id == chat_id,
                PromptQueueModel.id == queue_id,
                PromptQueueModel.state == "queued",
            )) if on_removed is not None else None
            identity = (PromptQueueModel.payload["submission_id"].as_string() == submission_id,) if on_removed is not None else ()
            if queue_id.startswith("external:"):
                # Keep an integration retry from resurrecting a message removed
                # on Desktop before its completion reaches the provider inbox.
                result = await session.execute(
                    update(PromptQueueModel)
                    .where(
                        PromptQueueModel.chat_id == chat_id,
                        PromptQueueModel.id == queue_id,
                        PromptQueueModel.state == "queued",
                        *identity,
                    )
                    .values(state="removed")
                )
            else:
                result = await session.execute(
                    delete(PromptQueueModel).where(
                        PromptQueueModel.chat_id == chat_id,
                        PromptQueueModel.id == queue_id,
                        PromptQueueModel.state == "queued",
                        *identity,
                    )
                )
            removed = bool(affected_rows(result))
            if removed and submission_id is not None and on_removed is not None:
                # The guarded DML must succeed first: a starting claim or a
                # replacement input wins the race. A hook failure rolls back both.
                await on_removed(session, chat_id, str(submission_id))
            await session.commit()
            return removed

    async def was_removed(self, chat_id: str, submission_id: str) -> bool:
        async with self._sf() as session:
            return (
                await session.scalar(
                    select(PromptQueueModel.id)
                    .where(
                        PromptQueueModel.chat_id == chat_id,
                        PromptQueueModel.state == "removed",
                        PromptQueueModel.payload["submission_id"].as_string() == submission_id,
                    )
                    .limit(1)
                )
                is not None
            )
