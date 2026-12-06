"""Workspace-authored prompt files, expanded only on explicit slash invocation."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from pathlib import Path

import yaml

logger = logging.getLogger(__name__)
_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,63}\Z")
_FRONTMATTER = re.compile(r"\A---[^\S\n]*\n(.*?)\n---[^\S\n]*(?:\n|$)(.*)\Z", re.DOTALL)
_MAX_BYTES = 128 * 1024
# These names are consumed by existing client commands before chat submission.
_RESERVED = frozenset(
    {
        "edit",
        "plan",
        "bypass-permission",
        "compact",
        "workspace",
        "todos",
        "plans",
        "skills",
        "mcp",
        "memory",
        "catalog",
        "install",
        "help",
        "clear",
        "new",
        "stop",
    }
)


@dataclass(frozen=True)
class PromptFile:
    name: str
    description: str
    argument_hint: str
    source_path: str
    body: str


def load_prompts(workspace_root: Path | None) -> list[PromptFile]:
    if workspace_root is None:
        return []
    root = Path(workspace_root).resolve()
    directory = root / ".cairnly" / "prompts"
    result: list[PromptFile] = []
    seen: set[str] = set()
    try:
        if not directory.resolve().is_relative_to(root):
            return []
        paths = sorted(directory.glob("*.prompt.md"))
    except (OSError, RuntimeError):
        return []
    for path in paths:
        try:
            if not path.resolve().is_relative_to(directory.resolve()):
                raise ValueError("prompt points outside the prompts directory")
            if not path.is_file():
                continue
            with path.open("rb") as handle:
                raw = handle.read(_MAX_BYTES + 1)
            if len(raw) > _MAX_BYTES:
                raise ValueError("prompt exceeds 128 KiB")
            body = raw.decode("utf-8-sig").replace("\r\n", "\n")
            metadata = {}
            if body.startswith("---"):
                match = _FRONTMATTER.fullmatch(body)
                if not match:
                    raise ValueError("invalid frontmatter")
                metadata = yaml.safe_load(match[1])
                if metadata is None:
                    metadata = {}
                body = match[2]
            if not isinstance(metadata, dict) or set(metadata) - {
                "name",
                "description",
                "argument-hint",
            }:
                raise ValueError("unsupported prompt metadata")
            name = metadata.get("name", path.name.removesuffix(".prompt.md"))
            description = metadata.get("description", "")
            hint = metadata.get("argument-hint", "")
            if not isinstance(name, str) or not _NAME.fullmatch(name) or name in _RESERVED:
                raise ValueError("invalid or reserved slash command name")
            if not isinstance(description, str) or not isinstance(hint, str) or not body.strip():
                raise ValueError("expected text metadata and a nonempty body")
            if name in seen:
                raise ValueError("duplicate slash command name")
            result.append(
                PromptFile(
                    name,
                    description.strip(),
                    hint.strip(),
                    path.relative_to(root).as_posix(),
                    body.strip(),
                )
            )
            seen.add(name)
        except (OSError, RuntimeError, UnicodeError, ValueError, yaml.YAMLError) as exc:
            logger.warning("Skipping prompt file %s: %s", path, exc)
    return sorted(result, key=lambda prompt: prompt.name)


def expand_prompt(workspace_root: Path | None, text: str) -> str:
    match = re.match(r"\A\s*/([a-z0-9][a-z0-9-]{0,63})(?=\s|$)(.*)\Z", text, re.DOTALL)
    if not match:
        return text
    for prompt in load_prompts(workspace_root):
        if prompt.name != match[1]:
            continue
        expanded = (
            f"Prompt file: {prompt.source_path}\n"
            "Resolve relative file references from the prompt file directory.\n\n"
            f"{prompt.body}"
        )
        if match[2].strip():
            expanded += f"\n\nAdditional user input:\n{match[2].strip()}"
        return expanded
    return text
