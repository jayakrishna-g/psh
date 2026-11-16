"""Authenticated Runtime API surface for Scratchpad drafts and staging.

The router is intentionally not registered here. ``local_runtime.main`` owns
the runtime-wide auth dependency and application composition.
"""

from __future__ import annotations

from collections.abc import Awaitable
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request, status
from fastapi.responses import FileResponse

from local_runtime.deps import WorkspaceStoreDep
from local_runtime.scratchpad.contracts import (
    ScratchpadError,
    ScratchpadLocalContent,
)
from local_runtime.scratchpad.schema import (
    CreateScratchDraftRequest,
    DraftScratchpadManifest,
    ScratchDraftItem,
    ScratchpadConversationSearchResponse,
    ScratchpadProvidersResponse,
    ScratchType,
    StageAnnotationScratchRequest,
    StageConversationScratchRequest,
    StageLocalPathScratchRequest,
)
from local_runtime.scratchpad.service import ScratchpadService

router = APIRouter(
    prefix="/api/workspaces/{workspace_id}/scratchpad",
    tags=["scratchpad"],
)



def _service(request: Request) -> ScratchpadService:
    manager = getattr(request.app.state, "manager", None)
    shared = getattr(manager, "scratchpad", None)
    if isinstance(shared, ScratchpadService):
        return shared
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail={
            "code": "scratchpad_unavailable",
            "message": "Scratchpad is unavailable",
        },
    )


async def _call[T](operation: Awaitable[T]) -> T:
    try:
        return await operation
    except ScratchpadError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail()) from exc


@router.post(
    "/drafts",
    response_model=DraftScratchpadManifest,
    status_code=status.HTTP_201_CREATED,
    operation_id="create_scratchpad_draft",
)
async def create_scratchpad_draft(
    workspace_id: str,
    request: Request,
    body: CreateScratchDraftRequest | None = None,
) -> DraftScratchpadManifest:
    service = _service(request)
    return await _call(
        service.create_draft(
            workspace_id,
            draft_id=body.draft_id if body is not None else None,
        )
    )


@router.get(
    "/drafts/{draft_id}",
    response_model=DraftScratchpadManifest,
    operation_id="get_scratchpad_draft",
)
async def get_scratchpad_draft(
    workspace_id: str,
    draft_id: str,
    request: Request,
) -> DraftScratchpadManifest:
    service = _service(request)
    return await _call(service.get_draft(workspace_id, draft_id))


@router.get(
    "/providers",
    response_model=ScratchpadProvidersResponse,
    operation_id="list_scratchpad_providers",
)
async def list_scratchpad_providers(
    workspace_id: str,
    request: Request,
) -> ScratchpadProvidersResponse:
    service = _service(request)
    providers = await _call(service.list_provider_availability(workspace_id))
    return ScratchpadProvidersResponse(providers=providers)


@router.get(
    "/providers/conversation/recent",
    response_model=ScratchpadConversationSearchResponse,
    operation_id="list_recent_scratchpad_conversations",
)
async def list_recent_scratchpad_conversations(
    workspace_id: str,
    request: Request,
    limit: Annotated[int, Query(ge=1, le=50)] = 50,
) -> ScratchpadConversationSearchResponse:
    items = await _call(
        _service(request).list_conversations(workspace_id, limit=limit)
    )
    return ScratchpadConversationSearchResponse(items=items)


@router.get(
    "/providers/conversation/search",
    response_model=ScratchpadConversationSearchResponse,
    operation_id="search_scratchpad_conversations",
)
async def search_scratchpad_conversations(
    workspace_id: str,
    request: Request,
    q: Annotated[str, Query(min_length=1, max_length=200)],
    limit: Annotated[int, Query(ge=1, le=50)] = 50,
) -> ScratchpadConversationSearchResponse:
    items = await _call(
        _service(request).list_conversations(
            workspace_id,
            query=q,
            limit=limit,
        )
    )
    return ScratchpadConversationSearchResponse(items=items)


@router.post(
    "/drafts/{draft_id}/items/local",
    response_model=ScratchDraftItem,
    status_code=status.HTTP_201_CREATED,
    operation_id="stage_local_scratchpad_item",
)
async def stage_local_scratchpad_item(
    workspace_id: str,
    draft_id: str,
    request: Request,
    upload_id: Annotated[str, Query(min_length=8, max_length=100)],
    scratch_type: Annotated[ScratchType, Query()],
    display_name: Annotated[str, Query(min_length=1, max_length=1024)],
    media_type: Annotated[str, Query(min_length=1, max_length=255)] = ("application/octet-stream"),
) -> ScratchDraftItem:
    """Stream a renderer-owned ``File`` or ``Blob`` as the raw request body."""

    service = _service(request)
    raw_content_length = request.headers.get("content-length")
    try:
        expected_size = int(raw_content_length.strip()) if raw_content_length is not None else None
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "scratchpad_invalid_upload",
                "message": "Scratchpad Content-Length is invalid",
            },
        ) from exc
    return await _call(
        service.stage_local(
            workspace_id,
            draft_id,
            upload_id=upload_id,
            scratch_type=scratch_type,
            display_name=display_name,
            media_type=media_type,
            chunks=request.stream(),
            expected_size=expected_size,
        )
    )


def _image_response(path: str, media_type: str) -> FileResponse:
    return FileResponse(
        path,
        media_type=media_type,
        headers={
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get(
    "/drafts/{draft_id}/items/{ref_id}/image",
    response_class=FileResponse,
    operation_id="get_scratchpad_draft_image",
)
async def get_scratchpad_draft_image(
    workspace_id: str,
    draft_id: str,
    ref_id: str,
    request: Request,
) -> FileResponse:
    image = await _call(_service(request).get_draft_image(workspace_id, draft_id, ref_id))
    return _image_response(str(image.path), image.media_type)


def _content_response(content: ScratchpadLocalContent) -> FileResponse:
    return FileResponse(
        str(content.path),
        media_type=content.media_type,
        filename=content.display_name,
        content_disposition_type="inline",
        headers={
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            # Active attachments live on the runtime origin. Do not let an HTML
            # or SVG document execute scripts or make requests to other APIs.
            "Content-Security-Policy": (
                "sandbox; default-src 'none'; style-src 'unsafe-inline'; "
                "img-src data:; base-uri 'none'; form-action 'none'"
            ),
            "Referrer-Policy": "no-referrer",
        },
    )


@router.get(
    "/drafts/{draft_id}/items/{ref_id}/content",
    response_class=FileResponse,
    operation_id="get_scratchpad_draft_content",
)
@router.head(
    "/drafts/{draft_id}/items/{ref_id}/content",
    response_class=FileResponse,
    include_in_schema=False,
)
async def get_scratchpad_draft_content(
    workspace_id: str,
    draft_id: str,
    ref_id: str,
    request: Request,
) -> FileResponse:
    content = await _call(_service(request).get_draft_content(workspace_id, draft_id, ref_id))
    return _content_response(content)


@router.get(
    "/chats/{chat_id}/items/{ref_id}/image",
    response_class=FileResponse,
    operation_id="get_scratchpad_chat_image",
)
async def get_scratchpad_chat_image(
    workspace_id: str,
    chat_id: str,
    ref_id: str,
    request: Request,
) -> FileResponse:
    image = await _call(_service(request).get_chat_image(workspace_id, chat_id, ref_id))
    return _image_response(str(image.path), image.media_type)


@router.get(
    "/chats/{chat_id}/items/{ref_id}/content",
    response_class=FileResponse,
    operation_id="get_scratchpad_chat_content",
)
@router.head(
    "/chats/{chat_id}/items/{ref_id}/content",
    response_class=FileResponse,
    include_in_schema=False,
)
async def get_scratchpad_chat_content(
    workspace_id: str,
    chat_id: str,
    ref_id: str,
    request: Request,
) -> FileResponse:
    content = await _call(_service(request).get_chat_content(workspace_id, chat_id, ref_id))
    return _content_response(content)


@router.post(
    "/drafts/{draft_id}/items/local-path",
    response_model=ScratchDraftItem,
    status_code=status.HTTP_201_CREATED,
    operation_id="stage_local_path_scratchpad_item",
)
async def stage_local_path_scratchpad_item(
    workspace_id: str,
    draft_id: str,
    body: StageLocalPathScratchRequest,
    request: Request,
) -> ScratchDraftItem:
    """Stage a renderer-selected live local folder without copying bytes."""

    return await _call(
        _service(request).stage_local_path(
            workspace_id,
            draft_id,
            scratch_type=ScratchType(body.scratch_type),
            display_name=body.display_name,
            path=body.path,
        )
    )


@router.post(
    "/drafts/{draft_id}/items/conversation",
    response_model=ScratchDraftItem,
    status_code=status.HTTP_201_CREATED,
    operation_id="stage_conversation_scratchpad_item",
)
async def stage_conversation_scratchpad_item(
    workspace_id: str,
    draft_id: str,
    body: StageConversationScratchRequest,
    request: Request,
) -> ScratchDraftItem:
    """Snapshot an authenticated same-Runtime conversation into the draft."""

    return await _call(
        _service(request).stage_conversation(
            workspace_id,
            draft_id,
            source_chat_id=body.source_chat_id,
        )
    )


@router.post(
    "/drafts/{draft_id}/items/annotation",
    response_model=ScratchDraftItem,
    status_code=status.HTTP_201_CREATED,
    operation_id="stage_annotation_scratchpad_item",
)
async def stage_annotation_scratchpad_item(
    workspace_id: str,
    draft_id: str,
    body: StageAnnotationScratchRequest,
    request: Request,
) -> ScratchDraftItem:
    """Stage an immutable user comment and selected target snapshot."""

    return await _call(
        _service(request).stage_annotation(
            workspace_id,
            draft_id,
            comment=body.comment,
            target=body.target,
            quoted_text=body.quoted_text,
        )
    )


@router.post(
    "/drafts/{draft_id}/items/{ref_id}/abandon",
    response_model=ScratchDraftItem,
    operation_id="abandon_scratchpad_item",
)
async def abandon_scratchpad_item(
    workspace_id: str,
    draft_id: str,
    ref_id: str,
    request: Request,
) -> ScratchDraftItem:
    service = _service(request)
    return await _call(service.abandon(workspace_id, draft_id, ref_id))


@router.post(
    "/drafts/{draft_id}/items/{ref_id}/restore",
    response_model=ScratchDraftItem,
    operation_id="restore_scratchpad_item",
)
async def restore_scratchpad_item(
    workspace_id: str,
    draft_id: str,
    ref_id: str,
    request: Request,
) -> ScratchDraftItem:
    service = _service(request)
    return await _call(service.restore(workspace_id, draft_id, ref_id))
