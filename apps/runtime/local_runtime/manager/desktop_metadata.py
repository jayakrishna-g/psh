"""Bounded Desktop identity metadata, without projecting project configuration."""
from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from typing import TYPE_CHECKING, Any

from local_runtime.workspace.project_settings import MAX_SETTINGS_BYTES, project_settings_path

if TYPE_CHECKING:
    from local_runtime.schemas.workspace import WorkspaceRow


def _appearance(data_root: Path, workspace_id: str) -> dict | None:
    descriptor = None
    try:
        flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
        descriptor = os.open(project_settings_path(data_root, workspace_id), flags)
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            return None
        with os.fdopen(descriptor, "rb") as handle:
            descriptor = None
            raw = handle.read(MAX_SETTINGS_BYTES + 1)
        if len(raw) > MAX_SETTINGS_BYTES:
            return None
        document = json.loads(raw)
        appearance = document.get("appearance") if isinstance(document, dict) else None
        if not isinstance(appearance, dict):
            return None
        # Main applies its shared icon/color vocabulary. Other settings and
        # arbitrary nested fields never cross this navigation boundary.
        return {key: value for key in ("icon", "color")
                if isinstance(value := appearance.get(key), str) and 0 < len(value) <= 128} or None
    except (OSError, UnicodeError, ValueError):
        return None
    finally:
        if descriptor is not None:
            os.close(descriptor)


def desktop_metadata(data_root: Path, row: WorkspaceRow, owned_workspaces: dict[str, WorkspaceRow]) -> dict[str, Any]:
    worktree = None
    metadata = row.worktree or {}
    source_id = metadata.get("sourceWorkspaceId")
    source = owned_workspaces.get(source_id) if isinstance(source_id, str) else None
    original_path = metadata.get("path")
    original_source = metadata.get("sourceWorkspaceRoot")
    if source is not None and isinstance(original_path, str) and isinstance(original_source, str):
        candidate = {
            "sourceWorkspaceId": source.id,
            "sourceWorkspaceRoot": source.workspace_root,
            "gitCommonDir": metadata.get("gitCommonDir"),
            "path": row.workspace_root,
            "branch": metadata.get("branch") or metadata.get("branchName"),
            "baseRef": metadata.get("baseRef"),
        }
        if (all(isinstance(value, str) and 0 < len(value) <= 32768 for value in candidate.values())
                and os.path.normcase(os.path.normpath(original_path))
                == os.path.normcase(os.path.normpath(row.workspace_root))
                and os.path.normcase(os.path.normpath(original_source))
                == os.path.normcase(os.path.normpath(source.workspace_root))):
            worktree = candidate
    return {"appearance": _appearance(data_root, row.id), "worktree": worktree}
