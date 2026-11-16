"""Profile activity routes."""

from __future__ import annotations

from fastapi import APIRouter, Query

from local_runtime.deps import SessionManagerDep
from local_runtime.profile.activity import build_profile_activity
from local_runtime.schemas.profile import ProfileActivityResponse

router = APIRouter(prefix="/api/profile", tags=["profile"])


@router.get("/activity", response_model=ProfileActivityResponse, operation_id="get_profile_activity")
async def get_profile_activity(
    manager: SessionManagerDep,
    days: int = Query(365, ge=1, le=730),
) -> ProfileActivityResponse:
    return await build_profile_activity(manager, days=days)
