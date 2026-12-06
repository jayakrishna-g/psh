"""Approval round-trip — turns ``DeferredToolRequests`` into socket events.

Pydantic-ai surfaces a tool that raises ``ApprovalRequired`` as a
``DeferredToolRequests`` run result. This module:

1. Emits an ``approval_request`` wire event to the client.
2. Awaits a matching ``approval_response`` on a future keyed by ``request_id``.
3. Converts the client's per-tool-call decisions into a ``DeferredToolResults``
   payload that ``Agent.run_stream_events(..., deferred_tool_results=...)``
   uses to resume the run.

Structure mirrors ``local_runtime.harness.tools._elicitation`` so the runtime
only has one style of socket round-trip.
"""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

import structlog
from local_runtime.chat.stream.turn_context import publish_turn_event
from local_runtime.harness.auto_review import record_countermand
from local_runtime.harness.permissions import (
    PermissionEvaluator,
    PermissionRule,
    canonical_target,
    default_persist_pattern,
    suggest_persist_patterns,
)
from pydantic_ai import DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import DeferredToolResults, ToolApproved, ToolDenied
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage

logger = structlog.get_logger(__name__)

# Registry of pending approval requests, keyed by request_id. The approval
# *request* is published as a fact into the per-turn ChatStream; the *response*
# is awaited here (a command reply — P1: never a fire-and-forget event).
USER_AWAY_MESSAGE = "User is away pick wisely and complete the task"

_PENDING: dict[str, asyncio.Future[ApprovalResponseMessage]] = {}


def _parse_call_args(raw: Any) -> dict[str, Any]:
    """Normalize ``ToolCallPart.args`` (a dict or JSON string) to a dict.

    Returns ``{}`` for anything that is not a JSON object — callers only ever
    read known keys, so an empty dict is the safe, uniform fallback.
    """
    if isinstance(raw, str):
        try:
            parsed: Any = json.loads(raw)
        except (ValueError, TypeError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return raw if isinstance(raw, dict) else {}


def resolve_approval(request_id: str, response: ApprovalResponseMessage) -> bool:
    """Resolve a pending approval future. Returns True if matched."""
    future = _PENDING.get(request_id)
    if future is None or future.done():
        return False
    future.set_result(response)
    return True


def is_approval_pending(request_id: str) -> bool:
    """Whether this approval is still waiting for an answer.

    A scheduled run has no other way to tell that its question was answered:
    it only sees the turn resume, which looks like any other event. Without
    this its history keeps saying "waiting for you" long after someone
    answered, and the reminders keep arriving.
    """
    future = _PENDING.get(request_id)
    return future is not None and not future.done()


async def request_external_approval(
    tool_calls: list[dict[str, Any]],
    *,
    publish: Callable[[dict[str, Any]], Awaitable[None]],
) -> ApprovalResponseMessage:
    """Use the ordinary approval-response broker for an external execution turn.

    The turn supplies its publisher explicitly: a persistent ACP connection's
    reader may have been created in an earlier turn's context. No Cairnly permission
    rule is persisted for a tool whose execution belongs to another harness.
    """
    request_id = uuid.uuid4().hex
    future = asyncio.get_running_loop().create_future()
    _PENDING[request_id] = future
    try:
        await publish({"type": "approval_request", "request_id": request_id, "tool_calls": tool_calls})
        return await future
    finally:
        _PENDING.pop(request_id, None)
        if not future.done():
            future.cancel()


def _render_tool_call(call: Any, metadata: dict[str, Any] | None) -> dict[str, Any]:
    """Turn a ``ToolCallPart`` into a wire-serializable dict."""
    raw_args = getattr(call, "args", None)
    # ToolCallPart.args may be a dict or a JSON string depending on source.
    if isinstance(raw_args, str):
        try:
            parsed_args: Any = json.loads(raw_args)
        except (ValueError, TypeError):
            parsed_args = raw_args
    else:
        parsed_args = raw_args
    tool_name = getattr(call, "tool_name", None)
    return {
        "tool_call_id": getattr(call, "tool_call_id", None),
        "tool_name": tool_name,
        "args": parsed_args,
        "reason": (metadata or {}).get("reason"),
        # Scope choices for the "Always" button — the client echoes the chosen
        # pattern back via ``ApprovalDecision.pattern``.
        "persist_options": suggest_persist_patterns(
            tool_name or "",
            parsed_args if isinstance(parsed_args, dict) else None,
        ),
    }


def render_tool_calls(requests: DeferredToolRequests) -> list[dict[str, Any]]:
    """Public: render a ``DeferredToolRequests`` into wire ``tool_calls``."""
    metadata = requests.metadata or {}
    return [
        _render_tool_call(call, metadata.get(getattr(call, "tool_call_id", "")))
        for call in list(requests.approvals) + list(requests.calls)
    ]


def build_deferred_results_from_calls(
    tool_calls: list[ToolCallPart],
    response: ApprovalResponseMessage,
) -> DeferredToolResults:
    """Reconstruct ``DeferredToolResults`` for a resumed turn.

    After a restart the original ``DeferredToolRequests`` run object is gone, but
    its unprocessed ``ToolCallPart``s survive in the persisted history tail. Wrap
    them back into a ``DeferredToolRequests`` and reuse the same decision-mapping
    as the live path so approve/deny/answers behave identically on resume.
    """
    return _build_results(DeferredToolRequests(approvals=list(tool_calls)), response)


async def request_approval(
    requests: DeferredToolRequests,
    *,
    timeout: float | None = None,
    permissions: PermissionEvaluator | None = None,
    request_id: str | None = None,
    on_published: Callable[[str, list[dict[str, Any]]], Awaitable[None]] | None = None,
    auto_mode: bool = False,
    question_timeout: float | None = None,
) -> DeferredToolResults:
    """Send pending tool calls to the client and await decisions.

    The agent produced ``requests`` with ``approvals`` (tool calls that
    need the user to approve) and possibly ``calls`` (tool calls that need
    external execution, unused here today). We emit one ``approval_request``
    wire event carrying everything, wait for the matching response, and
    translate it into ``DeferredToolResults``.

    If a decision has ``persist=True`` and ``permissions`` is provided, a
    matching rule is appended to ``.cairnly/permissions.json`` so future calls
    with the same canonical target auto-resolve without prompting.

    If ``timeout`` is provided and the client doesn't respond within that
    window, everything is denied. By default, approvals wait until the user
    responds so long-running background agents can pause safely.

    ``question_timeout`` expires only ``ask_user_question`` calls with an away
    tool result; other approvals in a mixed batch keep waiting. The caller
    decides whether a turn gets one (Auto mode, or a running goal -- see
    ``customization.auto_mode.question_timeout_for``); without it, questions
    wait indefinitely. ``auto_mode`` is only about permissions: Auto-mode
    permission denials record countermand rules; see
    :func:`_record_auto_mode_countermands`.

    ``request_id`` lets the caller supply a stable id (so a resumed turn can
    reuse the original). ``on_published`` is awaited right after the request is
    published — the caller uses it to durably checkpoint the pending approval so
    the turn survives a restart.
    """
    request_id = request_id or uuid.uuid4().hex
    wire_calls = render_tool_calls(requests)
    question_ids = {
        call.tool_call_id for call in requests.approvals
        if call.tool_name == 'ask_user_question'
    }
    if question_timeout is not None and question_ids:
        deadline = time.time() + question_timeout
        wire_calls = [
            {**call, "question_timeout_at": deadline}
            if call["tool_call_id"] in question_ids else call
            for call in wire_calls
        ]
    expired_questions: set[str] = set()

    loop = asyncio.get_running_loop()
    future: asyncio.Future[ApprovalResponseMessage] = loop.create_future()
    _PENDING[request_id] = future

    try:
        # P1: the request is a *fact* published into the per-turn stream; the
        # response is owned by the awaited future below (a command reply, never
        # a fire-and-forget event).
        await publish_turn_event(
            "approval_request",
            {"request_id": request_id, "tool_calls": wire_calls},
        )
        if on_published is not None:
            await on_published(request_id, wire_calls)
        try:
            if question_timeout is not None and question_ids:
                try:
                    response = await asyncio.wait_for(
                        asyncio.shield(future), timeout=max(0.0, deadline - time.time())
                    )
                except TimeoutError:
                    # This is a tool result about absent input, never user consent.
                    expired_questions = question_ids
                    remaining = [c for c in wire_calls if c['tool_call_id'] not in question_ids]
                    if remaining:
                        # Keep command approvals pending while hiding expired questions.
                        if on_published is not None:
                            await on_published(request_id, [
                                {**c, 'question_timed_out': True} if c['tool_call_id'] in question_ids else c
                                for c in wire_calls
                            ])
                        await publish_turn_event('approval_request', {
                            'request_id': request_id, 'tool_calls': remaining,
                        })
                        remaining_ids = {call['tool_call_id'] for call in remaining}
                        while True:
                            response = await future
                            if remaining_ids.intersection(response.decisions):
                                break
                            # A stale question card can submit after its deadline.
                            # Keep waiting for an explicit command decision.
                            future = loop.create_future()
                            _PENDING[request_id] = future
                    else:
                        response = ApprovalResponseMessage(request_id=request_id, decisions={})
            elif timeout is None:
                response = await future
            else:
                response = await asyncio.wait_for(future, timeout=timeout)
        except TimeoutError:
            logger.warning(
                "Approval request timed out — denying all",
                request_id=request_id,
                tools=[c["tool_name"] for c in wire_calls],
            )
            response = ApprovalResponseMessage(request_id=request_id, decisions={})
    finally:
        _PENDING.pop(request_id, None)

    if permissions is not None:
        _persist_sticky_decisions(requests, response, permissions)
        if auto_mode:
            _record_auto_mode_countermands(requests, response, permissions)

    results = _build_results(requests, response)
    for call_id in expired_questions:
        results.approvals[call_id] = ToolDenied(message=USER_AWAY_MESSAGE)
    return results


def _record_auto_mode_countermands(
    requests: DeferredToolRequests,
    response: ApprovalResponseMessage,
    permissions: PermissionEvaluator,
) -> None:
    """Remember a "no" the user gave while auto mode was running.

    Under auto mode a prompt only reaches the user once the denial budget is
    spent, so a denial there is not a routine "not now" — it is the user
    correcting a delegation that had already been running unattended. Left
    unrecorded, the same action becomes eligible for auto-approval again the
    moment the budget resets.

    Only decisions *without* ``persist`` land here; ``persist`` already writes a
    firm allow/deny through the sticky path above and the user's explicit choice
    is not second-guessed.

    The rule written is ``ask``, never ``deny``. The user said "not without
    me", which is a request to be consulted — and since ``ask`` is already the
    default for most tools, the practical effect is narrow: it stops a pattern
    some earlier ``allow`` rule would have waved through, and nothing else.
    """

    calls_by_id: dict[str, Any] = {}
    for call in list(requests.approvals) + list(requests.calls):
        cid = getattr(call, "tool_call_id", None)
        if cid:
            calls_by_id[cid] = call

    for call_id, decision in response.decisions.items():
        if decision.persist or decision.approved:
            continue
        call = calls_by_id.get(call_id)
        if call is None:
            continue
        tool_name = getattr(call, "tool_name", None)
        if not tool_name:
            continue
        raw_args = getattr(call, "args", None)
        if isinstance(raw_args, str):
            try:
                raw_args = json.loads(raw_args)
            except (ValueError, TypeError):
                raw_args = None
        outcome = record_countermand(
            permissions, tool_name, raw_args if isinstance(raw_args, dict) else None
        )
        if outcome.learned:
            logger.info(
                "auto mode countermand recorded",
                tool=tool_name,
                pattern=outcome.pattern,
            )


def _persist_sticky_decisions(
    requests: DeferredToolRequests,
    response: ApprovalResponseMessage,
    permissions: PermissionEvaluator,
) -> None:
    """Write ``allow`` / ``deny`` rules for decisions marked ``persist=True``."""
    calls_by_id: dict[str, Any] = {}
    for call in list(requests.approvals) + list(requests.calls):
        cid = getattr(call, "tool_call_id", None)
        if cid:
            calls_by_id[cid] = call

    for call_id, decision in response.decisions.items():
        if not decision.persist:
            continue
        call = calls_by_id.get(call_id)
        if call is None:
            continue
        tool_name = getattr(call, "tool_name", None)
        if not tool_name:
            continue
        parsed = _parse_call_args(getattr(call, "args", None))
        target = canonical_target(tool_name, parsed) or tool_name
        offered = {
            option["pattern"]
            for option in suggest_persist_patterns(tool_name, parsed)
        }
        # No client pattern → scoped prefix default (``git status*``), so
        # "Allow for this project" stops re-prompting on arg variations.
        # Offered client patterns win; unknown client patterns fall back to
        # the exact target (never escalate to an unoffered wildcard).
        if decision.pattern and decision.pattern in offered:
            pattern = decision.pattern
        elif decision.pattern:
            pattern = target
        else:
            pattern = default_persist_pattern(tool_name, parsed) or target
        rule = PermissionRule(
            tool=tool_name,
            pattern=pattern,
            action="allow" if decision.approved else "deny",
        )
        permissions.append_rule(rule)
        logger.info(
            "Persisted permission rule",
            tool=tool_name,
            pattern=pattern,
            action=rule.action,
        )


def _build_results(
    requests: DeferredToolRequests,
    response: ApprovalResponseMessage,
) -> DeferredToolResults:
    """Map per-call client decisions into a ``DeferredToolResults`` payload.

    Two channels share one approval round-trip:

    * ``response.decisions`` — safecmd-style approve/deny per tool_call_id.
    * ``response.answers`` — ``ask_user_question`` answers per tool_call_id.

    For each approval-required tool call we prefer the answer channel when
    populated, otherwise fall back to the decision channel. A call missing
    from both is denied with an explicit "no decision" message.
    """
    approvals: dict[str, Any] = {}
    for call in requests.approvals:
        call_id = getattr(call, "tool_call_id", None)
        if call_id is None:
            continue

        answer = response.answers.get(call_id)
        if answer is not None:
            if answer.cancelled:
                approvals[call_id] = ToolDenied(
                    message=answer.message or "User cancelled."
                )
            else:
                approvals[call_id] = ToolApproved(
                    override_args=_question_override_args(call, answer.answers),
                )
            continue

        decision = response.decisions.get(call_id)
        if decision is None:
            approvals[call_id] = ToolDenied(
                message="User did not respond to the approval request."
            )
        elif decision.approved:
            approvals[call_id] = ToolApproved()
        else:
            approvals[call_id] = ToolDenied(
                message=decision.message or "User declined to approve this tool call."
            )

    # ``requests.calls`` covers external-execution deferred tools; the
    # harness doesn't emit any of those today, so we leave that dict empty.
    return DeferredToolResults(approvals=approvals)


def _question_override_args(call: Any, answers: list[str]) -> dict[str, Any]:
    """Build ``override_args`` for an ``ask_user_question`` resumption.

    ``ToolApproved.override_args`` *replaces* the tool call args dict
    (``pydantic_ai/_agent_graph.py`` calls ``replace(call, args=override_args)``),
    so we copy the original ``questions`` payload through unchanged and slot
    the user's answers into the same dict.
    """
    parsed = _parse_call_args(getattr(call, "args", None))
    questions = parsed.get("questions")
    return {"questions": questions or [], "answers": list(answers)}


def _clear_all_pending_for_tests() -> None:
    """Test-only: cancel and clear any outstanding approval futures."""
    for future in _PENDING.values():
        if not future.done():
            future.cancel()
    _PENDING.clear()
