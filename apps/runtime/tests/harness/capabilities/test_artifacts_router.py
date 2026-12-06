"""Artifact routes: list, read and delete the user's artifact files, share them through the web client."""

from __future__ import annotations

import base64
import io
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx2
import local_runtime.chat.share as share_module
import pytest
from fastapi import FastAPI
from local_runtime.errors import install_error_handlers
from local_runtime.harness.capabilities.artifact.router import router
from local_runtime.harness.capabilities.artifact.share import ARTIFACT_SHARE_SCHEMA
from local_runtime.persistence.artifact.artifact_store import ArtifactShareState, ArtifactStore
from cairnly_sdk.chat import Chat

WEB = "https://cairnly.example"
BASE = "/api/artifacts"


class FakeAuth:
    async def load_access_token(self) -> str:
        return "opaque-session"

    async def refresh_authenticated_user(self, *, force: bool = False) -> dict[str, Any]:
        return {"user_id": "u1"}


def _unzip(body: bytes) -> dict[str, Any]:
    """An uploaded share zip as the BFF reads it: the manifest, the entry file and the assets."""
    with zipfile.ZipFile(io.BytesIO(body)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        names = archive.namelist()
        return {
            **manifest,
            "names": names,
            "content": archive.read(manifest["entry"]).decode("utf-8"),
            "assets": {
                name: "data:image/png;base64," + base64.b64encode(archive.read(name)).decode()
                for name in names
                if name.startswith("assets/")
            },
        }


class FakeArtifactShares:
    """An in-memory ``/api/artifact-shares`` with the BFF's response shapes."""

    def __init__(self) -> None:
        self.uploads: list[dict[str, Any]] = []
        self.requests: list[httpx2.Request] = []
        self.shares: dict[str, dict[str, Any]] = {}
        # The web client's answer to recording a copy, to test that a failure is survivable.
        self.fork_status = 200

    def handler(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        path = request.url.path
        if request.method == "POST" and path == "/api/artifact-shares":
            assert "content-encoding" not in request.headers, "a zip is compressed already"
            assert request.headers["content-type"] == "application/zip"
            payload = _unzip(request.content)
            self.uploads.append(payload)
            key = f"{payload['source']['chat_id']}:{payload['source']['artifact_id']}"
            view = {
                "share_id": "abcdefghijklmnopqrstuv",
                "path": "/share/artifact/abcdefghijklmnopqrstuv",
                "title": payload["title"],
                "kind": payload["kind"],
                "version": payload["version"],
                "created_at": "2026-10-05T09:30:00Z",
                "updated_at": "2026-10-05T09:31:00Z",
                "expires_at": "2027-04-03T09:31:00Z",
                "expired": False,
                "visibility": request.url.params.get("visibility")
                or self.shares.get(key, {}).get("visibility", "link"),
                "likes": self.shares.get(key, {}).get("likes", 0),
                "dislikes": self.shares.get(key, {}).get("dislikes", 0),
                "forks": self.shares.get(key, {}).get("forks", 0),
                "my_vote": 0,
                "owner_name": "Ada",
                "is_owner": True,
                "content": payload["content"],
                "assets": payload["assets"],
                "report": payload.get("report") is True,
            }
            self.shares[key] = view
            return httpx2.Response(200, json=view)
        if request.method == "GET" and path == "/api/artifact-shares":
            key = f"{request.url.params['chat_id']}:{request.url.params['artifact_id']}"
            return httpx2.Response(200, json={"share": self.shares.get(key)})
        if request.method == "GET" and path == "/api/artifact-shares/public":
            kind = request.url.params.get("kind")
            items = [
                v
                for v in self.shares.values()
                if v["visibility"] == "public" and (not kind or v["kind"] == kind)
            ]
            return httpx2.Response(200, json={"items": items, "has_more": False})
        if request.method == "PUT" and path.endswith("/vote"):
            view = next((v for v in self.shares.values() if v["share_id"] == path.split("/")[3]), None)
            if view is None:
                return httpx2.Response(404, json={"detail": "Shared artifact not found"})
            if view["visibility"] != "public":
                return httpx2.Response(409, json={"detail": "Only artifacts listed in Public can be rated"})
            value = json.loads(request.content)["value"]
            before = view.get("my_vote", 0)
            view["likes"] += (value == 1) - (before == 1)
            view["dislikes"] += (value == -1) - (before == -1)
            view["my_vote"] = value
            return httpx2.Response(200, json=view)
        if request.method == "POST" and path.endswith("/fork"):
            if self.fork_status != 200:
                return httpx2.Response(self.fork_status, json={"detail": "Try again"})
            view = next((v for v in self.shares.values() if v["share_id"] == path.split("/")[3]), None)
            if view is None:
                return httpx2.Response(404, json={"detail": "Shared artifact not found"})
            view["forks"] += 1
            return httpx2.Response(200, json=view)
        if request.method == "PATCH" and path.startswith("/api/artifact-shares/"):
            share_id = path.rsplit("/", 1)[-1]
            view = next((v for v in self.shares.values() if v["share_id"] == share_id), None)
            if view is None:
                return httpx2.Response(404, json={"detail": "Shared artifact not found"})
            view["visibility"] = json.loads(request.content)["visibility"]
            return httpx2.Response(200, json=view)
        if request.method == "GET" and path.startswith("/api/artifact-shares/"):
            parts = path.split("/")
            view = next((v for v in self.shares.values() if v["share_id"] == parts[3]), None)
            if view is None:
                return httpx2.Response(404, json={"detail": "Shared artifact not found"})
            if len(parts) == 5 and parts[4] == "content":
                return httpx2.Response(
                    200,
                    json={
                        "schema": ARTIFACT_SHARE_SCHEMA,
                        "kind": view["kind"],
                        "content": view["content"],
                        "assets": view["assets"],
                    },
                )
            return httpx2.Response(200, json=view)
        if request.method == "DELETE" and path.startswith("/api/artifact-shares/"):
            share_id = path.rsplit("/", 1)[-1]
            for key, view in list(self.shares.items()):
                if view["share_id"] == share_id:
                    del self.shares[key]
                    return httpx2.Response(204)
            return httpx2.Response(404)
        return httpx2.Response(404)


@pytest.fixture
def web(monkeypatch) -> FakeArtifactShares:
    fake = FakeArtifactShares()

    def _client(*, timeout: Any, **kwargs: Any) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(
            transport=httpx2.MockTransport(fake.handler), timeout=timeout, **kwargs
        )

    monkeypatch.setattr(share_module, "make_http_client", _client)
    return fake


def _app(
    tmp_path: Path,
    *,
    incognito: bool = False,
    chat_titles: dict[str, str] | None = None,
) -> tuple[FastAPI, ArtifactStore]:
    app = FastAPI()
    install_error_handlers(app)

    async def get_chat(chat_id: str) -> Chat:
        if chat_id == "chat_gone":
            raise KeyError(chat_id)
        title = (chat_titles or {}).get(chat_id, "Chat")
        return Chat(
            chat_id=chat_id,
            user_id="u1",
            title=title,
            metadata={"composer_preferences": {"incognito": incognito}},
        )

    app.state.manager = SimpleNamespace(
        chat_repository=SimpleNamespace(get_chat=get_chat),
        chat_meta_store=SimpleNamespace(data_root=tmp_path / "data"),
        auth=FakeAuth(),
        settings=SimpleNamespace(web_client_bff_url=WEB),
    )
    app.include_router(router)
    return app, ArtifactStore(tmp_path / "data")


def _create(
    store: ArtifactStore,
    *,
    ws: str | None = "ws1",
    chat_id: str | None = "chat_1",
    kind: str = "html",
    title: str = "Dash",
    content: str = "<!doctype html>v1",
) -> str:
    return store.create(
        workspace_id=ws, chat_id=chat_id, kind=kind, title=title, content=content
    ).record.artifact_id


def _path(store: ArtifactStore, artifact_id: str) -> Path:
    found = store.get(artifact_id, with_content=False)
    assert found is not None
    return found.path


async def _call(app: FastAPI, method: str, path: str, *, json: Any = None) -> httpx2.Response:
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://runtime"
    ) as client:
        return await client.request(method, path, json=json)


@pytest.mark.asyncio
async def test_list_and_read_the_file_as_it_is_now(tmp_path: Path) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="document", title="Spec", content="v1")
    _path(store, artifact_id).write_text("v2, edited with regular tools")

    listed = await _call(app, "GET", BASE)
    read = await _call(app, "GET", f"{BASE}/{artifact_id}")
    unknown = await _call(app, "GET", f"{BASE}/art_0000000000")
    malformed = await _call(app, "GET", f"{BASE}/../../etc")

    [item] = listed.json()
    assert (
        item["artifact_id"],
        item["kind"],
        item["path"],
        item["workspace_id"],
        item["chat_id"],
        item["exists"],
    ) == (
        artifact_id,
        "document",
        str((tmp_path / "data" / "artifacts" / "spec" / "spec.md").resolve()),
        "ws1",
        "chat_1",
        True,
    )
    assert read.json()["content"] == "v2, edited with regular tools"
    assert unknown.status_code == 404 and malformed.status_code in {404, 422}


@pytest.mark.asyncio
async def test_lists_filter_by_workspace_and_kind_and_outlive_their_chats(tmp_path: Path) -> None:
    app, store = _app(tmp_path, chat_titles={"chat_2": "Q3 review"})
    _create(store, ws="ws1", kind="document", title="Report", content="r")
    _create(store, ws="ws2", chat_id="chat_2", kind="slides", title="Deck", content="d")
    _create(store, ws="ws2", chat_id=None, kind="poster", title="Poster", content="p")
    # Made in a workspace and chat that are gone: still the user's.
    _create(store, ws="ws_gone", chat_id="chat_gone", kind="document", title="Orphan", content="o")

    everything = (await _call(app, "GET", BASE)).json()
    decks = (await _call(app, "GET", f"{BASE}?kind=slides&kind=poster")).json()
    only_ws1 = (await _call(app, "GET", f"{BASE}?workspace_id=ws1")).json()

    assert {(item["title"], item["workspace_id"], item["chat_title"]) for item in everything} == {
        ("Report", "ws1", "Chat"),
        ("Deck", "ws2", "Q3 review"),
        ("Poster", "ws2", None),
        ("Orphan", "ws_gone", None),
    }
    assert sorted(item["kind"] for item in decks) == ["poster", "slides"]
    assert [item["title"] for item in only_ws1] == ["Report"]


@pytest.mark.asyncio
async def test_a_deleted_file_is_listed_as_missing_and_cannot_be_read_or_shared(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="document", title="Gone", content="x")
    _path(store, artifact_id).unlink()

    listed = (await _call(app, "GET", BASE)).json()
    read = await _call(app, "GET", f"{BASE}/{artifact_id}")
    shared = await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    assert listed[0]["exists"] is False
    assert (read.status_code, read.json()["code"]) == (404, "artifact_file_missing")
    assert shared.status_code == 404 and web.uploads == []


@pytest.mark.asyncio
async def test_deleting_an_artifact_removes_its_link_then_its_file(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    kept = _create(store, title="Kept")
    artifact_id = _create(store, title="Shared")
    path = _path(store, artifact_id)
    await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    deleted = await _call(app, "DELETE", f"{BASE}/{artifact_id}")
    again = await _call(app, "DELETE", f"{BASE}/{artifact_id}")

    assert deleted.status_code == 204 and web.shares == {}
    assert not path.exists()
    assert [item["artifact_id"] for item in (await _call(app, "GET", BASE)).json()] == [kept]
    assert again.status_code == 404


@pytest.mark.asyncio
async def test_an_artifact_whose_link_cannot_be_removed_is_kept(
    tmp_path: Path, monkeypatch
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store)
    store.set_share(
        artifact_id,
        ArtifactShareState(share_id="abcdefghijklmnopqrstuv", url="u", visibility="link"),
    )

    def _down(*, timeout: Any, **kwargs: Any) -> httpx2.AsyncClient:
        def handler(request: httpx2.Request) -> httpx2.Response:
            raise httpx2.ConnectError("vpn down")

        return httpx2.AsyncClient(transport=httpx2.MockTransport(handler), timeout=timeout, **kwargs)

    monkeypatch.setattr(share_module, "make_http_client", _down)

    response = await _call(app, "DELETE", f"{BASE}/{artifact_id}")

    assert (response.status_code, response.json()["code"]) == (503, "artifact_share_unreachable")
    assert _path(store, artifact_id).exists()


@pytest.mark.asyncio
async def test_share_publishes_the_file_and_can_be_deleted(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store)
    _path(store, artifact_id).write_text("<!doctype html>v2")

    before = await _call(app, "GET", f"{BASE}/{artifact_id}/share")
    shared = await _call(app, "POST", f"{BASE}/{artifact_id}/share")
    after = await _call(app, "GET", f"{BASE}/{artifact_id}/share")
    deleted = await _call(app, "DELETE", f"{BASE}/{artifact_id}/share")

    assert before.json() == {"share": None}
    assert shared.status_code == 200, shared.text
    assert shared.json()["url"] == f"{WEB}/share/artifact/abcdefghijklmnopqrstuv"
    assert after.json()["share"]["share_id"] == "abcdefghijklmnopqrstuv"
    assert deleted.json() == {"share": None} and web.shares == {}
    [upload] = web.uploads
    assert upload["schema"] == ARTIFACT_SHARE_SCHEMA
    assert (upload["kind"], upload["title"], upload["version"], upload["content"]) == (
        "html",
        "Dash",
        1,
        "<!doctype html>v2",
    )
    assert upload["source"] == {
        "client": "desktop",
        "chat_id": "chat_1",
        "artifact_id": artifact_id,
    }
    assert web.requests[1].headers["authorization"] == "Bearer opaque-session"


@pytest.mark.asyncio
async def test_artifacts_without_a_chat_are_shared_under_their_workspace(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, chat_id=None)

    await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    assert web.uploads[0]["source"]["chat_id"] == "workspace:ws1"


@pytest.mark.asyncio
async def test_sharing_refuses_artifacts_from_incognito_chats(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path, incognito=True)
    artifact_id = _create(store, kind="plan", title="P", content="x")

    incognito = await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    assert (incognito.status_code, incognito.json()["code"]) == (403, "artifact_share_incognito")
    assert web.uploads == []


@pytest.mark.asyncio
async def test_web_client_errors_use_artifact_share_codes(tmp_path: Path, monkeypatch) -> None:
    def _down(*, timeout: Any, **kwargs: Any) -> httpx2.AsyncClient:
        def handler(request: httpx2.Request) -> httpx2.Response:
            raise httpx2.ConnectError("vpn down")

        return httpx2.AsyncClient(transport=httpx2.MockTransport(handler), timeout=timeout, **kwargs)

    monkeypatch.setattr(share_module, "make_http_client", _down)
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="document", title="D", content="x")

    response = await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    assert (response.status_code, response.json()["code"]) == (503, "artifact_share_unreachable")


@pytest.mark.asyncio
async def test_visibility_and_the_local_share_record(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="slides", title="Deck", content="x")

    too_early = await _call(
        app, "PATCH", f"{BASE}/{artifact_id}/share", json={"visibility": "public"}
    )
    await _call(app, "POST", f"{BASE}/{artifact_id}/share")
    listed_shared = (await _call(app, "GET", BASE)).json()
    public = await _call(app, "PATCH", f"{BASE}/{artifact_id}/share", json={"visibility": "public"})
    listed_public = (await _call(app, "GET", BASE)).json()
    bad = await _call(app, "PATCH", f"{BASE}/{artifact_id}/share", json={"visibility": "everyone"})
    await _call(app, "DELETE", f"{BASE}/{artifact_id}/share")
    listed_unshared = (await _call(app, "GET", BASE)).json()

    assert (too_early.status_code, too_early.json()["code"]) == (409, "artifact_share_missing")
    assert listed_shared[0]["share"] == {
        "share_id": "abcdefghijklmnopqrstuv",
        "url": f"{WEB}/share/artifact/abcdefghijklmnopqrstuv",
        "visibility": "link",
    }
    assert public.json()["visibility"] == "public"
    assert listed_public[0]["share"]["visibility"] == "public"
    assert bad.status_code == 422
    assert listed_unshared[0]["share"] is None


@pytest.mark.asyncio
async def test_public_gallery_and_shared_artifacts_go_through_the_web_client(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="poster", title="AI Day", content="<poster/>")
    await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    hidden = (await _call(app, "GET", f"{BASE}/public")).json()
    await _call(app, "PATCH", f"{BASE}/{artifact_id}/share", json={"visibility": "public"})
    listed = (await _call(app, "GET", f"{BASE}/public?kind=poster")).json()
    detail = await _call(app, "GET", f"{BASE}/shared/abcdefghijklmnopqrstuv")
    missing = await _call(app, "GET", f"{BASE}/shared/zzzzzzzzzzzzzzzzzzzzzz")
    malformed = await _call(app, "GET", f"{BASE}/shared/short")

    assert hidden == {"items": [], "has_more": False}
    [item] = listed["items"]
    assert (item["title"], item["kind"], item["owner_name"], item["url"]) == (
        "AI Day",
        "poster",
        "Ada",
        f"{WEB}/share/artifact/abcdefghijklmnopqrstuv",
    )
    assert detail.status_code == 200 and detail.json()["content"] == "<poster/>"
    assert (missing.status_code, missing.json()["code"]) == (404, "artifact_share_not_found")
    assert malformed.status_code == 422


@pytest.mark.asyncio
async def test_a_shared_artifact_can_be_copied_into_the_users_artifacts(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    original = _create(store, kind="poster", title="AI Day", content="<poster/>")
    await _call(app, "POST", f"{BASE}/{original}/share")
    # Someone else's share, as far as this user is concerned.
    next(iter(web.shares.values()))["is_owner"] = False

    copied = await _call(app, "POST", f"{BASE}/clone", json={"share_id": "abcdefghijklmnopqrstuv"})

    assert copied.status_code == 201, copied.text
    body = copied.json()
    assert body["artifact_id"] != original
    assert (body["kind"], body["title"], body["content"]) == ("poster", "AI Day", "<poster/>")
    assert body["source"] == {
        "share_id": "abcdefghijklmnopqrstuv",
        "title": "AI Day",
        "artifact_id": None,
        "owner_name": "Ada",
    }
    assert (body["workspace_id"], body["chat_id"], body["share"]) == (None, None, None)
    assert Path(body["path"]).name == "ai-day-2.poster.jsx"
    listed = (await _call(app, "GET", BASE)).json()
    assert {item["artifact_id"] for item in listed} == {original, body["artifact_id"]}


@pytest.mark.asyncio
async def test_a_copy_can_go_straight_to_a_chat_and_own_shares_have_no_owner_name(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    original = _create(store, kind="slides", title="Q3", content="export default [];")
    await _call(app, "POST", f"{BASE}/{original}/share")

    copied = await _call(
        app,
        "POST",
        f"{BASE}/clone",
        json={"share_id": "abcdefghijklmnopqrstuv", "workspace_id": "ws9", "chat_id": "chat_9"},
    )
    half = await _call(
        app,
        "POST",
        f"{BASE}/clone",
        json={"share_id": "abcdefghijklmnopqrstuv", "chat_id": "chat_9"},
    )
    missing = await _call(app, "POST", f"{BASE}/clone", json={"share_id": "zzzzzzzzzzzzzzzzzzzzzz"})

    assert copied.status_code == 201, copied.text
    assert (copied.json()["workspace_id"], copied.json()["chat_id"]) == ("ws9", "chat_9")
    assert copied.json()["source"]["owner_name"] is None
    assert half.status_code == 422
    assert (missing.status_code, missing.json()["code"]) == (404, "artifact_share_not_found")


@pytest.mark.asyncio
async def test_an_artifact_can_be_renamed_and_handed_to_another_chat_keeping_its_link(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store)
    await _call(app, "POST", f"{BASE}/{artifact_id}/share")
    path = _path(store, artifact_id)

    renamed = await _call(
        app, "PATCH", f"{BASE}/{artifact_id}", json={"title": "  Q4   dashboard "}
    )
    moved = await _call(
        app, "PATCH", f"{BASE}/{artifact_id}", json={"workspace_id": "ws2", "chat_id": "chat_2"}
    )
    still_linked = (await _call(app, "GET", f"{BASE}/{artifact_id}/share")).json()
    await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["title"] == "Q4 dashboard" and Path(renamed.json()["path"]) == path
    assert (moved.json()["workspace_id"], moved.json()["chat_id"]) == ("ws2", "chat_2")
    assert (await _call(app, "GET", f"{BASE}?workspace_id=ws2")).json()[0][
        "artifact_id"
    ] == artifact_id
    # The link is still found, and sharing again refreshes it rather than making a second one.
    assert still_linked["share"]["share_id"] == "abcdefghijklmnopqrstuv"
    assert [upload["source"]["chat_id"] for upload in web.uploads] == ["chat_1", "chat_1"]
    assert len(web.shares) == 1


@pytest.mark.asyncio
async def test_a_fork_is_a_separate_copy_that_remembers_its_original(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(
        store, kind="poster", title="AI Day", content="export default () => null;"
    )
    await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    response = await _call(
        app,
        "POST",
        f"{BASE}/{artifact_id}/fork",
        json={"title": "Copy of AI Day", "workspace_id": "ws2", "chat_id": "chat_2"},
    )

    assert response.status_code == 201, response.text
    fork = response.json()
    assert fork["artifact_id"] != artifact_id
    assert (fork["kind"], fork["title"], fork["content"]) == (
        "poster",
        "Copy of AI Day",
        "export default () => null;",
    )
    assert (fork["workspace_id"], fork["chat_id"]) == ("ws2", "chat_2")
    assert fork["source"] == {
        "title": "AI Day",
        "share_id": None,
        "artifact_id": artifact_id,
        "owner_name": None,
    }
    # Its own file, and no web link: the original keeps both.
    assert Path(fork["path"]) != _path(store, artifact_id)
    assert fork["share"] is None
    original = (await _call(app, "GET", f"{BASE}/{artifact_id}")).json()
    assert (original["chat_id"], original["share"]["share_id"]) == (
        "chat_1",
        "abcdefghijklmnopqrstuv",
    )


@pytest.mark.asyncio
async def test_a_fork_keeps_the_title_by_default_and_needs_the_file(tmp_path: Path) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store)
    gone_id = _create(store, title="Gone")
    _path(store, gone_id).unlink()

    plain = await _call(app, "POST", f"{BASE}/{artifact_id}/fork", json={})
    gone = await _call(app, "POST", f"{BASE}/{gone_id}/fork", json={})
    half = await _call(app, "POST", f"{BASE}/{artifact_id}/fork", json={"chat_id": "chat_2"})

    assert plain.status_code == 201, plain.text
    assert (plain.json()["title"], plain.json()["workspace_id"]) == ("Dash", None)
    assert (gone.status_code, gone.json()["code"]) == (404, "artifact_file_missing")
    assert half.status_code == 422


@pytest.mark.asyncio
async def test_updates_validate_the_request_and_the_artifact(tmp_path: Path) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store)

    blank = await _call(app, "PATCH", f"{BASE}/{artifact_id}", json={"title": "   "})
    half = await _call(app, "PATCH", f"{BASE}/{artifact_id}", json={"workspace_id": "ws2"})
    unknown = await _call(app, "PATCH", f"{BASE}/art_0000000000", json={"title": "X"})

    assert (blank.status_code, blank.json()["code"]) == (422, "artifact_invalid")
    assert half.status_code == 422
    assert unknown.status_code == 404


@pytest.mark.asyncio
async def test_a_web_client_without_artifact_shares_is_reported_as_unavailable(
    tmp_path: Path, monkeypatch
) -> None:
    # An older deployment answers unknown API paths with its HTML app.
    def _client(*, timeout: Any, **kwargs: Any) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(
            transport=httpx2.MockTransport(
                lambda request: httpx2.Response(200, text="<!doctype html><div id=app></div>")
            ),
            timeout=timeout,
            **kwargs,
        )

    monkeypatch.setattr(share_module, "make_http_client", _client)
    app, _ = _app(tmp_path)

    gallery = await _call(app, "GET", f"{BASE}/public")
    copied = await _call(app, "POST", f"{BASE}/clone", json={"share_id": "abcdefghijklmnopqrstuv"})

    assert (gallery.status_code, gallery.json()["code"]) == (503, "artifact_share_unavailable")
    assert (copied.status_code, copied.json()["code"]) == (503, "artifact_share_unavailable")


PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16


@pytest.mark.asyncio
async def test_assets_come_as_data_urls_and_the_archive_opens_like_a_static_site(
    tmp_path: Path,
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="html", title="Dash", content='<img src="assets/logo.png">')
    store.add_asset(artifact_id, "logo.png", PNG)

    listed = (await _call(app, "GET", f"{BASE}/{artifact_id}")).json()
    assets = (await _call(app, "GET", f"{BASE}/{artifact_id}/assets")).json()
    archive = await _call(app, "GET", f"{BASE}/{artifact_id}/archive")

    assert listed["asset_count"] == 1
    assert assets == {
        "assets": [
            {
                "path": "assets/logo.png",
                "media_type": "image/png",
                "size_bytes": len(PNG),
                "data_url": "data:image/png;base64," + base64.b64encode(PNG).decode(),
            }
        ]
    }
    assert archive.status_code == 200 and archive.headers["content-type"] == "application/zip"
    assert 'filename="dash.zip"' in archive.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(archive.content)) as zipped:
        assert sorted(zipped.namelist()) == ["dash/assets/logo.png", "dash/dash.html"]
        assert zipped.read("dash/assets/logo.png") == PNG


@pytest.mark.asyncio
async def test_a_fork_copies_the_assets(tmp_path: Path) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="poster", title="AI Day", content="export default () => null;")
    store.add_asset(artifact_id, "logo.png", PNG)

    fork = (await _call(app, "POST", f"{BASE}/{artifact_id}/fork", json={})).json()

    record = store.get(fork["artifact_id"], with_content=False).record
    assert store.read_assets(record) == {"assets/logo.png": PNG}
    assert fork["asset_count"] == 1


@pytest.mark.asyncio
async def test_a_share_uploads_a_zip_with_its_assets_and_a_copy_keeps_them(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="poster", title="AI Day", content="<poster/>")
    store.add_asset(artifact_id, "logo.png", PNG)

    await _call(app, "POST", f"{BASE}/{artifact_id}/share")
    shared = (await _call(app, "GET", f"{BASE}/shared/abcdefghijklmnopqrstuv")).json()
    copied = (await _call(app, "POST", f"{BASE}/clone", json={"share_id": "abcdefghijklmnopqrstuv"})).json()

    [upload] = web.uploads
    assert sorted(upload["names"]) == ["ai-day.poster.jsx", "assets/logo.png", "manifest.json"]
    assert (upload["schema"], upload["entry"], upload["kind"]) == (
        ARTIFACT_SHARE_SCHEMA,
        "ai-day.poster.jsx",
        "poster",
    )
    assert shared["assets"] == {"assets/logo.png": "data:image/png;base64," + base64.b64encode(PNG).decode()}
    record = store.get(copied["artifact_id"], with_content=False).record
    assert store.read_assets(record) == {"assets/logo.png": PNG}


@pytest.mark.asyncio
async def test_an_html_report_stays_a_report_through_forks_and_shares(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    report_id = store.create(
        workspace_id="ws1", chat_id="chat_1", kind="html", title="Q3 review",
        content="<!doctype html><h1>Q3</h1>", report=True,
    ).record.artifact_id
    not_html = store.create(
        workspace_id="ws1", chat_id="chat_1", kind="document", title="Notes", content="# n", report=True,
    ).record

    listed = {item["artifact_id"]: item for item in (await _call(app, "GET", BASE)).json()}
    fork = (await _call(app, "POST", f"{BASE}/{report_id}/fork", json={})).json()
    await _call(app, "POST", f"{BASE}/{report_id}/share")
    shared = (await _call(app, "GET", f"{BASE}/shared/abcdefghijklmnopqrstuv")).json()

    assert listed[report_id]["report"] is True
    assert not_html.report is False, "only an html artifact can be a report"
    assert fork["report"] is True
    assert web.uploads[0]["report"] is True
    assert shared["report"] is True


def _uploads_with_visibility(web: FakeArtifactShares) -> list[str | None]:
    return [
        request.url.params.get("visibility")
        for request in web.requests
        if request.method == "POST" and request.url.path == "/api/artifact-shares"
    ]


@pytest.mark.asyncio
async def test_the_visibility_is_chosen_when_sharing_and_kept_when_updating(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="poster", title="AI Day", content="<poster/>")

    listed = await _call(
        app, "POST", f"{BASE}/{artifact_id}/share", json={"visibility": "public"}
    )
    in_gallery = (await _call(app, "GET", f"{BASE}/public")).json()["items"]
    # Updating the link later says nothing about visibility, so the web client keeps it.
    refreshed = await _call(app, "POST", f"{BASE}/{artifact_id}/share")
    only_link = await _call(
        app, "POST", f"{BASE}/{artifact_id}/share", json={"visibility": "link"}
    )
    invalid = await _call(
        app, "POST", f"{BASE}/{artifact_id}/share", json={"visibility": "everyone"}
    )

    assert listed.json()["visibility"] == "public" and [i["title"] for i in in_gallery] == ["AI Day"]
    assert refreshed.json()["visibility"] == "public"
    assert only_link.json()["visibility"] == "link"
    assert invalid.status_code == 422
    assert _uploads_with_visibility(web) == ["public", None, "link"]
    # The local record follows what the web client answered.
    assert (await _call(app, "GET", BASE)).json()[0]["share"]["visibility"] == "link"


@pytest.mark.asyncio
async def test_votes_and_copies_come_back_as_counts_on_shares_and_the_gallery(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="poster", title="AI Day", content="<poster/>")
    await _call(app, "POST", f"{BASE}/{artifact_id}/share", json={"visibility": "public"})
    # Someone else's share, as far as this user is concerned.
    next(iter(web.shares.values()))["is_owner"] = False
    shared = f"{BASE}/shared/abcdefghijklmnopqrstuv"

    liked = await _call(app, "PUT", f"{shared}/vote", json={"value": 1})
    switched = await _call(app, "PUT", f"{shared}/vote", json={"value": -1})
    cleared = await _call(app, "PUT", f"{shared}/vote", json={"value": 0})
    invalid = await _call(app, "PUT", f"{shared}/vote", json={"value": 2})
    malformed = await _call(app, "PUT", f"{BASE}/shared/short/vote", json={"value": 1})
    copied = await _call(app, "POST", f"{BASE}/clone", json={"share_id": "abcdefghijklmnopqrstuv"})
    [item] = (await _call(app, "GET", f"{BASE}/public")).json()["items"]
    status = (await _call(app, "GET", f"{BASE}/{artifact_id}/share")).json()["share"]

    assert [(r.status_code, r.json()["likes"], r.json()["dislikes"], r.json()["my_vote"]) for r in (liked, switched, cleared)] == [
        (200, 1, 0, 1),
        (200, 0, 1, -1),
        (200, 0, 0, 0),
    ]
    assert invalid.status_code == 422 and malformed.status_code == 422
    assert copied.status_code == 201
    assert (item["forks"], item["likes"], item["my_vote"]) == (1, 0, 0)
    assert (status["likes"], status["dislikes"], status["forks"]) == (0, 0, 1)
    assert [r.method for r in web.requests if r.url.path.endswith("/fork")] == ["POST"]


@pytest.mark.asyncio
async def test_only_public_artifacts_can_be_voted_on(tmp_path: Path, web: FakeArtifactShares) -> None:
    app, store = _app(tmp_path)
    artifact_id = _create(store, kind="poster", title="AI Day", content="<poster/>")
    await _call(app, "POST", f"{BASE}/{artifact_id}/share")

    refused = await _call(
        app, "PUT", f"{BASE}/shared/abcdefghijklmnopqrstuv/vote", json={"value": 1}
    )

    assert refused.status_code == 502
    assert "listed in Public" in refused.json()["message"]


@pytest.mark.asyncio
async def test_a_copy_is_made_even_when_the_web_client_cannot_record_it(
    tmp_path: Path, web: FakeArtifactShares
) -> None:
    app, store = _app(tmp_path)
    original = _create(store, kind="poster", title="AI Day", content="<poster/>")
    await _call(app, "POST", f"{BASE}/{original}/share")
    next(iter(web.shares.values()))["is_owner"] = False
    web.fork_status = 503

    copied = await _call(app, "POST", f"{BASE}/clone", json={"share_id": "abcdefghijklmnopqrstuv"})

    assert copied.status_code == 201
    assert copied.json()["content"] == "<poster/>"
    assert next(iter(web.shares.values()))["forks"] == 0
