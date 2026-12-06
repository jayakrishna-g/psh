"""Which of an ACP agent's permission requests Cairnly answers, and what "for this chat" covers.

An agent asks before a tool runs (``session/request_permission``). Like T3
Code, Cairnly answers some by policy and lets the user allow the rest for the
rest of the chat:

- Reads, searches and thinking inside the chat's folder are allowed without
  asking; the agent would run them under its own settings anyway.
- Otherwise the approval sheet asks, offering "Allow for this chat" with a
  scope: a command's program (``git``), edits inside the folder, a host to
  fetch from, or the one tool. The grant lives with the chat's agent, in
  memory, and is never written to the agent's own rules (``allow_always``)
  or to Cairnly's project permissions.
"""

from __future__ import annotations

import shlex
from dataclasses import dataclass
from pathlib import Path, PurePath
from typing import Any
from urllib.parse import urlsplit

# Kinds that change nothing, allowed when every path they name is in the folder.
_READ_ONLY_KINDS = frozenset({"read", "search", "think"})
_EDIT_KINDS = frozenset({"edit", "delete", "move"})
# A command that chains, pipes, redirects or substitutes is more than its
# first program, so it is never covered by that program's grant.
_SHELL_OPERATORS = (";", "&", "|", ">", "<", "`", "$(", "\n")


@dataclass(frozen=True)
class ChatScope:
    """What one "Allow for this chat" grant covers."""

    key: str
    label: str


def _paths(fields: dict[str, Any]) -> list[str]:
    paths = [location.get("path") for location in fields.get("locations") or []]
    raw = fields.get("raw_input")
    if isinstance(raw, dict):
        paths.extend(raw.get(key) for key in ("file_path", "path", "notebook_path"))
    return [path for path in paths if isinstance(path, str) and path]


def _inside(paths: list[str], folder: Path) -> bool:
    try:
        return all((folder / path).resolve().is_relative_to(folder.resolve()) for path in paths)
    except (OSError, ValueError):
        return False


def _program(command: Any) -> str | None:
    if isinstance(command, list):
        command = " ".join(str(part) for part in command)
    if not isinstance(command, str) or not command.strip():
        return None
    if any(operator in command for operator in _SHELL_OPERATORS):
        return None
    try:
        words = shlex.split(command)
    except ValueError:
        words = command.split()
    if not words:
        return None
    # `bash -lc "git status"` is the command it runs.
    if (
        PurePath(words[0]).name in {"bash", "sh", "zsh"}
        and len(words) >= 3
        and words[1].startswith("-")
    ):
        return _program(words[2])
    return PurePath(words[0]).name or None


def allowed_by_policy(fields: dict[str, Any], folder: Path) -> bool:
    """A request Cairnly allows without asking."""
    paths = _paths(fields)
    return fields.get("kind") in _READ_ONLY_KINDS and bool(paths) and _inside(paths, folder)


def chat_scope(fields: dict[str, Any], folder: Path, *, bridged: str | None) -> ChatScope | None:
    """What allowing this request for the chat would cover, if anything sensible."""
    if bridged is not None:
        return ChatScope(f"cairnly:{bridged}", f"{bridged} (Cairnly)")
    kind = fields.get("kind")
    raw = fields.get("raw_input")
    raw = raw if isinstance(raw, dict) else {}
    if kind == "execute":
        program = _program(raw.get("command") or raw.get("cmd") or fields.get("title"))
        return ChatScope(f"execute:{program}", f"{program} commands") if program else None
    if kind in _EDIT_KINDS:
        paths = _paths(fields)
        if paths and _inside(paths, folder):
            return ChatScope(f"{kind}:folder", f"{kind.capitalize()}s in {folder.name}")
        return None
    if kind == "fetch":
        host = urlsplit(str(raw.get("url") or "")).hostname
        return ChatScope(f"fetch:{host}", f"Fetches from {host}") if host else None
    meta = fields.get("field_meta") or {}
    for vendor in meta.values() if isinstance(meta, dict) else ():
        name = vendor.get("toolName") if isinstance(vendor, dict) else None
        if isinstance(name, str) and name:
            return ChatScope(f"tool:{name}", name)
    return None
