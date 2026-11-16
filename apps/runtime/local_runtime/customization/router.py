"""Authenticated APIs for user-level customization settings."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from local_runtime.customization import CustomizationStore, CustomizationStoreError
from local_runtime.customization.auto_mode import AutoModePreferences, AutoModePreferencesStore
from local_runtime.customization.context_compaction import (
    ContextCompactionPreferences,
    ContextCompactionPreferencesStore,
)
from local_runtime.customization.goal_mode import (
    GoalModePreferences,
    GoalModePreferencesStore,
)
from local_runtime.deps import SettingsDep
from local_runtime.schemas.customization import (
    CustomizationSettings,
    UpdateCustomizationRequest,
)

router = APIRouter(tags=["customization"])


def _store(settings: SettingsDep) -> CustomizationStore:
    return CustomizationStore(settings.resolved_data_dir)


@router.get(
    "/api/customization",
    response_model=CustomizationSettings,
    operation_id="get_customization",
)
async def get_customization(settings: SettingsDep) -> CustomizationSettings:
    try:
        return _store(settings).read()
    except CustomizationStoreError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.put(
    "/api/customization",
    response_model=CustomizationSettings,
    operation_id="update_customization",
)
async def update_customization(
    body: UpdateCustomizationRequest,
    settings: SettingsDep,
) -> CustomizationSettings:
    try:
        return _store(settings).write(
            CustomizationSettings(
                tone=body.tone,
                custom_instructions=body.custom_instructions,
            )
        )
    except CustomizationStoreError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get("/api/preferences/auto-mode", response_model=AutoModePreferences)
async def get_auto_mode_preferences(settings: SettingsDep) -> AutoModePreferences:
    try:
        return AutoModePreferencesStore(settings.resolved_data_dir).read()
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=409, detail="Auto mode preferences could not be read"
        ) from exc


@router.put("/api/preferences/auto-mode", response_model=AutoModePreferences)
async def update_auto_mode_preferences(
    body: AutoModePreferences, settings: SettingsDep
) -> AutoModePreferences:
    try:
        return AutoModePreferencesStore(settings.resolved_data_dir).write(body)
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=409, detail="Auto mode preferences could not be saved"
        ) from exc


# Chats adopt a change at their next turn: the threshold is a build input
# (chat/runtime_builder.py BuildInputs), so no invalidation is needed here.
@router.get(
    "/api/preferences/context-compaction",
    response_model=ContextCompactionPreferences,
)
async def get_context_compaction_preferences(
    settings: SettingsDep,
) -> ContextCompactionPreferences:
    try:
        return ContextCompactionPreferencesStore(settings.resolved_data_dir).read()
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=409, detail="Context compaction preferences could not be read"
        ) from exc


@router.put(
    "/api/preferences/context-compaction",
    response_model=ContextCompactionPreferences,
)
async def update_context_compaction_preferences(
    body: ContextCompactionPreferences, settings: SettingsDep
) -> ContextCompactionPreferences:
    try:
        return ContextCompactionPreferencesStore(settings.resolved_data_dir).write(body)
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=409, detail="Context compaction preferences could not be saved"
        ) from exc


@router.get(
    "/api/preferences/goal-mode",
    response_model=GoalModePreferences,
)
async def get_goal_mode_preferences(settings: SettingsDep) -> GoalModePreferences:
    try:
        return GoalModePreferencesStore(settings.resolved_data_dir).read()
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=409, detail="Goal mode preferences could not be read"
        ) from exc


@router.put(
    "/api/preferences/goal-mode",
    response_model=GoalModePreferences,
)
async def update_goal_mode_preferences(
    body: GoalModePreferences, settings: SettingsDep
) -> GoalModePreferences:
    try:
        return GoalModePreferencesStore(settings.resolved_data_dir).write(body)
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=409, detail="Goal mode preferences could not be saved"
        ) from exc


__all__ = ["router"]
