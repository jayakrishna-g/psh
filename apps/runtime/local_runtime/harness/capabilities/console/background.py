"""Cairnly-owned background shell tools.

``run_in_background``, ``read_output``, ``kill_shell`` and ``list_shells`` call
the Runtime backend's own shell methods directly; no upstream adapter or
worker thread sits in between. Their result text matches the upstream tools
they replace, so the model sees the same contract.
"""

from __future__ import annotations

from typing import Any

from local_runtime.harness.capabilities.console.execute import TaskDescription
from local_runtime.harness.capabilities.console.waiting import listen_hint, read_reminder
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.exec_call_context import bind_exec_description, reset_exec_description
from pydantic_ai.tools import RunContext

UNSUPPORTED = "Error: Backend does not support background processes"


def _shells(ctx: RunContext[HarnessDeps]) -> Any | None:
    """The backend if it owns background shells, else ``None``."""
    backend = ctx.deps.backend
    return backend if hasattr(backend, "async_execute_background") else None


async def run_in_background(
    ctx: RunContext[HarnessDeps], command: str, description: TaskDescription = None
) -> str:
    """Start a background task and return its ID immediately.

    Args:
        command: Shell command to run in the workspace.
        description: Optional human readable description of the task's purpose.
    """
    shells = _shells(ctx)
    if shells is None:
        return UNSUPPORTED
    token = bind_exec_description(description)
    try:
        handle = await shells.async_execute_background(command)
    except (RuntimeError, OSError, ValueError) as exc:
        # PermissionError is an OSError. A spawn failure (missing workspace,
        # exhausted process table, an embedded NUL in the command) is a result
        # for the model, not a crashed turn.
        return f"Error: {exc}"
    finally:
        reset_exec_description(token)
    lines = [
        f"Started background shell {handle.shell_id} (pid {handle.pid}).",
        f"Use read_output('{handle.shell_id}') to see its output so far and "
        f"kill_shell('{handle.shell_id}') to stop it.",
    ]
    if (hint := listen_hint(ctx, handle.shell_id)) is not None:
        lines.append(hint)
    return "\n".join(lines)


async def read_output(ctx: RunContext[HarnessDeps], shell_id: str) -> str:
    """Read new output from a background shell.

    Args:
        shell_id: The id returned by run_in_background.
    """
    shells = _shells(ctx)
    if shells is None:
        return UNSUPPORTED
    result = shells.read_background(shell_id)
    status = "running" if result.running else f"exited (code {result.exit_code})"
    body = (result.stdout + result.stderr).strip() or "(no new output)"
    text = f"[{result.shell_id}] {status}\n{body}"
    if (reminder := read_reminder(ctx, result.shell_id, result.running)) is not None:
        text += f"\n\n{reminder}"
    return text


async def kill_shell(ctx: RunContext[HarnessDeps], shell_id: str) -> str:
    """Stop a background shell.

    Args:
        shell_id: The id returned by run_in_background.
    """
    shells = _shells(ctx)
    if shells is None:
        return UNSUPPORTED
    # Returns once the process tree is gone, so a following list is accurate.
    if await shells.async_kill_background(shell_id):
        return f"Killed background shell {shell_id}."
    return f"Background shell {shell_id} was already finished or unknown."


async def list_shells(ctx: RunContext[HarnessDeps]) -> str:
    """List the background shells started this session."""
    shells = _shells(ctx)
    if shells is None:
        return UNSUPPORTED
    infos = shells.list_background()
    if not infos:
        return "No background shells."
    return "\n".join(
        f"{info.shell_id}  {'running' if info.running else f'exited({info.exit_code})'}  {info.command}"
        for info in infos
    )
