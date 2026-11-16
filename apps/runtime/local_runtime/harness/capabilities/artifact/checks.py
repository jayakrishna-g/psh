"""Which artifacts the agent changed this turn without looking at them since.

Read from the run's messages rather than kept as state, so a turn resumed
after an approval or a restart still knows what it changed. A change is a
completed ``create_artifact``, a file write or edit of an artifact's file, or
a new asset (``add_artifact_asset``); a completed ``view_artifact`` of it
afterwards checks it. Only artifacts that render (slides, posters, React and
HTML) need a look.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from local_runtime.harness.capabilities.artifact.render import RENDERABLE_KINDS
from local_runtime.persistence.artifact.artifact_store import ArtifactFile, ArtifactStore
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    RetryPromptPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)

# What the agent is told when it replies before looking; also how a turn
# knows it has been told once already.
CHECK_FIRST = "Check your work first:"

_FILE_WRITE_TOOLS = frozenset({"write", "edit", "write_file", "edit_file"})


def check_first_message(artifacts: Sequence[ArtifactFile]) -> str:
    named = ", ".join(f'"{a.record.title}" ({a.path})' for a in artifacts)
    return (
        f"{CHECK_FIRST} you changed {named} in this turn and have not looked at it since. "
        "Call view_artifact on it now, fix what it reports, then give your reply."
    )


def _turn_start(messages: Sequence[ModelMessage]) -> int:
    """Index of the request carrying the user's latest prompt (0 when none)."""
    for index in range(len(messages) - 1, -1, -1):
        message = messages[index]
        if isinstance(message, ModelRequest) and any(
            isinstance(p, UserPromptPart) for p in message.parts
        ):
            return index
    return 0


def _args(call: ToolCallPart) -> dict[str, Any]:
    try:
        return call.args_as_dict()
    except (TypeError, ValueError):
        return {}


def unchecked_artifacts(
    messages: Sequence[ModelMessage], store: ArtifactStore
) -> list[ArtifactFile]:
    """Renderable artifacts changed in the current turn and not viewed since, in change order.

    Empty once the turn has already been told to check (the reminder is sent
    once) and for any artifact that no longer exists.
    """
    turn = messages[_turn_start(messages) :]
    calls: dict[str, ToolCallPart] = {}
    changed: dict[str, None] = {}  # artifact ids, insertion-ordered
    for message in turn:
        if isinstance(message, ModelResponse):
            for part in message.parts:
                if isinstance(part, ToolCallPart):
                    calls[part.tool_call_id] = part
            continue
        if not isinstance(message, ModelRequest):
            continue
        for part in message.parts:
            if (
                isinstance(part, RetryPromptPart)
                and isinstance(part.content, str)
                and part.content.startswith(CHECK_FIRST)
            ):
                return []
            if not isinstance(part, ToolReturnPart):
                continue
            call = calls.get(part.tool_call_id)
            if call is None:
                continue
            artifact_id = _artifact_of(call, part, store)
            if artifact_id is None:
                continue
            if call.tool_name == "view_artifact":
                changed.pop(artifact_id, None)
            else:
                changed.pop(artifact_id, None)
                changed[artifact_id] = None
    found = (store.get(artifact_id, with_content=False) for artifact_id in changed)
    return [
        file
        for file in found
        if file is not None and file.exists and file.record.kind in RENDERABLE_KINDS
    ]


def _artifact_of(call: ToolCallPart, result: ToolReturnPart, store: ArtifactStore) -> str | None:
    """The artifact a completed call changed or viewed, by id; None for any other call."""
    name = call.tool_name
    args = _args(call)
    if name == "create_artifact":
        content = result.content
        artifact_id = content.get("artifact_id") if isinstance(content, dict) else None
        return artifact_id if isinstance(artifact_id, str) else None
    if name in {"view_artifact", "add_artifact_asset"}:
        target = args.get("artifact")
    elif name in _FILE_WRITE_TOOLS:
        target = args.get("path") or args.get("file_path")
    else:
        return None
    if not isinstance(target, str) or not target.strip():
        return None
    target = target.strip()
    if store.get(target, with_content=False) is not None:
        return target
    record = store.find_by_path(target)
    return record.artifact_id if record is not None else None
