from __future__ import annotations

import asyncio
import json

import httpx2
import pytest
from local_runtime.api.routes import mr_hub


class _Store:
    def get_token(self) -> str:
        return "test-pat-workspace-token"

    def status(self) -> dict[str, object]:
        return {"connected": True, "storage": "local"}


def test_gitlab_status_exposes_the_configured_instance(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CAIRNLY_MR_HUB_TRANSPORT", raising=False)
    monkeypatch.setattr(mr_hub, "get_gitlab_pat_store", lambda: _Store())
    monkeypatch.setattr(mr_hub, "resolve_gitlab_url", lambda: "https://gitlab.example/")

    response = asyncio.run(mr_hub.gitlab_status(auth=None, settings=None))

    assert json.loads(response.body) == {
        "connected": True,
        "storage": "local",
        "gitlab_url": "https://gitlab.example",
        "transport": "http",
    }


@pytest.mark.parametrize(("setting", "reported"), [("glab", "glab"), ("glab-cli", "http")])
def test_gitlab_status_reports_the_transport_that_is_actually_serving(
    monkeypatch: pytest.MonkeyPatch, setting: str, reported: str
) -> None:
    """"Is the CLI on yet?" has to be answerable without breaking anything.

    A correctly spelled `glab` turns the CLI on and logs nothing, so before
    this the only way to confirm a rollout was to make `glab` fail and watch
    for a 502. The mistyped case is the one that needs reporting most: it reads
    as valid to whoever set it and silently keeps HTTP, so what this field
    reports is the transport in force, never the string that was asked for.
    """

    monkeypatch.setenv("CAIRNLY_MR_HUB_TRANSPORT", setting)
    monkeypatch.setattr(mr_hub, "get_gitlab_pat_store", lambda: _Store())
    monkeypatch.setattr(mr_hub, "resolve_gitlab_url", lambda: "https://gitlab.example/")

    response = asyncio.run(mr_hub.gitlab_status(auth=None, settings=None))

    assert json.loads(response.body)["transport"] == reported


def test_gitlab_config_updates_the_runtime_owned_instance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured: list[str] = []

    class _ConfigStore(_Store):
        async def set_gitlab_url(self, gitlab_url: str) -> dict[str, object]:
            configured.append(gitlab_url)
            return {
                "connected": True,
                "storage": "local",
                "gitlab_url": "https://gitlab.team.example",
            }

    class _Request:
        async def json(self) -> dict[str, str]:
            return {"gitlab_url": "https://gitlab.team.example"}

    monkeypatch.setattr(mr_hub, "get_gitlab_pat_store", lambda: _ConfigStore())

    response = asyncio.run(
        mr_hub.update_gitlab_config(
            request=_Request(),
            auth=None,
            settings=None,
        )
    )

    assert response.status_code == 200
    assert configured == ["https://gitlab.team.example"]
    assert json.loads(response.body)["gitlab_url"] == "https://gitlab.team.example"


def test_gitlab_token_connect_validates_against_the_submitted_instance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    saved: list[tuple[str, str | None]] = []

    class _TokenStore(_Store):
        async def save_token(
            self,
            token: str,
            *,
            authenticated_user_email: str | None = None,
            gitlab_url: str | None = None,
        ) -> dict[str, object]:
            _ = authenticated_user_email
            saved.append((token, gitlab_url))
            return {"connected": True, "storage": "local", "username": "alice"}

    class _Request:
        async def json(self) -> dict[str, str]:
            return {
                "token": "test-pat-team-token-value",
                "gitlab_url": "https://gitlab.team.example",
            }

    class _Auth:
        async def get_authenticated_user(self) -> dict[str, str]:
            return {"email": "alice@example.com"}

    monkeypatch.setattr(mr_hub, "get_gitlab_pat_store", lambda: _TokenStore())
    monkeypatch.setattr(
        mr_hub,
        "resolve_gitlab_url",
        lambda: "https://gitlab.team.example",
    )

    response = asyncio.run(
        mr_hub.save_gitlab_token(
            request=_Request(),
            auth=_Auth(),
            settings=None,
        )
    )

    assert response.status_code == 200
    assert saved == [
        ("test-pat-team-token-value", "https://gitlab.team.example"),
    ]
    assert json.loads(response.body)["gitlab_url"] == "https://gitlab.team.example"


def test_workspace_lookup_queries_exact_project_and_branch(monkeypatch: pytest.MonkeyPatch) -> None:
    requests: list[httpx2.Request] = []

    class _Client:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def __aenter__(self) -> _Client:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, url: str, **kwargs: object) -> httpx2.Response:
            request = httpx2.Request("GET", url, **kwargs)
            requests.append(request)
            if "/projects/" in request.url.path:
                return httpx2.Response(200, request=request, json={"id": 42})
            return httpx2.Response(
                200,
                request=request,
                json=[
                    {
                        "iid": 1,
                        "source_project_id": 99,
                        "updated_at": "2026-08-23T00:00:00Z",
                    },
                    {
                        "iid": 2,
                        "source_project_id": 42,
                        "updated_at": "2026-08-22T00:00:00Z",
                    },
                    {
                        "iid": 3,
                        "source_project_id": 42,
                        "updated_at": "2026-08-20T00:00:00Z",
                    },
                ],
            )

    monkeypatch.setattr(mr_hub, "get_gitlab_pat_store", lambda: _Store())
    monkeypatch.setattr(mr_hub, "resolve_gitlab_url", lambda: "https://gitlab.example")
    monkeypatch.setattr(mr_hub.httpx2, "AsyncClient", _Client)

    response = asyncio.run(
        mr_hub.find_mrs_by_source(
            source_project_path="group/repo",
            source_branch="feature/review",
            state="opened",
            auth=None,
            settings=None,
        )
    )

    assert response.status_code == 200
    assert json.loads(response.body)["items"][0]["iid"] == 2
    assert [item["iid"] for item in json.loads(response.body)["items"]] == [2, 3]
    assert requests[0].url.raw_path == b"/api/v4/projects/group%2Frepo"
    assert requests[1].url.path == "/api/v4/merge_requests"
    assert requests[1].url.params["source_branch"] == "feature/review"
    assert requests[1].headers["PRIVATE-TOKEN"] == "test-pat-workspace-token"


def test_workspace_create_uses_the_local_pat_without_persisting_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    posts: list[httpx2.Request] = []

    class _Request:
        async def json(self) -> dict[str, object]:
            return {
                "source_project_path": "group/repo",
                "target_project_path": "group/repo",
                "source_branch": "feature/review",
                "target_branch": "master",
                "title": "Review this",
                "description": "Details",
                "draft": False,
            }

    class _Client:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def __aenter__(self) -> _Client:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, url: str, **kwargs: object) -> httpx2.Response:
            request = httpx2.Request("GET", url, **kwargs)
            return httpx2.Response(200, request=request, json={"id": 42})

        async def post(self, url: str, **kwargs: object) -> httpx2.Response:
            request = httpx2.Request("POST", url, **kwargs)
            posts.append(request)
            return httpx2.Response(
                201,
                request=request,
                json={"project_id": 42, "iid": 7, "title": "Review this"},
            )

    monkeypatch.setattr(mr_hub, "get_gitlab_pat_store", lambda: _Store())
    monkeypatch.setattr(mr_hub, "resolve_gitlab_url", lambda: "https://gitlab.example")
    monkeypatch.setattr(mr_hub.httpx2, "AsyncClient", _Client)

    response = asyncio.run(
        mr_hub.create_mr_for_workspace(
            request=_Request(),
            auth=None,
            settings=None,
        )
    )

    assert response.status_code == 201
    assert len(posts) == 1
    assert posts[0].headers["PRIVATE-TOKEN"] == "test-pat-workspace-token"
    assert b"test-pat-workspace-token" not in posts[0].content
    assert json.loads(posts[0].content)["source_project_id"] == 42


def test_gitlab_projects_fetches_every_membership_page(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[httpx2.Request] = []

    class _Client:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def __aenter__(self) -> _Client:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, url: str, **kwargs: object) -> httpx2.Response:
            request = httpx2.Request("GET", url, **kwargs)
            requests.append(request)
            page = int(request.url.params["page"])
            if page == 1:
                payload = [
                    {
                        "id": project_id,
                        "name": f"Project {project_id}",
                        "path_with_namespace": f"group/project-{project_id}",
                        "http_url_to_repo": f"https://gitlab.example/group/project-{project_id}.git",
                    }
                    for project_id in range(100)
                ]
            else:
                payload = [{
                    "id": 100,
                    "name": "Project 100",
                    "path_with_namespace": "group/project-100",
                    "http_url_to_repo": "https://gitlab.example/group/project-100.git",
                }]
            return httpx2.Response(200, request=request, json=payload)

    monkeypatch.setattr(mr_hub, "get_gitlab_pat_store", lambda: _Store())
    monkeypatch.setattr(mr_hub, "resolve_gitlab_url", lambda: "https://gitlab.example")
    monkeypatch.setattr(mr_hub.httpx2, "AsyncClient", _Client)

    response = asyncio.run(
        mr_hub.list_gitlab_projects(
            auth=None,
            settings=None,
        )
    )

    payload = json.loads(response.body)
    assert response.status_code == 200
    assert payload["count"] == 101
    assert payload["truncated"] is False
    assert [request.url.params["page"] for request in requests] == ["1", "2"]
    assert requests[0].url.params["membership"] == "true"
    assert requests[0].url.params["archived"] == "false"
    assert requests[0].url.params["simple"] == "true"
    assert requests[0].headers["PRIVATE-TOKEN"] == "test-pat-workspace-token"
