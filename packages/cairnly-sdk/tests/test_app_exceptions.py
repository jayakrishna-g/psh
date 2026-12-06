"""The shared error envelope, and the case that turned a 422 into a 500.

Found in production: a waitlist endpoint answered 500 for a malformed email.
A wrong *type* returned 422 correctly, a wrong *value* did not -- because a
validator raising `ValueError` puts the exception instance in the error's
`ctx`, encoding it fails, and the failure lands in the catch-all handler.

The caller is then told the server broke when they sent a bad value, and the
message naming the bad field never reaches them.
"""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel, field_validator

from cairnly_sdk.app.exceptions import register_exception_handlers


class _Body(BaseModel):
    email: str

    @field_validator("email")
    @classmethod
    def _must_look_like_an_address(cls, value: str) -> str:
        if "@" not in value:
            raise ValueError("Enter a valid email address.")
        return value


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    register_exception_handlers(app)

    @app.post("/thing")
    async def create(body: _Body) -> dict[str, str]:
        return {"email": body.email}

    return TestClient(app, raise_server_exceptions=False)


def test_a_validator_raising_value_error_is_a_422_not_a_500(client: TestClient) -> None:
    response = client.post("/thing", json={"email": "not-an-address"})

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "RequestValidationError"


def test_the_response_still_says_which_field_and_why(client: TestClient) -> None:
    """A 422 whose body lost the reason is only marginally better than the 500."""

    errors = client.post("/thing", json={"email": "nope"}).json()["error"]["details"]["errors"]

    assert any("email" in error.get("loc", []) for error in errors)
    assert any("Enter a valid email address." in error.get("msg", "") for error in errors)


def test_a_wrong_type_still_works(client: TestClient) -> None:
    """The path that always worked, kept working -- it has no `ctx` to encode."""

    assert client.post("/thing", json={"email": 123}).status_code == 422


def test_a_missing_field_still_works(client: TestClient) -> None:
    assert client.post("/thing", json={}).status_code == 422
