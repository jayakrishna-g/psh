from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest
from fastapi import Depends, FastAPI
from local_runtime.deps import get_settings, get_workspace_store, require_auth_token
from local_runtime.scratchpad.contracts import ScratchpadConversationSnapshot
from local_runtime.scratchpad.http_router import router
from local_runtime.scratchpad.schema import (
    ScratchpadConversationCandidate,
    ScratchRefInput,
    ScratchType,
)
from local_runtime.scratchpad.service import ScratchpadService
from local_runtime.settings import RuntimeSettings


class _WorkspaceStore:
    async def get_required(self, workspace_id: str):
        if workspace_id != "ws_test123":
            raise LookupError(workspace_id)
        return SimpleNamespace(id=workspace_id)


async def _current_user() -> str:
    return "user-1"


async def _conversation_snapshot(
    workspace_id: str,
    source_chat_id: str,
) -> ScratchpadConversationSnapshot:
    assert workspace_id == "ws_test123"
    assert source_chat_id == "chat_source123"
    return ScratchpadConversationSnapshot(
        display_name="Architecture review",
        content=b"# Previous conversation\n",
    )


async def _conversation_catalog(
    query: str | None,
    limit: int,
) -> list[ScratchpadConversationCandidate]:
    assert limit == 50
    if query is not None:
        assert query == "architecture"
    return [
        ScratchpadConversationCandidate(
            chat_id="chat_source123",
            title="Architecture review",
            workspace_id="ws_other123",
            workspace_label="other-project",
        )
    ]


@pytest.fixture
def app(runtime_settings: RuntimeSettings) -> FastAPI:
    app = FastAPI()
    app.include_router(router, dependencies=[Depends(require_auth_token)])
    app.dependency_overrides[get_settings] = lambda: runtime_settings
    app.dependency_overrides[get_workspace_store] = _WorkspaceStore
    app.state.manager = SimpleNamespace(
        scratchpad=ScratchpadService(
            runtime_settings.resolved_data_dir,
            workspace_store=_WorkspaceStore(),
            current_user_resolver=_current_user,
            conversation_snapshot_resolver=_conversation_snapshot,
            conversation_catalog_resolver=_conversation_catalog,
        )
    )
    return app


@pytest.mark.asyncio
async def test_scratchpad_routes_fail_closed_without_manager_service(
    app: FastAPI,
) -> None:
    app.state.manager = SimpleNamespace()
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
        )
        provider_response = await client.get(
            "/api/workspaces/ws_test123/scratchpad/providers/conversation/recent"
        )

    for failed in (response, provider_response):
        assert failed.status_code == 503
        assert failed.json()["detail"] == {
            "code": "scratchpad_unavailable",
            "message": "Scratchpad is unavailable",
        }


@pytest.mark.asyncio
async def test_raw_upload_hydration_and_soft_abandon(app: FastAPI) -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        created = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
        )
        assert created.status_code == 201

        uploaded = await client.post(
            ("/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/local"),
            params={
                "upload_id": "upload_http_binary",
                "scratch_type": "file",
                "display_name": "report.bin",
                "media_type": "application/octet-stream",
            },
            content=b"raw-binary\x00content",
        )
        assert uploaded.status_code == 201, uploaded.text
        item = uploaded.json()
        assert item["token"] == f"scratch:file:{item['ref_id']}"
        assert item["target"]["size_bytes"] == len(b"raw-binary\x00content")

        hydrated = await client.get("/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678")
        assert hydrated.status_code == 200
        assert item["ref_id"] in hydrated.json()["items"]

        abandoned = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/"
            f"draft_12345678/items/{item['ref_id']}/abandon"
        )
        assert abandoned.status_code == 200
        assert abandoned.json()["state"] == "abandoned"

        restored = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/"
            f"draft_12345678/items/{item['ref_id']}/restore"
        )
        restored_again = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/"
            f"draft_12345678/items/{item['ref_id']}/restore"
        )
        assert restored.status_code == 200
        assert restored.json()["state"] == "open"
        assert restored_again.json() == restored.json()


@pytest.mark.asyncio
async def test_local_folder_route_stages_a_locator_without_uploading_bytes(
    app: FastAPI,
) -> None:
    service: ScratchpadService = app.state.manager.scratchpad
    folder = service.data_root.parent / "folder-context"
    folder.mkdir()
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
        )
        staged = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/local-path",
            json={
                "scratch_type": "folder",
                "display_name": "Folder context",
                "path": str(folder),
            },
        )
        providers = await client.get("/api/workspaces/ws_test123/scratchpad/providers")

    assert staged.status_code == 201, staged.text
    item = staged.json()
    assert item["token"] == f"scratch:folder:{item['ref_id']}"
    assert item["target"] == {
        "kind": "local_path",
        "canonical_path": str(folder.resolve()),
    }
    assert item["upload_id"] is None
    assert {
        "provider_id": "local_folder",
        "label": "Local Folder",
        "available": True,
        "supported_types": ["folder"],
        "reason": None,
    } in providers.json()["providers"]


@pytest.mark.asyncio
async def test_previous_conversation_route_stages_an_immutable_markdown_snapshot(
    app: FastAPI,
) -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
        )
        staged = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/conversation",
            json={"source_chat_id": "chat_source123"},
        )
        retried = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/conversation",
            json={"source_chat_id": "chat_source123"},
        )
        recent = await client.get(
            "/api/workspaces/ws_test123/scratchpad/providers/conversation/recent"
        )
        searched = await client.get(
            "/api/workspaces/ws_test123/scratchpad/providers/conversation/search",
            params={"q": "architecture"},
        )
        providers = await client.get("/api/workspaces/ws_test123/scratchpad/providers")

    assert staged.status_code == 201, staged.text
    item = staged.json()
    assert item["scratch_type"] == "conversation"
    assert item["provider_id"] == "conversation"
    assert item["display_name"] == "Architecture review"
    assert item["target"]["media_type"] == "text/markdown"
    assert item["upload_id"] is None
    assert retried.status_code == 201
    assert retried.json()["ref_id"] == item["ref_id"]
    for discovered in (recent, searched):
        assert discovered.status_code == 200
        assert discovered.json()["items"] == [
            {
                "chat_id": "chat_source123",
                "title": "Architecture review",
                "workspace_id": "ws_other123",
                "workspace_label": "other-project",
                "created_at": None,
                "updated_at": None,
            }
        ]
    assert {
        "provider_id": "conversation",
        "label": "Previous Conversation",
        "available": True,
        "supported_types": ["conversation"],
        "reason": None,
    } in providers.json()["providers"]


@pytest.mark.asyncio
async def test_annotation_route_stages_typed_user_comment(app: FastAPI) -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_annotation1"},
        )
        staged = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/draft_annotation1/items/annotation",
            json={
                "comment": "Use the newer API name.",
                "target": {
                    "kind": "file",
                    "path": "src/api.ts",
                    "revision": "sha256:revision",
                    "start_line": 8,
                    "end_line": 12,
                },
                "quoted_text": "export const oldApi = true;",
            },
        )
        providers = await client.get("/api/workspaces/ws_test123/scratchpad/providers")

    assert staged.status_code == 201, staged.text
    item = staged.json()
    assert item["token"] == f"scratch:annotation:{item['ref_id']}"
    assert item["provider_id"] == "annotation"
    assert item["target"]["media_type"] == "text/markdown"
    assert item["annotation"]["comment"] == "Use the newer API name."
    assert item["annotation"]["target"] == {
        "kind": "file",
        "path": "src/api.ts",
        "revision": "sha256:revision",
        "start_line": 8,
        "end_line": 12,
    }
    assert {
        "provider_id": "annotation",
        "label": "Annotation",
        "available": True,
        "supported_types": ["annotation"],
        "reason": None,
    } in providers.json()["providers"]


@pytest.mark.asyncio
async def test_image_preview_is_owner_scoped_for_drafts_and_claimed_chats(
    app: FastAPI,
) -> None:
    image_bytes = b"\x89PNG\r\n\x1a\nscratchpad-preview"
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
        )
        uploaded = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/local",
            params={
                "upload_id": "upload_image_preview",
                "scratch_type": "file",
                "display_name": "diagram.png",
                "media_type": "image/png",
            },
            content=image_bytes,
        )
        assert uploaded.status_code == 201, uploaded.text
        ref_id = uploaded.json()["ref_id"]

        draft_preview = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/image"
        )
        assert draft_preview.status_code == 200
        assert draft_preview.content == image_bytes
        assert draft_preview.headers["content-type"] == "image/png"
        assert draft_preview.headers["cache-control"] == "private, no-store"
        assert draft_preview.headers["x-content-type-options"] == "nosniff"

        draft_content = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/content"
        )
        assert draft_content.status_code == 200
        assert draft_content.content == image_bytes
        assert draft_content.headers["content-type"] == "image/png"
        assert draft_content.headers["cache-control"] == "private, no-store"
        assert draft_content.headers["x-content-type-options"] == "nosniff"
        assert draft_content.headers["content-disposition"].startswith("inline;")

        draft_head = await client.head(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/content"
        )
        assert draft_head.status_code == 200
        assert draft_head.content == b""
        assert draft_head.headers["content-length"] == str(len(image_bytes))
        assert draft_head.headers["content-type"] == "image/png"

        draft_range = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/content",
            headers={"Range": "bytes=0-7"},
        )
        assert draft_range.status_code == 206
        assert draft_range.content == image_bytes[:8]
        assert draft_range.headers["content-range"] == f"bytes 0-7/{len(image_bytes)}"

        service: ScratchpadService = app.state.manager.scratchpad

        async def other_user() -> str:
            return "user-2"

        service.current_user_resolver = other_user
        forbidden_draft_preview = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/image"
        )
        assert forbidden_draft_preview.status_code == 403
        assert forbidden_draft_preview.json()["detail"]["code"] == "scratchpad_forbidden"
        forbidden_draft_content = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/content"
        )
        assert forbidden_draft_content.status_code == 403
        assert forbidden_draft_content.json()["detail"]["code"] == "scratchpad_forbidden"
        service.current_user_resolver = _current_user

        refs = [ScratchRefInput(scratch_type=ScratchType.FILE, ref_id=ref_id)]
        await service.claim(
            "draft_12345678",
            "ws_test123",
            "chat_12345678",
            refs,
            user_message_id="message-1",
            submission_id="sub_1234567890abcdef",
        )
        await service.finalize_claim(
            "draft_12345678",
            "ws_test123",
            "chat_12345678",
            refs,
            user_message_id="message-1",
            submission_id="sub_1234567890abcdef",
        )

        chat_preview = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/chats/chat_12345678/items/{ref_id}/image"
        )
        assert chat_preview.status_code == 200
        assert chat_preview.content == image_bytes
        assert chat_preview.headers["content-type"] == "image/png"
        assert chat_preview.headers["cache-control"] == "private, no-store"

        chat_content = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/chats/chat_12345678/items/{ref_id}/content"
        )
        assert chat_content.status_code == 200
        assert chat_content.content == image_bytes
        assert chat_content.headers["content-type"] == "image/png"
        assert chat_content.headers["cache-control"] == "private, no-store"
        assert chat_content.headers["x-content-type-options"] == "nosniff"
        assert chat_content.headers["content-disposition"].startswith("inline;")

        chat_head = await client.head(
            f"/api/workspaces/ws_test123/scratchpad/chats/chat_12345678/items/{ref_id}/content"
        )
        assert chat_head.status_code == 200
        assert chat_head.content == b""
        assert chat_head.headers["content-length"] == str(len(image_bytes))
        assert chat_head.headers["content-type"] == "image/png"

        service.current_user_resolver = other_user
        forbidden_chat_preview = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/chats/chat_12345678/items/{ref_id}/image"
        )
        assert forbidden_chat_preview.status_code == 403
        assert forbidden_chat_preview.json()["detail"]["code"] == "scratchpad_forbidden"
        forbidden_chat_content = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/chats/chat_12345678/items/{ref_id}/content"
        )
        assert forbidden_chat_content.status_code == 403
        assert forbidden_chat_content.json()["detail"]["code"] == "scratchpad_forbidden"
        service.current_user_resolver = _current_user

        claimed_draft_preview = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/image"
        )
        assert claimed_draft_preview.status_code == 409
        assert claimed_draft_preview.json()["detail"]["code"] == "scratchpad_preview_unavailable"
        claimed_draft_content = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/content"
        )
        assert claimed_draft_content.status_code == 409
        assert claimed_draft_content.json()["detail"]["code"] == "scratchpad_preview_unavailable"


@pytest.mark.asyncio
@pytest.mark.parametrize("media_type", ["text/html", "image/svg+xml", "application/pdf"])
async def test_inline_content_keeps_transport_auth_and_runtime_sandbox(
    app: FastAPI, media_type: str
) -> None:
    app.state.expected_auth_token = "test-ssh-transport-token"
    transport = httpx.ASGITransport(app=app)
    headers = {"Authorization": "Bearer test-ssh-transport-token"}
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"}, headers=headers,
        )
        upload = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/local",
            params={
                "upload_id": "upload_inline_content", "scratch_type": "file",
                "display_name": "résumé.html", "media_type": media_type,
            },
            content=b"<script>fetch('/api/auth/whoami')</script>", headers=headers,
        )
        assert upload.status_code == 201
        ref_id = upload.json()["ref_id"]
        path = f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/content"
        for method in ("GET", "HEAD"):
            assert (await client.request(method, path)).status_code == 401
            result = await client.request(method, path, headers=headers)
            assert result.status_code == 200
            assert result.headers["content-disposition"].startswith("inline;")
            policy = result.headers["content-security-policy"]
            assert "sandbox;" in policy
            assert "default-src 'none'" in policy
            assert "allow-scripts" not in policy
            assert result.headers["referrer-policy"] == "no-referrer"
            assert result.headers["cache-control"] == "private, no-store"
        partial = await client.get(path, headers={**headers, "Range": "bytes=0-7"})
        assert partial.status_code == 206
        assert partial.content == b"<script>"
        assert "sandbox;" in partial.headers["content-security-policy"]


@pytest.mark.asyncio
async def test_image_preview_rejects_non_image_content(app: FastAPI) -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
        )
        uploaded = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/local",
            params={
                "upload_id": "upload_text_preview",
                "scratch_type": "file",
                "display_name": "notes.txt",
                "media_type": "text/plain",
            },
            content=b"not an image",
        )
        ref_id = uploaded.json()["ref_id"]
        preview = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/image"
        )
        draft_content = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/{ref_id}/content"
        )

        service: ScratchpadService = app.state.manager.scratchpad
        refs = [ScratchRefInput(scratch_type=ScratchType.FILE, ref_id=ref_id)]
        await service.claim(
            "draft_12345678",
            "ws_test123",
            "chat_12345678",
            refs,
            user_message_id="message-text",
            submission_id="sub_textpreview123456",
        )
        await service.finalize_claim(
            "draft_12345678",
            "ws_test123",
            "chat_12345678",
            refs,
            user_message_id="message-text",
            submission_id="sub_textpreview123456",
        )
        content = await client.get(
            f"/api/workspaces/ws_test123/scratchpad/chats/chat_12345678/items/{ref_id}/content"
        )

    assert preview.status_code == 415
    assert preview.json()["detail"]["code"] == "scratchpad_preview_unsupported"
    assert draft_content.status_code == 200
    assert draft_content.content == b"not an image"
    assert draft_content.headers["content-type"] == "text/plain; charset=utf-8"
    assert content.status_code == 200
    assert content.content == b"not an image"
    assert content.headers["content-type"] == "text/plain; charset=utf-8"
    assert content.headers["content-disposition"].startswith("inline;")


@pytest.mark.asyncio
async def test_upload_strips_del_from_display_name_before_wire_round_trip(
    app: FastAPI,
) -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        created = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
        )
        assert created.status_code == 201

        uploaded = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/local",
            params={
                "upload_id": "upload_http_del_name",
                "scratch_type": "file",
                "display_name": "report\x7f.bin",
                "media_type": "application/octet-stream",
            },
            content=b"content",
        )
        assert uploaded.status_code == 201, uploaded.text
        item = uploaded.json()
        assert item["display_name"] == "report.bin"

        hydrated = await client.get("/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678")
        assert hydrated.status_code == 200
        assert hydrated.json()["items"][item["ref_id"]]["display_name"] == "report.bin"


@pytest.mark.asyncio
async def test_upload_retry_is_idempotent_and_rejects_content_conflict(
    app: FastAPI,
) -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        created = await client.post(
            "/api/workspaces/ws_test123/scratchpad/drafts",
            json={"draft_id": "draft_12345678"},
        )
        assert created.status_code == 201
        path = "/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678/items/local"
        params = {
            "upload_id": "upload_http_retry",
            "scratch_type": "file",
            "display_name": "report.bin",
            "media_type": "application/octet-stream",
        }

        committed = await client.post(path, params=params, content=b"payload")
        retried = await client.post(path, params=params, content=b"payload")

        assert committed.status_code == 201, committed.text
        assert retried.status_code == 201, retried.text
        assert retried.json()["ref_id"] == committed.json()["ref_id"]
        hydrated = await client.get("/api/workspaces/ws_test123/scratchpad/drafts/draft_12345678")
        assert len(hydrated.json()["items"]) == 1

        conflict = await client.post(path, params=params, content=b"PAYLOAD")
        assert conflict.status_code == 409
        assert conflict.json()["detail"]["code"] == ("scratchpad_upload_idempotency_conflict")


@pytest.mark.asyncio
async def test_provider_availability_lists_the_local_provider(app: FastAPI) -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        availability = await client.get("/api/workspaces/ws_test123/scratchpad/providers")
        assert availability.status_code == 200
        providers = {item["provider_id"]: item for item in availability.json()["providers"]}
        assert providers["local"]["available"] is True
