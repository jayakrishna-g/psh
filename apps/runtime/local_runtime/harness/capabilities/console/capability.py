"""Mode-aware console capability."""

from __future__ import annotations

import asyncio
import weakref
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from local_runtime.harness.auto_review import (
    AutoReviewer,
    wrap_with_auto_review,
    wrap_with_injection_probe,
)
from local_runtime.harness.capabilities.console.background import (
    kill_shell,
    list_shells,
    read_output,
    run_in_background,
)
from local_runtime.harness.capabilities.console.execute import execute, execute_foreground_only
from local_runtime.harness.capabilities.console.files import MUTATING_FILE_TOOLS, file_toolset
from local_runtime.harness.capabilities.console.task_listen import (
    list_tasks,
    task_listen,
    task_listeners,
)
from local_runtime.harness.capabilities.console.waiting import wakes
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.exec_call_context import (
    bind_exec_background_allowed,
    bind_exec_tool_call_id,
    reset_exec_background_allowed,
    reset_exec_tool_call_id,
)
from local_runtime.harness.modes import HarnessMode, resolve_profile
from local_runtime.harness.permissions import (
    EXECUTE_LIKE_TOOLS,
    PermissionEvaluator,
)
from local_runtime.harness.terminal_policy import (
    FOREGROUND_ONLY_TIMEOUT_SECONDS,
    FOREGROUND_TIMEOUT_SECONDS,
    INLINE_OUTPUT_BYTES,
)
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import BinaryContent
from pydantic_ai.tools import RunContext, ToolDefinition
from pydantic_ai.toolsets import (
    AbstractToolset,
    ApprovalRequiredToolset,
    FilteredToolset,
    ToolsetTool,
    WrapperToolset,
)

# One lock per (event loop, real path) for native file mutations. Weak values:
# a lock lives only while a call holds or awaits it. Keyed by loop as well
# because an ``asyncio.Lock`` binds to the loop that first waits on it, and the
# app scheduler runs its own loop.
_PATH_MUTATION_LOCKS: weakref.WeakValueDictionary[tuple[int, str], asyncio.Lock] = (
    weakref.WeakValueDictionary()
)


@dataclass
class _ReadFileMediaGuardToolset(WrapperToolset[HarnessDeps]):
    """Keep unsupported binary read results out of model request history."""

    supports_image_input: bool = False
    supports_document_input: bool = False
    include_background: bool = False

    async def call_tool(
        self,
        name: str,
        tool_args: dict[str, Any],
        ctx: RunContext[HarnessDeps],
        tool: ToolsetTool[HarnessDeps],
    ) -> Any:
        # Tag execute-like calls with their tool-call id so the backend's
        # live ``execute_output`` events can be attached to the right tool
        # card in the client transcript. The contextvar is task-local, so
        # parallel tool calls never cross-tag.
        if name in EXECUTE_LIKE_TOOLS:
            token = bind_exec_tool_call_id(ctx.tool_call_id)
            background_token = bind_exec_background_allowed(self.include_background)
            try:
                return await self._call_tool_guarded(name, tool_args, ctx, tool)
            finally:
                reset_exec_background_allowed(background_token)
                reset_exec_tool_call_id(token)
        return await self._call_tool_guarded(name, tool_args, ctx, tool)

    async def _call_tool_guarded(
        self,
        name: str,
        tool_args: dict[str, Any],
        ctx: RunContext[HarnessDeps],
        tool: ToolsetTool[HarnessDeps],
    ) -> Any:
        result = await super().call_tool(name, tool_args, ctx, tool)
        if name != "read" or not isinstance(result, BinaryContent):
            return result

        path = str(tool_args.get("path") or "the requested file")
        if result.is_image and not self.supports_image_input:
            return (
                f"Error: The selected model does not support image input, so read "
                f"did not send binary data for '{path}'."
            )

        if result.is_document and not self.supports_document_input:
            return (
                f"Error: The selected model does not support document input, so "
                f"read did not send binary data for '{path}'."
            )

        return result


@dataclass
class _PathMutationLockToolset(WrapperToolset[HarnessDeps]):
    """Serialize native file mutations per real path.

    pydantic-ai runs one model step's tool calls concurrently, and
    ``edit``/``write`` read, modify and write in a worker thread, so
    without a lock two edits to one file in the same step could both report
    "Edited" while one change was lost. The lock spans the whole call —
    staleness check, write and the fingerprint record — so the second edit
    sees the first one's result. Different files still run in parallel.
    """

    async def call_tool(
        self,
        name: str,
        tool_args: dict[str, Any],
        ctx: RunContext[HarnessDeps],
        tool: ToolsetTool[HarnessDeps],
    ) -> Any:
        target = tool_args.get("path")
        if name not in MUTATING_FILE_TOOLS or not isinstance(target, str) or not target:
            return await super().call_tool(name, tool_args, ctx, tool)
        lock_key = (id(asyncio.get_running_loop()), _mutation_lock_key(ctx, target))
        lock = _PATH_MUTATION_LOCKS.get(lock_key)
        if lock is None:
            lock = _PATH_MUTATION_LOCKS[lock_key] = asyncio.Lock()
        async with lock:
            return await super().call_tool(name, tool_args, ctx, tool)


def _mutation_lock_key(ctx: RunContext[HarnessDeps], target: str) -> str:
    """The file identity a native mutation of ``target`` serializes on."""

    return ctx.deps.backend.paths.identity(target)


def _active_scratchpad_write_target(
    ctx: RunContext[HarnessDeps],
    tool_name: str,
    args: dict[str, Any],
) -> Path | None:
    """Resolve a native mutation target inside this run's writable Scratchpad.

    Scratchpad ``work/`` is runtime-authorized agent storage, so native writes
    there should not pause for the workspace edit approval flow. The backend's
    path policy resolves the target as the tools do, symlinks followed, so a
    link out of that root never inherits the exemption.
    """

    if tool_name not in MUTATING_FILE_TOOLS:
        return None
    scope = ctx.deps.scratchpad
    target = args.get("path")
    if scope is None or not isinstance(target, str) or not target:
        return None
    return ctx.deps.backend.paths.within(target, scope.work_dir)


def _artifact_write_target(
    ctx: RunContext[HarnessDeps],
    tool_name: str,
    args: dict[str, Any],
) -> Path | None:
    """Resolve a native mutation of an existing artifact file.

    Artifact files live in the runtime data dir (the policy's
    ``artifact_root``), outside any project, and are the agent's own output
    the user asked for, so edits to them do not pause for the workspace edit
    approval. Only existing artifact files qualify (``FilePathPolicy.artifact_file``).
    """

    if tool_name not in MUTATING_FILE_TOOLS:
        return None
    target = args.get("path")
    if not isinstance(target, str) or not target:
        return None
    return ctx.deps.backend.paths.artifact_file(target)


def _execute_description(*, include_background: bool = True) -> str:
    """The ``execute`` tool description shown to the model.

    Cairnly-owned rather than the upstream default, whose "prefer absolute paths"
    line and ``cd /project && make test`` example nudge the model to prefix
    every command with ``cd <workspace-root> &&`` — noisy, and it used to trip
    the read-only safecmd profile. Kept tight: only the tool-contract facts the
    model can't infer (starts in the workspace root, fresh shell, synchronous,
    no stdin). General engineering coaching is left to the system prompt.

    It does not name the root: the Environment section does, and a path here
    would make the tool list differ per workspace, so a new chat in another
    workspace could not reuse the provider's cached prefix.
    """
    timeout = FOREGROUND_TIMEOUT_SECONDS if include_background else FOREGROUND_ONLY_TIMEOUT_SECONDS
    long_command_guidance = (
        "Anything that may take longer or must keep running belongs in `run_in_background`."
        if include_background
        else "Background execution is unavailable. Return long-running work to the parent agent "
        "when delegated; otherwise explain the foreground limit to the user."
    )
    background_guidance = (
        "Use `run_in_background` to start known long-running work directly. "
        "A foreground command that reaches its wait limit continues in background "
        "without restarting; its result includes a `shell_id` for `read_output`, "
        "`list_shells`, and `kill_shell`. Use `task_listen` when available to receive "
        "a status notification instead of repeatedly polling. The user can also "
        "send it to background early."
        if include_background
        else "Do not launch detached processes or use shell backgrounding (`&`, `nohup`, "
        "or equivalent) to bypass this foreground-only tool contract."
    )
    deadline_guidance = (
        "At the deadline a still-running command is handed to background and the "
        "turn continues. Cancellation before handoff stops its process tree."
        if include_background else
        "Only the deadline or cancellation stops foreground work; background handoff is unavailable."
    )
    return f"""\
Run a bounded, non-interactive shell command in the foreground. Use `execute`
only when the command is expected to finish within {timeout} seconds and the turn
should wait for its result. {long_command_guidance}

Use a shell only when the task truly needs one (tests, builds, git, package
managers, scripts). For file work prefer the dedicated tools: `read` over
cat/head/tail, `edit` over sed/awk, `write` over `echo >`/heredocs,
`glob` over find/ls, `grep` over shell grep/rg.

Each call starts in the workspace root in a fresh shell:
- Prefer an optional human readable `description` explaining its purpose to
  the user, e.g. "Run the regression tests". It is display-only.
- Do not `cd` into the workspace root — you are already there; use relative
  paths. Only `cd` into a subdirectory a command needs, chained in that call
  (`cd sub && <command>`). A `cd` does not carry over to the next call.
- It runs synchronously in the foreground with NO stdin: it waits for completion
  or a background handoff, then returns captured combined stdout+stderr. Foreground waiting
  defaults to {timeout} seconds and is capped at that limit,
  which cannot be increased. The stall watchdog may show an advisory after
  30 seconds of silence following prompt-like output; this heuristic never
  kills a command. {deadline_guidance}
  Use non-interactive flags (`-y`, `--no-input`, `GIT_TERMINAL_PROMPT=0`,
  `git --no-pager`) and pass answers on the command line to avoid stalls.
- Large output returns a bounded head/tail preview (up to {INLINE_OUTPUT_BYTES} bytes).
  The complete chronological
  output is saved to a temporary file, and the result includes its path so you
  can inspect only the relevant sections with `read`.

Do not use `execute` for dev servers, watchers, long builds or test suites, or
any command with an uncertain runtime. {background_guidance}

Never run destructive or history-rewriting commands (`rm -rf`, `git push
--force`, `reset --hard`, `--no-verify`) or commit unless explicitly asked;
prefer `git add <paths>` over `git add -A`, and never echo or commit secrets."""


_RUN_IN_BACKGROUND_DESCRIPTION = f"""\
Start a non-interactive shell command without blocking the turn. Use
`run_in_background` instead of `execute` for anything that may exceed {FOREGROUND_TIMEOUT_SECONDS}
seconds, has an uncertain runtime, or must remain alive — including dev servers,
watchers, long builds, and long test suites. It returns immediately with a
`shell_id`; this does not mean the command has finished or started successfully.

Same rules as `execute`: it starts in the workspace root, is non-interactive
(no stdin). Background shells have no foreground timeout and no stall watchdog,
but they are still not interactive: a command that prompts for input cannot be
answered. Follow progress with `read_output(shell_id)`, rediscover processes
with `list_shells`, and stop a still-running process with `kill_shell(shell_id)`
once it is no longer needed.
Use `task_listen(shell_id)` when available to be notified when the task finishes,
fails, or is stopped, then finish the turn or do independent work instead of polling.
Wakeups depend only on exit results. For a readiness check or another condition,
run a finite command that exits 0 when satisfied and non-zero on failure or a
requested deadline. Monitor that check separately from a persistent dev server.
After subscribing, end your final response by telling the user what is running
and that you will continue automatically when it finishes, so the wait stays visible.

stdout and stderr are captured as one chronological stream. Capture is bounded;
if a shell produces output faster than it is read, `read_output` reports how
many older bytes were dropped and preserves the newest output. The complete
stream is also retained in a temporary file for later inspection; `read_output`
reports its path after the shell exits or buffered history rotates out."""

_READ_OUTPUT_DESCRIPTION = f"""\
Read one bounded page (up to {INLINE_OUTPUT_BYTES} bytes plus status metadata) of chronological output produced since your last read
from a background shell started with `run_in_background`, identified by its
`shell_id`. Use it to confirm startup and follow progress; starting a
background shell alone is not proof of success. To learn when the shell
finishes, subscribe with `task_listen` when available and end your turn rather
than reading again. If older unread output was rotated out, the result says how many bytes
were dropped; if another page is ready, the result tells you to read again.
After a shell exits, or if old output was dropped, the result also includes the
path to its complete output log."""

_KILL_SHELL_DESCRIPTION = """\
Stop a background shell started with `run_in_background`, identified by its
`shell_id`, including its managed child process tree. Call this for a
still-running server, watcher, or other process once it is no longer needed."""

_LIST_SHELLS_DESCRIPTION = """\
List the background shells started with `run_in_background` in this session,
with each one's shell_id, command, and status (running or exited). Use this to
rediscover a shell before reading its output or stopping it."""


def _console_descriptions(*, include_background: bool = True) -> dict[str, str]:
    """Descriptions for the Cairnly-owned shell tools, keyed by tool name."""
    return {
        "execute": _execute_description(include_background=include_background),
        "run_in_background": _RUN_IN_BACKGROUND_DESCRIPTION,
        "read_output": _READ_OUTPUT_DESCRIPTION,
        "kill_shell": _KILL_SHELL_DESCRIPTION,
        "list_shells": _LIST_SHELLS_DESCRIPTION,
    }


def _console_instructions(
    *,
    hide_mutating_tools: bool,
    include_execute: bool,
    include_background: bool,
    supports_image_input: bool,
    supports_document_input: bool,
) -> str:
    """Describe the actual mode contract without duplicating tool schemas."""

    lines = [
        "## Workspace operations",
        "",
        "Prefer the dedicated file operations for reading, searching, and "
        "focused edits. Use the shell only for commands the task actually needs, "
        "such as tests, builds, version control, package managers, or scripts.",
    ]
    if supports_image_input:
        lines.append("`read` can send supported image files directly to this model.")
    else:
        lines.append(
            "This model does not accept image input. `read` will block image bytes "
            "and return a clear error."
        )
    if supports_document_input:
        lines.append("`read` can send supported PDF files directly to this model.")
    else:
        lines.append(
            "This model does not accept document input. `read` will block "
            "document bytes and return a clear error."
        )
    if not supports_image_input or not supports_document_input:
        lines.append(
            "If the task still needs unsupported image or document content, use a "
            "script or an available local utility to extract relevant text, metadata, "
            "or another representation this model can inspect."
        )
    lines.append("Never claim to have seen content you could not inspect.")
    if hide_mutating_tools:
        lines.append(
            "This mode exposes no filesystem mutation operation. Keep workspace "
            "inspection and shell use read-only."
        )
    else:
        lines.append(
            "This mode exposes filesystem mutation operations; their current "
            "approval policy is authoritative for each call."
        )
    if not include_execute:
        lines.append("No shell execution operation is available in this mode.")
    elif include_background:
        lines.append(
            f"Foreground shell execution waits up to {FOREGROUND_TIMEOUT_SECONDS} seconds. "
            "At that limit an unfinished command continues in background without restarting. "
            "Start known long-running work with the background-process operations; "
            "subscribe to task status notifications when available instead of repeatedly "
            "polling, and stop commands when they are no longer needed."
        )
    else:
        lines.append(
            f"Foreground shell execution has a hard timeout of {FOREGROUND_ONLY_TIMEOUT_SECONDS} seconds. "
            "No background-process operation is available in this mode; do not "
            "attempt to start a watcher or server."
        )
    # A blank line before the next capability's section (pydantic-ai joins
    # the instructions with a single newline).
    return "\n".join(lines) + "\n"


@dataclass
class HarnessConsoleCapability(AbstractCapability[HarnessDeps]):
    """Console capability driven by a ``ModeProfile``.

    The profile carries the console-toolset construction flags. When a
    ``PermissionEvaluator`` is present, per-call decisions override static
    approval flags.
    """

    mode: HarnessMode = "edit"
    include_execute: bool | None = None
    include_background: bool | None = None
    hide_mutating_tools: bool | None = None
    require_write_approval: bool | None = None
    require_execute_approval: bool | None = None
    permissions: PermissionEvaluator | None = None
    # Auto mode. Only ever relaxes an approval the evaluator already required,
    # so it is meaningless — and ignored — without ``permissions``.
    auto_review: AutoReviewer | None = None
    # Return recognized image files (png/jpg/jpeg/gif/webp) from read_file as
    # BinaryContent so multimodal models see the actual image instead of
    # garbled bytes-as-text. Costs vision tokens only when the model chooses
    # to read an image file.
    image_support: bool = False
    # Return recognized PDF documents from read_file as BinaryContent. Other
    # formats remain raw files; Scratchpad deliberately performs no eager
    # document conversion.
    document_support: bool = False

    _toolset: AbstractToolset[Any] | None = field(default=None, init=False, repr=False)

    def __post_init__(self) -> None:
        profile = resolve_profile(self.mode)
        if self.include_execute is None:
            self.include_execute = profile.include_execute
        if self.include_background is None:
            self.include_background = profile.include_background
        if self.hide_mutating_tools is None:
            self.hide_mutating_tools = profile.hide_mutating_tools
        if self.require_write_approval is None:
            self.require_write_approval = profile.require_write_approval
        if self.require_execute_approval is None:
            self.require_execute_approval = profile.require_execute_approval

        write_flag = self.require_write_approval if self.permissions is None else False
        exec_flag = self.require_execute_approval if self.permissions is None else False
        # Every console tool is Cairnly-owned and talks to the Runtime backend
        # directly. read_file always returns supported images and PDFs as
        # binary content; the media guard below passes it through for capable
        # models or blocks it before it can enter model request history.
        raw = file_toolset(require_write_approval=write_flag)
        descriptions = _console_descriptions(include_background=bool(self.include_background))
        if self.include_execute:
            raw.add_function(
                execute if self.include_background else execute_foreground_only,
                name="execute",
                description=descriptions["execute"],
                requires_approval=exec_flag,
            )
        if self.include_execute and self.include_background:
            for function, needs_approval in (
                (run_in_background, exec_flag),
                (read_output, False),
                (kill_shell, exec_flag),
                (list_shells, False),
            ):
                raw.add_function(
                    function,
                    name=function.__name__,
                    description=descriptions[function.__name__],
                    requires_approval=needs_approval,
                )
            raw.add_function(list_tasks)
            raw.add_function(task_listen)
            raw.add_function(task_listeners)
        # Innermost, so a lock is held only while the mutation runs, never
        # across an approval or an auto review.
        raw = _PathMutationLockToolset(raw)
        raw = _ReadFileMediaGuardToolset(
            raw,
            include_background=bool(self.include_background),
            supports_image_input=self.image_support,
            supports_document_input=self.document_support,
        )
        # Wakeups need a chat and a listener that can deliver (``waiting.wakes``).
        raw = FilteredToolset(
            raw,
            filter_func=lambda ctx, td: td.name not in {"task_listen", "task_listeners"} or wakes(ctx),
        )

        if self.hide_mutating_tools:
            raw = FilteredToolset(
                raw,
                filter_func=lambda _ctx, td: td.name not in MUTATING_FILE_TOOLS,
            )

        if self.permissions is None:
            # No evaluator (dangerous-edit): everything runs unprompted.
            self._toolset = raw
            return

        evaluator = self.permissions

        def _not_denied(_ctx: RunContext[HarnessDeps], td: ToolDefinition) -> bool:
            # execute-like tools carry a command whose deny is only knowable at
            # call time (with args) — always advertise; the per-call check in
            # ``_needs_approval`` enforces the real decision.
            if td.name in EXECUTE_LIKE_TOOLS:
                return True
            return evaluator.evaluate(td.name, {}) != "deny"

        def _needs_approval(
            ctx: RunContext[HarnessDeps],
            td: ToolDefinition,
            args: dict[str, Any],
        ) -> bool:
            action = evaluator.evaluate(td.name, args)
            if action == "deny":
                raise PermissionError(
                    evaluator.denial_reason(td.name, args)
                    or f"Tool `{td.name}` is denied by a permission rule."
                )
            exempt_target = _active_scratchpad_write_target(
                ctx, td.name, args
            ) or _artifact_write_target(ctx, td.name, args)
            if action == "ask" and exempt_target is not None:
                # Rules are evaluated against the model-supplied target for
                # compatibility, but the Scratchpad and artifact exemptions
                # resolve relative paths. Recheck that canonical path so an
                # absolute deny cannot be bypassed by spelling the same target
                # relative to the workspace root.
                resolved_args = {**args, "path": str(exempt_target)}
                if evaluator.evaluate(td.name, resolved_args) == "deny":
                    raise PermissionError(
                        evaluator.denial_reason(td.name, resolved_args)
                        or f"Tool `{td.name}` is denied by a permission rule."
                    )
                return False
            return action == "ask"

        filtered = FilteredToolset(raw, filter_func=_not_denied)
        approving = ApprovalRequiredToolset(filtered, approval_required_func=_needs_approval)
        if self.auto_review is None:
            self._toolset = approving
            return

        # Two layers, and the order is the design. The injection probe is
        # innermost so it sees each tool's own result and can warn about
        # hostile content on the way *in*; auto review is outermost so it
        # grades the call on the way *out*. An injection has to survive both:
        # go unflagged here, then steer the agent into a call the reviewer
        # independently judges consistent with what the user asked for.
        #
        # Auto review sits outside the approval toolset because its decision is
        # a model call and ``approval_required_func`` is synchronous. It can
        # only pre-approve; ``_needs_approval`` still raises on deny.
        self._toolset = wrap_with_auto_review(
            wrap_with_injection_probe(approving),
            self.auto_review,
        )

    def get_toolset(self) -> AbstractToolset[Any] | None:
        return self._toolset

    def get_instructions(self) -> str:
        return _console_instructions(
            hide_mutating_tools=bool(self.hide_mutating_tools),
            include_execute=bool(self.include_execute),
            include_background=bool(self.include_background),
            supports_image_input=self.image_support,
            supports_document_input=self.document_support,
        )
