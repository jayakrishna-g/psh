"""Auth API schemas."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class StagedSessionRequest(BaseModel):
    user_id: str = Field(min_length=1)
    payload: dict[str, Any]


class FinalizeAuthScopeRequest(BaseModel):
    user_id: str | None = None


class FinalizeAuthScopeResponse(BaseModel):
    current_scope_user_id: str
    target_user_id: str
    restart_required: bool
    staged_auth: bool = False
    migrated: dict[str, int] = Field(default_factory=dict)
