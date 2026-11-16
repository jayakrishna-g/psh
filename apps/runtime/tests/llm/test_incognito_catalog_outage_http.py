"""An Incognito catalog outage is a typed HTTP failure, never an internal error."""

from __future__ import annotations

import httpx2
import pytest
from fastapi import FastAPI
from local_runtime.deps import get_llm_registry
from local_runtime.errors import install_error_handlers
from local_runtime.gateway.models_router import router as models_router
from local_runtime.llm.http_router import router as llm_router
from local_runtime.llm.registry import MARKETPLACE_INCOGNITO_MODELS_PATH, LlmRegistry


class Auth:
    user = {"id": "alice", "email": "alice@example.com"}

    async def get_authenticated_user(self):
        return self.user

    async def load_access_token(self):
        return "alice-session"


class Gateway:
    def __init__(self, incognito_failure: Exception | None) -> None:
        self.incognito_failure = incognito_failure

    async def request_json(self, *, method, path, json_body=None, timeout_seconds=None, **_):
        if path == MARKETPLACE_INCOGNITO_MODELS_PATH:
            if self.incognito_failure is not None:
                raise self.incognito_failure
            return {"data": [{"id": "coding", "llm_id": "coding", "model_name": "private-coding"}]}
        if path == "/llm/v1/models":
            return {"object": "list", "data": [{"id": "normal", "display_name": "Normal"}]}
        raise httpx2.ConnectError(f"no fixture for {path}")


def _status_error(status: int) -> httpx2.HTTPStatusError:
    request = httpx2.Request("GET", "https://gateway.example" + MARKETPLACE_INCOGNITO_MODELS_PATH)
    return httpx2.HTTPStatusError("denied", request=request, response=httpx2.Response(status, request=request))


@pytest.fixture
async def runtime(runtime_settings):
    async def build(incognito_failure: Exception | None):
        registry = LlmRegistry(settings=runtime_settings, gateway=Gateway(incognito_failure), auth=Auth())
        app = FastAPI()
        install_error_handlers(app)
        app.include_router(models_router)
        app.include_router(llm_router)
        app.dependency_overrides[get_llm_registry] = lambda: registry
        built.append(registry)
        return httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://runtime")

    built: list[LlmRegistry] = []
    yield build
    for registry in built:
        await registry.aclose()


@pytest.mark.parametrize(
    "path",
    [
        "/llm/v1/models?incognito=true",
        "/api/models?incognito=true",
        "/api/llm/models?incognito=true",
        "/api/llm/providers?incognito=true",
    ],
)
async def test_unreachable_incognito_catalog_is_a_typed_503(runtime, path):
    async with await runtime(httpx2.ConnectError("catalog unavailable")) as client:
        response = await client.get(path)

    assert response.status_code == 503
    assert response.json()["code"] == "model_access_unavailable"


async def test_signed_out_incognito_catalog_keeps_its_401(runtime):
    async with await runtime(_status_error(401)) as client:
        response = await client.get("/llm/v1/models?incognito=true")

    assert response.status_code == 401
    assert response.json()["code"] == "identity_required"


async def test_refresh_still_refreshes_normal_models_during_incognito_outage(runtime):
    async with await runtime(httpx2.ConnectError("catalog unavailable")) as client:
        refreshed = await client.post("/api/llm/refresh-catalog-assets")
        normal = await client.get("/llm/v1/models?incognito=false")

    assert refreshed.status_code == 200
    assert refreshed.json()["incognito_models"] is False
    assert normal.status_code == 200
    assert [model["id"] for model in normal.json()["data"]] == ["normal"]
