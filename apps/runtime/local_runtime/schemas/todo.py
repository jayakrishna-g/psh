"""Todo API schemas."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class TodoRecord(BaseModel):
    id: str
    content: str
    status: Literal["pending", "in_progress", "completed", "blocked"]
    active_form: str
    parent_id: str | None = None
    depends_on: list[str] = Field(default_factory=list)
