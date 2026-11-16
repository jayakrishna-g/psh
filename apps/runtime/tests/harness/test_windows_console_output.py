"""Native regression coverage for terminal calls from a console-less Runtime."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="native Windows console behavior")


@pytest.mark.parametrize("execution", ["foreground", "background"])
def test_native_cmd_output_without_parent_console(tmp_path: Path, execution: str) -> None:
    import ctypes

    # Pick known non-ASCII text representable on this Windows installation.
    # The expected text is independent of the Runtime's codec selection.
    codec = f"cp{ctypes.windll.kernel32.GetOEMCP()}"
    for expected in ("café", "中文", "日本語", "Привет"):
        try:
            expected.encode(codec)
        except (UnicodeEncodeError, LookupError):
            continue
        break
    else:
        pytest.skip(f"no test phrase representable in {codec}")

    # Isolate console detachment in a child so the pytest runner keeps its own
    # console. Grandchildren use the real production process-launch paths.
    script = r"""
import asyncio
import ctypes
import json
import sys
import time

sys.path.insert(0, sys.argv[1])
from local_runtime.harness.backend import SandboxedLocalBackend

# A hidden console is not necessarily an unattached console.
ctypes.windll.kernel32.FreeConsole()
assert ctypes.windll.kernel32.GetConsoleOutputCP() == 0
backend = SandboxedLocalBackend(root_dir=sys.argv[2], allowed_directories=[sys.argv[2]])

async def run():
    command = "echo " + sys.argv[4]
    if sys.argv[3] == "foreground":
        result = await backend.async_execute(command, timeout=10)
        return {"output": result.output, "exit_code": result.exit_code}
    handle = backend.execute_background(command)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        info = next(p for p in backend.list_background() if p.shell_id == handle.shell_id)
        if not info.running:
            result = backend.read_background(handle.shell_id)
            return {"output": result.stdout, "exit_code": result.exit_code}
        await asyncio.sleep(.02)
    raise AssertionError("background command did not complete")

try:
    print(json.dumps(asyncio.run(run()), ensure_ascii=True))
finally:
    backend.kill_all_background()
"""
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            script,
            str(Path(__file__).resolve().parents[2]),
            str(tmp_path),
            execution,
            expected,
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        creationflags=subprocess.CREATE_NO_WINDOW,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stderr.decode("utf-8", errors="replace")
    payload = json.loads(result.stdout)
    assert payload["exit_code"] == 0
    assert payload["output"].strip() == expected
