"""Runtime-owned Cairnly gateway preferences shared by all chats."""

from fastapi import APIRouter
from local_runtime.deps import SessionManagerDep
from local_runtime.gateway.settings import GatewaySettings
from pydantic import BaseModel, ConfigDict, StrictBool, model_validator

router = APIRouter(prefix="/api/gateway/settings", tags=["gateway"])


class GatewaySettingsUpdate(BaseModel):
    """Change one or both switches; an omitted switch keeps its saved value."""

    model_config = ConfigDict(extra="forbid")
    request_compression: StrictBool | None = None
    request_delta: StrictBool | None = None

    @model_validator(mode="after")
    def _one_change(self) -> "GatewaySettingsUpdate":
        if self.request_compression is None and self.request_delta is None:
            raise ValueError("Set request_compression, request_delta or both.")
        return self


@router.get("", response_model=GatewaySettings)
async def get_gateway_settings(manager: SessionManagerDep) -> GatewaySettings:
    return await manager.llm_registry.gateway_settings()


@router.put("", response_model=GatewaySettings)
async def update_gateway_settings(
    body: GatewaySettingsUpdate, manager: SessionManagerDep,
) -> GatewaySettings:
    return await manager.llm_registry.update_gateway_settings(**body.model_dump(exclude_none=True))
