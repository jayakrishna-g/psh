from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from local_runtime.deps import get_workspace_registry, get_workspace_store
from local_runtime.prompts.http_router import router


@pytest.mark.parametrize("cached", [True, False])
async def test_list_current_workspace_prompts(tmp_path, cached):
    path = tmp_path / ".cairnly/prompts/review.prompt.md"
    path.parent.mkdir(parents=True)
    path.write_text("---\ndescription: Review changes\n---\nReview carefully.")
    workspace = SimpleNamespace(workspace_root=tmp_path)
    registry = SimpleNamespace(get=AsyncMock(return_value=workspace if cached else None))
    store = SimpleNamespace(get=AsyncMock(return_value=workspace))
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_workspace_registry] = lambda: registry
    app.dependency_overrides[get_workspace_store] = lambda: store
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get("/api/prompts?workspace_id=ws1")
        assert response.status_code == 200
        assert response.json() == [
            {
                "name": "review",
                "description": "Review changes",
                "argument_hint": "",
                "source_path": ".cairnly/prompts/review.prompt.md",
            }
        ]
        path.unlink()
        assert (await client.get("/api/prompts?workspace_id=ws1")).json() == []
        registry.get.return_value = None
        store.get.side_effect = KeyError("missing")
        assert (await client.get("/api/prompts?workspace_id=missing")).status_code == 404
