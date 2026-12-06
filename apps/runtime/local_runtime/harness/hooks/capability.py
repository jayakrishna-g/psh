"""PreToolUse and PostToolUse, for every tool the agent has.

Cairnly wraps toolsets in several places -- the console capability wraps its own,
while workspace builtins, the MCP pools and skills are wrapped in
``runtime_builder``. A hook layer built as another toolset wrapper would cover
whichever of those it was applied to and silently miss the rest, which for a
feature whose job is to let someone refuse a command is the wrong failure.

``wrap_tool_execute`` sits below all of it: every validated tool call passes
through here once, whatever toolset it came from.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import structlog
from local_runtime.harness.hooks.config import HookDefinition, hooks_for
from local_runtime.harness.hooks.events import HookEvent, payload_for
from local_runtime.harness.hooks.runner import run_hooks
from pydantic_ai.capabilities import AbstractCapability

logger = structlog.get_logger(__name__)


class HooksCapability(AbstractCapability[Any]):
    """Runs the user's PreToolUse and PostToolUse hooks."""

    def __init__(
        self,
        definitions: list[HookDefinition],
        *,
        session_id: str,
        cwd: Path,
        permission_mode: str | None = None,
        model: str | None = None,
    ) -> None:
        self._definitions = definitions
        self._session_id = session_id
        self._cwd = cwd
        self._permission_mode = permission_mode
        self._model = model

    @property
    def has_tool_hooks(self) -> bool:
        return any(
            d.event in (HookEvent.PRE_TOOL_USE, HookEvent.POST_TOOL_USE)
            for d in self._definitions
        )

    async def wrap_tool_execute(
        self,
        ctx: Any,
        *,
        call: Any,
        tool_def: Any,
        args: Any,
        handler: Any,
    ) -> Any:
        """Run the user's hooks around this call.

        A refusal here is deliberate and is returned to the model. Anything
        else going wrong in this layer is ours, not the user's, and must not
        cost them a tool call -- so an unexpected failure is logged and the
        tool runs as if no hook were configured.
        """

        # Records the tool's result the moment it runs, so a fault in the
        # post-tool half cannot send us back round to run it a second time.
        ran: dict[str, Any] = {}

        async def once(call_args: Any) -> Any:
            ran["result"] = await handler(call_args)
            return ran["result"]

        try:
            return await self._wrap(call, tool_def, args, once)
        except Exception:  # a bug here must not fail the tool
            logger.warning(
                "hooks.layer_failed", tool=getattr(tool_def, "name", None), exc_info=True
            )
            if "result" in ran:
                return ran["result"]
            return await once(args)

    async def _wrap(
        self,
        call: Any,
        tool_def: Any,
        args: Any,
        handler: Any,
    ) -> Any:
        tool_name = getattr(tool_def, "name", None) or getattr(call, "tool_name", None)
        tool_use_id = getattr(call, "tool_call_id", None) or getattr(call, "id", None)
        pre_context = ""

        pre = hooks_for(self._definitions, HookEvent.PRE_TOOL_USE, subject=tool_name)
        if pre:
            results = await run_hooks(
                pre,
                payload_for(
                    HookEvent.PRE_TOOL_USE,
                    session_id=self._session_id,
                    cwd=str(self._cwd),
                    permission_mode=self._permission_mode,
                    model=self._model,
                    extra={
                        "tool_name": tool_name,
                        "tool_input": _jsonable(args),
                        "tool_use_id": tool_use_id,
                    },
                ),
                cwd=self._cwd,
            )
            self._report(results, tool_name, "pre")
            if results.stop_all and not results.blocked:
                # `continue: false` asks for the whole turn to stop. From
                # inside a tool call the strongest thing available is to refuse
                # the call and say why, so that is what it gets -- an
                # approximation, but a visible one. Silently parsing the field
                # and doing nothing would be worse.
                return _denial(
                    tool_name, results.stop_reason, phase="PreToolUse", stop=True
                )
            if results.blocked:
                # Returned, not raised. ModelRetry sends the model round again,
                # and a hook that refuses deterministically refuses the retry
                # too -- three times over, until pydantic-ai gives up with
                # "exceeded max retries" and the whole turn dies on what was
                # supposed to be a policy decision. Auto mode returns its
                # denial for the same reason; the model reads this as the
                # tool's result and can choose something else.
                return _denial(tool_name, results.block_reason, phase="PreToolUse")
            # A hook that allows the call may still have something to say.
            # Held until after the tool runs, which is where the documented
            # placement puts it: next to the result.
            pre_context = results.additional_context
            replacement = results.updated_input
            if replacement is not None and isinstance(args, dict):
                # A hook may rewrite the call rather than refuse it -- turning
                # `npm test` into `npm test -- --ci`, say.
                args = {**args, **replacement}

        result = await handler(args)

        post = hooks_for(self._definitions, HookEvent.POST_TOOL_USE, subject=tool_name)
        if post:
            results = await run_hooks(
                post,
                payload_for(
                    HookEvent.POST_TOOL_USE,
                    session_id=self._session_id,
                    cwd=str(self._cwd),
                    permission_mode=self._permission_mode,
                    model=self._model,
                    extra={
                        "tool_name": tool_name,
                        "tool_input": _jsonable(args),
                        "tool_use_id": tool_use_id,
                        # `tool_result` is the documented name; the older
                        # `tool_response` is kept so hooks written against it
                        # keep working.
                        "tool_result": _jsonable(result),
                        "tool_response": _jsonable(result),
                    },
                ),
                cwd=self._cwd,
            )
            self._report(results, tool_name, "post")
            if results.blocked:
                # The tool has already run, so there is nothing to prevent --
                # what is left is telling the model the result was rejected
                # and why, alongside the result itself.
                return _denial(
                    tool_name, results.block_reason, phase="PostToolUse", result=result
                )
            replaced = results.updated_output
            if replaced is not None:
                result = replaced
            post_context = results.additional_context
            if post_context:
                pre_context = f"{pre_context}\n{post_context}".strip() if pre_context else post_context

        if pre_context:
            result = f"{result}\n\n<hook-context>\n{pre_context}\n</hook-context>"

        return result

    def _report(self, results: Any, tool_name: str | None, phase: str) -> None:
        for message in results.errors:
            logger.warning(f"hooks.{phase}_tool_error", tool=tool_name, error=message)
        for message in results.system_messages:
            logger.info("hooks.system_message", tool=tool_name, message=message)
        if results.stop_all:
            logger.warning("hooks.stop_requested", tool=tool_name, reason=results.stop_reason)


def _denial(
    tool_name: str | None,
    reason: str | None,
    *,
    phase: str,
    result: Any = None,
    stop: bool = False,
) -> str:
    """What the model is told when a hook refuses.

    Both halves, the way auto mode does it: prose a model acts on even if it
    never parses tool output, and JSON an agent can branch on. It says plainly
    that this is the user's policy rather than a fault, because a model that
    reads a refusal as a transient error simply tries again.
    """

    payload = json.dumps(
        {
            "hook": {
                "event": phase,
                "tool": tool_name,
                "blocked": True,
                "stop_requested": stop,
                "reason": reason,
            }
        },
        ensure_ascii=False,
    )
    opening = (
        f"A {phase} hook asked to stop: {reason}"
        if stop
        else f"Blocked by a {phase} hook: {reason}"
    )
    head = (
        f"{opening}\n\n"
        "This is the user's own policy for this workspace, not a bug and not a "
        "transient error. Re-sending this call, rewording it, or splitting it "
        "into smaller steps reaches the same decision. Take a different "
        "approach, or stop and tell the user what you need and why."
    )
    if result is not None:
        head += f"\n\nThe tool had already run. Its result was:\n{result}"
    return f"{head}\n\n{payload}"


#: Tool arguments are whatever a tool declared, which can be deeper than the
#: interpreter's stack and can refer to itself. A hook does not need the whole
#: shape; it needs to not take the tool call down with it.
_MAX_JSON_DEPTH = 24


def _jsonable(value: Any, _depth: int = 0, _seen: frozenset[int] = frozenset()) -> Any:
    """Best effort: a hook gets the arguments, never an exception.

    Bounded in depth and cycle-aware. Without that, a tool whose input refers
    to itself -- or is simply nested deeply -- raised RecursionError from
    inside the hook layer and failed the tool call, which is the one thing
    this layer must never do on its own account.
    """

    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if _depth >= _MAX_JSON_DEPTH:
        return "<…>"
    if isinstance(value, (dict, list, tuple)):
        if id(value) in _seen:
            return "<circular>"
        seen = _seen | {id(value)}
        if isinstance(value, dict):
            return {str(k): _jsonable(v, _depth + 1, seen) for k, v in value.items()}
        return [_jsonable(v, _depth + 1, seen) for v in value]
    try:
        return str(value)
    except Exception:  # a __str__ that raises is still not our problem
        return f"<unprintable {type(value).__name__}>"
