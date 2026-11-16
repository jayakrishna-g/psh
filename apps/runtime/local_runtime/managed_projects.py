"""Project folders the Runtime creates inside its own data dir.

Hand-off copies and MR checkouts are registered as ordinary projects, but they
live under the data dir, which the agent's file tools otherwise treat as
protected control-plane data (see ``harness.factory.build_backend``).
"""

from __future__ import annotations

from pathlib import Path

HANDOFF_PROJECTS_DIR = "handoff-projects"
MR_CHECKOUTS_DIR = "mr-checkouts"


def is_managed_project(root: Path, data_root: Path) -> bool:
    """Whether ``root`` is a project inside one of the data dir's checkout folders.

    Both paths must already be resolved. A checkout folder itself never
    qualifies: it holds every project of its kind.
    """
    return any(
        root != parent and root.is_relative_to(parent)
        for parent in (data_root / HANDOFF_PROJECTS_DIR, data_root / MR_CHECKOUTS_DIR)
    )
