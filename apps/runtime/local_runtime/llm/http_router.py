from __future__ import annotations

from typing import NoReturn

from fastapi import APIRouter, HTTPException, Query

from local_runtime.deps import LlmRegistryDep, SessionManagerDep

from .registry import LlmRegistryError
from .schemas import (
    LlmDiscoveryResponse,
    LlmModelBulkDeleteRequest,
    LlmModelCreateRequest,
    LlmModelUpdateRequest,
    LlmProviderCreateRequest,
    LlmProviderResponse,
    LlmProviderUpdateRequest,
)

router = APIRouter(prefix="/api/llm", tags=["llm"])


def _raise_http(exc: LlmRegistryError) -> NoReturn:
    raise HTTPException(status_code=exc.status_code, detail=exc.http_detail()) from exc


@router.get("/provider-presets", operation_id="list_llm_provider_presets")
async def list_provider_presets(
    registry: LlmRegistryDep,
    refresh: bool = Query(False),
) -> dict:
    return await registry.presets_payload(refresh=refresh)


@router.post("/refresh-catalog-assets", operation_id="refresh_llm_catalog_assets")
async def refresh_catalog_assets(registry: LlmRegistryDep) -> dict[str, bool]:
    return await registry.refresh_marketplace_assets()


@router.get("/providers", response_model=list[LlmProviderResponse], operation_id="list_llm_providers")
async def list_providers(
    registry: LlmRegistryDep,
    include_system: bool = Query(True),
    incognito: bool = Query(False),
) -> list[LlmProviderResponse]:
    return await registry.list_providers(
        include_system=include_system,
        incognito=incognito,
    )


@router.post("/providers", response_model=LlmProviderResponse, operation_id="create_llm_provider")
async def create_provider(
    registry: LlmRegistryDep,
    body: LlmProviderCreateRequest,
) -> LlmProviderResponse:
    try:
        return await registry.create_provider(body)
    except LlmRegistryError as exc:
        _raise_http(exc)


@router.patch("/providers/{provider_id}", response_model=LlmProviderResponse, operation_id="update_llm_provider")
async def update_provider(
    registry: LlmRegistryDep,
    provider_id: str,
    body: LlmProviderUpdateRequest,
) -> LlmProviderResponse:
    try:
        return await registry.update_provider(provider_id, body)
    except LlmRegistryError as exc:
        _raise_http(exc)


@router.delete("/providers/{provider_id}", status_code=204, operation_id="delete_llm_provider")
async def delete_provider(registry: LlmRegistryDep, provider_id: str) -> None:
    try:
        await registry.delete_provider(provider_id)
    except LlmRegistryError as exc:
        _raise_http(exc)


@router.post(
    "/providers/{provider_id}/discover-models",
    response_model=LlmDiscoveryResponse,
    operation_id="discover_llm_provider_models",
)
async def discover_models(
    registry: LlmRegistryDep,
    provider_id: str,
) -> LlmDiscoveryResponse:
    try:
        return await registry.discover_models(provider_id)
    except LlmRegistryError as exc:
        _raise_http(exc)


@router.post(
    "/providers/{provider_id}/models",
    response_model=LlmProviderResponse,
    operation_id="add_llm_provider_model",
)
async def add_model(
    registry: LlmRegistryDep,
    provider_id: str,
    body: LlmModelCreateRequest,
) -> LlmProviderResponse:
    try:
        return await registry.add_model(provider_id, body)
    except LlmRegistryError as exc:
        _raise_http(exc)


@router.post(
    "/providers/{provider_id}/models/bulk-delete",
    response_model=LlmProviderResponse,
    operation_id="bulk_delete_llm_provider_models",
)
async def bulk_delete_models(
    registry: LlmRegistryDep,
    provider_id: str,
    body: LlmModelBulkDeleteRequest,
) -> LlmProviderResponse:
    try:
        return await registry.delete_models(provider_id, body.llm_ids)
    except LlmRegistryError as exc:
        _raise_http(exc)


@router.patch(
    "/providers/{provider_id}/models/{llm_id:path}",
    response_model=LlmProviderResponse,
    operation_id="update_llm_provider_model",
)
async def update_model(
    registry: LlmRegistryDep,
    manager: SessionManagerDep,
    provider_id: str,
    llm_id: str,
    body: LlmModelUpdateRequest,
) -> LlmProviderResponse:
    try:
        updated = await registry.update_model(provider_id, llm_id, body)
    except LlmRegistryError as exc:
        _raise_http(exc)
    # Live agents retain the model client/profile they were built with. Rebuild
    # the ones on this model on their next turn so capability changes apply
    # immediately; chats on other models keep their warm agents.
    manager.invalidate_agents_using_llm(llm_id)
    return updated


@router.delete(
    "/providers/{provider_id}/models/{llm_id:path}",
    response_model=LlmProviderResponse,
    operation_id="delete_llm_provider_model",
)
async def delete_model(
    registry: LlmRegistryDep,
    provider_id: str,
    llm_id: str,
) -> LlmProviderResponse:
    try:
        return await registry.delete_model(provider_id, llm_id)
    except LlmRegistryError as exc:
        _raise_http(exc)


@router.get("/models", operation_id="list_llm_registry_models")
async def list_models(
    registry: LlmRegistryDep,
    incognito: bool = Query(False),
) -> dict:
    return await registry.openai_models_payload(incognito=incognito)
