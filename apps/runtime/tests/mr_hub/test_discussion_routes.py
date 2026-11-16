from __future__ import annotations

import asyncio
import json

import httpx2
import pytest
from fastapi.responses import JSONResponse
from local_runtime.api.routes import mr_hub


def test_discussion_reply_calls_gitlab_directly_with_the_local_pat(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[httpx2.Request] = []

    class _Store:
        def get_token(self) -> str:
            return "test-pat-local-token"

    class _Client:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def __aenter__(self) -> _Client:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def request(self, method: str, url: str, **kwargs: object) -> httpx2.Response:
            request = httpx2.Request(method, url, **kwargs)
            requests.append(request)
            return httpx2.Response(201, request=request, json={"id": 88})

    monkeypatch.setattr(mr_hub, "get_gitlab_pat_store", lambda: _Store())
    monkeypatch.setattr(mr_hub, "resolve_gitlab_url", lambda: "https://gitlab.example")
    monkeypatch.setattr(mr_hub.httpx2, "AsyncClient", _Client)

    response = asyncio.run(
        mr_hub._gitlab_discussion_request(
            method="POST",
            project_id=42,
            mr_iid=7,
            discussion_id="discussion/one",
            suffix="/notes",
            json_body={"body": "Looks good now"},
        )
    )

    assert response.status_code == 201
    assert len(requests) == 1
    request = requests[0]
    assert request.url == httpx2.URL(
        "https://gitlab.example/api/v4/projects/42/merge_requests/7/"
        "discussions/discussion%2Fone/notes"
    )
    assert request.headers["PRIVATE-TOKEN"] == "test-pat-local-token"
    assert json.loads(request.content) == {"body": "Looks good now"}


def test_reply_route_posts_then_resolves_without_using_the_hosted_mr_hub_route(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    actions: list[dict[str, object]] = []

    class _Request:
        async def json(self) -> dict[str, object]:
            return {"body": "Fixed in the latest push", "resolve": True}

    async def _direct_request(**kwargs: object) -> JSONResponse:
        actions.append(kwargs)
        return JSONResponse(status_code=200, content={"ok": True})

    monkeypatch.setattr(mr_hub, "_gitlab_discussion_request", _direct_request)

    response = asyncio.run(
        mr_hub.reply_to_mr_discussion(
            project_id=42,
            mr_iid=7,
            discussion_id="discussion-1",
            request=_Request(),
            auth=None,
            settings=None,
        )
    )

    assert response.status_code == 200
    assert actions == [
        {
            "method": "POST",
            "project_id": 42,
            "mr_iid": 7,
            "discussion_id": "discussion-1",
            "suffix": "/notes",
            "json_body": {"body": "Fixed in the latest push"},
        },
        {
            "method": "PUT",
            "project_id": 42,
            "mr_iid": 7,
            "discussion_id": "discussion-1",
            "json_body": {"resolved": True},
        },
    ]
