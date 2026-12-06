"""A plan an external agent proposes, shown in Cairnly's plan card.

Claude's and Qoder's ExitPlanMode, and Codex's plan in its Plan mode, carry
the plan as markdown. It is saved as Cairnly's own ``write_plan`` saves one: in
the chat's plans folder, active and waiting for review, with a ``plan_saved``
line in the transcript and a ``plan_saved`` event, so the plan pill offers
Accept (out of Plan mode, "Start working on it") or changes.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore

DEFAULT_PLAN_NAME = "Plan"
_MAX_NAME_CHARS = 80

# What the agent is told once its plan is shown, in place of leaving Plan mode.
PLAN_SHOWN = (
    "Cairnly showed your plan to the user for review. Stop here and end your turn: "
    "they will accept it, which takes you out of plan mode, or ask for changes."
)


# Where Claude Code (``~/.claude/plans``) and Qoder (``~/.qoder/plans``) keep
# the plan they write in plan mode, before ExitPlanMode.
_PLAN_FILE_TOOLS = frozenset({"Write", "Edit", "MultiEdit"})


def plan_file(tool: str, args: dict[str, Any]) -> str | None:
    """The plan file this tool call writes, when it writes one."""
    path = args.get("file_path")
    if tool not in _PLAN_FILE_TOOLS or not isinstance(path, str):
        return None
    parts = Path(path).parts
    return path if path.endswith(".md") and "plans" in parts[:-1] else None


def exit_plan_text(args: dict[str, Any], written: str | None) -> str:
    """The plan ExitPlanMode presents: given inline, or in the file the agent wrote."""
    inline = args.get("plan")
    if isinstance(inline, str) and inline.strip():
        return inline
    for path in (args.get("planFilePath"), args.get("plan_file_path"), written):
        if isinstance(path, str) and path:
            try:
                return Path(path).expanduser().read_text(encoding="utf-8")
            except OSError:
                continue
    return ""


def plan_title(markdown: str) -> tuple[str, str]:
    """The plan's name (its first heading, else its first line) and the rest of it."""
    lines = markdown.strip().splitlines()
    for index, line in enumerate(lines):
        if not line.strip():
            continue
        if line.lstrip().startswith("#"):
            name = line.lstrip("# ").strip().removeprefix("Plan:").strip()
            body = "\n".join(lines[index + 1 :]).strip()
            return (name[:_MAX_NAME_CHARS] or DEFAULT_PLAN_NAME), body
        return DEFAULT_PLAN_NAME, markdown.strip()
    return DEFAULT_PLAN_NAME, ""


async def accepted_plan(
    *, workspace_id: str, chat_id: str, meta_store: Any
) -> tuple[str, str] | None:
    """The slug and text of a plan the user accepted for this turn to carry out."""

    def read() -> tuple[str, str] | None:
        meta = meta_store.load(workspace_id=workspace_id, chat_id=chat_id)
        if not meta.accepted_plan_slug:
            return None
        plan = ChatPlanFileStore(meta_store.data_root).read(
            workspace_id=workspace_id, chat_id=chat_id, slug=meta.accepted_plan_slug
        )
        return (plan.slug, f"# {plan.name}\n\n{plan.content}".strip()) if plan else None

    # File reads: off the event loop.
    return await asyncio.to_thread(read)


async def publish_plan(
    markdown: str,
    *,
    workspace_id: str,
    chat_id: str,
    meta_store: Any,
    message_store: Any,
    harness_id: str,
) -> dict[str, Any]:
    """Save the plan as the chat's active one, waiting for review; the event to publish."""
    name, body = plan_title(markdown)

    def save() -> Any:
        plan = ChatPlanFileStore(meta_store.data_root).write(
            workspace_id=workspace_id, chat_id=chat_id, name=name, content=body
        )
        meta_store.set_active_plan(workspace_id=workspace_id, chat_id=chat_id, slug=plan.slug)
        meta_store.set_pending_plan(workspace_id=workspace_id, chat_id=chat_id, slug=plan.slug)
        return plan

    # File writes: off the event loop.
    plan = await asyncio.to_thread(save)
    await message_store.append_plan_saved(
        workspace_id=workspace_id,
        chat_id=chat_id,
        slug=plan.slug,
        name=plan.name,
        content=plan.content,
        harness_id=harness_id,
    )
    return {
        "type": "plan_saved",
        "workspace_id": workspace_id,
        "chat_id": chat_id,
        "plan_slug": plan.slug,
        "plan_name": plan.name,
        "content": plan.content,
        "harness_id": harness_id,
        "is_active": True,
    }
