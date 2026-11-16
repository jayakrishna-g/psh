"""The execute tool reports every command's exit code and run time."""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.capabilities.console.execute import command_result, execute


def test_command_result_leads_with_status_exit_code_and_time() -> None:
    assert command_result(0, 2.31, "ok\n") == "Command succeeded (exit code 0, 2.3s):\nok\n"
    assert command_result(2, 41.2, "boom") == "Command failed (exit code 2, 41s):\nboom"
    assert command_result(None, 65, "") == "Command finished (1m 5s):"
    assert command_result(1, 0.05, "") == "Command failed (exit code 1, 0.1s):"


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell commands")
async def test_execute_reports_success_and_failure(tmp_path: Path) -> None:
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), allowed_directories=[str(tmp_path)])
    ctx = SimpleNamespace(deps=SimpleNamespace(backend=backend))

    succeeded = await execute(ctx, "printf hi")
    failed = await execute(ctx, "printf nope; exit 3")

    assert succeeded.startswith("Command succeeded (exit code 0, ")
    assert succeeded.endswith("s):\nhi")
    assert failed.startswith("Command failed (exit code 3, ")
    assert failed.endswith("s):\nnope")
