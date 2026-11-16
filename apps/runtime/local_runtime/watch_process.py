"""Process-isolated native watches with bounded notifications and owned cleanup.

RustNotify's constructor can retain the GIL while walking a network filesystem.
Neither awatch nor to_thread isolates that work from the serving interpreter.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import threading
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any

import structlog

from local_runtime.harness.process_lifecycle import PROCESS_TREE

logger = structlog.get_logger(__name__)
_WIRE_LIMIT = 262_144


async def _stop_process(process: asyncio.subprocess.Process) -> None:
    if process.returncode is None:
        await PROCESS_TREE.stop_async(process, grace_seconds=0.1)
    if process.stdin is not None:
        process.stdin.close()
    try:
        await asyncio.wait_for(process.wait(), 1)
    except TimeoutError:
        with suppress(ProcessLookupError):
            process.kill()
        try:
            await asyncio.wait_for(process.wait(), 1)
        except TimeoutError:
            # A kernel-level uninterruptible I/O wait must not stall shutdown.
            logger.warning("Watcher process did not exit after kill", pid=process.pid)


@asynccontextmanager
async def watch_in_process(options: dict[str, Any]) -> AsyncGenerator[AsyncIterator[dict[str, Any]]]:
    """Yield watcher messages; leaving the context always stops the helper."""
    spawn_options = PROCESS_TREE.spawn_kwargs()
    spawn_options["creationflags"] = (
        spawn_options.get("creationflags", 0) | getattr(subprocess, "CREATE_NO_WINDOW", 0)
    )
    spawn = asyncio.create_task(asyncio.create_subprocess_exec(
        sys.executable, "-u", "-m", "local_runtime.watch_process",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=_WIRE_LIMIT,
        **spawn_options,
    ))
    reader: asyncio.Task[None] | None = None
    queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=1)

    def offer(message: dict[str, Any]) -> None:
        if queue.full():
            previous = queue.get_nowait()
            # Slow consumers get a fresh snapshot, not an unbounded event backlog.
            if previous == {"ready": True}:
                message = {**message, "ready": True}
            else:
                message = {**message, "resync": True}
        queue.put_nowait(message)

    async def read_messages(process: asyncio.subprocess.Process) -> None:
        assert process.stdout is not None
        try:
            while line := await process.stdout.readline():
                message = json.loads(line)
                offer(message)
                if "error" in message:
                    return
        except Exception as exc:
            offer({"error": f"Watcher protocol failed: {exc}"})
        else:
            offer({"error": "Watcher process exited"})

    async def messages() -> AsyncIterator[dict[str, Any]]:
        while True:
            message = await queue.get()
            if "error" in message:
                raise RuntimeError(message["error"])
            yield message

    try:
        # Cancellation during spawn must not orphan a successfully created child.
        process = await asyncio.shield(spawn)
        assert process.stdin is not None
        reader = asyncio.create_task(read_messages(process))
        process.stdin.write(json.dumps(options).encode("utf-8") + b"\n")
        await process.stdin.drain()
        yield messages()
    finally:
        async def cleanup() -> None:
            try:
                process = await spawn
                await _stop_process(process)
            finally:
                if reader is not None:
                    reader.cancel()
                    await asyncio.gather(reader, return_exceptions=True)

        cleanup_task = asyncio.create_task(cleanup())
        try:
            await asyncio.shield(cleanup_task)
        except asyncio.CancelledError:
            # A second stop request must not abandon termination/reaping.
            await cleanup_task
            raise


def _write(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def _exit_when_parent_closes_pipe() -> None:
    while os.read(sys.stdin.fileno(), 1):
        pass
    # A GIL-holding constructor delays this crash cleanup until it returns.
    os._exit(0)


def _run_worker(options: dict[str, Any]) -> None:
    from watchfiles import watch

    roots = [Path(path) for path in options["roots"]]
    for root in roots:
        if not root.exists():
            raise FileNotFoundError(f"Watch root does not exist: {root}")
    filesystem = options["mode"] == "filesystem"
    git_directories: tuple[Path, ...] = ()
    if filesystem:
        from local_runtime.filesystem.watch import (
            change_payload,
            external_git_directories,
            external_git_scope,
        )

        git_directories = external_git_directories(roots[0])
        roots.extend(
            path for path in git_directories
            if not any(path != other and path.is_relative_to(other) for other in git_directories)
        )

    files = {Path(path) for path in options.get("files", [])}
    directories = tuple(Path(path) for path in options.get("directories", []))

    def tracked(_change: Any, path: str) -> bool:
        candidate = Path(path)
        return candidate in files or any(candidate.is_relative_to(d) for d in directories)

    initial = True
    for changes in watch(
        *roots,
        watch_filter=None if filesystem else tracked,
        debounce=options["debounce"],
        step=min(100, options["debounce"]),
        rust_timeout=200,
        yield_on_timeout=True,
        recursive=options.get("recursive", True),
        ignore_permission_denied=True,
        raise_interrupt=False,
    ):
        if initial:
            # A snapshot taken after readiness covers changes during watch setup.
            _write({"ready": True})
            initial = False
        if not changes:
            continue
        if filesystem:
            payload = change_payload(roots[0], changes)
            git_scope = external_git_scope(changes, git_directories)
            if git_scope:
                payload["git"] = git_scope
            if payload["paths"] or payload["resync"] or payload.get("git"):
                _write(payload)
        else:
            if len(changes) > 256:
                _write({"resync": True})
                continue
            payload = {"changes": list(changes)}
            if len(json.dumps(payload).encode("utf-8")) > 32_768:
                payload = {"resync": True}
            _write(payload)


if __name__ == "__main__":
    try:
        configuration = json.loads(sys.stdin.buffer.readline())
        threading.Thread(target=_exit_when_parent_closes_pipe, daemon=True).start()
        _run_worker(configuration)
    except Exception as exc:
        _write({"error": f"{type(exc).__name__}: {exc}"})
        raise SystemExit(1) from None
