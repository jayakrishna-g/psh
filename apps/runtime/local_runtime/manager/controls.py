"""Worker-only controls layered over the ordinary Runtime transport paths."""

from __future__ import annotations

import hashlib
import json
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Literal

from sqlalchemy import func, select
from cairnly_sdk.client.ws_protocol import PromptMessage

from local_runtime.chat.goal.models import DEFAULT_MAX_ROUNDS, GoalPhase, GoalRecord
from local_runtime.chat.goal.store import StaleGoalRevision
from local_runtime.persistence.sql.models import RuntimeMetadataModel

if TYPE_CHECKING:
    from local_runtime.manager.service import ManagerService
    from local_runtime.runtime.socket_server import RuntimeSocketIOServer

Delivery = Literal["auto", "queue", "steer"]


class WorkerControls:
    def __init__(self, service: ManagerService) -> None:
        self.service = service
        self.runtime = service.runtime
        self._submit: Callable[..., Awaitable[dict[str, Any]]] | None = None
        self._steer: Callable[..., Awaitable[dict[str, Any]]] | None = None
        self._answer: Callable[..., Awaitable[dict[str, Any]]] | None = None
        self._active: Callable[[str], bool] = lambda _chat_id: False
        self._inflight_answers: set[str] = set()

    def bind(self, server: RuntimeSocketIOServer) -> None:
        if server.manager is not self.runtime:
            raise ValueError("Worker controls must bind to their own Runtime.")
        self._submit = server.submit_managed_prompt
        self._steer = server.steer_managed_prompt
        self._answer = server.answer_managed_elicitation
        self._active = lambda chat_id: chat_id in server._active_chats

    def _require_bound(self) -> None:
        if self._submit is None or self._steer is None or self._answer is None:
            raise RuntimeError("Runtime worker dispatcher is unavailable.")

    @property
    def is_bound(self) -> bool:
        return self._submit is not None and self._steer is not None and self._answer is not None

    @staticmethod
    def _message(chat_id: str, prompt: str, submission_id: str, delivery: Delivery) -> None:
        if delivery not in {"auto", "queue", "steer"}:
            raise ValueError("Worker delivery must be auto, queue, or steer.")
        if not submission_id or not prompt.strip():
            raise ValueError("Worker dispatch requires a stable submission ID and a nonempty prompt.")
        PromptMessage(chat_id=chat_id, prompt=prompt, enqueue=True, submission_id=submission_id)

    @asynccontextmanager
    async def _worker_scope(self, user_id: str, chat_id: str) -> AsyncGenerator[None, None]:
        self.service._mutating()
        _, workspace_id = await self.service._worker(user_id, chat_id)
        async with self.runtime.workspace_lifecycle_lock(workspace_id):
            self.service._mutating()
            _, current_workspace = await self.service._worker(user_id, chat_id)
            if current_workspace != workspace_id:
                raise PermissionError("Worker workspace changed.")
            yield

    async def send(
        self, user_id: str, chat_id: str, prompt: str, *,
        submission_id: str, delivery: Delivery = "auto",
    ) -> dict[str, Any]:
        self.service._mutating()
        self._require_bound()
        self._message(chat_id, prompt, submission_id, delivery)
        await self.service._worker(user_id, chat_id)
        submit, steer = self._submit, self._steer
        assert submit is not None and steer is not None
        was_active = self._active(chat_id)
        ack = await submit(chat_id, prompt, submission_id)
        result = {**ack, "submission_id": submission_id,
                  "delivery": ack.get("disposition") if ack.get("accepted") else "rejected"}
        item = ack.get("queue_item")
        if was_active and ack.get("accepted") and delivery != "queue" and ack.get("disposition") == "queued" and item:
            # Admission is already durable. A later steering refusal must keep
            # that accepted identity so its pre-registered watch remains valid.
            try:
                outcome = await steer(
                    chat_id, item["queue_id"],
                    promotion_scope=lambda: self._worker_scope(user_id, chat_id),
                )
            except (PermissionError, KeyError):
                outcome = {"steered": False, "reason": "worker_unavailable"}
            except Exception as exc:
                outcome = {"steered": False, "reason": "unavailable", "error": str(exc)}
            result["steering"] = outcome
            if outcome.get("steered"):
                result["delivery"] = "steered"
        return result

    async def answer(
        self, user_id: str, chat_id: str, request_id: str,
        content: dict[str, Any] | None = None, *,
        answers: dict[str, list[str]] | None = None,
        action: Literal["accept", "decline", "cancel"] = "accept",
    ) -> dict[str, Any]:
        self.service._mutating()
        self._require_bound()
        await self.service._worker(user_id, chat_id)
        answer = self._answer
        assert answer is not None
        return await answer(
            chat_id, request_id, content, answers=answers, action=action,
            response_scope=lambda: self._worker_scope(user_id, chat_id),
            persist_intent=lambda intent: self._persist_answer(user_id, intent),
            delivery_complete=self._finish_answer,
        )

    @staticmethod
    def _answer_prefix(user_id: str) -> str:
        return "manager-worker-answer:" + hashlib.sha256(user_id.encode()).hexdigest() + ":"

    async def _persist_answer(self, user_id: str, intent: dict[str, Any]) -> dict[str, Any]:
        identity = [intent[name] for name in ("chat_id", "stream_id", "request_id", "nonce")]
        key = self._answer_prefix(user_id) + hashlib.sha256(json.dumps(identity).encode()).hexdigest()
        payload = {"user_id": user_id, **intent}
        async with self.runtime.session_factory() as session:
            row = await session.get(RuntimeMetadataModel, key)
            if row is not None:
                stored = json.loads(row.value)
                if stored["intent"] != payload:
                    raise ValueError("A different answer is already saved for this question.")
                if stored["state"] == "delivered" or key in self._inflight_answers:
                    return {"intent_id": key, "schedule": False, "state": stored["state"]}
            else:
                row = RuntimeMetadataModel(key=key, value="")
                session.add(row)
            row.value = json.dumps({"state": "pending", "intent": payload})
            row.updated_at = datetime.now(UTC).isoformat()
            await session.commit()
        self._inflight_answers.add(key)
        return {"intent_id": key, "schedule": True, "state": "pending"}

    async def _finish_answer(self, key: str, state: str, error: str | None = None) -> None:
        try:
            async with self.runtime.session_factory() as session:
                row = await session.get(RuntimeMetadataModel, key)
                if row is not None:
                    saved = json.loads(row.value)
                    saved.update(state=state, error=error)
                    row.value = json.dumps(saved)
                    row.updated_at = datetime.now(UTC).isoformat()
                    await session.commit()
        finally:
            self._inflight_answers.discard(key)

    async def recover_answers(self) -> dict[str, int]:
        """Called by the parent's recovery hook; owns no timer or model turn."""
        counts = {"scheduled": 0, "stale": 0, "blocked": 0}
        if not self.is_bound:
            return counts
        user_id, _ = await self.runtime.auth.effective_identity()
        async with self.runtime.session_factory() as session:
            rows = (await session.scalars(select(RuntimeMetadataModel).where(
                RuntimeMetadataModel.key.startswith(self._answer_prefix(user_id)),
                func.json_extract(RuntimeMetadataModel.value, "$.state") == "pending",
            ).order_by(RuntimeMetadataModel.updated_at).limit(128))).all()
            pending = [(row.key, json.loads(row.value)["intent"]) for row in rows]
        answer = self._answer
        assert answer is not None
        for key, intent in pending:
            if key in self._inflight_answers or intent.get("user_id") != user_id:
                continue

            async def receipt(_intent: dict[str, Any], intent_key: str = key) -> dict[str, Any]:
                self._inflight_answers.add(intent_key)
                return {"intent_id": intent_key, "schedule": True, "state": "pending"}

            try:
                result = await answer(
                    intent["chat_id"], intent["request_id"], intent["content"],
                    answers=intent["answers"], action=intent["action"],
                    expected_stream_id=intent["stream_id"], expected_nonce=intent["nonce"],
                    response_scope=lambda chat_id=intent["chat_id"]: self._worker_scope(user_id, chat_id),
                    persist_intent=receipt, delivery_complete=self._finish_answer,
                )
                counts["scheduled"] += result["status"] == "scheduled"
            except (PermissionError, KeyError) as exc:
                await self._finish_answer(key, "blocked", str(exc))
                counts["blocked"] += 1
            except ValueError as exc:
                await self._finish_answer(key, "stale", str(exc))
                counts["stale"] += 1
        return counts

    async def start_goal(
        self, user_id: str, chat_id: str, condition: str, *,
        submission_id: str, max_rounds: int | None = DEFAULT_MAX_ROUNDS,
        max_tokens: int | None = None, delivery: Delivery = "auto",
    ) -> dict[str, Any]:
        self.service._mutating()
        self._require_bound()
        self._message(chat_id, condition, submission_id, delivery)
        async with self._worker_scope(user_id, chat_id):
            record = await self.runtime.set_goal(
                chat_id, condition, max_rounds=max_rounds, max_tokens=max_tokens,
            )
            goal = await self.runtime.goal_status_payload(record, chat_id)
        try:
            result = await self.send(
                user_id, chat_id, record.objective, submission_id=submission_id, delivery=delivery,
            )
        except Exception as exc:
            # The transport may have committed before losing its answer. Keep
            # the goal and the caller's watch identity for an explicit review.
            return {"accepted": None, "status": "needs_review", "needs_review": True,
                    "submission_id": submission_id, "goal": goal, "error": str(exc)}
        if result.get("accepted") is False:
            try:
                paused, cleanup = await self._pause_rejected_goal(chat_id, record)
                result["goal_cleanup"] = cleanup
                if paused is not None and paused.id == record.id:
                    goal = await self.runtime.goal_status_payload(paused, chat_id)
                if cleanup == "needs_review":
                    result["needs_review"] = True
            except Exception as exc:
                result.update(needs_review=True, goal_cleanup="needs_review", cleanup_error=str(exc))
        return {**result, "goal": goal}

    async def _pause_rejected_goal(self, chat_id: str, created: GoalRecord) -> tuple[GoalRecord | None, str]:
        for _attempt in range(3):
            current = await self.runtime.get_goal(chat_id)
            if current is None or current.id != created.id:
                return current, "superseded"
            if current.phase is not GoalPhase.ACTIVE:
                return current, "unchanged"
            try:
                paused = await self.runtime.goal_store.put(
                    chat_id, current.next_revision(phase=GoalPhase.PAUSED),
                    expect_revision=current.revision,
                )
            except StaleGoalRevision:
                continue
            # No await between the successful identity/revision CAS and
            # disarming: another goal cannot be installed in that interval.
            self.runtime._disarm_goal(chat_id)
            return paused, "paused"
        return None, "needs_review"
