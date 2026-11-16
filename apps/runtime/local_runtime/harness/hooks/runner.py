"""Running a hook, and reading its answer.

The contract, deliberately the same as Claude Code's:

* the payload arrives as JSON on stdin
* exit 0 means carry on; stdout, if any, becomes context
* exit 2 means stop, and stderr says why -- that text reaches the model
* any other exit code is a broken hook: reported, and the turn continues
* stdout that parses as a JSON object can say so explicitly instead, with
  ``{"decision": "block", "reason": ...}`` or ``{"additionalContext": ...}``

A hook is someone's own shell command, so it runs through ``child_shell_env``
-- the same scrubbed environment agent shells get, which keeps the runtime's
identity and storage variables out of it.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import structlog
from local_runtime.harness.child_env import child_shell_env
from local_runtime.harness.hooks.config import HookDefinition
from local_runtime.harness.hooks.events import (
    BLOCKING_EXIT_CODE,
    HookOutcome,
    HookResults,
)

logger = structlog.get_logger(__name__)

#: Enough for a reason or a block of context; past this a hook is misusing the
#: channel and the rest is dropped rather than pushed into the model's window.
MAX_OUTPUT_CHARS = 16_000


def _clip(text: str) -> str:
    text = text.strip()
    if len(text) <= MAX_OUTPUT_CHARS:
        return text
    return text[:MAX_OUTPUT_CHARS] + "\n… (truncated)"


#: Keys that mean "this JSON is a decision, not output". A hook that prints
#: JSON for its own reasons -- plenty do, `jq` is the obvious way to read the
#: payload -- must not have that silently eaten as a control response.
_CONTROL_KEYS = frozenset(
    {
        "decision",
        "hookSpecificOutput",
        "additionalContext",
        "stopReason",
        "continue",
        "systemMessage",
    }
)


def _structured(stdout: str) -> dict[str, Any] | None:
    """A hook may answer with JSON instead of relying on its exit code.

    Only when it actually says something: JSON carrying none of the control
    keys is just output, and is treated as context like any other stdout.
    """

    text = stdout.strip()
    if not text.startswith("{"):
        return None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict) or _CONTROL_KEYS.isdisjoint(parsed):
        return None
    return parsed


def interpret(returncode: int, stdout: str, stderr: str) -> HookOutcome:
    """Turn one hook's exit into a decision.

    JSON is read whatever the exit code was -- a hook may print its decision
    and still exit 2 -- and the block from either source stands. Split out
    from the running so the rules can be read, and tested, without spawning
    anything.
    """

    structured = _structured(stdout)
    blocked_by_code = returncode == BLOCKING_EXIT_CODE
    outcome = HookOutcome()

    if structured is not None:
        specific = structured.get("hookSpecificOutput")
        specific = specific if isinstance(specific, dict) else {}

        permission = specific.get("permissionDecision")
        decision = structured.get("decision")
        if decision == "block" or permission == "deny":
            reason = (
                structured.get("reason")
                or specific.get("permissionDecisionReason")
                or structured.get("stopReason")
            )
            outcome.blocked = True
            outcome.reason = _clip(str(reason or "A hook blocked this."))
        elif permission == "allow":
            outcome.allowed = True

        context = structured.get("additionalContext") or specific.get("additionalContext")
        if context:
            outcome.additional_context = _clip(str(context))

        updated_input = specific.get("updatedInput")
        if isinstance(updated_input, dict):
            outcome.updated_input = updated_input
        if "updatedToolOutput" in specific:
            outcome.updated_output = specific["updatedToolOutput"]

        if structured.get("continue") is False:
            outcome.stop_all = True
            outcome.stop_reason = _clip(
                str(structured.get("stopReason") or "A hook stopped the turn.")
            )
        message = structured.get("systemMessage")
        if message:
            outcome.system_message = _clip(str(message))

        if blocked_by_code and not outcome.blocked:
            outcome.blocked = True
            outcome.reason = _clip(stderr) or "A hook blocked this without saying why."
        return outcome

    if returncode == 0:
        return HookOutcome(additional_context=_clip(stdout) or None)
    if blocked_by_code:
        return HookOutcome(
            blocked=True,
            reason=_clip(stderr) or "A hook blocked this without saying why.",
        )
    return HookOutcome(
        error=_clip(stderr) or f"Hook exited with status {returncode}.",
    )


async def run_hook(
    definition: HookDefinition,
    payload: dict[str, Any],
    *,
    cwd: Path | None = None,
) -> HookOutcome:
    """Run one hook and interpret it. Never raises."""

    body = json.dumps(payload)
    try:
        process = await asyncio.create_subprocess_shell(
            definition.command,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(cwd) if cwd else None,
            env=child_shell_env(),
        )
    except OSError as exc:
        logger.warning("hooks.spawn_failed", command=definition.command, error=str(exc))
        return HookOutcome(error=f"Hook could not start: {exc}")

    try:
        stdout, stderr = await asyncio.wait_for(
            process.communicate(body.encode("utf-8")),
            timeout=definition.timeout_seconds,
        )
    except TimeoutError:
        # A hung hook holds the turn open, so it is killed rather than waited
        # on, and reported as broken rather than as a block: we do not know
        # what it would have decided.
        process.kill()
        await process.wait()
        logger.warning(
            "hooks.timed_out",
            command=definition.command,
            seconds=definition.timeout_seconds,
            source=definition.source,
        )
        return HookOutcome(
            error=f"Hook timed out after {definition.timeout_seconds:g}s: {definition.command}"
        )

    outcome = interpret(
        process.returncode or 0,
        stdout.decode("utf-8", "replace"),
        stderr.decode("utf-8", "replace"),
    )
    if outcome.blocked:
        logger.info("hooks.blocked", command=definition.command, source=definition.source)
    elif outcome.error:
        logger.warning("hooks.failed", command=definition.command, error=outcome.error)
    return outcome


async def run_hooks(
    definitions: list[HookDefinition],
    payload: dict[str, Any],
    *,
    cwd: Path | None = None,
    budget_seconds: float | None = None,
) -> HookResults:
    """Run every matching hook together and merge what they said.

    Together, not one after another: nothing orders them, and a slow hook
    should not delay the others. Merging is in ``HookResults`` -- a deny beats
    an allow, and every piece of context is kept.

    ``budget_seconds`` caps the whole event rather than each hook, which is
    what SessionEnd wants: a chat is closing and nobody is reading the result.
    """

    if not definitions:
        return HookResults()

    async def one(definition: HookDefinition) -> HookOutcome:
        return await run_hook(definition, payload, cwd=cwd)

    gather = asyncio.gather(*(one(d) for d in definitions))
    if budget_seconds is None:
        outcomes = await gather
    else:
        try:
            outcomes = await asyncio.wait_for(gather, timeout=budget_seconds)
        except TimeoutError:
            gather.cancel()
            logger.warning("hooks.budget_exceeded", seconds=budget_seconds)
            return HookResults(
                outcomes=[
                    HookOutcome(error=f"Hooks exceeded their {budget_seconds:g}s budget.")
                ]
            )
    return HookResults(outcomes=list(outcomes))
