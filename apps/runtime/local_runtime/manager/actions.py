"""Durable, at-most-once management actions. No project execution lives here."""
from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from functools import wraps
from typing import TYPE_CHECKING, Any, Protocol

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from local_runtime.persistence.sql.models import RuntimeMetadataModel

if TYPE_CHECKING:
    from local_runtime.manager.service import ManagerService

type Action = Callable[..., Awaitable[dict[str, Any]]]


class ActionRefused(ValueError):
    """A preflight said no and nothing changed, so the same action can be tried again."""


class _ActionFunction(Protocol):
    @property
    def __name__(self) -> str: ...

    def __call__(self, *args: Any, **kwargs: Any) -> Awaitable[dict[str, Any]]: ...


def managed_action(function: _ActionFunction) -> Action:
    signature = inspect.signature(function)

    @wraps(function)
    async def tracked(self: ManagerService, user_id: str, *args: Any, action_id: str | None = None, **kwargs: Any) -> dict[str, Any]:
        self._mutating()
        await self.require_enabled(user_id)
        identifier = action_id or uuid.uuid4().hex
        # Coordinator tools prefix model-chosen IDs with their source request.
        if not identifier.strip() or len(identifier) > 512:
            raise ValueError("Action ID must contain 1 to 512 characters")
        bound = signature.bind(self, user_id, *args, **kwargs)
        bound.apply_defaults()
        arguments = {key: value for key, value in bound.arguments.items() if key not in {"self", "user_id"}}
        digest = hashlib.sha256(json.dumps(arguments, sort_keys=True).encode()).hexdigest()
        operation = function.__name__
        prefix = f"manager-action:{self.chat_id(user_id)}:"
        key = prefix + hashlib.sha256(identifier.encode()).hexdigest()
        # Only retries of this user's same action wait for its outcome. Slow
        # work must not delay unrelated dispatches or worker stop requests.
        # The local reference retains this weakly registered lock for waiters;
        # completed actions leave no process-lifetime lock catalog behind.
        lock = self._action_locks.setdefault(key, asyncio.Lock())
        async with lock:
            # Login or the experiment setting may have changed while waiting.
            await self.require_enabled(user_id)
            async with self.runtime.session_factory() as session:
                existing = await session.get(RuntimeMetadataModel, key)
                if existing:
                    return _replay(json.loads(existing.value), operation, digest)
                receipt = {
                    "action_id": identifier, "operation": operation, "fingerprint": digest,
                    "state": "running", "created_at": datetime.now(UTC).isoformat(),
                    "target": {key: value for key, value in arguments.items() if key in {
                        "workspace_id", "source_workspace_id", "chat_id", "path", "title", "name",
                    }},
                }
                session.add(RuntimeMetadataModel(key=key, value=json.dumps(receipt)))
                try:
                    await session.commit()
                except IntegrityError:
                    await session.rollback()
                    existing = await session.get(RuntimeMetadataModel, key)
                    if existing is None:
                        raise
                    return _replay(json.loads(existing.value), operation, digest)
            self._active_actions.add(key)
            try:
                result = await function(self, user_id, *args, **kwargs)
            except ActionRefused:
                await _forget(self, key)
                raise
            except BaseException as error:
                receipt["state"] = "needs_review"
                receipt["error"] = "Operation did not finish. Inspect the target before attempting a new action."
                # A cancellation can happen after a side effect committed. Never
                # turn an interrupted operation into an implicit retry.
                saving = asyncio.create_task(_save(self, key, receipt))
                while not saving.done():
                    try:
                        await asyncio.shield(saving)
                    except asyncio.CancelledError:
                        # Stop and shutdown can cancel independently. Keep the
                        # receipt writer owned until it finishes before releasing
                        # this action's lock or closing the Runtime database.
                        continue
                saving.result()
                raise error
            else:
                receipt["state"] = (
                    "needs_review" if result.get("needs_review") else
                    "rejected" if operation in {"send_message", "start_goal"} and result.get("accepted") is False else "succeeded"
                )
                receipt["result"] = result
                await _save(self, key, receipt)
                return result
            finally:
                self._active_actions.discard(key)

    return tracked


def _replay(receipt: dict[str, Any], operation: str, digest: str) -> dict[str, Any]:
    if receipt["operation"] != operation or receipt["fingerprint"] != digest:
        raise ValueError("Action ID was already used with different arguments or operation")
    if receipt["state"] in {"succeeded", "rejected"}:
        return receipt["result"]
    raise ValueError("Action outcome needs review; inspect the target and action receipt before retrying")


async def _forget(service: ManagerService, key: str) -> None:
    async with service.runtime.session_factory() as session:
        row = await session.get(RuntimeMetadataModel, key)
        if row is not None:
            await session.delete(row)
            await session.commit()


async def _save(service: ManagerService, key: str, receipt: dict[str, Any]) -> None:
    receipt["updated_at"] = datetime.now(UTC).isoformat()
    async with service.runtime.session_factory() as session:
        row = await session.get(RuntimeMetadataModel, key)
        row.value = json.dumps(receipt)
        row.updated_at = receipt["updated_at"]
        await session.commit()


async def list_actions(service: ManagerService, user_id: str, *, limit: int = 20, offset: int = 0) -> dict[str, Any]:
    await service.require_enabled(user_id)
    if not 1 <= limit <= 100 or offset < 0:
        raise ValueError("Action page requires limit 1 to 100 and a nonnegative offset")
    async with service.runtime.session_factory() as session:
        rows = (await session.scalars(select(RuntimeMetadataModel).where(
            RuntimeMetadataModel.key.startswith(f"manager-action:{service.chat_id(user_id)}:")
        ).order_by(RuntimeMetadataModel.updated_at.desc(), RuntimeMetadataModel.key).limit(limit + 1).offset(offset))).all()
    receipts = []
    for row in rows[:limit]:
        receipt = json.loads(row.value)
        receipt.pop("fingerprint", None)
        if receipt["state"] == "running" and row.key not in service._active_actions:
            receipt["state"] = "needs_review"
        receipts.append(receipt)
    return {"actions": receipts, "next_offset": offset + limit if len(rows) > limit else None}
