"""Shared fixtures: a real-process runner for shell contract tests, and a
workspace on a filesystem that ignores case."""

import asyncio

import pytest
from local_runtime.harness.backend import SandboxedLocalBackend


@pytest.fixture(params=["foreground", "background", "sync"])
def shell_execute(request, tmp_path):
    backend = SandboxedLocalBackend(
        root_dir=str(tmp_path), allowed_directories=[str(tmp_path)], enable_execute=True,
    )

    async def run(command):
        if request.param == "sync":
            result = await asyncio.to_thread(backend.execute, command, 10)
            return result.exit_code, result.output
        if request.param == "foreground":
            result = await backend.async_execute(command, 10)
            return result.exit_code, result.output
        handle = backend.execute_background(command)
        chunks = []
        async with asyncio.timeout(10):
            while True:
                result = backend.read_background(handle.shell_id)
                chunks.append(result.stdout)
                # Process exit does not imply every bounded output page has
                # been consumed. Drain until the completed shell is empty.
                if not result.running and not result.stdout:
                    return result.exit_code, "".join(chunks)
                await asyncio.sleep(0.01)

    yield run
    backend.kill_all_background()


@pytest.fixture
def case_insensitive_tmp(tmp_path):
    """``tmp_path``, on a filesystem that ignores case (default macOS and Windows)."""
    probe = tmp_path / "CaseProbe"
    probe.write_bytes(b"")
    try:
        if not (tmp_path / "caseprobe").exists():
            pytest.skip("case-sensitive filesystem")
    finally:
        probe.unlink()
    return tmp_path
