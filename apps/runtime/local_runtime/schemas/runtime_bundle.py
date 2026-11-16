"""Models for the immutable runtime bundle manifest."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class RuntimeBundleFile(BaseModel):
    path: str
    sha256: str


class RuntimeBundleItem(BaseModel):
    kind: Literal["skill", "workspace_template"]
    id: str
    version: str
    path: str
    metadata: dict[str, Any]
    files: list[RuntimeBundleFile] = Field(default_factory=list)


class RuntimeBundleManifest(BaseModel):
    schema_version: int
    items: list[RuntimeBundleItem] = Field(default_factory=list)
