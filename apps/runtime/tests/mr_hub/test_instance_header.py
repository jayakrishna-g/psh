"""The runtime tells MR Hub which GitLab the token belongs to.

Only ``X-Gitlab-Token`` used to travel upstream. MR Hub then searched whichever
instance it was configured for, and a token minted on a second instance came
back 401 — after the connect dialog had already said it worked (#247, #259).
"""

from __future__ import annotations

import pytest
from local_runtime.api.routes import mr_hub as route
from local_runtime.mr_hub.gitlab_pat_store import GITLAB_TOKEN_HEADER, GITLAB_URL_HEADER


class _Store:
    def __init__(self, token: str | None, url: str) -> None:
        self._token, self._url = token, url

    def get_token(self) -> str | None:
        return self._token

    def get_gitlab_url(self) -> str:
        return self._url


class _NoHarness:
    def get_token(self) -> None:
        return None


@pytest.fixture
def wired(monkeypatch: pytest.MonkeyPatch):
    def _apply(token: str | None, url: str) -> None:
        store = _Store(token, url)
        monkeypatch.setattr(route, "get_gitlab_pat_store", lambda: store)
        monkeypatch.setattr(route, "get_harness_pat_store", lambda: _NoHarness())
        monkeypatch.setattr(route, "resolve_gitlab_url", store.get_gitlab_url)
        monkeypatch.setattr(route, "_MR_HUB_URL_OVERRIDE", "http://127.0.0.1:8003")
        monkeypatch.setattr(route, "_mesh_client", lambda _s: _Mesh())
    return _apply


class _Mesh:
    def headers_for(self, *, actor):  # noqa: ANN001
        _ = actor
        return {}


class _Auth:
    async def get_authenticated_user(self):
        return {"user_id": "u1", "email": "someone@example.com"}


async def _headers(**kw) -> dict[str, str]:
    _, headers = await route._upstream_request(
        auth=_Auth(), settings=None, method="GET", path="/api/mr-hub/mr", **kw
    )
    return headers


async def test_the_instance_travels_with_the_token(wired) -> None:
    wired("test-pat-x", "https://gitlab-private.example.com")

    headers = await _headers()

    assert headers[GITLAB_TOKEN_HEADER] == "test-pat-x"
    assert headers[GITLAB_URL_HEADER] == "https://gitlab-private.example.com"


async def test_a_trailing_slash_is_not_sent(wired) -> None:
    # MR Hub normalizes too, but sending a clean value keeps the two sides
    # comparable by eye in a log.
    wired("test-pat-x", "https://gitlab.example.com/")

    assert (await _headers())[GITLAB_URL_HEADER] == "https://gitlab.example.com"


async def test_no_token_means_no_instance_header(wired) -> None:
    # The header describes the token. Without one there is nothing to describe,
    # and MR Hub should fall back to its own default rather than be steered by
    # a caller who has not authenticated at all.
    wired(None, "https://gitlab-private.example.com")

    headers = await _headers()

    assert GITLAB_TOKEN_HEADER not in headers
    assert GITLAB_URL_HEADER not in headers
