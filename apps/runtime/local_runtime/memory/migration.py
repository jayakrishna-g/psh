"""Legacy workspace-memory migration helpers."""

from __future__ import annotations

import shutil
from pathlib import Path

import structlog

from local_runtime.memory.store import (
    INDEX_NAME,
    MAX_ENTRY_BODY_BYTES,
    MarkdownMemoryStore,
)

logger = structlog.get_logger(__name__)

_LEGACY_ENTRY_NAME = "Legacy workspace memory"
_LEGACY_ENTRY_SLUG = "legacy_workspace_memory"
_LEGACY_MIGRATION_MARKER = "<!-- cairnly-legacy-memory:v1 -->"
_TRUNCATION_NOTICE = (
    "\n\n[Imported legacy memory was truncated for agent access. "
    "The source file retains the complete text.]"
)


def migrate_legacy_memory(
    *,
    workspace_root: Path,
    memory_root: Path,
    workspace_id: str,
) -> None:
    """Copy legacy ``<workspace>/.cairnly/MEMORY.md`` into workspace memory once."""

    legacy = workspace_root / ".cairnly" / INDEX_NAME
    new_index = memory_root / INDEX_NAME
    if not legacy.is_file() or legacy.is_symlink():
        return
    try:
        memory_root.mkdir(parents=True, exist_ok=True)
        if new_index.is_symlink():
            raise ValueError("legacy memory migration target must not be a symlink")
        existing_index = (
            new_index.read_text(encoding="utf-8", errors="replace") if new_index.is_file() else ""
        )
        if _LEGACY_MIGRATION_MARKER in existing_index:
            return
        if not new_index.exists():
            shutil.copyfile(legacy, new_index)
        store = MarkdownMemoryStore(memory_root)
        if store.read_entry(_LEGACY_ENTRY_SLUG) is None:
            store.write_entry(
                name=_LEGACY_ENTRY_NAME,
                description="Imported from the workspace's legacy .cairnly/MEMORY.md file.",
                type="reference",
                body=_bounded_legacy_body(legacy.read_text(encoding="utf-8", errors="replace")),
            )
        store.ensure_index_marker(_LEGACY_MIGRATION_MARKER)
        logger.info(
            "migrated legacy memory file",
            workspace_id=workspace_id,
            src=str(legacy),
            dst=str(new_index),
        )
    except (OSError, ValueError) as exc:
        logger.warning(
            "legacy memory migration failed",
            workspace_id=workspace_id,
            error=str(exc),
        )


def _bounded_legacy_body(content: str) -> str:
    encoded = content.encode("utf-8")
    if len(encoded) <= MAX_ENTRY_BODY_BYTES:
        return content
    available = MAX_ENTRY_BODY_BYTES - len(_TRUNCATION_NOTICE.encode("utf-8"))
    prefix = encoded[:available]
    while prefix:
        try:
            return prefix.decode("utf-8") + _TRUNCATION_NOTICE
        except UnicodeDecodeError:
            prefix = prefix[:-1]
    return _TRUNCATION_NOTICE.strip()


__all__ = ["migrate_legacy_memory"]
