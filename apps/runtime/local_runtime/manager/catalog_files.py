"""Filesystem metadata used by the Manager's live worker projection."""

from __future__ import annotations

from pathlib import Path

from local_runtime.persistence.files.file_layout import chat_meta_path, chat_pending_path


def read_catalog_sidecars(
    data_root: Path, workspace_id: str, chat_id: str, *, include_pending: bool,
) -> tuple[bool, int | None]:
    """Read one chat's metadata off-loop, without caching pending attention."""
    pending = include_pending and chat_pending_path(data_root, workspace_id, chat_id).is_file()
    try:
        revision = chat_meta_path(data_root, workspace_id, chat_id).stat().st_mtime_ns
    except FileNotFoundError:
        revision = None
    return pending, revision
