import json

import httpx2
import pytest

from cairnly_sdk.marketplace import Marketplacer


@pytest.mark.asyncio
async def test_bot_catalog_admin_methods_preserve_payload_identity_and_errors():
    seen = []
    body = {"bot": {"id": "iron", "description": "Job diagnosis"}, "enabled": False}

    def handler(request):
        seen.append((request.method, request.url.path, dict(request.url.params), request.content))
        if request.method == "GET":
            return httpx2.Response(200, json=[body])
        if request.method == "DELETE":
            return httpx2.Response(204)
        return httpx2.Response(409, json={"detail": "Refresh before saving"})

    client = Marketplacer("http://marketplace.local")
    client._client = httpx2.AsyncClient(
        base_url="http://marketplace.local", transport=httpx2.MockTransport(handler)
    )
    try:
        assert await client.admin_list_bots() == [body]
        assert await client.admin_create_bot(body, actor_email="admin+test@example.com") == (
            409,
            {"detail": "Refresh before saving"},
        )
        assert await client.admin_update_bot(
            "iron", body, actor_email="admin+test@example.com"
        ) == (409, {"detail": "Refresh before saving"})
        assert await client.admin_delete_bot("iron", actor_email="admin+test@example.com") == (
            204,
            None,
        )
        assert [(method, path) for method, path, _, _ in seen] == [
            ("GET", "/internal/admin/catalog/bots"),
            ("POST", "/internal/admin/catalog/bots"),
            ("PUT", "/internal/admin/catalog/bots/iron"),
            ("DELETE", "/internal/admin/catalog/bots/iron"),
        ]
        assert all(
            params == {"actor_email": "admin+test@example.com"} for _, _, params, _ in seen[1:]
        )
        assert json.loads(seen[1][3]) == body
        assert json.loads(seen[2][3]) == body
    finally:
        await client.close()
