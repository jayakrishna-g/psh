"""One spawned shell command, owned by the event loop that started it.

Every terminal command is a ``ManagedShell``: a foreground ``execute`` and a
``run_in_background`` shell alike. Each has one asyncio process, one drain task
feeding one capture, and one asynchronous stop path. ``execute`` waits on the
shell up to its deadline; a background handoff only stops waiting and swaps the
capture for its background form, so nothing is respawned or transferred.

Shells started by synchronous callers (tests, compatibility paths) cannot be
awaited on the caller's thread, so they run on one shared daemon loop instead.
Every operation that touches a shell from another thread is routed to the loop
that owns it.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import threading
import time
from collections.abc import Callable, Coroutine, Sequence
from pathlib import Path
from typing import Any, TypeVar

import structlog
from local_runtime.harness.captured_output import (
    BackgroundCapturedOutput,
    ForegroundCapturedOutput,
)

logger = structlog.get_logger(__name__)

T = TypeVar("T")

_READ_CHUNK_BYTES = 8192

#: Process-tree termination is best-effort on every platform. Cleanup itself
#: must remain bounded even if a descendant escapes the original process group
#: while inheriting stdout/stderr.
CLEANUP_TIMEOUT_S = 0.5

#: A process tree's graceful-shutdown window before the platform adapter
#: escalates to a force kill.
GRACE_S = 0.15

#: How long a caller on a plain thread waits for a cross-loop stop to finish.
STOP_WAIT_S = 2 + CLEANUP_TIMEOUT_S

Capture = ForegroundCapturedOutput | BackgroundCapturedOutput


def _running_loop() -> asyncio.AbstractEventLoop | None:
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        return None


class ManagedShell:
    """A spawned command with exactly one owner loop, drain and stop path."""

    def __init__(
        self,
        *,
        command: str,
        description: str | None,
        process: asyncio.subprocess.Process,
        output: Capture,
        process_tree: Any,
        owner: Any = None,
        on_settled: Callable[[ManagedShell], None] | None = None,
    ) -> None:
        self.command = command
        self.description = description
        self.process = process
        self.output: Capture = output
        self.loop = asyncio.get_running_loop()
        # Assigned when the shell becomes visible to background tools.
        self.shell_id: str | None = None
        # Wall-clock times for elapsed display. A handed-off command counts
        # from its spawn, not from when it became a background task.
        self.started_at = time.time()
        self.ended_at: float | None = None
        # The tool call that started it. Shell IDs restart with each backend,
        # so clients match a shell to its own call through this, not the ID.
        self.tool_call_id: str | None = None
        self.read_offset = 0
        self.read_lock = threading.Lock()
        self.stopped = False
        # Foreground observer (live preview + stall clock). Cleared at handoff.
        self.on_output: Callable[[], None] | None = None
        self.settled = asyncio.Event()
        self._on_settled = on_settled
        self._tree = process_tree
        # Platform token for the whole tree (a Windows job); None on POSIX,
        # where the process group is addressed by PID. Cleared once released.
        self.owner = owner
        self._stop_task: asyncio.Task[None] | None = None
        self.drain_task: asyncio.Task[None] = self.loop.create_task(self._drain())
        self._exit_task: asyncio.Future[int] = asyncio.ensure_future(process.wait())
        self.drain_task.add_done_callback(self._maybe_settle)
        self._exit_task.add_done_callback(self._maybe_settle)

    @property
    def pid(self) -> int:
        return self.process.pid

    @property
    def exit_code(self) -> int | None:
        """The exit status once the process exited *and* its pipe reached EOF.

        A shell can exit while a descendant still owns stdout. That tree counts
        as running until the drain ends, so its output stays visible and a stop
        still reaches the surviving process group.
        """
        returncode = self.process.returncode
        if returncode is None or not self.drain_task.done():
            return None
        if self.ended_at is None:
            # The settle callbacks may not have run yet; whoever sees the
            # exit first fixes the end time, so every snapshot agrees.
            self.ended_at = time.time()
        return returncode

    @property
    def running(self) -> bool:
        return self.exit_code is None

    def _maybe_settle(self, _future: asyncio.Future[Any]) -> None:
        if self.settled.is_set() or not (self.drain_task.done() and self._exit_task.done()):
            return
        if self.ended_at is None:
            self.ended_at = time.time()
        self.settled.set()
        # A finished command's leftovers are no longer this shell's to stop.
        if self.owner is not None:
            self._tree.release(self.owner)
            self.owner = None
        if self._on_settled is not None:
            try:
                self._on_settled(self)
            except Exception:  # pragma: no cover - observers never break a shell
                logger.warning("Shell settle observer failed", exc_info=True)

    async def _drain(self) -> None:
        stream = self.process.stdout
        if stream is None:
            return
        try:
            while chunk := await stream.read(_READ_CHUNK_BYTES):
                self.output.append(chunk)
                self._notify_output()
        except Exception as error:
            # A pipe failure is a capture failure, not the process's exit
            # status. Keep every byte already read and make the loss visible to
            # foreground results, background readers and task notifications.
            warning = (
                f"\n[Output capture stopped: {str(error)[:1000]}. "
                "Captured output is incomplete.]\n"
            )
            self.output.append(warning.encode())
            self._notify_output()
            logger.warning("Terminal pipe read failed", command=self.command[:200], error=str(error))
        finally:
            # A foreground capture is finalized when its result is rendered; a
            # background capture has no other owner to close its log.
            if isinstance(self.output, BackgroundCapturedOutput):
                self.output.finalize()

    def _notify_output(self) -> None:
        """Tell the foreground observer about new output; never stop reading.

        The observer only feeds a live preview. If it fails, the pipe must
        still be drained, or a child writing more output would block on it.
        """
        observer = self.on_output
        if observer is None:
            return
        try:
            observer()
        except Exception:
            logger.warning("Live output observer failed", command=self.command[:200], exc_info=True)

    def _mark_stopped(self) -> None:
        # "Stopped" means a stop reached the command itself. One that already
        # exited on its own keeps its real outcome, even if a stop raced it or
        # only its leftover descendants were ended.
        if self.process.returncode is None:
            self.stopped = True


    @property
    def background_output(self) -> BackgroundCapturedOutput:
        """The output of a shell that has moved to the background."""
        output = self.output
        if not isinstance(output, BackgroundCapturedOutput):
            raise RuntimeError(f"Shell {self.shell_id} is still in the foreground")
        return output
    def to_background(self, shell_id: str, *, capacity_bytes: int) -> None:
        """Stop treating this shell as foreground. Runs on the owner loop."""
        self.on_output = None
        if isinstance(self.output, ForegroundCapturedOutput):
            self.output = self.output.to_background(capacity_bytes=capacity_bytes)
            # The caller already received everything printed so far inline.
            self.read_offset = self.output.total_bytes
            if self.drain_task.done():
                # The command closed its output before the handoff, so no
                # drain remains to finalize the transferred capture's log.
                self.output.finalize()
        self.shell_id = shell_id

    def full_output_path(self) -> Path | None:
        if isinstance(self.output, BackgroundCapturedOutput):
            return self.output.full_output_path
        return self.output.finalize()

    def output_truncated(self) -> bool:
        """Whether the saved log stops short of everything the command wrote."""
        if isinstance(self.output, BackgroundCapturedOutput):
            return self.output.log_truncated
        return self.output.spill_truncated

    # ── Stopping ─────────────────────────────────────────────────────────

    async def stop(self) -> None:
        """Stop the process tree and release its pipes. Runs on the owner loop.

        Concurrent callers share one stop. A stop that finished while the tree
        is somehow still running (a best-effort kill that missed) is re-armed.
        """
        self._mark_stopped()
        task = self._ensure_stop_task()
        if task is not None:
            await asyncio.shield(task)

    def _ensure_stop_task(self) -> asyncio.Task[None] | None:
        if self._stop_task is not None and not self._stop_task.done():
            return self._stop_task
        if self.settled.is_set():
            return None
        self._stop_task = self.loop.create_task(self._stop_tree())
        return self._stop_task

    async def _stop_tree(self) -> None:
        await self._tree.stop_async(self.process, grace_seconds=GRACE_S, owner=self.owner)
        await self._teardown()

    async def _teardown(self) -> None:
        """Wait a fixed budget for exit and EOF, then release a held pipe.

        The drain task is the only reader of the pipe. Once the tree has been
        killed the pipe normally reaches EOF promptly. A deliberately detached
        descendant may keep the inherited pipe open, so cleanup then cancels
        the reader and closes the transport instead of waiting on it.
        """
        pending = {task for task in (self.drain_task, self._exit_task) if not task.done()}
        if pending:
            _done, pending = await asyncio.wait(pending, timeout=CLEANUP_TIMEOUT_S)
        if pending:
            self.drain_task.cancel()
            transport = getattr(self.process, "_transport", None)
            if transport is not None:
                transport.close()
            # One loop turn for cancellation and transport-close callbacks; never
            # a second unbounded wait.
            await asyncio.sleep(0)

    def request_stop(
        self, *, revoke: bool = False
    ) -> asyncio.Task[None] | concurrent.futures.Future[None] | None:
        """Ask the owner loop to stop this shell, from any thread or loop.

        ``revoke`` first force-stops the tree synchronously, for callers that
        must not return while the command can still run (an input withdrawal).
        The full asynchronous stop still follows in case that best-effort kill
        missed part of the tree.

        Returns the owner-loop task when called on the owner loop, a
        thread-safe future when called elsewhere, or ``None`` if there is no
        live loop left to stop it on.
        """
        self._mark_stopped()
        if revoke:
            self._tree.force_stop(self.pid, owner=self.owner)
        if _running_loop() is self.loop:
            return self._ensure_stop_task()
        if self.loop.is_closed():
            return None
        return asyncio.run_coroutine_threadsafe(self.stop(), self.loop)


async def spawn_shell(
    args: Sequence[str],
    *,
    shell_text: bool,
    command: str,
    description: str | None,
    output: Capture,
    cwd: Path | str,
    env: dict[str, str],
    process_tree: Any,
    on_settled: Callable[[ManagedShell], None] | None = None,
) -> ManagedShell:
    """Start a non-interactive command whose combined output feeds ``output``."""
    spawn = asyncio.create_subprocess_shell if shell_text else asyncio.create_subprocess_exec
    process = await spawn(
        *args,
        stdout=asyncio.subprocess.PIPE,
        # Merge at the child descriptor boundary so the captured stream keeps
        # write order rather than appending stderr at the end.
        stderr=asyncio.subprocess.STDOUT,
        stdin=asyncio.subprocess.DEVNULL,
        cwd=cwd,
        env=env,
        # Owned spawns may start suspended (Windows); ``own`` starts them.
        **process_tree.spawn_kwargs(owned=True),
    )
    try:
        owner = process_tree.own(process)
    except BaseException:
        # Ownership may fail after the command has spawned children (POSIX
        # starts immediately). Stop the tree before killing its parent so the
        # platform adapter can still discover every descendant.
        with contextlib.suppress(Exception):
            await process_tree.stop_async(process, grace_seconds=GRACE_S, owner=None)
        # Also cover a failed tree stop or a Windows process left suspended.
        with contextlib.suppress(ProcessLookupError):
            process.kill()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(process.wait(), CLEANUP_TIMEOUT_S)
        raise
    return ManagedShell(
        command=command,
        description=description,
        process=process,
        output=output,
        process_tree=process_tree,
        owner=owner,
        on_settled=on_settled,
    )


class SyncShellLoop:
    """A daemon event loop for shells started by synchronous callers.

    A synchronous caller cannot await a subprocess on its own thread, and one
    already on an event loop cannot block that loop while it awaits. Their
    shells live here instead and are stopped through the same owner-loop path.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None

    def loop(self) -> asyncio.AbstractEventLoop:
        with self._lock:
            if self._loop is None or self._loop.is_closed():
                loop = asyncio.new_event_loop()
                ready = threading.Event()

                def run() -> None:
                    asyncio.set_event_loop(loop)
                    loop.call_soon(ready.set)
                    loop.run_forever()

                threading.Thread(target=run, name="cairnly-shell-loop", daemon=True).start()
                ready.wait()
                self._loop = loop
            return self._loop

    def run(self, coro: Coroutine[Any, Any, T], *, timeout: float | None = None) -> T:
        future = asyncio.run_coroutine_threadsafe(coro, self.loop())
        try:
            return future.result(timeout)
        except concurrent.futures.TimeoutError:
            future.cancel()
            raise


SYNC_SHELL_LOOP = SyncShellLoop()


def wait_for_stop(pending: asyncio.Task[None] | concurrent.futures.Future[None] | None) -> None:
    """Block a plain thread until a cross-loop stop finishes (bounded).

    Event-loop threads never block here: their stop is already scheduled on
    the owner loop and completes on its own.
    """
    if not isinstance(pending, concurrent.futures.Future) or _running_loop() is not None:
        return
    with contextlib.suppress(Exception):
        pending.result(timeout=STOP_WAIT_S)
