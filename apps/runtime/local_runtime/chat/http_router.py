"""Chat routes.

Chat routes are nested under ``/api/workspaces/{workspace_id}/chats``, apart
from ``/api/chats``, which lists chats across workspaces for a client's
cross-project views: the live ones, and the recycle bin's archived ones.
CRUD goes through :class:`ChatRepository`; message reads go through the JSONL
segment store. Live tool/warning data on chat summaries comes from the
``ChatAgentRegistry`` if a chat agent has been built.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

import structlog
from fastapi import APIRouter, HTTPException, Query, Request, Response
from cairnly_sdk.chat import (
    Chat,
    MessageFeedback,
    normalize_feedback_rating,
    normalize_feedback_reason,
    normalize_feedback_reasons,
)
from cairnly_sdk.chat.feedback_processing import (
    detect_feedback_language,
    normalize_feedback_comment,
    sanitize_feedback_comment,
    translation_status_for_language,
)
from cairnly_sdk.mesh import MeshIdentity, build_mesh_headers

from local_runtime.acp.factory import warm_chat_soon
from local_runtime.chat.context_breakdown import describe_chat_context
from local_runtime.chat.goal import GoalConflict
from local_runtime.chat.history_records import _records_from_lines
from local_runtime.chat.links import navigation_reference
from local_runtime.chat.projections import _summary_from_chat as _summary_from_chat
from local_runtime.chat.share import (
    ChatShareError,
    WebClientShareClient,
    build_share_transcript,
    ensure_shareable,
)
from local_runtime.chat.suggestions import SuggestionUnavailable
from local_runtime.chatlifecycle.schema import ChatLifecycleSnapshot
from local_runtime.composer import normalize_composer_preferences
from local_runtime.deps import (
    AuthFacadeDep,
    ChatRepositoryDep,
    RequireWorkspace,
    SessionManagerDep,
    SettingsDep,
)
from local_runtime.manager.index import INDEX_PENDING_HEADER
from local_runtime.network.http import make_http_client
from local_runtime.persistence.chat.ui_window import StaleHistoryCursor
from local_runtime.schemas.chat import (
    ArchivedChatsPurgeRequest,
    ArchivedChatsPurgeResult,
    ChatContextBreakdown,
    ChatCreateRequest,
    ChatHistoryPage,
    ChatListSort,
    ChatMessageRecord,
    ChatNavigationReference,
    ChatRecord,
    ChatShare,
    ChatShareStatus,
    ChatSummary,
    ChatUpdateRequest,
    ForkChatRequest,
    GoalResumeRequest,
    GoalSetRequest,
    GoalStatus,
    GoalStatusResponse,
    GoalUpdateRequest,
    MessageFeedbackRequest,
    MessageFeedbackResponse,
    PendingInteractionView,
    PromptSuggestionRequest,
    PromptSuggestionResponse,
)

logger = structlog.get_logger(__name__)

# Keep strong references to in-flight feedback forwards: a bare create_task
# result may be garbage-collected before the task runs.
_feedback_forward_tasks: set[asyncio.Task[None]] = set()

router = APIRouter(
    prefix="/api/workspaces/{workspace_id}/chats",
    tags=["chats"],
)

all_chats_router = APIRouter(prefix="/api/chats", tags=["chats"])

@all_chats_router.get("/{chat_id}/reference", response_model=ChatNavigationReference, operation_id="get_chat_navigation_reference")
async def get_chat_navigation_reference(chat_id: str, manager: SessionManagerDep) -> ChatNavigationReference:
    try:
        return await navigation_reference(manager, chat_id)
    except (KeyError, PermissionError) as error:
        raise HTTPException(status_code=404, detail="Chat not found") from error


def _resolve_pending_plan_slug(*, manager: Any, workspace_id: str, chat_id: str) -> str | None:
    """Look up the chat's pending-review plan slug from ``meta.json``.

    ``pending_plan_slug`` is the UI lifecycle flag — set by
    ``write_plan`` / ``edit_plan`` and cleared by the ``accept_plan``
    API endpoint. Distinct from ``active_plan`` (which tracks
    system-prompt context and stays set after Accept).

    Returns ``None`` if the meta file is missing or no plan is awaiting
    review. Used by ``get_chat`` / ``get_chat_messages`` to stamp
    ``is_active`` on persisted plan records so the renderer doesn't
    show an outdated "Plan ready" pill on chat reload.
    """
    try:
        meta = manager.chat_meta_store.load(workspace_id=workspace_id, chat_id=chat_id)
    except Exception:
        return None
    if meta is None:
        return None
    slug = getattr(meta, "pending_plan_slug", None)
    return slug if isinstance(slug, str) and slug else None


async def _resolve_pending_deferred(
    *, manager: Any, workspace_id: str, chat_id: str
) -> PendingInteractionView | None:
    """Surface a suspended deferred interaction (approval today) on chat reload.

    If the turn was paused awaiting the client when the runtime last stopped, its
    durable sidecar re-populates the card so a freshly reloaded client can
    respond (the response drives the resume path)."""
    try:
        pending = await manager.message_store.read_pending_approval(
            workspace_id=workspace_id, chat_id=chat_id
        )
    except Exception:
        return None
    if pending is None:
        return None
    return PendingInteractionView(
        kind=getattr(pending, "kind", "approval"),
        request_id=pending.request_id,
        tool_calls=[
            call
            for call in pending.wire_tool_calls
            if not (
                call.get("tool_name") == "ask_user_question"
                and call.get("question_timed_out")
            )
        ],
    )


def _first_string(values: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        value = values.get(key)
        if isinstance(value, str) and value:
            return value
    return None


async def _forward_feedback_to_bff(
    feedback: MessageFeedback,
    bff_url: str,
    mesh_secret: str,
) -> None:
    url = f"{bff_url.rstrip('/')}/api/internal/chat/{feedback.chat_id}/messages/{feedback.message_id}/feedback"
    payload = {
        "feedback_id": feedback.feedback_id,
        "user_id": feedback.user_id,
        "rating": feedback.rating,
        "reason": feedback.reason,
        "reasons": feedback.reasons,
        "original_feedback": feedback.original_feedback,
        "surface": feedback.surface,
        "feedback_source": feedback.feedback_source,
        "metadata": feedback.metadata,
        "litellm_trace_id": feedback.litellm_trace_id,
        "model_name": feedback.model_name,
        "service_name": feedback.service_name,
    }
    logger.debug(
        "Feedback BFF payload prepared",
        feedback_id=feedback.feedback_id,
        chat_id=feedback.chat_id,
        message_id=feedback.message_id,
        model_name=feedback.model_name,
        service_name=feedback.service_name,
        metadata=feedback.metadata,
        url=url,
    )
    mesh_headers = build_mesh_headers(
        secret=mesh_secret,
        actor=MeshIdentity(actor_type="service", service="local-runtime"),
        service_name="local-runtime",
    )
    try:
        async with make_http_client(timeout=15.0) as client:
            response = await client.post(url, json=payload, headers=mesh_headers)
        if response.status_code >= 400:
            logger.warning(
                "BFF feedback forward returned error",
                feedback_id=feedback.feedback_id,
                status_code=response.status_code,
                response_body=response.text[:500],
            )
        else:
            logger.debug(
                "Feedback forwarded to BFF",
                feedback_id=feedback.feedback_id,
                status_code=response.status_code,
                response_body=response.text[:500],
            )
    except Exception:
        logger.warning(
            "Failed to forward feedback to BFF", feedback_id=feedback.feedback_id, exc_info=True
        )


async def _summary(
    chat: Chat,
    *,
    workspace_id: str,
    manager: Any,
) -> ChatSummary:
    try:
        ws_row = await manager.workspace_store.get_required(workspace_id)
        workspace_root = ws_row.workspace_root
    except Exception:
        workspace_root = None

    cumulative_usage: dict[str, int] | None = None
    context_tokens_estimate: int | None = None
    pending_plan_slug: str | None = None
    try:
        meta = manager.chat_meta_store.load(workspace_id=workspace_id, chat_id=chat.chat_id)
    except Exception:
        meta = None
    if meta is not None:
        pending_plan_slug = meta.pending_plan_slug
    if meta is not None and meta.turn_count > 0:
        cumulative_usage = {
            "input_tokens": meta.cumulative_usage.input_tokens,
            "output_tokens": meta.cumulative_usage.output_tokens,
            "total_tokens": meta.cumulative_usage.total_tokens,
            "cache_read_tokens": meta.cumulative_usage.cache_read_tokens,
            "cache_write_tokens": meta.cumulative_usage.cache_write_tokens,
        }
    try:
        segment_context = await manager.message_store.latest_segment_context_info(
            chat_id=chat.chat_id
        )
    except Exception:
        segment_context = None
    if isinstance(segment_context, dict):
        raw_tokens = segment_context.get("tokens")
        if raw_tokens is not None:
            context_tokens_estimate = int(raw_tokens)

    return _summary_from_chat(
        chat,
        workspace_id=workspace_id,
        workspace_root=workspace_root,
        live_agent=manager.chat_agents.get(chat.chat_id),
        cumulative_usage=cumulative_usage,
        context_tokens_estimate=context_tokens_estimate,
        pending_plan_slug=pending_plan_slug,
    )


async def _require_workspace_chat(repo: Any, workspace_id: str, chat_id: str) -> None:
    """404 for an unknown chat, 403 for one outside the URL's workspace."""
    try:
        await repo.get_chat(chat_id)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    if await repo.get_chat_workspace_id(chat_id) != workspace_id:
        raise HTTPException(status_code=403, detail="Chat does not belong to this workspace")


@router.get(
    "/{chat_id}/context",
    response_model=ChatContextBreakdown,
    operation_id="get_chat_context",
)
async def get_chat_context(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> ChatContextBreakdown:
    """What fills the chat's context: the conversation, the instructions and
    the tools, as of its last measured request (the composer's context ring)."""
    await _require_workspace_chat(repo, workspace_id, chat_id)
    info = await manager.message_store.latest_segment_context_info(chat_id=chat_id)
    return describe_chat_context(info)


@router.post("/{chat_id}/compact")
async def compact_chat(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> dict[str, Any]:
    await _require_workspace_chat(repo, workspace_id, chat_id)
    try:
        return await manager.compact_chat(chat_id)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except TimeoutError as exc:
        raise HTTPException(status_code=504, detail="Compaction timed out. Try again.") from exc
    except Exception as exc:
        logger.exception("Manual compaction failed", chat_id=chat_id)
        raise HTTPException(status_code=500, detail="Compaction failed. Try again.") from exc


@router.post(
    "/{chat_id}/prompt-suggestion",
    response_model=PromptSuggestionResponse,
    operation_id="suggest_prompt",
)
async def suggest_prompt(
    workspace_id: str,
    chat_id: str,
    body: PromptSuggestionRequest,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> PromptSuggestionResponse:
    """The user's likely next prompt after the reply the client names."""
    await _require_workspace_chat(repo, workspace_id, chat_id)
    try:
        suggestion = await manager.prompt_suggester.suggest(chat_id, body.message_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    except SuggestionUnavailable as exc:
        raise HTTPException(status_code=503, detail="No suggestion right now") from exc
    return PromptSuggestionResponse(message_id=suggestion.message_id, prompt=suggestion.prompt)


@router.post("", response_model=ChatSummary, operation_id="create_chat")
async def create_chat(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    body: ChatCreateRequest,
) -> ChatSummary:
    try:
        chat = await repo.create_chat(
            workspace_id=workspace_id,
            title=body.title,
            title_is_placeholder=body.title_is_placeholder,
            composer_preferences=body.composer_preferences,
            client_context=body.client_context,
            gateway_url=body.gateway_url,
            user_id=body.user_id,
            user_email=body.user_email,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    fresh = await repo.get_chat(chat.chat_id, user_id=body.user_id, user_email=body.user_email)
    return await _summary(fresh, workspace_id=workspace_id, manager=manager)


@router.get(
    "", response_model=list[ChatSummary], operation_id="list_chats", dependencies=[RequireWorkspace]
)
async def list_chats(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    limit: int = 20,
) -> list[ChatSummary]:
    chats = await repo.list_chats(workspace_id=workspace_id, limit=limit)
    return [await _summary(chat, workspace_id=workspace_id, manager=manager) for chat in chats]


@all_chats_router.get("", response_model=list[ChatSummary], operation_id="list_all_chats")
async def list_all_chats(
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    workspace_id: Annotated[list[str] | None, Query()] = None,
    sort: ChatListSort = "recent",
    limit: Annotated[int, Query(ge=1, le=1000)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[ChatSummary]:
    """One page of chats across workspaces, pinned first and then by ``sort``.

    Repeat ``workspace_id`` to keep to the workspaces a client lists: rows
    for workspaces it has forgotten stay in the database. Each summary
    carries the workspace it belongs to.
    """
    rows = await repo.list_chats_across_workspaces(
        workspace_ids=workspace_id,
        sort=sort,
        limit=limit,
        offset=offset,
    )
    return [
        await _summary(chat, workspace_id=chat_workspace_id, manager=manager)
        for chat, chat_workspace_id in rows
    ]


@all_chats_router.get(
    "/archived", response_model=list[ChatSummary], operation_id="list_archived_chats"
)
async def list_archived_chats(
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    workspace_id: Annotated[list[str] | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[ChatSummary]:
    """The recycle bin: archived chats that can come back, the most recently
    archived first. ``updated_at`` is when each was archived."""
    rows = await repo.list_archived_chats(workspace_ids=workspace_id, limit=limit, offset=offset)
    return [
        await _summary(chat, workspace_id=chat_workspace_id, manager=manager)
        for chat, chat_workspace_id in rows
    ]


@all_chats_router.post(
    "/archived/purge",
    response_model=ArchivedChatsPurgeResult,
    operation_id="purge_archived_chats",
)
async def purge_archived_chats(
    repo: ChatRepositoryDep,
    body: ArchivedChatsPurgeRequest | None = None,
) -> ArchivedChatsPurgeResult:
    """Empty the recycle bin: delete archived chats for good."""
    purged = await repo.purge_archived_chats(
        workspace_ids=body.workspace_ids if body is not None else None
    )
    return ArchivedChatsPurgeResult(purged=purged)


@router.get(
    "/latest",
    response_model=ChatSummary | None,
    operation_id="get_latest_chat",
    dependencies=[RequireWorkspace],
)
async def latest_chat(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> ChatSummary | None:
    chat = await repo.latest_chat(workspace_id=workspace_id)
    if chat is None:
        return None
    return await _summary(chat, workspace_id=workspace_id, manager=manager)


@router.get("/search", response_model=list[ChatSummary], operation_id="search_chats")
async def search_chats(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    q: str = Query(default=""),
    limit: int = Query(default=20, ge=1, le=100),
) -> list[ChatSummary]:
    chats = await repo.search_chats(q.strip(), workspace_id=workspace_id, limit=limit)
    return [await _summary(chat, workspace_id=workspace_id, manager=manager) for chat in chats]


@all_chats_router.get("/search", response_model=list[ChatSummary], operation_id="search_all_chats")
async def search_all_chats(
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    response: Response,
    q: str = Query(default=""),
    workspace_ids: list[str] | None = Query(default=None, alias="workspace_id"),
    limit: int = Query(default=20, ge=1, le=100),
) -> list[ChatSummary]:
    chats, pending = await repo.search_chat_page(q.strip(), workspace_ids=workspace_ids, limit=limit)
    # A header keeps the list response compatible with existing clients.
    response.headers[INDEX_PENDING_HEADER] = str(pending)
    summaries = []
    for chat in chats:
        workspace_id = await repo.get_chat_workspace_id(chat.chat_id)
        if workspace_id is not None:
            summaries.append(await _summary(chat, workspace_id=workspace_id, manager=manager))
    return summaries


@router.get(
    "/pinned",
    response_model=list[ChatSummary],
    operation_id="list_pinned_chats",
    dependencies=[RequireWorkspace],
)
async def pinned_chats(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> list[ChatSummary]:
    chats = await repo.pinned_chats(workspace_id=workspace_id)
    return [await _summary(chat, workspace_id=workspace_id, manager=manager) for chat in chats]


@router.get(
    "/{chat_id}/lifecycle",
    response_model=ChatLifecycleSnapshot,
    operation_id="get_chatlifecycle",
)
async def get_chatlifecycle(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    chat_id: str,
) -> ChatLifecycleSnapshot:
    try:
        await repo.get_chat(chat_id)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    return manager.lifecycle_snapshot(chat_id)


@router.get("/{chat_id}", response_model=ChatRecord, operation_id="get_chat")
async def get_chat(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    chat_id: str,
    turns: Annotated[int | None, Query(ge=1, le=1000)] = None,
) -> ChatRecord:
    """The chat and its transcript; ``turns`` keeps only the newest turns.

    A windowed record's ``history_before`` pages back through
    ``GET .../history``, so a long chat opens in time that grows with the
    turns shown rather than with its whole history.
    """
    try:
        chat = await repo.get_chat(chat_id)
        window = await repo.get_ui_window(chat_id, turns=turns)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    # A prompt is probably seconds away: warm what its first turn needs (in the
    # background). Never blocks this response and never fails it.
    warm_chat_soon(manager, chat, workspace_id)
    summary = await _summary(chat, workspace_id=workspace_id, manager=manager)
    pending_plan_slug = _resolve_pending_plan_slug(
        manager=manager, workspace_id=workspace_id, chat_id=chat.chat_id
    )
    messages = _records_from_lines(window.lines, chat_id=chat.chat_id, pending_plan_slug=pending_plan_slug)
    pending_deferred = await _resolve_pending_deferred(
        manager=manager, workspace_id=workspace_id, chat_id=chat.chat_id
    )
    return ChatRecord(
        **summary.model_dump(mode="python"),
        messages=messages,
        pending_deferred=pending_deferred,
        background_tasks=manager.background_tasks_for_chat(chat.chat_id),
        task_monitors=manager.task_monitors_for_chat(chat.chat_id),
        subagent_tasks=manager.subagent_tasks_for_chat(chat.chat_id),
        task_elicitations=manager.task_elicitations_for_chat(chat.chat_id),
        interrupted_tasks=manager.interrupted_tasks_for_chat(chat.chat_id),
        history_before=window.before.encode() if window.before is not None else None,
    )


@router.get("/{chat_id}/history", response_model=ChatHistoryPage, operation_id="get_chat_history")
async def get_chat_history(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    chat_id: str,
    before: Annotated[str, Query(min_length=1)],
    turns: Annotated[int, Query(ge=1, le=1000)] = 10,
) -> ChatHistoryPage:
    """The ``turns`` turns before a ``history_before`` cursor.

    409 when the cursor no longer names a turn start (the chat was edited or
    truncated since): the client reopens the chat's newest turns instead.
    """
    try:
        chat = await repo.get_chat(chat_id)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    try:
        window = await repo.get_ui_window(chat_id, turns=turns, before=before)
    except StaleHistoryCursor as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    pending_plan_slug = _resolve_pending_plan_slug(
        manager=manager, workspace_id=workspace_id, chat_id=chat.chat_id
    )
    return ChatHistoryPage(
        messages=_records_from_lines(window.lines, chat_id=chat.chat_id, pending_plan_slug=pending_plan_slug),
        before=window.before.encode() if window.before is not None else None,
    )


@router.patch("/{chat_id}", response_model=ChatSummary, operation_id="update_chat")
async def update_chat(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    chat_id: str,
    body: ChatUpdateRequest,
) -> ChatSummary:
    # Done is written quietly; only the durable fields count as activity.
    durable = any(
        value is not None for value in (body.title, body.is_pinned, body.composer_preferences)
    )
    async def persist_update() -> Chat:
        chat = None
        if body.composer_preferences is not None:
            current = await repo.get_chat(chat_id)
            previous = normalize_composer_preferences(current.metadata.get("composer_preferences"))
            if (previous.harness_id != body.composer_preferences.harness_id
                    and manager.is_chat_turn_active(chat_id)):
                raise ValueError("Start a new chat to change the execution harness")
        if durable or body.done is None:
            chat = await repo.update_chat(
                chat_id,
                title=body.title,
                title_is_placeholder=body.title_is_placeholder,
                is_pinned=body.is_pinned,
                composer_preferences=body.composer_preferences,
            )
        if body.done is not None:
            chat = await repo.set_chat_done(chat_id, body.done)
        if chat is None:
            raise RuntimeError("Chat update did not return a chat record")
        # Desktop preferences configure the next turn, not the active agent.
        if body.composer_preferences is not None:
            agent = manager.chat_agents.get(chat_id)
            if agent is not None:
                agent.invalidate_for_preferences(chat.metadata.get("composer_preferences"))
        return chat

    try:
        chat = await manager.run_chat_metadata_operation(chat_id, persist_update)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _summary(chat, workspace_id=workspace_id, manager=manager)


@router.delete("/{chat_id}", operation_id="delete_chat")
async def delete_chat(
    workspace_id: str,
    request: Request,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    chat_id: str,
) -> dict[str, str]:
    """Archive the chat: it leaves every list for the recycle bin."""
    try:
        await repo.archive_chat(chat_id)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    await manager.close_chat(chat_id)
    # A scheduled run records the chat it created. Once that chat is gone the
    # task would still offer "Open chat" on a dead link, so drop the pointer.
    scheduler = getattr(request.app.state, "scheduler", None)
    if scheduler is not None:
        try:
            await scheduler.store.forget_chat(chat_id)
        except Exception:  # pragma: no cover - deleting the chat still succeeded
            logger.warning(
                "Failed to clear scheduler references to a deleted chat",
                chat_id=chat_id,
                exc_info=True,
            )
    return {"status": "archived"}


@router.post("/{chat_id}/restore", response_model=ChatSummary, operation_id="restore_chat")
async def restore_chat(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> ChatSummary:
    """Bring an archived chat back from the recycle bin."""
    await _require_workspace_chat(repo, workspace_id, chat_id)
    try:
        chat = await repo.restore_chat(chat_id)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    return await _summary(chat, workspace_id=workspace_id, manager=manager)


@router.post("/{chat_id}/purge", status_code=204, operation_id="purge_chat")
async def purge_chat(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> None:
    """Delete an archived chat for good; a live chat answers 409."""
    await _require_workspace_chat(repo, workspace_id, chat_id)
    await manager.close_chat(chat_id)
    try:
        await repo.purge_chat(chat_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get(
    "/{chat_id}/messages",
    response_model=list[ChatMessageRecord],
    operation_id="get_chat_messages",
)
async def get_chat_messages(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    chat_id: str,
) -> list[ChatMessageRecord]:
    try:
        chat = await repo.get_chat(chat_id)
        lines = await repo.get_ui_messages(chat_id)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    pending_plan_slug = _resolve_pending_plan_slug(
        manager=manager, workspace_id=workspace_id, chat_id=chat.chat_id
    )
    messages = _records_from_lines(lines, chat_id=chat.chat_id, pending_plan_slug=pending_plan_slug)
    return messages


@router.post(
    "/{chat_id}/messages/{message_id}/feedback",
    response_model=MessageFeedbackResponse,
    operation_id="submit_message_feedback",
)
async def submit_message_feedback(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    settings: SettingsDep,
    chat_id: str,
    message_id: str,
    body: MessageFeedbackRequest,
) -> MessageFeedbackResponse:
    try:
        chat = await repo.get_chat(chat_id)
        lines = await repo.get_ui_messages(chat_id)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc

    chat_workspace_id = await repo.get_chat_workspace_id(chat_id)
    if chat_workspace_id is not None and chat_workspace_id != workspace_id:
        raise HTTPException(status_code=403, detail="Chat does not belong to this workspace")

    records = _records_from_lines(lines, chat_id=chat.chat_id)
    target = next((record for record in records if record.message_id == message_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="Message not found")
    if target.role != "assistant":
        raise HTTPException(
            status_code=400, detail="Feedback is only supported for assistant messages"
        )
    # body.rating is already constrained to Literal["up", "down"] by the
    # request schema, so this can't actually raise - normalizing it here
    # (once) lets the reason(s) checks below enforce it matches the rating.
    normalized_rating = normalize_feedback_rating(body.rating)
    try:
        normalized_reason = normalize_feedback_reason(body.reason, normalized_rating)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        reasons = list[str](body.reasons) if body.reasons is not None else None
        normalized_reasons = normalize_feedback_reasons(reasons, normalized_rating)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    normalized_comment = normalize_feedback_comment(body.original_feedback)
    feedback_language = detect_feedback_language(normalized_comment)
    sanitization = sanitize_feedback_comment(normalized_comment)

    metadata = target.metadata if isinstance(target.metadata, dict) else {}
    request_metadata = body.metadata if isinstance(body.metadata, dict) else {}
    logger.debug(
        "Feedback target message metadata selected",
        chat_id=chat.chat_id,
        message_id=message_id,
        target_role=target.role,
        target_model_name=target.model_name,
        target_service_name=target.service_name,
        metadata_request_id=metadata.get("request_id"),
        request_metadata=request_metadata,
    )
    safe_metadata = {
        key: value
        for key, value in request_metadata.items()
        if key
        in {
            "parent_message_id",
            "message_role",
            "variant_count",
            "variant_position",
            "content_length",
            "content_part_types",
            "content_type",
        }
        and value is not None
    }
    safe_metadata.setdefault("message_role", target.role)
    if target.parent_message_id:
        safe_metadata.setdefault("parent_message_id", target.parent_message_id)

    feedback = MessageFeedback(
        feedback_id=f"feedback_{uuid.uuid4().hex[:12]}",
        chat_id=chat.chat_id,
        message_id=message_id,
        user_id=chat.user_id,
        rating=normalized_rating,
        reason=normalized_reason,
        reasons=normalized_reasons,
        original_feedback=normalized_comment,
        sanitized_feedback=sanitization.sanitized_text,
        feedback_language=feedback_language,
        translation_status=translation_status_for_language(feedback_language),
        pii_redaction_status=sanitization.status,
        pii_entities=sanitization.entities,
        surface=body.surface,
        feedback_source=body.feedback_source,
        # Request correlation id only; nothing is sent to a tracing backend.
        litellm_trace_id=_first_string(
            metadata, "litellm_trace_id", "llm_trace_id", "trace_id", "request_id"
        ),
        model_name=target.model_name,
        service_name=target.service_name,
        metadata=safe_metadata,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    logger.debug(
        "Feedback received",
        feedback_id=feedback.feedback_id,
        message_id=message_id,
        rating=feedback.rating,
        model_name=feedback.model_name,
        has_bff_url=bool(settings.web_client_bff_url),
        has_mesh_secret=bool(settings.cairnly_mesh_secret),
    )
    if settings.web_client_bff_url and settings.cairnly_mesh_secret:
        task = asyncio.create_task(
            _forward_feedback_to_bff(
                feedback, settings.web_client_bff_url, settings.cairnly_mesh_secret
            )
        )
        _feedback_forward_tasks.add(task)
        task.add_done_callback(_feedback_forward_tasks.discard)
    else:
        logger.warning(
            "BFF feedback forwarding disabled; no BFF URL or mesh secret configured",
            feedback_id=feedback.feedback_id,
            message_id=message_id,
            has_bff_url=bool(settings.web_client_bff_url),
            has_mesh_secret=bool(settings.cairnly_mesh_secret),
        )
    return MessageFeedbackResponse.model_validate(feedback.model_dump(mode="python"))


@router.post("/{chat_id}/fork", response_model=ChatSummary, operation_id="fork_chat")
async def fork_chat(
    workspace_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    chat_id: str,
    body: ForkChatRequest,
) -> ChatSummary:
    try:
        new_chat = await repo.fork_chat(chat_id, body.fork_at_message_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _summary(new_chat, workspace_id=workspace_id, manager=manager)


# -- Sharing -------------------------------------------------------------------
# A share is a read-only snapshot of the chat's committed transcript, published
# to the web client (``/share/<id>``) under the signed-in user. Publishing again
# refreshes the same link; the web client is authoritative for share state.


async def _require_chat_in_workspace(repo: Any, *, workspace_id: str, chat_id: str) -> Chat:
    try:
        chat = await repo.get_chat(chat_id)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    chat_workspace_id = await repo.get_chat_workspace_id(chat_id)
    if chat_workspace_id is not None and chat_workspace_id != workspace_id:
        raise HTTPException(status_code=403, detail="Chat does not belong to this workspace")
    return chat


def _share_client(settings: Any, auth: Any) -> WebClientShareClient:
    return WebClientShareClient(web_client_url=settings.web_client_bff_url, auth=auth)


def _share_error(exc: ChatShareError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail={"code": exc.code, "message": exc.message})


@router.get("/{chat_id}/share", response_model=ChatShareStatus, operation_id="get_chat_share")
async def get_chat_share(
    workspace_id: str,
    repo: ChatRepositoryDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
    chat_id: str,
) -> ChatShareStatus:
    await _require_chat_in_workspace(repo, workspace_id=workspace_id, chat_id=chat_id)
    client = _share_client(settings, auth)
    try:
        return ChatShareStatus(share=await client.find(chat_id))
    except ChatShareError as exc:
        raise _share_error(exc) from exc


@router.post("/{chat_id}/share", response_model=ChatShare, operation_id="share_chat")
async def share_chat(
    workspace_id: str,
    repo: ChatRepositoryDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
    chat_id: str,
) -> ChatShare:
    chat = await _require_chat_in_workspace(repo, workspace_id=workspace_id, chat_id=chat_id)
    client = _share_client(settings, auth)
    try:
        ensure_shareable(chat)
        records = _records_from_lines(await repo.get_ui_messages(chat_id), chat_id=chat.chat_id)
        transcript = build_share_transcript(chat_id=chat.chat_id, title=chat.title, records=records)
        return await client.publish(transcript)
    except ChatShareError as exc:
        raise _share_error(exc) from exc


@router.delete("/{chat_id}/share", response_model=ChatShareStatus, operation_id="delete_chat_share")
async def delete_chat_share(
    workspace_id: str,
    repo: ChatRepositoryDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
    chat_id: str,
) -> ChatShareStatus:
    await _require_chat_in_workspace(repo, workspace_id=workspace_id, chat_id=chat_id)
    client = _share_client(settings, auth)
    try:
        share = await client.find(chat_id)
        if share is not None:
            await client.delete(share.share_id)
    except ChatShareError as exc:
        raise _share_error(exc) from exc
    return ChatShareStatus(share=None)


# ── goal mode ────────────────────────────────────────────────────────────────
#
# A goal is one completion condition on one chat. While it is active and armed,
# finishing a turn does not return control to the user: a second model reads
# the condition and the transcript and either stops the run or starts another
# turn with the reason it gave. See `docs/flows/goal-mode.md`.


def _goal_conflict(exc: Exception) -> HTTPException:
    return HTTPException(status_code=409, detail=str(exc) or "The goal changed; read it again.")


async def _goal_response(manager: Any, chat_id: str, record: Any) -> GoalStatusResponse:
    if record is None:
        return GoalStatusResponse(goal=None)
    payload = await manager.goal_status_payload(record, chat_id)
    return GoalStatusResponse(goal=GoalStatus(**payload))


@router.post("/{chat_id}/goal", response_model=GoalStatusResponse, operation_id="set_chat_goal")
async def set_chat_goal(
    workspace_id: str,
    chat_id: str,
    body: GoalSetRequest,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> GoalStatusResponse:
    """Set (or replace) the chat's goal, and arm it.

    Only ever a direct user action: the agent has no tool for this, because one
    that could set its own completion condition could authorize its own
    indefinite work.
    """

    await _require_workspace_chat(repo, workspace_id, chat_id)
    try:
        record = await manager.set_goal(
            chat_id, body.condition, max_rounds=body.max_rounds, max_tokens=body.max_tokens
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except GoalConflict as exc:
        raise _goal_conflict(exc) from exc
    return await _goal_response(manager, chat_id, record)


@router.patch("/{chat_id}/goal", response_model=GoalStatusResponse, operation_id="update_chat_goal")
async def update_chat_goal(
    workspace_id: str,
    chat_id: str,
    body: GoalUpdateRequest,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> GoalStatusResponse:
    """Edit the goal's condition, round cap or token budget, keeping its run.

    409 when ``goal_id`` is not the chat's goal any more, or the goal is
    finished; 404 when there is no goal to edit.
    """

    await _require_workspace_chat(repo, workspace_id, chat_id)
    # Only the fields the client sent: `max_tokens: null` removes the budget,
    # and a field left out stays as it is.
    sent = body.model_fields_set
    changes: dict[str, Any] = {}
    if "condition" in sent:
        changes["objective"] = body.condition or ""
    if "max_rounds" in sent:
        changes["max_rounds"] = body.max_rounds
    if "max_tokens" in sent:
        changes["max_tokens"] = body.max_tokens
    try:
        record = await manager.update_goal(chat_id, body.goal_id, **changes)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except GoalConflict as exc:
        raise _goal_conflict(exc) from exc
    if record is None:
        raise HTTPException(status_code=404, detail="This chat has no goal.")
    return await _goal_response(manager, chat_id, record)


@router.get("/{chat_id}/goal", response_model=GoalStatusResponse, operation_id="get_chat_goal")
async def get_chat_goal(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> GoalStatusResponse:
    await _require_workspace_chat(repo, workspace_id, chat_id)
    return await _goal_response(manager, chat_id, await manager.get_goal(chat_id))


@router.post(
    "/{chat_id}/goal/pause", response_model=GoalStatusResponse, operation_id="pause_chat_goal"
)
async def pause_chat_goal(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> GoalStatusResponse:
    """Disarm the loop and mark the goal paused. The condition stays set."""

    await _require_workspace_chat(repo, workspace_id, chat_id)
    try:
        record = await manager.pause_goal(chat_id)
    except GoalConflict as exc:
        raise _goal_conflict(exc) from exc
    return await _goal_response(manager, chat_id, record)


@router.post(
    "/{chat_id}/goal/resume", response_model=GoalStatusResponse, operation_id="resume_chat_goal"
)
async def resume_chat_goal(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    body: GoalResumeRequest | None = None,
) -> GoalStatusResponse:
    """Re-arm the loop, start the budgets again, and start a goal turn when the
    chat is idle. A finished goal is returned unchanged: `complete` and
    `blocked` are terminal.

    An optional `max_tokens` raises (or lowers) the token budget as it resumes,
    so a goal stopped by its budget can be given more room without losing its
    rounds and verdicts.
    """

    await _require_workspace_chat(repo, workspace_id, chat_id)
    try:
        record = await manager.resume_goal(chat_id, max_tokens=body.max_tokens if body else None)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except GoalConflict as exc:
        raise _goal_conflict(exc) from exc
    return await _goal_response(manager, chat_id, record)


@router.delete("/{chat_id}/goal", response_model=GoalStatusResponse, operation_id="clear_chat_goal")
async def clear_chat_goal(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> GoalStatusResponse:
    await _require_workspace_chat(repo, workspace_id, chat_id)
    await manager.clear_goal(chat_id)
    return GoalStatusResponse(goal=None)
