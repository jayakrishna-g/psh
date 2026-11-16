"""Skills selected for inclusion in the immutable runtime bundle."""

from __future__ import annotations

from pathlib import Path

from local_runtime.runtime_bundle import (
    get_runtime_bundle_item_directory,
    get_runtime_bundle_items,
)


def bundled_skill_directories() -> list[Path]:
    directories: list[Path] = []
    for item in get_runtime_bundle_items("skill"):
        directory = get_runtime_bundle_item_directory("skill", item.id)
        if directory is not None:
            directories.append(directory)
    return directories


def is_bundled_skill_path(path: Path) -> bool:
    resolved = path.resolve()
    for directory in bundled_skill_directories():
        try:
            resolved.relative_to(directory)
        except ValueError:
            continue
        return True
    return False
