"""Per-chat plan tools."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import structlog
from local_runtime.harness.capabilities.plan.events import emit_plan_saved
from local_runtime.harness.deps import HarnessDeps
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.chat.message_store import MessageStore
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset

logger = structlog.get_logger(__name__)


@dataclass
class PlanCapability(AbstractCapability[HarnessDeps]):
    """Per-chat plan tools.

    Plan mode exposes ``write_plan`` / ``edit_plan``; edit modes can only read
    the active plan and list historical plans.
    """

    workspace_id: str | None = None
    chat_id: str | None = None
    plan_store: PlanStore | None = None
    meta_store: ChatMetaStore | None = None
    message_store: MessageStore | None = None
    expose_writer: bool = False

    _toolset: FunctionToolset[Any] | None = field(default=None, init=False, repr=False)

    def __post_init__(self) -> None:
        tools = FunctionToolset[Any](id="plan")
        plan_store = self.plan_store
        meta_store = self.meta_store
        message_store = self.message_store
        workspace_id = self.workspace_id
        chat_id = self.chat_id

        @tools.tool_plain
        def read_active_plan() -> str:
            """Return the active plan content, or a notice when absent."""
            if plan_store is None or meta_store is None or chat_id is None:
                return "No plan store configured."
            assert workspace_id is not None
            meta = meta_store.load(workspace_id=workspace_id, chat_id=chat_id)
            if not meta.active_plan:
                return "No active plan for this chat. The user can ask to switch to plan mode and we'll draft one."
            plan = plan_store.read(
                workspace_id=workspace_id,
                chat_id=chat_id,
                slug=meta.active_plan,
            )
            if plan is None:
                return f"Active plan {meta.active_plan!r} is referenced in meta.json but the file is missing."
            return plan.content

        @tools.tool_plain
        def list_plans() -> str:
            """List every plan slug for this chat."""
            if plan_store is None or chat_id is None:
                return "No plan store configured."
            assert workspace_id is not None
            slugs = plan_store.list_slugs(
                workspace_id=workspace_id, chat_id=chat_id
            )
            if not slugs:
                return "No plans yet."
            active = (
                meta_store.load(workspace_id=workspace_id, chat_id=chat_id).active_plan
                if meta_store is not None
                else None
            )
            return "\n".join(
                f"{'* ' if slug == active else '  '}{slug}" for slug in slugs
            )

        if self.expose_writer:

            async def _publish_plan(plan: Any) -> None:
                assert workspace_id is not None
                assert chat_id is not None
                assert meta_store is not None
                meta_store.set_active_plan(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                    slug=plan.slug,
                )
                meta_store.set_pending_plan(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                    slug=plan.slug,
                )
                if message_store is not None:
                    try:
                        await message_store.append_plan_saved(
                            workspace_id=workspace_id,
                            chat_id=chat_id,
                            slug=plan.slug,
                            name=plan.name,
                            content=plan.content,
                        )
                    except Exception:
                        logger.warning(
                            "Failed to persist plan_saved JSONL line",
                            slug=plan.slug,
                            exc_info=True,
                        )
                await emit_plan_saved(
                    {
                        "workspace_id": workspace_id,
                        "chat_id": chat_id,
                        "plan_slug": plan.slug,
                        "plan_name": plan.name,
                        "content": plan.content,
                        "harness_id": "cairnly",
                        "is_active": True,
                    }
                )

            @tools.tool_plain
            async def write_plan(name: str, content: str = "") -> str:
                """Persist a plan and mark it active."""
                if plan_store is None or meta_store is None or chat_id is None:
                    return "No plan store configured."
                assert workspace_id is not None
                plan = plan_store.write(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                    name=name,
                    content=content,
                )
                await _publish_plan(plan)
                if not content.strip():
                    return (
                        f"Stub plan {plan.slug!r} created. Use "
                        f"`edit_plan({plan.slug!r}, old_string, new_string)` "
                        "to fill in sections incrementally."
                    )
                return (
                    f"Plan saved as {plan.slug!r} and marked active. "
                    "The user will see it next; they can accept it "
                    "(which switches to edit mode) or request changes."
                )

            @tools.tool_plain
            async def edit_plan(
                slug: str,
                old_string: str,
                new_string: str,
                replace_all: bool = False,
            ) -> str:
                """Surgical string-replacement edit on an existing plan file."""
                if plan_store is None or chat_id is None:
                    return "No plan store configured."
                assert workspace_id is not None
                try:
                    plan = plan_store.edit(
                        workspace_id=workspace_id,
                        chat_id=chat_id,
                        slug=slug,
                        old_string=old_string,
                        new_string=new_string,
                        replace_all=replace_all,
                    )
                except KeyError as exc:
                    return str(exc) or f"plan {slug!r} not found"
                except ValueError as exc:
                    return str(exc)
                await _publish_plan(plan)
                return f"Edited plan {plan.slug!r}."

        self._toolset = tools

    def get_serialization_name(self) -> str:  # pragma: no cover
        return "PlanCapability"

    def get_toolset(self) -> AbstractToolset[Any] | None:
        return self._toolset
