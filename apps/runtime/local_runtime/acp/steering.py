"""Steered messages for an external agent's turn.

A message the user steers (or a task update the runtime steers) waits in the
chat's steering queue. A native turn applies it at its next model request; an
external agent gets it either way it can:

- pending when a turn starts (steered while no turn ran: the runtime's
  wakeup turn), it goes with the turn's prompt;
- steered while a turn runs, it goes to an agent that takes input mid-turn
  (Codex's ``turn/steer``) as soon as the agent can; for one that cannot, it
  waits for the next turn.

Each delivered message is shown live (``steering_applied``), saved in the
turn's history at the point it arrived (as the steering request a native turn
saves, so the transcript shows it and the queue sees it delivered), and then
acknowledged.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart

from local_runtime.chat.steering import steering_message, steering_record


def steering_text(row: Any) -> str:
    """What the agent reads for a steered row: the user's words, or the update's."""
    payload = row.payload
    if payload.get("steering_source") == "system":
        event = payload.get("runtime_event") or {}
        return str(payload.get("prompt") or event.get("summary") or "")
    return str(payload.get("prompt") or "")


@dataclass
class TurnSteering:
    """The steering one turn delivered, and where in its reply each arrived."""

    queue: Any
    chat_id: str
    publish: Callable[[dict[str, Any]], Awaitable[None]]
    # (row, length of the reply's text when it arrived).
    delivered: list[tuple[Any, int]] = field(default_factory=list)

    async def pending(self) -> list[Any]:
        if self.queue is None:
            return []
        taken = {row.id for row, _ in self.delivered}
        return [
            row
            for row in await self.queue.rows(self.chat_id)
            if row.state == "pending" and row.id not in taken
        ]

    async def deliver(self, rows: list[Any], at: int) -> None:
        """Mark rows delivered at this point of the reply, and show them."""
        if not rows:
            return
        self.delivered.extend((row, at) for row in rows)
        await self.queue.mark_applied(self.chat_id, [row.id for row in rows])
        for row in rows:
            await self.publish({"type": "steering_applied", "message": steering_record(row)})
        await self._publish_queue()

    def model_messages(self, text: str) -> list[ModelMessage]:
        """The turn's history: its reply, with each steered message where it arrived."""
        messages: list[ModelMessage] = []
        cursor = 0
        for row, at in sorted(self.delivered, key=lambda item: item[1]):
            if at > cursor:
                messages.append(ModelResponse(parts=[TextPart(text[cursor:at])]))
                cursor = at
            messages.append(steering_message(row))
        messages.append(ModelResponse(parts=[TextPart(text[cursor:])]))
        return messages

    async def acknowledge(self) -> dict[str, Any] | None:
        """Drop the delivered rows once the turn is saved; the queue's update to send."""
        if self.queue is None or not self.delivered:
            return None
        await self.queue.acknowledge(self.chat_id, [row.id for row, _ in self.delivered])
        return await self._queue_update()

    async def _queue_update(self) -> dict[str, Any]:
        return {
            "type": "steering_queue_updated",
            "steering_prompts": await self.queue.list(self.chat_id),
        }

    async def _publish_queue(self) -> None:
        await self.publish(await self._queue_update())
