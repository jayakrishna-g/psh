"""Daemon command errors, the per-scope operation lock, and JSON result output."""

from __future__ import annotations

import json
import sys
import time
from collections.abc import Callable, Generator
from contextlib import contextmanager, redirect_stdout
from typing import Any

import typer
from filelock import FileLock, Timeout

from local_runtime.settings import RuntimeSettings


class DaemonCommandError(RuntimeError):
    def __init__(self, code: str, message: str, **details: object) -> None:
        super().__init__(message)
        self.payload: dict[str, Any] = {"ok": False, "error": code, "message": message, **details}


def _assert_configured_owner(current: dict[str, Any]) -> None:
    if current.get("shared_runtime") or current.get("storage_conflict"):
        raise DaemonCommandError(
            "runtime_storage_owned",
            "This data directory belongs to another Runtime instance. "
            "Stop that instance directly before replacing it.",
        )


@contextmanager
def _daemon_operation_lock(settings: RuntimeSettings, timeout: float = 480) -> Generator[None]:
    """Serialize by storage scope, then retain the shipped per-instance lock."""
    deadline = time.monotonic() + timeout
    path = settings.lock_path.with_suffix(".control.lock")
    path.parent.mkdir(parents=True, exist_ok=True)
    data_path = settings.resolved_data_dir / ".runtime-control.lock"
    data_path.parent.mkdir(parents=True, exist_ok=True)
    with FileLock(data_path, timeout=max(0, deadline - time.monotonic()), mode=0o600):
        with FileLock(path, timeout=max(0, deadline - time.monotonic()), mode=0o600):
            yield


def _emit_daemon_result(operation: Callable[[], dict[str, Any]]) -> None:
    """Exactly one JSON result on stdout; operational logs go to stderr."""
    try:
        with redirect_stdout(sys.stderr):
            payload = operation()
    except DaemonCommandError as exc:
        print(json.dumps(exc.payload))
        raise typer.Exit(code=3) from None
    except (OSError, Timeout) as exc:
        print(json.dumps({"ok": False, "error": "runtime_control_failed", "message": str(exc)}))
        raise typer.Exit(code=3) from None
    except Exception as exc:
        print(json.dumps({
            "ok": False, "error": "runtime_control_failed",
            "message": "Runtime control failed unexpectedly; retry the operation.",
            "details": {"exception_type": type(exc).__name__},
        }))
        raise typer.Exit(code=3) from None
    print(json.dumps(payload))
