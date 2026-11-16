"""Per-chat plan storage.

A *plan* is a Markdown document the agent writes in **plan mode** so the
user can review, accept, or request changes. Plans are bound to the chat —
they live next to the chat's JSONL segments and ``meta.json`` under

    <data-root>/workspaces/<workspace_id>/chats/<chat_id>/plans/<slug>.md

Each chat has at most one *active* plan at a time, tracked in ``meta.json``
as ``active_plan``. Old plans aren't auto-deleted; the agent can list them
or read prior versions if needed.

Naming: callers pass a human-friendly ``name`` (e.g. "Refactor cache
layer") and we slugify it to ``refactor_cache_layer.md``. Same slug = same
file (overwrite + reactivate) so iterating on a plan doesn't proliferate
files. To start a fresh plan, pick a different name.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.persistence.files.file_layout import (
    chat_plan_path,
    chat_plans_dir,
)

_SLUG_RE = re.compile(r"[^a-z0-9]+")


def slugify(name: str) -> str:
    base = _SLUG_RE.sub("_", name.strip().lower()).strip("_")
    return base or "plan"


@dataclass(frozen=True)
class ChatPlan:
    slug: str
    name: str
    content: str
    path: Path


class ChatPlanFileStore:
    """File-backed plan reader/writer scoped by ``(workspace_id, chat_id)``."""

    def __init__(self, data_root: Path) -> None:
        self._data_root = data_root

    @property
    def data_root(self) -> Path:
        return self._data_root

    def write(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        name: str,
        content: str,
    ) -> ChatPlan:
        """Write (or overwrite) a plan and return the persisted record.

        The first line of the file is a ``# {name}`` header so the human
        title survives slugification. ``content`` is written verbatim
        underneath.
        """
        slug = slugify(name)
        path = chat_plan_path(self._data_root, workspace_id, chat_id, slug)
        path.parent.mkdir(parents=True, exist_ok=True)
        body = f"# {name.strip()}\n\n{content.rstrip()}\n"
        path.write_text(body, encoding="utf-8")
        return ChatPlan(slug=slug, name=name.strip(), content=body, path=path)

    def read(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        slug: str,
    ) -> ChatPlan | None:
        path = chat_plan_path(self._data_root, workspace_id, chat_id, slug)
        if not path.exists():
            return None
        text = path.read_text(encoding="utf-8", errors="replace")
        name = _extract_title(text) or slug
        return ChatPlan(slug=slug, name=name, content=text, path=path)

    def list_slugs(self, *, workspace_id: str, chat_id: str) -> list[str]:
        plans_dir = chat_plans_dir(self._data_root, workspace_id, chat_id)
        if not plans_dir.is_dir():
            return []
        return sorted(
            p.stem for p in plans_dir.iterdir()
            if p.is_file() and p.suffix == ".md"
        )

    def delete(
        self, *, workspace_id: str, chat_id: str, slug: str
    ) -> bool:
        path = chat_plan_path(self._data_root, workspace_id, chat_id, slug)
        if not path.exists():
            return False
        path.unlink()
        return True

    def edit(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        slug: str,
        old_string: str,
        new_string: str,
        replace_all: bool = False,
    ) -> ChatPlan:
        """Surgical string-replacement edit on an existing plan file.

        Mirrors the console ``edit`` semantics so the agent's mental
        model is consistent: read first (``read_active_plan``), then edit
        with a unique ``old_string`` anchor.

        - Raises :class:`KeyError` if the plan doesn't exist.
        - Raises :class:`ValueError` if ``old_string`` is missing, or if it
          appears more than once and ``replace_all`` is ``False`` — same
          error message contract upstream uses.

        Atomic write: temp file + ``Path.replace`` so a crash mid-write
        can't corrupt the plan.
        """
        existing = self.read(
            workspace_id=workspace_id, chat_id=chat_id, slug=slug
        )
        if existing is None:
            raise KeyError(f"plan {slug!r} not found")
        original = existing.content
        occurrences = original.count(old_string)
        if occurrences == 0:
            raise ValueError(
                f"old_string not found in plan {slug!r}"
            )
        if occurrences > 1 and not replace_all:
            raise ValueError(
                f"old_string found {occurrences} times in plan {slug!r}. "
                "Use replace_all=True to replace all, or provide more "
                "context to make the match unique."
            )
        updated = (
            original.replace(old_string, new_string)
            if replace_all
            else original.replace(old_string, new_string, 1)
        )
        path = chat_plan_path(self._data_root, workspace_id, chat_id, slug)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(updated, encoding="utf-8")
        atomic_replace(tmp, path)
        # Title may have changed if the user asked to rename — re-extract.
        new_title = _extract_title(updated) or existing.name
        return ChatPlan(slug=slug, name=new_title, content=updated, path=path)


def _extract_title(text: str) -> str | None:
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("# "):
            return stripped[2:].strip()
        return None
    return None


Plan = ChatPlan
PlanStore = ChatPlanFileStore

__all__ = [
    "ChatPlan",
    "ChatPlanFileStore",
    "Plan",
    "PlanStore",
    "slugify",
]
