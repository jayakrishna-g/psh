"""Model catalog routes proxied through the runtime."""

from __future__ import annotations

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse
from local_runtime.deps import LlmRegistryDep

router = APIRouter(tags=["models"])


@router.get("/api/models", operation_id="list_models")
async def list_models(
    registry: LlmRegistryDep,
    gateway_url: str | None = None,
    user_id: str | None = None,
    user_email: str | None = None,
    incognito: bool = Query(False),
) -> JSONResponse:
    payload = await registry.openai_models_payload(incognito=incognito)
    return JSONResponse(content=payload)


@router.get("/llm/v1/models", operation_id="list_llm_proxy_models")
async def list_llm_proxy_models(
    registry: LlmRegistryDep,
    incognito: bool = Query(False),
) -> JSONResponse:
    """Return the runtime-owned OpenAI-compatible LLM catalog."""
    payload = await registry.openai_models_payload(incognito=incognito)
    return JSONResponse(content=payload)
