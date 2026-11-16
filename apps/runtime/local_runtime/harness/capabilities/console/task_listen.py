"""Non-blocking subscriptions to Runtime-owned tasks."""

from __future__ import annotations

from typing import TYPE_CHECKING, Annotated

from local_runtime.harness.capabilities.console.execute import TaskDescription
from local_runtime.harness.deps import HarnessDeps
from pydantic import Field
from pydantic_ai import RunContext

if TYPE_CHECKING:
    from local_runtime.harness.task_listener import BackgroundTaskListener


def _listener(ctx: RunContext[HarnessDeps]) -> tuple[BackgroundTaskListener, str]:
    """The chat's task listener and chat id, when notifications are available."""
    listener = ctx.deps.task_listener
    chat_id = ctx.deps.chat_id
    if listener is None or not listener.available or not chat_id:
        raise ValueError("Task notifications are unavailable for this agent.")
    return listener, chat_id


async def task_listen(
    ctx: RunContext[HarnessDeps],
    shell_id: Annotated[str | None, Field(min_length=1)] = None,
    task_ids: Annotated[list[str] | None, Field(min_length=1, max_length=100)] = None,
    cancel: bool = False,
    description: TaskDescription = None,
) -> dict:
    """Subscribe to shell IDs or async subagent task IDs and return immediately.

    Use IDs from list_tasks: task_ids for a batch, or shell_id for one command.
    Wake when a command exits or a subagent completes, fails, or is cancelled,
    and when a subagent asks you a question (reply with answer_subagent; the
    subscription stays). Exit code 0 means success; a non-zero code means
    failure or cancellation. Output and elapsed time never trigger a wakeup.
    A subagent handed to the background by task is already subscribed.
    Each task remains subscribed across turns until its exit is delivered or
    cancel=true removes the subscription. The Tasks panel shows a monitoring icon.
    Run a finite command that exits when the condition you need is reached.
    For readiness, use a separate finite health check: exit 0 when ready and
    non-zero on failure or a deadline. Leave any long-running service separate.
    Delegate self-contained work; ask the user for required inputs before launch.
    Prefer a short human readable description of what you are monitoring, e.g.
    "Wait for the build to finish". It is optional; when omitted, the monitor
    inherits the execute description or existing task label. For a batch, the
    supplied description applies to each task. Repeated registration keeps the
    description unless a new one is supplied.
    Runtime queues model-only XML with status and bounded output/result at the
    next model request, including during active turns. Finish your turn normally to suspend model work;
    there is no need to poll or re-subscribe. task_listeners lists active watches.
    While a subscription is active, end your final response by telling the user
    which tasks are still running, what you are watching for, and that you will
    continue automatically when notified; do not leave the user with only a tool call.
    Already finished tasks return their result immediately without another turn.
    Repeated subscriptions do not duplicate notifications. cancel=true unsubscribes; it does not stop
    a task. Cancellation reports cancelled=false if delivery already started.
    """
    listener, chat_id = _listener(ctx)
    if task_ids is None:
        if shell_id is None:
            raise ValueError("Provide either shell_id or task_ids")
        ids = [shell_id]
    elif shell_id is not None:
        raise ValueError("Provide either shell_id or task_ids")
    else:
        ids = task_ids
    results = listener.listen_many(
        chat_id,
        ctx.deps.backend,
        ids,
        task_managers=ctx.deps.task_managers,
        cancel=cancel,
        description=description,
    )
    return results[0] if shell_id is not None else {"tasks": results}


async def task_listeners(ctx: RunContext[HarnessDeps]) -> dict:
    """List this chat's active exit subscriptions and pending events."""
    listener, chat_id = _listener(ctx)
    return {"listeners": listener.list_active(chat_id)}


async def list_tasks(ctx: RunContext[HarnessDeps]) -> dict:
    """List this chat's background commands and asynchronous subagents as tasks.

    Each task has an ID, kind, human readable description, status, and whether
    the agent is monitoring it. Use the returned task IDs with task_listen when
    available to watch for changes. Listing does not consume task output.
    """
    from local_runtime.harness.task_listener import _status, subagent_task_snapshots

    snapshots = getattr(ctx.deps.backend, "background_task_snapshots", lambda: [])()
    snapshots += subagent_task_snapshots(ctx.deps.task_managers)
    listener = ctx.deps.task_listener
    monitors = {
        item["task_id"]: item
        for item in listener.monitor_snapshots(ctx.deps.chat_id)
    } if listener is not None and ctx.deps.chat_id else {}
    tasks = []
    for snapshot in snapshots:
        task_id = snapshot.get("task_id", snapshot.get("shell_id"))
        monitor = monitors.get(task_id)
        tasks.append({
            "task_id": task_id,
            "kind": snapshot.get("kind", "shell"),
            "description": snapshot.get("description") or (monitor or {}).get("label") or snapshot.get("command") or task_id,
            "status": _status(snapshot),
            "monitored": bool(monitor and (monitor.get("listening") or monitor.get("pending_event"))),
            **({"command": snapshot["command"]} if "command" in snapshot else {}),
        })
    return {"tasks": tasks}
