"""Per-chat plan endpoints — list / get / accept / feedback.

Plans are bound to chats. Each chat has at most one *active* plan
(tracked in ``meta.json``) plus historical revisions on disk under
``<data-root>/workspaces/<workspace_id>/chats/<chat_id>/plans/``.

Accept and feedback are *prep* endpoints — they update server state (mode,
active plan) and return a canned ``next_prompt`` the desktop pipes back
through the existing socket ``prompt`` channel. Keeps a single streaming
pump.
"""

from __future__ import annotations

import asyncio
from typing import Any

import structlog
from fastapi import APIRouter, HTTPException
from local_runtime.deps import (
    ChatRepositoryDep,
    SessionManagerDep,
)
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.schemas.plan import (
    AcceptPlanRequest,
    PlanActionResponse,
    PlanDetail,
    PlanFeedbackRequest,
    PlanSummary,
)

logger = structlog.get_logger(__name__)

router = APIRouter(
    prefix="/api/workspaces/{workspace_id}/chats/{chat_id}/plans",
    tags=["plans"],
)


def _plan_store(manager: Any) -> PlanStore:
    """The PlanStore is rooted at the runtime data dir, same place
    ``MessageStore`` and ``ChatMetaStore`` live."""
    return PlanStore(manager.chat_meta_store.data_root)


def _resolve_chat_workspace(repo: Any, chat_id: str, workspace_id: str) -> None:
    """Sanity-check that the chat exists under the given workspace.

    The chat-table foreign key already enforces this, but a clean 404 is
    nicer than a downstream KeyError when the desktop URL is stale.
    """
    # repo.get_chat raises KeyError → caller maps to 404.
    pass


@router.get(
    "",
    response_model=list[PlanSummary],
    operation_id="list_chat_plans",
)
async def list_plans(
    workspace_id: str,
    chat_id: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> list[PlanSummary]:
    try:
        await repo.get_chat(chat_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Chat not found") from None

    store = _plan_store(manager)
    slugs = store.list_slugs(workspace_id=workspace_id, chat_id=chat_id)
    meta = manager.chat_meta_store.load(
        workspace_id=workspace_id, chat_id=chat_id
    )
    out: list[PlanSummary] = []
    for slug in slugs:
        plan = store.read(workspace_id=workspace_id, chat_id=chat_id, slug=slug)
        if plan is None:
            continue
        out.append(
            PlanSummary(
                slug=slug,
                name=plan.name,
                is_active=(slug == meta.active_plan),
            )
        )
    return out


@router.get(
    "/{slug}",
    response_model=PlanDetail,
    operation_id="get_chat_plan",
)
async def get_plan(
    workspace_id: str,
    chat_id: str,
    slug: str,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> PlanDetail:
    try:
        await repo.get_chat(chat_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Chat not found") from None

    store = _plan_store(manager)
    plan = store.read(workspace_id=workspace_id, chat_id=chat_id, slug=slug)
    if plan is None:
        raise HTTPException(status_code=404, detail="Plan not found")
    meta = manager.chat_meta_store.load(
        workspace_id=workspace_id, chat_id=chat_id
    )
    return PlanDetail(
        slug=plan.slug,
        name=plan.name,
        is_active=(plan.slug == meta.active_plan),
        content=plan.content,
    )


@router.post(
    "/accept",
    response_model=PlanActionResponse,
    operation_id="accept_chat_plan",
)
async def accept_plan(
    workspace_id: str,
    chat_id: str,
    body: AcceptPlanRequest,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> PlanActionResponse:
    """Switch the chat into the requested implementation mode, mark the plan
    active, and return a canned prompt for the client to dispatch."""
    try:
        chat = await repo.get_chat(chat_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Chat not found") from None

    store = _plan_store(manager)
    plan = store.read(
        workspace_id=workspace_id, chat_id=chat_id, slug=body.plan_slug
    )
    if plan is None:
        raise HTTPException(status_code=404, detail="Plan not found")

    metadata = chat.metadata or {}
    composer_prefs = dict(metadata.get("composer_preferences") or {})
    changing_harness = body.harness_id not in (
        None,
        composer_prefs.get("harness_id") or "cairnly",
    )
    if changing_harness:
        choices = await asyncio.to_thread(manager.harnesses.list)
        if not any(c.id == body.harness_id and c.available for c in choices):
            raise HTTPException(status_code=422, detail="That agent is not available")

    # Ensure this plan is the active one going into the implementation turn.
    manager.chat_meta_store.set_active_plan(
        workspace_id=workspace_id, chat_id=chat_id, slug=plan.slug
    )

    # The user has reviewed the plan — clear the pending-review flag so
    # the "Plan ready" pill stays hidden across reloads.
    manager.chat_meta_store.set_pending_plan(
        workspace_id=workspace_id, chat_id=chat_id, slug=None
    )

    # Emit a synthetic ``plan_saved`` socket event with
    # ``is_active=False`` so the renderer's live state self-corrects
    # without needing a renderer-side guard. The existing
    # ``addPlanState`` upsert path mutates the hidden plan state in
    # place; the bottom-sheet (which reads ``plan.isActive``) hides
    # immediately. We call the SessionManager's broadcast function
    # directly because we're outside any agent turn — the contextvar
    # emitter that ``emit_plan_saved`` would normally fan out through
    # is only bound during ``run_turn``.
    emit_stream_event = getattr(manager, "_emit_stream_event", None)
    if emit_stream_event is not None:
        try:
            await emit_stream_event(
                chat_id,
                "plan_saved",
                {
                    "workspace_id": workspace_id,
                    "chat_id": chat_id,
                    "plan_slug": plan.slug,
                    "plan_name": plan.name,
                    "content": plan.content,
                    "is_active": False,
                },
            )
        except Exception:
            # Best-effort — ``pending_plan_slug`` is the durable signal;
            # the synthetic event is just in-session smoothness.
            logger.warning(
                "accept_plan: synthetic plan_saved emit failed",
                slug=plan.slug,
                exc_info=True,
            )

    # Persist the selected implementation mode before dispatching the next
    # prompt. Chat composer preferences are authoritative; per-prompt
    # ``harness_mode`` values are intentionally ignored by SessionManager.
    composer_prefs["mode"] = body.harness_mode
    if changing_harness:
        # As the composer's switch does: option ids belong to one agent, and
        # the next turn hands the new agent the conversation and the plan.
        composer_prefs |= {
            "harness_id": body.harness_id,
            "harness_options": {},
            "auto_mode": False,
            "incognito": False,
        }
        if body.harness_id == "cairnly" and body.llm_id:
            composer_prefs["llm_id"] = body.llm_id
    target = composer_prefs.get("harness_id") or "cairnly"
    adapter = manager.harnesses.adapter_for(target)
    composer_prefs["auto_mode"] = body.auto_mode and target == "cairnly"
    if adapter is not None:
        # An external agent's permissions are its own mode, not Cairnly's.
        composer_prefs["harness_options"] = {
            **(composer_prefs.get("harness_options") or {}),
            "mode": adapter.accept_modes["auto" if body.auto_mode else body.harness_mode],
        }
    await repo.update_chat(chat_id, composer_preferences=composer_prefs)
    harness_id = composer_prefs.get("harness_id")
    manager.chat_meta_store.set_accepted_plan(
        workspace_id=workspace_id,
        chat_id=chat_id,
        slug=plan.slug if harness_id not in (None, "cairnly") else None,
    )

    # Invalidate the live agent so the next turn rebuilds in the selected
    # mode against the system prompt that now includes the active plan.
    live_agent = manager.chat_agents.get(chat_id)
    if live_agent is not None:
        live_agent.invalidate()

    return PlanActionResponse(
        next_prompt=(
            f"User accepted plan {plan.slug!r} ({plan.name}). "
            "Start working on it."
        ),
        harness_mode=body.harness_mode,
        plan_slug=plan.slug,
        harness_id=harness_id,
        auto_mode=composer_prefs["auto_mode"],
        harness_options=composer_prefs.get("harness_options"),
    )


@router.post(
    "/{slug}/feedback",
    response_model=PlanActionResponse,
    operation_id="request_plan_feedback",
)
async def request_plan_feedback(
    workspace_id: str,
    chat_id: str,
    slug: str,
    body: PlanFeedbackRequest,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
) -> PlanActionResponse:
    """Stay in plan mode; return a canned prompt that injects the user's
    feedback for the next turn."""
    try:
        await repo.get_chat(chat_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Chat not found") from None

    store = _plan_store(manager)
    plan = store.read(workspace_id=workspace_id, chat_id=chat_id, slug=slug)
    if plan is None:
        raise HTTPException(status_code=404, detail="Plan not found")

    feedback = body.feedback.strip()
    if not feedback:
        raise HTTPException(status_code=400, detail="Feedback cannot be empty.")

    return PlanActionResponse(
        next_prompt=f"User wants these changes in plan: {feedback}",
        harness_mode="plan",
        plan_slug=plan.slug,
    )
