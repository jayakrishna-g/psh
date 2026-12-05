"""Auth API schemas."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class StagedSessionRequest(BaseModel):
    user_id: str = Field(min_length=1)
    payload: dict[str, Any]


