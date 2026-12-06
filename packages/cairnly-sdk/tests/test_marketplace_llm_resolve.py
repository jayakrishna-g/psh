from __future__ import annotations

import asyncio

import httpx2
import pytest

from cairnly_sdk.marketplace import Marketplacer, MarketplaceResolveError


@pytest.mark.asyncio
@pytest.mark.parametrize("envelope", ["fastapi", "cairnly"])
@pytest.mark.parametrize("operation", ["catalog", "resolve"])
@pytest.mark.parametrize("code,status", [("model_access_denied", 403), ("model_access_pending", 503), ("model_access_revoked", 403), ("model_access_unavailable", 503)])
async def test_model_access_errors_survive_service_envelopes(envelope, operation, code, status):
    detail = {"code": code, "message": "Model access"}
    payload = {"detail": detail} if envelope == "fastapi" else {"error": {"details": detail, "message": detail["message"]}}
    async with Marketplacer("https://marketplace.test", transport=httpx2.MockTransport(
            lambda request: httpx2.Response(status, json=payload))) as client:
        with pytest.raises(MarketplaceResolveError) as error:
            if operation == "catalog":
                await client.get_catalog_llm("work", strict=True)
            else:
                await client.resolve_llm("work")
        assert (error.value.status_code, error.value.error_type) == (status, code)


@pytest.mark.asyncio
async def test_resolver_uses_request_scoped_mesh_identity_instead_of_cached_provider_identity():
    from cairnly_sdk.mesh import MeshIdentity, CairnlyMeshClient, verify_mesh_headers

    mesh = CairnlyMeshClient(service_name="llm-proxy", secret="test-mesh-key")
    shared = mesh.headers_for(MeshIdentity(actor_type="service", user_id="old", email="old@example.com"))
    original = dict(shared)
    identities = []

    async def provider():
        return shared

    def respond(request):
        actor = verify_mesh_headers(request.headers, secret="test-mesh-key")
        identities.append((actor.user_id, actor.email))
        assert actor.is_service and actor.service == "llm-proxy"
        assert "x-cairnly-resolver-signature" not in request.headers
        return httpx2.Response(200, json={"llm_id": "model", "api_key": f"{actor.user_id}-key"})

    client = Marketplacer("https://marketplace.test", headers_provider=provider,
                         transport=httpx2.MockTransport(respond))
    try:
        for user_id, email in [("one", "Üser@Example.com"), ("two", None)]:
            result = await client.resolve_llm("model", headers=mesh.headers_for(
                MeshIdentity(actor_type="service", user_id=user_id, email=email)))
            assert result["api_key"] == f"{user_id}-key"
    finally:
        await client.close()
    assert identities == [("one", "Üser@Example.com"), ("two", None)]
    assert shared == original


@pytest.mark.asyncio
async def test_resolve_preserves_marketplace_failure_status():
    client = Marketplacer("https://marketplace.test", transport=httpx2.MockTransport(
        lambda request: httpx2.Response(503, json={"detail": "Resolver unavailable"})
    ))
    try:
        with pytest.raises(MarketplaceResolveError) as error:
            await client.resolve_llm("model")
        assert error.value.status_code == 503
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_only_missing_route_is_marked_for_legacy_rollout_fallback():
    for detail, expected in [("Not Found", True), ("LLM not found", False)]:
        client = Marketplacer("https://marketplace.test", transport=httpx2.MockTransport(
            lambda request, detail=detail: httpx2.Response(404, json={"detail": detail})
        ))
        try:
            with pytest.raises(MarketplaceResolveError) as error:
                await client.resolve_llm("model")
            assert error.value.route_unavailable is expected
        finally:
            await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("model", ["../admin/catalog/models/x/restore?actor_email=x#", "..", ".",
    "a/b", "a\\b", "x?y", "x#y", "%2e%2e%2fadmin", "%252fadmin", "x\n"])
@pytest.mark.parametrize("operation", ["resolve", "catalog", "internal"])
async def test_model_id_cannot_change_the_request_destination(model, operation):
    requests = []
    def respond(request):
        requests.append(request)
        return httpx2.Response(200, json={})
    client = Marketplacer("https://marketplace.test", transport=httpx2.MockTransport(respond))
    try:
        with pytest.raises(MarketplaceResolveError) as error:
            if operation == "resolve":
                await client.resolve_llm(model)
            elif operation == "catalog":
                await client.get_catalog_llm(model, strict=True)
            else:
                await client.get_internal_llm(model, strict=True)
        assert error.value.status_code == 400
        assert requests == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_catalog_resolution_preserves_a_short_caller_timeout():
    def respond(request):
        assert all(value <= 2 for value in request.extensions["timeout"].values())
        return httpx2.Response(200, json={"llm_id": "model"})
    async with Marketplacer("https://marketplace.test", timeout_seconds=2,
                            transport=httpx2.MockTransport(respond)) as client:
        await client.resolve_llm("model")


@pytest.mark.asyncio
async def test_resolution_has_a_total_deadline_even_if_transport_never_times_out():
    async def respond(request):
        await asyncio.sleep(0.2)
        return httpx2.Response(200, json={"api_key": "late"})
    async with Marketplacer("https://marketplace.test", timeout_seconds=0.02,
                            transport=httpx2.MockTransport(respond)) as client:
        with pytest.raises(MarketplaceResolveError) as error:
            await client.resolve_llm("model")
        assert error.value.status_code == 503


@pytest.mark.asyncio
async def test_strict_catalog_lookup_distinguishes_outage_from_a_missing_model():
    def unavailable(request):
        raise httpx2.ConnectError("unavailable", request=request)

    client = Marketplacer("https://marketplace.test", transport=httpx2.MockTransport(unavailable))
    try:
        with pytest.raises(MarketplaceResolveError) as error:
            await client.get_catalog_llm("model", strict=True)
        assert error.value.status_code == 503
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_model_configuration_error_type_survives_the_sdk_boundary():
    client = Marketplacer("https://marketplace.test",
        transport=httpx2.MockTransport(lambda request: httpx2.Response(500,
            json={"detail": {"code": "model_config_error", "message": "Model credential unavailable"}})))
    try:
        with pytest.raises(MarketplaceResolveError) as error:
            await client.resolve_llm("model")
        assert error.value.error_type == "model_config_error"
        assert error.value.status_code == 500
    finally:
        await client.close()


