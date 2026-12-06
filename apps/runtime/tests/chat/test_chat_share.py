"""Chat sharing: transcript rendering, the web-client client, and the routes."""

from __future__ import annotations

import gzip
import json
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import httpx2
import local_runtime.chat.share as share_module
import pytest
from fastapi import FastAPI
from local_runtime.chat.http_router import router
from local_runtime.chat.share import (
    SHARE_SCHEMA,
    ChatShareError,
    WebClientShareClient,
    build_share_transcript,
)
from local_runtime.errors import install_error_handlers
from local_runtime.schemas.chat import ChatMessageRecord
from cairnly_sdk.chat import Chat

WEB = "https://cairnly.example"
EXPORTED_AT = datetime(2026, 10, 2, 9, 30, tzinfo=UTC)


def _record(role: str, **fields: Any) -> ChatMessageRecord:
    return ChatMessageRecord(message_id=fields.pop("message_id", f"msg_{role}"), chat_id="chat_1", role=role, **fields)


def _lines(transcript: bytes) -> list[dict[str, Any]]:
    # "\n" only, like the BFF: splitlines() would also split on U+2028.
    return [json.loads(line) for line in transcript.decode().split("\n") if line]


# -- Transcript ---------------------------------------------------------------


def test_transcript_has_a_header_and_one_line_per_visible_record() -> None:
    records = [
        _record("user", content="Why is CI red?", created_at=EXPORTED_AT),
        _record(
            "assistant",
            content="Fixed it.",
            model_name="cairnly-coding",
            metadata={"trace_id": "trace-1", "request_id": "req-1"},
            content_parts=[
                {"type": "reasoning", "text": "Look at the log", "order": 1},
                {"type": "tool-call", "toolCallId": "call_1", "toolName": "execute", "args": {"command": "make test"}, "order": 2},
                {"type": "tool-result", "toolCallId": "call_1", "result": "1 failed", "order": 3},
                {"type": "text", "text": "Fixed it.", "order": 4},
            ],
        ),
        _record("system", content="[compacted] ...", metadata={"kind": "compaction", "summary": "Earlier work", "segment_seq": 0}),
        _record("system", content="internal", metadata={"kind": "something_else"}),
        _record("status", content="Switched model to cairnly-work", metadata={"kind": "model_switch", "to_model": "cairnly-work"}),
        _record("plan", content="# Plan", metadata={"kind": "plan_saved", "slug": "fix-ci", "name": "Fix CI", "is_active": True}),
    ]

    lines = _lines(build_share_transcript(chat_id="chat_1", title="  CI is red  ", records=records, exported_at=EXPORTED_AT))

    assert lines[0] == {
        "type": "header",
        "schema": SHARE_SCHEMA,
        "title": "CI is red",
        "chat_id": "chat_1",
        "client": "desktop",
        "exported_at": "2026-10-02T09:30:00+00:00",
        "message_count": 5,
    }
    assert [line["role"] for line in lines[1:]] == ["user", "assistant", "system", "status", "plan"]
    assert all(line["type"] == "message" for line in lines[1:])
    user, assistant, compaction, status, plan = lines[1:]
    assert user["content"] == "Why is CI red?"
    assert user["created_at"] == "2026-10-02T09:30:00+00:00"
    # Tracing ids are not shared; tool calls are normalized to string args.
    assert assistant["metadata"] == {}
    assert assistant["model_name"] == "cairnly-coding"
    assert [part["type"] for part in assistant["content_parts"]] == ["reasoning", "tool-call", "tool-result", "text"]
    assert assistant["content_parts"][1]["args"] == '{"command": "make test"}'
    assert compaction["metadata"] == {"kind": "compaction", "summary": "Earlier work"}
    assert status["metadata"] == {"kind": "model_switch", "to_model": "cairnly-work"}
    assert plan["metadata"] == {"kind": "plan_saved", "slug": "fix-ci", "name": "Fix CI"}


def test_transcript_drops_parts_a_browser_cannot_resolve() -> None:
    records = [
        _record(
            "user",
            content="Look at these",
            content_parts=[
                {"type": "image", "url": "https://bucket.oss.example.com/chat-images/a.png", "order": 1},
                {"type": "image", "url": "/Users/me/Desktop/secret.png", "order": 2},
                {"type": "scratch_ref", "scratch_type": "file", "ref_id": "ref_1", "order": 3},
            ],
        )
    ]

    [_, user] = _lines(build_share_transcript(chat_id="chat_1", title=None, records=records))

    assert [part["url"] for part in user["content_parts"]] == ["https://bucket.oss.example.com/chat-images/a.png"]


def test_unicode_line_separators_stay_inside_their_record() -> None:
    text = "copied\u2028from a page\u2029and \x85 here"

    transcript = build_share_transcript(chat_id="chat_1", title="t", records=[_record("user", content=text)])

    assert transcript.count(b"\n") == 2  # header + one record
    assert _lines(transcript)[1]["content"] == text


def test_transcript_titles_untitled_chats_and_refuses_empty_ones() -> None:
    [header, _] = _lines(build_share_transcript(chat_id="chat_1", title=None, records=[_record("user", content="hi")]))
    assert header["title"] == "Untitled chat"

    with pytest.raises(ChatShareError) as excinfo:
        build_share_transcript(chat_id="chat_1", title="Empty", records=[_record("system", content="x")])
    assert (excinfo.value.status_code, excinfo.value.code) == (422, "chat_share_empty")


# -- Web-client client ----------------------------------------------------------


class FakeAuth:
    def __init__(self, *, token: str | None = "opaque-session", still_valid: bool = True) -> None:
        self.token = token
        self.still_valid = still_valid
        self.refresh_calls = 0

    async def load_access_token(self) -> str | None:
        return self.token

    async def refresh_authenticated_user(self, *, force: bool = False) -> dict[str, Any] | None:
        self.refresh_calls += 1
        return {"user_id": "u1"} if self.still_valid else None


class FakeWebClient:
    """An in-memory ``/api/chat-shares`` with the BFF's response shapes."""

    def __init__(self) -> None:
        self.requests: list[httpx2.Request] = []
        self.shares: dict[str, dict[str, Any]] = {}
        self.fail_with: httpx2.Response | Exception | None = None

    def handler(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        if isinstance(self.fail_with, Exception):
            raise self.fail_with
        if self.fail_with is not None:
            return self.fail_with
        path = request.url.path
        if request.method == "POST" and path == "/api/chat-shares":
            lines = _lines(gzip.decompress(request.content))
            header = lines[0]
            view = {
                "share_id": "abcdefghijklmnopqrstuv",
                "path": "/share/abcdefghijklmnopqrstuv",
                "title": header["title"],
                "owner_name": "Ada",
                "is_owner": True,
                "message_count": len(lines) - 1,
                "size_bytes": len(request.content),
                "created_at": "2026-10-02T09:30:00Z",
                "updated_at": "2026-10-02T09:31:00Z",
                "expires_at": "2027-03-31T09:31:00Z",
                "expired": False,
            }
            self.shares[header["chat_id"]] = view
            return httpx2.Response(200, json=view)
        if request.method == "GET" and path == "/api/chat-shares":
            return httpx2.Response(200, json={"share": self.shares.get(request.url.params["chat_id"])})
        if request.method == "DELETE" and path.startswith("/api/chat-shares/"):
            share_id = path.rsplit("/", 1)[-1]
            for chat_id, view in list(self.shares.items()):
                if view["share_id"] == share_id:
                    del self.shares[chat_id]
                    return httpx2.Response(204)
            return httpx2.Response(404, json={"error": {"code": "HTTPException", "message": "Shared chat not found"}})
        return httpx2.Response(404)


@pytest.fixture
def web(monkeypatch) -> FakeWebClient:
    fake = FakeWebClient()

    def _client(*, timeout: Any, **kwargs: Any) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(fake.handler), timeout=timeout, **kwargs)

    monkeypatch.setattr(share_module, "make_http_client", _client)
    return fake


TRANSCRIPT = build_share_transcript(chat_id="chat_1", title="CI", records=[_record("user", content="hi")])


@pytest.mark.asyncio
async def test_publish_uploads_gzipped_jsonl_with_the_session(web: FakeWebClient) -> None:
    client = WebClientShareClient(web_client_url=f"{WEB}/", auth=FakeAuth())

    share = await client.publish(TRANSCRIPT)

    [request] = web.requests
    assert str(request.url) == f"{WEB}/api/chat-shares"
    assert request.headers["authorization"] == "Bearer opaque-session"
    assert request.headers["content-encoding"] == "gzip"
    assert request.headers["content-type"] == "application/x-ndjson"
    assert gzip.decompress(request.content) == TRANSCRIPT
    assert share.url == f"{WEB}/share/abcdefghijklmnopqrstuv"
    assert (share.share_id, share.title, share.message_count) == ("abcdefghijklmnopqrstuv", "CI", 1)
    assert share.expires_at == datetime(2027, 3, 31, 9, 31, tzinfo=UTC)
    assert share.expired is False


@pytest.mark.asyncio
async def test_find_and_delete_round_trip(web: FakeWebClient) -> None:
    client = WebClientShareClient(web_client_url=WEB, auth=FakeAuth())

    assert await client.find("chat_1") is None
    published = await client.publish(TRANSCRIPT)
    found = await client.find("chat_1")
    await client.delete(published.share_id)
    await client.delete(published.share_id)  # already gone: not an error

    assert found == published
    assert await client.find("chat_1") is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("auth", "base_url", "code", "status_code"),
    [
        (FakeAuth(token=None), WEB, "session_expired", 401),
        (FakeAuth(), None, "chat_share_unconfigured", 503),
    ],
)
async def test_requests_need_a_session_and_a_web_client(web, auth, base_url, code, status_code) -> None:
    with pytest.raises(ChatShareError) as excinfo:
        await WebClientShareClient(web_client_url=base_url, auth=auth).publish(TRANSCRIPT)

    assert (excinfo.value.code, excinfo.value.status_code) == (code, status_code)
    assert web.requests == []


@pytest.mark.asyncio
async def test_a_401_clears_nothing_unless_auth_service_agrees(web: FakeWebClient) -> None:
    web.fail_with = httpx2.Response(401, json={"error": {"message": "Could not validate credentials"}})
    expired, valid = FakeAuth(still_valid=False), FakeAuth(still_valid=True)

    with pytest.raises(ChatShareError) as expired_exc:
        await WebClientShareClient(web_client_url=WEB, auth=expired).publish(TRANSCRIPT)
    with pytest.raises(ChatShareError) as valid_exc:
        await WebClientShareClient(web_client_url=WEB, auth=valid).publish(TRANSCRIPT)

    assert expired_exc.value.code == "session_expired"
    assert (valid_exc.value.code, valid_exc.value.status_code) == ("chat_share_failed", 502)
    assert (expired.refresh_calls, valid.refresh_calls) == (1, 1)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure", "code", "status_code", "message"),
    [
        (httpx2.ConnectError("vpn down"), "chat_share_unreachable", 503, None),
        (
            httpx2.Response(413, json={"error": {"message": "Transcript is too large to share"}}),
            "chat_share_too_large",
            413,
            "Transcript is too large to share",
        ),
        (
            httpx2.Response(503, json={"error": {"message": "Chat sharing is not configured on this server"}}),
            "chat_share_unavailable",
            503,
            "Chat sharing is not configured on this server",
        ),
        (httpx2.Response(500, text="boom"), "chat_share_failed", 502, "Sharing failed. Try again in a moment."),
    ],
)
async def test_web_client_failures_map_to_typed_errors(web, failure, code, status_code, message) -> None:
    web.fail_with = failure

    with pytest.raises(ChatShareError) as excinfo:
        await WebClientShareClient(web_client_url=WEB, auth=FakeAuth()).publish(TRANSCRIPT)

    assert (excinfo.value.code, excinfo.value.status_code) == (code, status_code)
    if message is not None:
        assert excinfo.value.message == message


# -- Routes ----------------------------------------------------------------------


def _app(
    *,
    lines: list[dict[str, Any]],
    workspace: str = "ws1",
    web_client_url: str | None = WEB,
    incognito: bool = False,
) -> FastAPI:
    app = FastAPI()
    install_error_handlers(app)
    chat = Chat(
        chat_id="chat_1",
        user_id="u1",
        title="Fix CI",
        metadata={"composer_preferences": {"incognito": incognito}},
    )
    app.state.manager = SimpleNamespace(
        chat_repository=SimpleNamespace(
            get_chat=AsyncMock(return_value=chat),
            get_chat_workspace_id=AsyncMock(return_value=workspace),
            get_ui_messages=AsyncMock(return_value=lines),
        ),
        auth=FakeAuth(),
        settings=SimpleNamespace(web_client_bff_url=web_client_url),
    )
    app.include_router(router)
    return app


UI_LINES = [
    {
        "kind": "model_message",
        "id": "msg_user",
        "ts": "2026-10-02T09:00:00+00:00",
        "payload": {"kind": "request", "parts": [{"part_kind": "user-prompt", "content": "Why is CI red?"}]},
        "ui": {},
    },
    {
        "kind": "model_message",
        "id": "msg_reply",
        "ts": "2026-10-02T09:00:05+00:00",
        "payload": {"kind": "response", "parts": [{"part_kind": "text", "content": "A flaky test."}]},
    },
    {
        "kind": "turn_meta",
        "ts": "2026-10-02T09:00:06+00:00",
        "ui": {
            "content": "A flaky test.",
            "model_name": "cairnly-coding",
            "content_parts": [{"type": "text", "text": "A flaky test.", "order": 1}],
        },
    },
]


async def _call(app: FastAPI, method: str, path: str) -> httpx.Response:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://runtime") as client:
        return await client.request(method, path)


@pytest.mark.asyncio
async def test_share_routes_publish_look_up_and_delete_the_link(web: FakeWebClient) -> None:
    app = _app(lines=UI_LINES)

    before = await _call(app, "GET", "/api/workspaces/ws1/chats/chat_1/share")
    published = await _call(app, "POST", "/api/workspaces/ws1/chats/chat_1/share")
    after = await _call(app, "GET", "/api/workspaces/ws1/chats/chat_1/share")
    deleted = await _call(app, "DELETE", "/api/workspaces/ws1/chats/chat_1/share")

    assert before.json() == {"share": None}
    assert published.status_code == 200, published.text
    share = published.json()
    assert share["url"] == f"{WEB}/share/abcdefghijklmnopqrstuv"
    assert share["title"] == "Fix CI"
    assert share["message_count"] == 2
    assert after.json()["share"] == share
    assert deleted.json() == {"share": None}
    assert web.shares == {}
    uploaded = _lines(gzip.decompress(web.requests[1].content))
    assert [(line.get("role"), line.get("content")) for line in uploaded[1:]] == [
        ("user", "Why is CI red?"),
        ("assistant", "A flaky test."),
    ]


@pytest.mark.asyncio
async def test_share_routes_enforce_the_workspace_and_surface_typed_errors(web: FakeWebClient) -> None:
    wrong_workspace = await _call(_app(lines=UI_LINES, workspace="ws2"), "POST", "/api/workspaces/ws1/chats/chat_1/share")
    empty = await _call(_app(lines=[]), "POST", "/api/workspaces/ws1/chats/chat_1/share")
    unconfigured = await _call(_app(lines=UI_LINES, web_client_url=None), "POST", "/api/workspaces/ws1/chats/chat_1/share")
    incognito = await _call(_app(lines=UI_LINES, incognito=True), "POST", "/api/workspaces/ws1/chats/chat_1/share")

    assert wrong_workspace.status_code == 403
    assert (empty.status_code, empty.json()["code"]) == (422, "chat_share_empty")
    assert (unconfigured.status_code, unconfigured.json()["code"]) == (503, "chat_share_unconfigured")
    # Incognito promises its prompts never reach Cairnly servers; nothing is uploaded.
    assert (incognito.status_code, incognito.json()["code"]) == (403, "chat_share_incognito")
    assert web.requests == []
