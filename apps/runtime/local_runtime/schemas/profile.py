"""Profile and local activity schemas."""

from __future__ import annotations

from pydantic import BaseModel, Field


class ProfileActivityTotals(BaseModel):
    chats: int = 0
    turns: int = 0
    workspaces: int = 0
    total_tokens: int = 0
    active_days: int = 0


class ProfileDailyUsage(BaseModel):
    date: str
    total_tokens: int = 0
    chat_count: int = 0
    turn_count: int = 0


class ProfileTopModel(BaseModel):
    model: str
    chat_count: int = 0
    total_tokens: int = 0


class ProfileActivityResponse(BaseModel):
    source: str = "local_runtime"
    status: str = "ready"
    period_days: int
    from_: str = Field(alias="from")
    to: str
    generated_at: str
    totals: ProfileActivityTotals = Field(default_factory=ProfileActivityTotals)
    top_model: ProfileTopModel | None = None
    daily_usage: list[ProfileDailyUsage] = Field(default_factory=list)
