"""Cairnly-owned foreground ``execute`` tool and the argument types it shares."""

from __future__ import annotations

import asyncio
import time
from typing import Annotated

from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.exec_call_context import bind_exec_description, reset_exec_description
from local_runtime.harness.terminal_policy import (
    FOREGROUND_ONLY_TIMEOUT_SECONDS,
    FOREGROUND_TIMEOUT_SECONDS,
)
from local_runtime.persistence.chat.turn_notes import format_duration
from pydantic import Field
from pydantic_ai.messages import ToolReturn
from pydantic_ai.tools import RunContext

TaskDescription = Annotated[
    str | None,
    Field(
        max_length=200,
        description=(
            "Optional short, human readable description of the task's purpose, "
            "shown to the user, e.g. 'Run the regression tests'. Prefer providing "
            "one when useful. Blank descriptions use the existing task label."
        ),
    ),
]

Timeout = Annotated[
    int,
    Field(
        gt=0,
        le=FOREGROUND_TIMEOUT_SECONDS,
        description=(
            f"Foreground wait in seconds; defaults to {FOREGROUND_TIMEOUT_SECONDS}. "
            "At the limit the command continues in background when available."
        ),
    ),
]


ForegroundOnlyTimeout = Annotated[
    int,
    Field(
        gt=0,
        le=FOREGROUND_ONLY_TIMEOUT_SECONDS,
        description=f"Hard timeout in seconds; defaults to {FOREGROUND_ONLY_TIMEOUT_SECONDS}.",
    ),
]


async def execute(
    ctx: RunContext[HarnessDeps],
    command: str,
    timeout: Timeout | None = FOREGROUND_TIMEOUT_SECONDS,
    description: TaskDescription = None,
) -> str | ToolReturn:
    """Run a non-interactive command with a bounded foreground wait.

    Args:
        command: Shell command to execute in the workspace root.
        timeout: Foreground wait before background handoff (or timeout in foreground-only modes).
            Null uses the default.
        description: Optional short description of what this command is for, shown to the user.
    """
    return await _execute(ctx, command, FOREGROUND_TIMEOUT_SECONDS if timeout is None else timeout, description)


async def execute_foreground_only(
    ctx: RunContext[HarnessDeps],
    command: str,
    timeout: ForegroundOnlyTimeout | None = FOREGROUND_ONLY_TIMEOUT_SECONDS,
    description: TaskDescription = None,
) -> str | ToolReturn:
    """Run a command with a hard timeout when background handoff is unavailable.

    Args:
        command: Shell command to execute in the workspace root.
        timeout: Hard timeout in seconds. Null uses the default.
        description: Optional short description of what this command is for, shown to the user.
    """
    return await _execute(
        ctx, command, FOREGROUND_ONLY_TIMEOUT_SECONDS if timeout is None else timeout, description
    )


async def _execute(
    ctx: RunContext[HarnessDeps], command: str, timeout: int, description: str | None = None
) -> str | ToolReturn:
    backend = ctx.deps.backend
    token = bind_exec_description(description)
    started = time.monotonic()
    try:
        run = getattr(backend, "async_execute", None)
        result = (
            await run(command, timeout)
            if run is not None
            else await asyncio.to_thread(backend.execute, command, timeout)
        )
    except RuntimeError as exc:
        return f"Error: {exc}"
    finally:
        reset_exec_description(token)
    shell_id = getattr(result, "shell_id", None)
    if shell_id is not None:
        # Handed to the background: the hand-off message is the output so far.
        return ToolReturn(return_value=result.output, metadata={"shell_id": shell_id})
    return command_result(result.exit_code, time.monotonic() - started, result.output)


def command_result(exit_code: int | None, seconds: float, output: str) -> str:
    """The command's output under a status line with its exit code and run time.

    ``Command succeeded (exit code 0, 2.3s):`` / ``Command failed (exit code 1,
    41s):``. The desktop reads this line for the command's row and leaves it
    out of the output it shows (``tool-kind.ts``).
    """
    took = format_duration(seconds)
    if exit_code is None:
        header = f"Command finished ({took}):"
    elif exit_code == 0:
        header = f"Command succeeded (exit code 0, {took}):"
    else:
        header = f"Command failed (exit code {exit_code}, {took}):"
    return f"{header}\n{output}" if output else header
