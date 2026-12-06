"""Which agent runs a worker: Cairnly, or an agent the user enabled in Settings › Agents.

Space Assistant itself always runs on Cairnly; only its workers change agent. A worker
on another agent works as a chat switched in the composer does: its next turn
starts that agent, handed the conversation so far.
"""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any, Literal

if TYPE_CHECKING:
    from local_runtime.acp.registry import HarnessDescriptor, HarnessRegistry
    from local_runtime.schemas.common import ComposerPreferences

WorkerMode = Literal["auto", "plan", "edit", "dangerous-edit"]


def resolve_worker_mode(mode: str, harness_id: str = "cairnly") -> tuple[str, bool]:
    """The composer's ``mode`` and ``auto_mode`` for a worker mode on an agent."""
    if mode not in {"auto", "plan", "edit", "dangerous-edit"}:
        raise ValueError("Choose Auto, Plan, Edit, or Full Access for a worker")
    if harness_id != "cairnly":
        # Another agent reviews its own actions in its default mode, and Cairnly's
        # Plan is the agent's planning mode; Cairnly's approval modes do not apply.
        if mode not in {"auto", "plan"}:
            raise ValueError("A worker on another agent runs in Auto (the agent's own default) or Plan")
        return ("plan" if mode == "plan" else "edit"), False
    return ("edit", True) if mode == "auto" else (mode, False)


async def worker_agents(registry: HarnessRegistry) -> list[dict[str, Any]]:
    """Cairnly and every agent enabled in Settings › Agents, as the composer offers them."""
    return [
        {"id": item.id, "label": item.label, "available": item.available, "reason": item.reason,
         "goals": item.id == "cairnly"}
        for item in await asyncio.to_thread(registry.list)
    ]


async def checked_agent(registry: HarnessRegistry, harness_id: str) -> HarnessDescriptor:
    choice = next((item for item in await asyncio.to_thread(registry.list) if item.id == harness_id), None)
    if choice is None:
        raise ValueError("Unknown agent; choose one listed by manager_list_agents")
    if not choice.available:
        raise ValueError(choice.reason or f"{choice.label} is not installed on this Space")
    return choice


def on_agent(preferences: ComposerPreferences, harness_id: str, mode: str) -> ComposerPreferences:
    """``preferences`` for a worker running on ``harness_id`` in ``mode``."""
    harness_mode, automatic = resolve_worker_mode(mode, harness_id)
    update: dict[str, Any] = {"harness_id": harness_id, "mode": harness_mode, "auto_mode": automatic}
    if harness_id != preferences.harness_id:
        # Option ids belong to one agent, so another starts from its own
        # defaults, as a switch in the composer does.
        update |= {"harness_options": {}, "incognito": False}
    return preferences.model_copy(update=update)
