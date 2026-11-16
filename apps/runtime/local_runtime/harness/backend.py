"""The Runtime's workspace backend: file access and shell lifecycle for one Chat.

File tools go through ``paths`` (the ``FilePathPolicy`` deciding what each
tool may read and write) and ``files`` (the ``LocalFiles`` operations on top of
it). Shell tools run managed shells in the workspace root: a foreground
``execute`` can hand its process to the background, and background shells are
tracked here until the Chat closes.
"""

from __future__ import annotations

import asyncio
import contextlib
import re
import sys
import threading
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import structlog
from local_runtime.chat.stream.turn_context import (
    bind_turn_stream,
    publish_turn_event,
    reset_turn_stream,
)
from local_runtime.harness.captured_output import (
    BackgroundCapturedOutput,
    ForegroundCapturedOutput,
    decode_terminal_text,
    spill_reference,
)
from local_runtime.harness.child_env import child_shell_env
from local_runtime.harness.exec_call_context import (
    bind_exec_background_allowed,
    current_exec_description,
    current_exec_tool_call_id,
    exec_background_allowed,
    reset_exec_background_allowed,
)
from local_runtime.harness.file_paths import FilePathPolicy
from local_runtime.harness.live_output import LatestSnapshotPublisher
from local_runtime.harness.local_files import LocalFiles
from local_runtime.harness.managed_shell import (
    SYNC_SHELL_LOOP,
    ManagedShell,
    spawn_shell,
    wait_for_stop,
)
from local_runtime.harness.process_lifecycle import PROCESS_TREE
from local_runtime.harness.shell_results import (
    BackgroundHandle,
    BackgroundOutput,
    BackgroundProcessInfo,
    ExecuteResponse,
)
from local_runtime.harness.terminal_policy import (
    FOREGROUND_ONLY_TIMEOUT_SECONDS,
    FOREGROUND_TIMEOUT_SECONDS,
    INLINE_OUTPUT_BYTES,
)

logger = structlog.get_logger(__name__)

# ── Stall watchdog ──────────────────────────────────────────────────────
# Prompt-shaped output is only a heuristic: ordinary logs can contain the
# exact same text. Use it for an advisory, never as a reason to kill a process.
_STALL_PROMPT_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"(?:.+\?\s*)?(?:\(\s*y(?:es)?\s*/\s*n(?:o)?\s*\)|"
        r"\[\s*y(?:es)?\s*/\s*n(?:o)?\s*\])",
        re.IGNORECASE,
    ),
    re.compile(r"(?:.+\?\s*)?yes\s*/\s*no\s*:?\s*", re.IGNORECASE),
    re.compile(
        r"(?:enter\s+)?(?:sudo\s+)?(?:password|passphrase)"
        r"(?:\s+for\s+[^\n]{1,160})?\s*:\s*",
        re.IGNORECASE,
    ),
    re.compile(r"Press (?:any key|Enter)(?:\s+to\s+[^\n]{1,80})?", re.IGNORECASE),
    re.compile(r"(?:Continue|Proceed|Overwrite|Replace)\?", re.IGNORECASE),
    re.compile(r">{1,3}"),  # Node/Python REPL prompt.
    # Named REPL/CLI prompts such as ``sqlite>`` or ``CUSTOM>``. Keep this to
    # one compact token so npm banners (``> package build``) and prose ending
    # in a separated angle bracket (``progress >``) cannot match.
    re.compile(r"[A-Za-z][A-Za-z0-9_.:@/+~-]{0,80}>{1,3}"),
)

# Common terminal styling sequences. Prompt matching runs on display text,
# not raw escape bytes, so color/bold output cannot hide a prompt.
_ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])")

#: How many bytes of the output tail to pattern-match when a stall is
#: suspected. 1024 is enough to catch any interactive prompt without
#: matching against stale output from much earlier in the run.
_STALL_TAIL_BYTES = 1024

#: How long (seconds) with no new output before the watchdog checks for
#: interactive prompt patterns in the output tail.
_STALL_THRESHOLD_S = 30.0

#: How often (seconds) the watchdog loop polls for new output / checks
#: stall conditions.
_STALL_POLL_INTERVAL_S = 2.0

# ``execute`` is for bounded foreground work. Commands that need longer use
# ``run_in_background``, whose lifecycle is explicit and has no stall detector.
_MAX_FOREGROUND_EXECUTE_SECONDS = FOREGROUND_TIMEOUT_SECONDS

# ── Live execute-output streaming ───────────────────────────────────────
#: Minimum interval (seconds) between ``execute_output`` stream events for
#: one foreground command. The drain loop checks on every chunk; this caps
#: socket chatter for chatty commands while staying sub-second for humans.
_EXEC_OUTPUT_EMIT_INTERVAL_S = 0.4

#: Byte cap for the chronological output tail carried by each ``execute_output``
#: event. The final tool result returns a bounded preview and, when needed, a
#: path to the complete output; stream events only power the live panel.
_EXEC_OUTPUT_TAIL_BYTES = 16_000

# Live publication is UI-only. A blocked subscriber gets this long to accept a
# terminal snapshot before command completion proceeds without it.
_EXEC_OUTPUT_FINISH_TIMEOUT_S = 0.2

# Background output is continuously drained into a bounded in-memory ring for
# polling and a complete Scratchpad log for later inspection. ``read_output``
# pages the ring so neither one tool response nor process I/O grows in memory.
_BACKGROUND_OUTPUT_BUFFER_BYTES = 1_000_000
_BACKGROUND_READ_MAX_BYTES = INLINE_OUTPUT_BYTES
_BACKGROUND_FINISHED_RETENTION = 50
# Older finished shells keep only a summary (command, exit code, log path).
# Bound those too: every one is part of each task broadcast and list_shells.
_BACKGROUND_HISTORY_RETENTION = 100


@dataclass
class _ForegroundExecution:
    loop: asyncio.AbstractEventLoop
    background_requested: asyncio.Event = field(default_factory=asyncio.Event)
    finished: asyncio.Event = field(default_factory=asyncio.Event)
    shell_id: str | None = None
    snapshot: Callable[[], dict[str, Any]] | None = None


@dataclass(frozen=True)
class _FinishedShell:
    """Session history after a finished shell's buffer/process are released."""

    shell_id: str
    command: str
    pid: int
    exit_code: int
    log_path: Path | None
    log_truncated: bool = False
    stopped: bool = False
    description: str | None = None
    tool_call_id: str | None = None
    started_at: float | None = None
    ended_at: float | None = None

    def output_reference(self) -> str:
        if self.log_path is not None:
            return spill_reference(self.log_path, truncated=self.log_truncated)
        return "Buffered output released; no complete output log is available."


def _current_terminal_line(output_tail: bytes) -> str:
    """Return normalized display text for the most recent logical line."""
    text = _ANSI_ESCAPE_RE.sub("", decode_terminal_text(output_tail))
    lines = text.replace("\r\n", "\n").split("\n")
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines:
        return ""
    # A bare carriage return moves the cursor back to the start of the active
    # line. For classification, only the replacement text remains current.
    return lines[-1].rsplit("\r", 1)[-1].strip()


def _matches_stall_prompt(output_tail: bytes) -> bool:
    """Whether the current terminal line is an exact known prompt."""
    current_line = _current_terminal_line(output_tail)
    return any(pattern.fullmatch(current_line) for pattern in _STALL_PROMPT_PATTERNS)


async def _emit_execute_output(payload: dict[str, Any]) -> None:
    """Best-effort publish of an ``execute_output`` event into the active
    turn stream.

    No-op outside a turn (e.g. direct backend use in tests) because
    ``publish_turn_event`` checks the contextvar binding. Never raises into
    the caller — UI streaming is a nicety and must not break command
    execution.
    """
    try:
        await publish_turn_event("execute_output", payload)
    except Exception:  # pragma: no cover - defensive
        logger.debug("execute_output emit failed", exec_id=payload.get("exec_id"))


class SandboxedLocalBackend:
    """Workspace-rooted file access plus managed shells for one Chat.

    The path arguments build the ``FilePathPolicy`` (see ``file_paths``):
    ``allowed_directories`` (default: the root) are readable;
    ``read_only_roots`` are readable but never writable through the file
    tools — the global skills directories (``~/.agents/skills``,
    ``<data-dir>/skills``) and Scratchpad inputs, which callers must also list
    as allowed; ``read_only_files`` and ``scratchpad_read_only_roots`` are the
    run's projected Scratchpad inputs and attached folders; the
    ``protected_*`` roots close the runtime data dir except for its projected
    subtrees; ``artifact_root`` holds the user's artifact files.
    """

    def __init__(
        self,
        root_dir: str | Path | None = None,
        allowed_directories: Sequence[str | Path] | None = None,
        enable_execute: bool = True,
        *,
        read_only_roots: Sequence[str | Path] = (),
        read_only_files: Sequence[str | Path] = (),
        scratchpad_read_only_roots: Sequence[str | Path] = (),
        protected_roots: Sequence[str | Path] = (),
        protected_read_only_roots: Sequence[str | Path] = (),
        protected_writable_roots: Sequence[str | Path] = (),
        execute_output_dir: str | Path | None = None,
        artifact_root: str | Path | None = None,
    ) -> None:
        if root_dir is None:
            root_dir = allowed_directories[0] if allowed_directories else Path.cwd()
        self.paths = FilePathPolicy(
            root_dir,
            allowed_directories=allowed_directories,
            read_only_roots=read_only_roots,
            read_only_files=read_only_files,
            scratchpad_read_only_roots=scratchpad_read_only_roots,
            protected_roots=protected_roots,
            protected_read_only_roots=protected_read_only_roots,
            protected_writable_roots=protected_writable_roots,
            artifact_root=artifact_root,
        )
        self.files = LocalFiles(self.paths)
        self._enable_execute = enable_execute
        self._execute_output_dir = (
            Path(execute_output_dir).resolve() if execute_output_dir is not None else None
        )
        self._process_tree = PROCESS_TREE
        self._bg: dict[str, ManagedShell] = {}
        self._bg_counter = 0
        self._bg_lock = threading.Lock()
        self._bg_generation = 0
        self._bg_history: dict[str, _FinishedShell] = {}
        self._fg: dict[str, _ForegroundExecution] = {}
        self._background_cleanup_tasks: set[asyncio.Task[None]] = set()
        # Called (from any thread) when a background shell appears or
        # settles, so task state is pushed instead of waiting for a poll.
        self.on_task_change: Callable[[], None] | None = None
        self._shell_instance = uuid.uuid4().hex[:12]

    @property
    def root_dir(self) -> Path:
        """The workspace root: where relative paths and every shell start."""
        return self.paths.root

    @property
    def artifact_root(self) -> Path | None:
        return self.paths.artifact_root

    @property
    def execute_enabled(self) -> bool:
        return self._enable_execute

    @staticmethod
    def _shell_cmd(command: str) -> list[str]:
        return ["cmd", "/c", command] if sys.platform == "win32" else ["sh", "-c", command]

    def _notify_task_change(self) -> None:
        callback = self.on_task_change
        if callback is None:
            return
        try:
            callback()
        except Exception:  # pragma: no cover - observers never break a command
            logger.warning("Task change observer failed", exc_info=True)

    def _on_shell_settled(self, shell: ManagedShell) -> None:
        # A foreground command's result is its tool return; only background
        # shells are task state.
        if shell.shell_id is not None:
            self._notify_task_change()

    def set_scratchpad_input_files(self, paths: Sequence[str | Path]) -> None:
        """Replace the exact-file projection visible to the current run.

        Scratchpad keeps all claimed inputs on disk, but branch reachability
        must not make their common parent directory readable. Exact paths let
        native Console reads reach only the manifest-selected files while the
        backend instance survives turns.

        A background child is an opaque same-user process and cannot have its
        filesystem view narrowed in-place. Revoke all such children before a
        projection transition withdraws an input, so a job started on an older
        branch cannot keep running after that branch's input files are gone.
        """

        self.set_scratchpad_input_projection(
            files=paths,
            directories=self.paths.scratchpad_read_only_roots,
        )

    def set_scratchpad_input_projection(
        self,
        *,
        files: Sequence[str | Path],
        directories: Sequence[str | Path],
    ) -> None:
        """Replace the active exact-file and read-only-directory projection.

        Only a withdrawal revokes background children. An additive grant (a
        new attachment, or a steered message's folder) leaves running jobs
        alone: everything they could read remains readable.
        """

        if self._bg and self.paths.projection_withdraws(files=files, directories=directories):
            self.kill_all_background(
                reason="Scratchpad inputs available when it started were withdrawn from this Chat."
            )
        self.paths.project_scratchpad_inputs(files=files, directories=directories)

    def execute(self, command: str, timeout: int | None = None) -> ExecuteResponse:
        """Run synchronous callers through the same owned foreground lifecycle.

        Sync callers get the same managed shell and scrubbed child environment
        as async ones. Async callers must await ``async_execute``; starting a
        nested loop would block the Runtime loop.
        """
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            # to_thread copies the caller's turn binding, but its subscribers
            # belong to the caller's loop. Sync callers receive only the final
            # result; leave other context (including permissions) intact.
            token = bind_turn_stream(None)
            background_token = bind_exec_background_allowed(False)
            try:
                return asyncio.run(self.async_execute(command, timeout))
            finally:
                reset_exec_background_allowed(background_token)
                reset_turn_stream(token)
        raise RuntimeError(
            "Cannot call sync execute() from an active event loop. "
            "Await async_execute() instead."
        )

    def background_foreground(self, exec_id: str) -> bool:
        """Request handoff of an eligible live execution without restarting it."""
        with self._bg_lock:
            execution = self._fg.pop(exec_id, None)
        if execution is None:
            return False
        execution.loop.call_soon_threadsafe(execution.background_requested.set)
        return True

    def foreground_snapshots(self) -> list[dict[str, Any]]:
        """Return bounded live terminal state for a reconnecting client."""
        with self._bg_lock:
            executions = list(self._fg.values())
        return [execution.snapshot() for execution in executions if execution.snapshot is not None]

    async def async_background_foreground(self, exec_id: str) -> bool:
        """Acknowledge only after a requested handoff has actually completed."""
        with self._bg_lock:
            execution = self._fg.get(exec_id)
        if execution is None or not self.background_foreground(exec_id):
            return False
        await execution.finished.wait()
        return execution.shell_id is not None

    async def async_execute(
        self, command: str, timeout: int | None = None, *, allow_background: bool | None = None
    ) -> ExecuteResponse:
        """Start a managed shell and wait for it in the foreground.

        Every command starts the same way a background shell does; ``execute``
        only bounds how long the turn waits. Eligible Console calls stop
        waiting at their deadline or on user request, and the same process
        continues as a background shell. Foreground-only callers keep a hard
        timeout. Silence plus prompt-shaped text cannot prove a process needs
        input, so that heuristic only annotates the live preview and a timeout
        result. Stdin is DEVNULL.

        The backend runs what it is given. Permission denies and the
        read-only shell profile are enforced by the console capability's
        approval predicate before the call gets here
        (``tests/harness/capabilities/test_console_execute_denies.py``).
        """
        if not self._enable_execute:
            raise RuntimeError(
                "Shell execution is disabled for this backend. "
                "Initialize with enable_execute=True to enable."
            )

        can_background = exec_background_allowed() if allow_background is None else allow_background
        max_timeout = (
            _MAX_FOREGROUND_EXECUTE_SECONDS if can_background else FOREGROUND_ONLY_TIMEOUT_SECONDS
        )
        effective_timeout = timeout if timeout is not None else max_timeout
        if effective_timeout > max_timeout:
            return ExecuteResponse(
                output=(
                    f"Error: execute is limited to {max_timeout} seconds. "
                    + (
                        "Use run_in_background for commands that need longer."
                        if can_background
                        else "Background handoff is unavailable in this context."
                    )
                ),
                exit_code=2,
                truncated=False,
            )
        if effective_timeout <= 0:
            return ExecuteResponse(
                output="Error: execute timeout must be greater than zero.",
                exit_code=2,
                truncated=False,
            )

        with self._bg_lock:
            generation = self._bg_generation

        exec_id = f"exec_{uuid.uuid4().hex}"
        output = ForegroundCapturedOutput(
            max_bytes=INLINE_OUTPUT_BYTES,
            live_tail_bytes=_EXEC_OUTPUT_TAIL_BYTES,
            spill_path=self._output_log_path(exec_id),
        )
        description = current_exec_description()
        tool_call_id = current_exec_tool_call_id()
        try:
            shell = await self._spawn(command, output, description=description)
        except Exception as e:  # pragma: no cover - spawn failure
            return ExecuteResponse(output=f"Error: {e}", exit_code=1, truncated=False)
        shell.tool_call_id = tool_call_id

        handed_off = False
        execution = _ForegroundExecution(shell.loop)
        if can_background:
            with self._bg_lock:
                self._fg[exec_id] = execution
        background_wait = (
            asyncio.create_task(execution.background_requested.wait()) if can_background else None
        )
        settled_wait = asyncio.create_task(shell.settled.wait())
        clock: dict[str, float] = {"last": time.monotonic()}
        deadline = time.monotonic() + effective_timeout
        # Wall-clock time of the automatic handoff, so a client can count down
        # locally instead of needing a fresh snapshot every second.
        background_at = time.time() + effective_timeout if can_background else None
        stall_warning: str | None = None

        def _render_result() -> tuple[str, bool]:
            full_output_path = shell.full_output_path()
            suffix = (
                "\n\n" + spill_reference(full_output_path, truncated=output.spill_truncated)
                if full_output_path is not None
                else ""
            )
            return output.render(suffix=suffix)

        def _build_payload(running: bool, exit_code: int | None) -> dict[str, Any]:
            text = output.tail_text()
            if output.total_bytes > len(output.tail_bytes()):
                text = "…\n" + text
            if stall_warning:
                text += f"\n\n{stall_warning}"
            return {
                "exec_id": exec_id,
                "tool_call_id": tool_call_id,
                "command": command,
                "description": description,
                "running": running,
                "exit_code": exit_code,
                "output": text,
                "can_background": can_background and running,
                "background_at": background_at if running and shell.shell_id is None else None,
                # Relative, so a client is immune to clock skew with this host
                # (remote Runtimes); it anchors this to its own clock.
                "background_in": (
                    max(0.0, deadline - time.monotonic())
                    if can_background and running and shell.shell_id is None
                    else None
                ),
                "shell_id": shell.shell_id,
            }

        publisher = LatestSnapshotPublisher(
            build_payload=_build_payload,
            emit=_emit_execute_output,
            interval_seconds=_EXEC_OUTPUT_EMIT_INTERVAL_S,
            finish_timeout_seconds=_EXEC_OUTPUT_FINISH_TIMEOUT_S,
        )
        execution.snapshot = lambda: _build_payload(True, None)

        def _on_output() -> None:
            nonlocal stall_warning
            clock["last"] = time.monotonic()
            stall_warning = None
            publisher.request_update()

        shell.on_output = _on_output
        publisher.start()

        async def _stopped_response(message: str) -> ExecuteResponse:
            await shell.stop()
            await publisher.finish(124)
            captured, truncated = _render_result()
            return ExecuteResponse(
                output=f"{captured}\n\n{message}" if captured else message,
                exit_code=124,
                truncated=truncated,
            )

        async def _timeout_response() -> ExecuteResponse:
            if can_background:
                return await _handoff_response()
            message = (
                f"Error: Command timed out after {effective_timeout:g} seconds. "
                "Use run_in_background for commands that need longer."
            )
            if stall_warning:
                message += f"\n{stall_warning}"
            return await _stopped_response(message)

        async def _handoff_response() -> ExecuteResponse:
            nonlocal handed_off
            with self._bg_lock:
                # Background shells were revoked while this command ran (an
                # input it could read was withdrawn, or the chat closed). It
                # must not continue in the background, but what it printed is
                # kept.
                refused = generation != self._bg_generation
                if not refused:
                    self._bg_counter += 1
                    shell_id = f"bg_{self._bg_counter}"
                    shell.to_background(shell_id, capacity_bytes=_BACKGROUND_OUTPUT_BUFFER_BYTES)
                    self._bg[shell_id] = shell
                    handed_off = True
                    execution.shell_id = shell_id
            if refused:
                return await _stopped_response(
                    "Error: The command was stopped instead of continuing in the background: "
                    "background commands were stopped while it ran, because Scratchpad "
                    "inputs were withdrawn or the chat closed."
                )
            # One report covers a command that also finished during the
            # handoff: the observer reads the shell's current state.
            self._notify_task_change()
            captured, truncated = _render_result()
            message = (
                f"Command continues in background (shell_id={shell.shell_id}, pid={shell.pid}). "
                "Use read_output to follow progress and kill_shell to stop it."
            )
            await publisher.finish(None)
            return ExecuteResponse(
                output=f"{captured}\n\n{message}" if captured else message,
                exit_code=None,
                truncated=truncated,
                shell_id=shell.shell_id,
            )

        try:
            while not shell.settled.is_set():
                if background_wait is not None and background_wait.done():
                    return await _handoff_response()
                # The one deadline covers process exit *and* pipe drain. A
                # detached descendant can inherit stdout/stderr after the
                # shell exits, so process completion alone is not completion.
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return await _timeout_response()

                waiters: set[asyncio.Task[Any]] = {settled_wait}
                if background_wait is not None:
                    waiters.add(background_wait)
                # FIRST_COMPLETED: the hand-off waiter rarely fires, and the
                # default (ALL_COMPLETED) held every finished command until
                # the poll timeout, so each one took at least 2 s.
                done, _pending = await asyncio.wait(
                    waiters,
                    timeout=min(_STALL_POLL_INTERVAL_S, remaining),
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if done:
                    continue

                stagnant = time.monotonic() - clock["last"]
                if stagnant < _STALL_THRESHOLD_S:
                    continue

                # Output has been stagnant past the threshold. Check only the
                # normalized current line from the chronological output tail.
                if not _matches_stall_prompt(output.tail_bytes(_STALL_TAIL_BYTES)):
                    continue

                if stall_warning is None:
                    stall_warning = (
                        "Warning: Possible interactive input prompt after "
                        f"{stagnant:.0f}s without output. This is a heuristic; "
                        "the command continues until its deadline. Stdin is closed. "
                        "If input is required, use non-interactive flags "
                        "(-y, --no-input, GIT_TERMINAL_PROMPT=0)."
                    )
                    publisher.request_update()
        except asyncio.CancelledError:
            if handed_off:
                raise

            async def _cancel_cleanup() -> None:
                await shell.stop()
                await publisher.finish(None)
                output.discard()

            with contextlib.suppress(BaseException):
                await asyncio.shield(asyncio.create_task(_cancel_cleanup()))
            raise
        except Exception as e:  # pragma: no cover
            await shell.stop()
            await publisher.finish(1)
            output.discard()
            return ExecuteResponse(output=f"Error: {e}", exit_code=1, truncated=False)
        finally:
            execution.finished.set()
            with self._bg_lock:
                self._fg.pop(exec_id, None)
            for waiter in (background_wait, settled_wait):
                if waiter is not None:
                    waiter.cancel()
            await asyncio.gather(
                *(waiter for waiter in (background_wait, settled_wait) if waiter is not None),
                return_exceptions=True,
            )

        captured, truncated = _render_result()
        exit_code = shell.exit_code
        if exit_code is None:  # pragma: no cover - settled implies an exit status
            exit_code = 1
        await publisher.finish(exit_code)

        return ExecuteResponse(
            output=captured,
            exit_code=exit_code,
            truncated=truncated,
        )

    def _output_log_path(self, name: str) -> Path | None:
        if self._execute_output_dir is None:
            return None
        return self._execute_output_dir / f"terminal-output-{name}.log"

    async def _spawn(
        self, command: str, output: Any, *, description: str | None
    ) -> ManagedShell:
        # cmd.exe parses shell text, not the CRT argv quoting produced by
        # list2cmdline. The shell API preserves embedded command quotes.
        windows = sys.platform == "win32"
        return await spawn_shell(
            (command,) if windows else self._shell_cmd(command),
            shell_text=windows,
            command=command,
            description=description,
            output=output,
            cwd=self.paths.root,
            # Isolate the child without changing the parent environment.
            env=child_shell_env(),
            process_tree=self._process_tree,
            on_settled=self._on_shell_settled,
        )

    # ── Background (long-lived) processes ──────────────────────────────

    def _prune_background(self) -> None:
        # Tool calls run in worker threads; status polling runs on the runtime
        # loop. Never iterate a mutable registry or hold its lock over I/O.
        with self._bg_lock:
            snapshot = list(self._bg.items())
        finished = [
            (shell_id, shell, exit_code)
            for shell_id, shell in snapshot
            if (exit_code := shell.exit_code) is not None
        ]
        excess = len(finished) - max(0, _BACKGROUND_FINISHED_RETENTION)
        for shell_id, shell, exit_code in finished[: max(0, excess)]:
            history = _FinishedShell(
                shell_id,
                shell.command,
                shell.pid,
                exit_code,
                shell.full_output_path(),
                log_truncated=shell.output_truncated(),
                stopped=shell.stopped,
                description=shell.description,
                tool_call_id=shell.tool_call_id,
                started_at=shell.started_at,
                ended_at=shell.ended_at,
            )
            with self._bg_lock:
                if self._bg.get(shell_id) is shell:
                    self._bg.pop(shell_id)
                    self._bg_history[shell_id] = history
                    # Oldest first: dicts keep insertion order.
                    while len(self._bg_history) > max(0, _BACKGROUND_HISTORY_RETENTION):
                        del self._bg_history[next(iter(self._bg_history))]

    async def async_execute_background(
        self, command: str, *, description: str | None = None, tool_call_id: str | None = None
    ) -> BackgroundHandle:
        """Start a non-interactive long-lived shell with bounded output."""
        if not self._enable_execute:
            raise RuntimeError(
                "Shell execution is disabled for this backend. "
                "Initialize with enable_execute=True to enable."
            )
        if description is None:
            description = current_exec_description()
        if tool_call_id is None:
            tool_call_id = current_exec_tool_call_id()

        self._prune_background()
        with self._bg_lock:
            self._bg_counter += 1
            shell_id = f"bg_{self._bg_counter}"
            generation = self._bg_generation
        output = BackgroundCapturedOutput(
            capacity_bytes=_BACKGROUND_OUTPUT_BUFFER_BYTES,
            log_path=self._output_log_path(f"{shell_id}-{uuid.uuid4().hex}"),
        )
        try:
            shell = await self._spawn(command, output, description=description)
        except BaseException:
            output.discard()
            raise
        with self._bg_lock:
            # Publish only if no revocation started while the process spawned;
            # otherwise it would outlive the inputs it was started against.
            accepted = generation == self._bg_generation
            if accepted:
                shell.shell_id = shell_id
                shell.tool_call_id = tool_call_id
                self._bg[shell_id] = shell
        if not accepted:
            await shell.stop()
            raise RuntimeError("Background execution was cancelled during startup.")
        self._notify_task_change()
        return BackgroundHandle(shell_id=shell_id, pid=shell.pid, command=command)

    def execute_background(self, command: str) -> BackgroundHandle:
        """Synchronous start for callers that cannot await.

        The shell runs on the shared shell loop, since a plain thread has no
        loop to own it and a loop thread cannot block on its own subprocess.
        """
        # Context variables do not cross to the shell loop; pass them along.
        return SYNC_SHELL_LOOP.run(
            self.async_execute_background(
                command,
                description=current_exec_description(),
                tool_call_id=current_exec_tool_call_id(),
            )
        )

    def read_background(self, shell_id: str) -> BackgroundOutput:
        """Return one bounded page of chronological output since the last read."""
        with self._bg_lock:
            shell = self._bg.get(shell_id)
            history = self._bg_history.get(shell_id)
        if shell is None:
            if history is not None:
                return BackgroundOutput(
                    shell_id=shell_id,
                    stdout=history.output_reference(),
                    stderr="",
                    running=False,
                    exit_code=history.exit_code,
                )
            return BackgroundOutput(
                shell_id=shell_id,
                stdout="",
                stderr=f"No such background shell: {shell_id}",
                running=False,
                exit_code=None,
            )
        exit_code = shell.exit_code
        with shell.read_lock:
            page = shell.background_output.read_from(
                shell.read_offset,
                max_bytes=_BACKGROUND_READ_MAX_BYTES,
            )
            shell.read_offset = page.next_offset
        output_text = page.text
        full_output_path = shell.full_output_path()
        if full_output_path is not None and (page.dropped_bytes or exit_code is not None):
            separator = "\n" if output_text.endswith("\n") else ("\n\n" if output_text else "")
            output_text += separator + spill_reference(
                full_output_path, truncated=shell.output_truncated()
            )
        return BackgroundOutput(
            shell_id=shell_id,
            stdout=output_text,
            stderr="",
            running=exit_code is None,
            exit_code=exit_code,
        )

    def kill_background(self, shell_id: str) -> bool:
        """Stop a running shell; return whether it was still running.

        On an event loop this only schedules the stop, so the loop never
        blocks on process shutdown. A plain thread waits for it (bounded).
        """
        with self._bg_lock:
            shell = self._bg.get(shell_id)
        if shell is None or shell.exit_code is not None:
            return False
        self._request_stop(shell)
        return True

    async def async_kill_background(self, shell_id: str) -> bool:
        """Stop a running shell and return once its process tree is gone."""
        with self._bg_lock:
            shell = self._bg.get(shell_id)
        if shell is None or shell.exit_code is not None:
            return False
        pending = shell.request_stop()
        if isinstance(pending, asyncio.Task):
            await asyncio.shield(pending)
        elif pending is not None:
            await asyncio.wrap_future(pending)
        return True

    def _request_stop(self, shell: ManagedShell, *, revoke: bool = False) -> None:
        pending = shell.request_stop(revoke=revoke)
        if isinstance(pending, asyncio.Task):
            self._background_cleanup_tasks.add(pending)
            pending.add_done_callback(self._background_cleanup_tasks.discard)
        else:
            wait_for_stop(pending)

    def list_background(self) -> list[BackgroundProcessInfo]:
        self._prune_background()
        with self._bg_lock:
            shells = list(self._bg.values())
            history = list(self._bg_history.values())
        return [
            BackgroundProcessInfo(
                shell_id=item.shell_id,
                command=item.command,
                pid=item.pid,
                running=False,
                exit_code=item.exit_code,
            )
            for item in history
        ] + [
            BackgroundProcessInfo(
                shell_id=shell.shell_id or "",
                command=shell.command,
                pid=shell.pid,
                running=(exit_code := shell.exit_code) is None,
                exit_code=exit_code,
            )
            for shell in shells
        ]

    @property
    def shell_session_id(self) -> str:
        """Identity of this backend's background-shell registry.

        Changes when the backend is replaced (a runtime restart, or the chat
        being reloaded), so a turn can tell that shells an earlier turn started
        are gone. Stopping them all does not count: stopped shells stay listed,
        with their output and the reason they were stopped.
        """
        return self._shell_instance

    def kill_all_background(self, *, reason: str | None = None) -> None:
        """Stop every running shell and refuse handoffs/startups in flight.

        Each tree is force-stopped before this returns, so a revocation never
        leaves a command running against inputs it may no longer read. Stopped
        shells stay listed as ``stopped`` so their output, status and any task
        monitor still resolve. ``reason`` is appended to the output, which is
        what the agent, the Tasks panel and wakeups will show.
        """
        with self._bg_lock:
            shells = list(self._bg.values())
            self._bg_generation += 1
        for shell in shells:
            if shell.exit_code is None:
                if reason:
                    shell.output.append(f"\n[Stopped by the Runtime: {reason}]\n".encode())
                self._request_stop(shell, revoke=True)

    def background_task_snapshots(self, tail_bytes: int = 4000) -> list[dict[str, Any]]:
        """Status-panel view that does not advance ``read_output`` cursors."""
        self._prune_background()
        with self._bg_lock:
            shells = list(self._bg.items())
            history = list(self._bg_history.values())
        snapshots: list[dict[str, Any]] = [
            {
                "shell_id": item.shell_id,
                "pid": item.pid,
                "command": item.command,
                "description": item.description,
                "running": False,
                "exit_code": item.exit_code,
                "stopped": item.stopped,
                "tool_call_id": item.tool_call_id,
                "started_at": item.started_at,
                "ended_at": item.ended_at,
                "output": item.output_reference(),
                "output_revision": -1,
            }
            for item in history
        ]
        for shell_id, shell in shells:
            try:
                exit_code = shell.exit_code
                captured_tail, output_revision = shell.background_output.snapshot(tail_bytes)
                snapshots.append(
                    {
                        "shell_id": shell_id,
                        "pid": shell.pid,
                        "command": shell.command,
                        "description": shell.description,
                        "running": exit_code is None,
                        "exit_code": exit_code,
                        "stopped": shell.stopped,
                        "tool_call_id": shell.tool_call_id,
                        "started_at": shell.started_at,
                        "ended_at": shell.ended_at,
                        "output": captured_tail,
                        "output_revision": output_revision,
                    }
                )
            except Exception:
                continue
        return snapshots

    def __del__(self) -> None:  # pragma: no cover - best-effort GC cleanup
        with contextlib.suppress(Exception):
            if self._bg:
                self.kill_all_background()
