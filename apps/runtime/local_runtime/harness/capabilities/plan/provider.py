"""Plan capability provider wiring."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.capabilities.plan.capability import PlanCapability
from local_runtime.harness.capabilities.registry import harness_capability
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.chat.message_store import MessageStore
from pydantic_ai.capabilities import AbstractCapability


@dataclass(frozen=True)
class PlanCapabilityContext:
    workspace_id: str | None = None
    chat_id: str | None = None
    plan_store: PlanStore | None = None
    meta_store: ChatMetaStore | None = None
    message_store: MessageStore | None = None
    expose_writer: bool = False


@harness_capability("plan")
def build_plan_capabilities(
    ctx: PlanCapabilityContext,
) -> Sequence[AbstractCapability[Any]]:
    return [
        PlanCapability(
            workspace_id=ctx.workspace_id,
            chat_id=ctx.chat_id,
            plan_store=ctx.plan_store,
            meta_store=ctx.meta_store,
            message_store=ctx.message_store,
            expose_writer=ctx.expose_writer,
        )
    ]
