"""Local profile and profile activity routes."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Query

from local_runtime.deps import SessionManagerDep, SettingsDep
from local_runtime.profile.activity import build_profile_activity
from local_runtime.profile.local import (
    LocalProfile,
    LocalProfileUpdate,
    load_local_profile,
    update_local_profile,
)
from local_runtime.schemas.profile import ProfileActivityResponse

router = APIRouter(prefix="/api/profile", tags=["profile"])


@router.get("/activity", response_model=ProfileActivityResponse, operation_id="get_profile_activity")
async def get_profile_activity(
    manager: SessionManagerDep,
    days: int = Query(365, ge=1, le=730),
) -> ProfileActivityResponse:
    return await build_profile_activity(manager, days=days)


@router.get("", response_model=LocalProfile, operation_id="get_local_profile")
async def get_local_profile(settings: SettingsDep) -> LocalProfile:
    return await asyncio.to_thread(load_local_profile, settings)


@router.patch("", response_model=LocalProfile, operation_id="update_local_profile")
async def patch_local_profile(body: LocalProfileUpdate, settings: SettingsDep) -> LocalProfile:
    return await asyncio.to_thread(update_local_profile, settings, body)
