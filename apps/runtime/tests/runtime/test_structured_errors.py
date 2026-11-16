from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from local_runtime.errors import install_error_handlers


@pytest.mark.asyncio
async def test_installed_error_handler_promotes_structured_domain_error() -> None:
    app = FastAPI()

    @app.get("/mismatch")
    async def mismatch() -> None:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "scratch_reference_mismatch",
                "message": "Scratchpad token type does not match its manifest reference",
            },
        )

    install_error_handlers(app)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/mismatch")

    assert response.status_code == 409
    payload = response.json()
    assert payload["code"] == "scratch_reference_mismatch"
    assert payload["message"] == (
        "Scratchpad token type does not match its manifest reference"
    )
    assert payload["details"] == {
        "code": "scratch_reference_mismatch",
        "message": "Scratchpad token type does not match its manifest reference",
    }
    assert payload["request_id"] == response.headers["X-Request-ID"]
