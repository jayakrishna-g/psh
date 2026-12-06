"""Plan API schemas."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel


class PlanSummary(BaseModel):
    """One plan file in a chat's ``plans/`` directory."""

    slug: str
    name: str
    is_active: bool
    created_at: str | None = None


class PlanDetail(PlanSummary):
    """A plan plus its full Markdown body."""

    content: str


class AcceptPlanRequest(BaseModel):
    plan_slug: str
    harness_mode: Literal["edit", "dangerous-edit"] = "edit"
    # Auto is ``edit`` with a reviewer approving, as the composer's mode picker sends it.
    auto_mode: bool = False
    # The agent that carries the plan out; the chat's own when omitted.
    harness_id: str | None = None
    # The model for Cairnly's harness: a chat that ran only external agents has none.
    llm_id: str | None = None


class PlanFeedbackRequest(BaseModel):
    feedback: str


class PlanActionResponse(BaseModel):
    """Returned by the accept / feedback endpoints."""

    next_prompt: str
    harness_mode: str
    plan_slug: str
    harness_id: str | None = None
    # The composer settings the chat carries on with, for the client to show.
    auto_mode: bool = False
    harness_options: dict[str, str | bool] | None = None
