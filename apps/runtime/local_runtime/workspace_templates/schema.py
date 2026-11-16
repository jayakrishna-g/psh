"""Workspace template API and cache models."""

from __future__ import annotations

import time
from typing import Literal

from pydantic import BaseModel, Field


class WorkspaceTemplateLocation(BaseModel):
    type: Literal["gitlab", "github", "file"]
    path: str
    base_url: str | None = None
    project_id: str | None = None
    ref: str | None = None
    repo: str | None = None


class WorkspaceTemplateMetadata(BaseModel):
    category: str
    display_name: str
    description: str
    version: str
    location: WorkspaceTemplateLocation


class WorkspaceTemplateCatalogPayload(BaseModel):
    items: list[WorkspaceTemplateMetadata] = Field(default_factory=list)


class CachedWorkspaceTemplateSummary(BaseModel):
    category: str
    display_name: str
    description: str
    version: str
    cached: Literal[True] = True


class WorkspaceTemplateListResponse(BaseModel):
    items: list[CachedWorkspaceTemplateSummary] = Field(default_factory=list)
    stale: bool = False
    warning: str | None = None
    fetched_at: float | None = None


class ApplyWorkspaceTemplateRequest(BaseModel):
    category: str
    workspace_root: str


class ApplyWorkspaceTemplateResponse(BaseModel):
    ok: bool = True
    files: list[str]


class CachedWorkspaceTemplateCatalog(BaseModel):
    schema_version: int = 1
    fetched_at: float
    complete: bool = False
    items: list[WorkspaceTemplateMetadata] = Field(default_factory=list)

    def is_fresh(self, ttl_seconds: float) -> bool:
        return time.time() - self.fetched_at < ttl_seconds


class WorkspaceTemplateSnapshotManifest(BaseModel):
    schema_version: int = 1
    metadata: WorkspaceTemplateMetadata
    files: list[str] = Field(default_factory=list)
