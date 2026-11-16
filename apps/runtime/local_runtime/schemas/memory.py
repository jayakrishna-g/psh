"""Workspace memory API schemas."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel

from local_runtime.memory import MemoryType


class WorkspaceMemoryFileItem(BaseModel):
    path: str
    name: str
    kind: Literal["file"] = "file"
    type: MemoryType | None = None
    description: str | None = None


class WorkspaceMemoryIndexResponse(BaseModel):
    default_path: str
    files: list[WorkspaceMemoryFileItem]


class WorkspaceMemoryFileMetadata(BaseModel):
    kind: Literal["index", "entry"]
    slug: str | None = None
    name: str | None = None
    description: str | None = None
    type: MemoryType | None = None


class WorkspaceMemoryFileResponse(BaseModel):
    path: str
    markdown: str
    metadata: WorkspaceMemoryFileMetadata
