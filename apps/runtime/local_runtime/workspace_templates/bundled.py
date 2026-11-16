"""Workspace templates shipped with the local runtime."""

from __future__ import annotations

from pathlib import PurePosixPath
from typing import TYPE_CHECKING

from local_runtime.runtime_bundle import (
    get_runtime_bundle_item,
    read_runtime_bundle_item_files,
)
from local_runtime.workspace_templates.schema import (
    WorkspaceTemplateMetadata,
)

if TYPE_CHECKING:
    from local_runtime.schemas.runtime_bundle import RuntimeBundleItem

def _bundled_general_item() -> RuntimeBundleItem:
    item = get_runtime_bundle_item("workspace_template", "general")
    if item is None:
        raise RuntimeError("The runtime bundle must include the General workspace template")
    return item


_BUNDLED_GENERAL_ITEM = _bundled_general_item()

BUNDLED_GENERAL_TEMPLATE = WorkspaceTemplateMetadata.model_validate(
    {
        "category": _BUNDLED_GENERAL_ITEM.id,
        "version": _BUNDLED_GENERAL_ITEM.version,
        **_BUNDLED_GENERAL_ITEM.metadata,
    }
)


def can_use_bundled_general(template: WorkspaceTemplateMetadata) -> bool:
    """Return whether the bundled payload satisfies this catalog version."""

    return (
        template.category == BUNDLED_GENERAL_TEMPLATE.category
        and template.version == BUNDLED_GENERAL_TEMPLATE.version
    )


def read_bundled_general_files() -> list[tuple[PurePosixPath, bytes]]:
    return read_runtime_bundle_item_files(_BUNDLED_GENERAL_ITEM)
