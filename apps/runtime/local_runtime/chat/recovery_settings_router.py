"""Runtime-owned model recovery preferences shared by all chats."""

from typing import Self

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from local_runtime.deps import SessionManagerDep
from local_runtime.persistence.chat.request_recovery import ModelId, ModelRecoverySettings

router = APIRouter(prefix="/api/model-recovery/settings", tags=["models"])


class ModelRecoverySettingsUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    automatic_model_fallback: StrictBool | None = None
    fallback_models: tuple[ModelId, ...] | None = Field(default=None, max_length=2)

    @model_validator(mode="after")
    def require_update(self) -> Self:
        if not self.model_fields_set or any(getattr(self, key) is None for key in self.model_fields_set):
            raise ValueError("Supply at least one non-null setting")
        return self


@router.get("", response_model=ModelRecoverySettings)
async def get_model_recovery_settings(manager: SessionManagerDep) -> ModelRecoverySettings:
    return await manager.recovery_store.get_settings()


@router.put("", response_model=ModelRecoverySettings)
async def update_model_recovery_settings(
    body: ModelRecoverySettingsUpdate, manager: SessionManagerDep,
) -> ModelRecoverySettings:
    if body.fallback_models is not None:
        for model in set(body.fallback_models):
            if not await manager.llm_registry.is_available_fallback(model):
                raise HTTPException(422, "Fallback models must be available gateway models")
    return await manager.recovery_store.update_settings(**body.model_dump(exclude_unset=True))
