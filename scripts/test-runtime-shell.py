#!/usr/bin/env python3
"""Run the same isolated shell regression suite from make or a Windows SSH session."""

from __future__ import annotations

import argparse
import os
import platform
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

TESTS = [
    "tests/harness/test_child_env.py",
    "tests/harness/test_sync_execute.py",
    "tests/harness/test_foreground_background.py",
    "tests/harness/test_managed_shell.py",
    "tests/harness/test_task_listener.py",
    "tests/harness/test_exit_only_task_listener.py",
    "tests/harness/test_execute_output_stream.py",
    "tests/harness/test_background_output.py",
    "tests/harness/capabilities/test_console_capability.py",
    "tests/harness/capabilities/test_background_tools.py",
    "tests/harness/test_shell_quoting.py",
    "tests/harness/test_process_lifecycle.py",
    "tests/harness/test_windows_shell.py",
    "tests/harness/test_windows_job.py",
]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--require-windows", action="store_true", help="Fail instead of silently skipping native Windows coverage")
    parser.add_argument("--junitxml", type=Path, help="Write a persistent test report outside the temporary data directory")
    parser.add_argument("--workers", type=int, default=int(os.environ.get("RUNTIME_TEST_WORKERS", "4")),
                        help="Parallel pytest workers, each with private Runtime stores; 1 runs serially")
    args = parser.parse_args()
    if not 1 <= args.workers <= 32:
        parser.error("--workers must be an integer from 1 to 32")
    if args.require_windows and sys.platform != "win32":
        parser.error("--require-windows requires a native Windows Python interpreter")
    if shutil.which("git") is None:
        parser.error("git must be on PATH to verify quoted commits")
    if sys.platform == "win32" and shutil.which("taskkill.exe") is None:
        parser.error("taskkill.exe must be on PATH to verify process-tree cleanup")
    repo = Path(__file__).resolve().parents[1]
    runtime = repo / "apps" / "runtime"
    report = args.junitxml.resolve() if args.junitxml else None
    if report:
        report.parent.mkdir(parents=True, exist_ok=True)
    print(f"Shell tests: {platform.platform()}, Python {platform.python_version()}", flush=True)
    with tempfile.TemporaryDirectory(prefix="cairnly-shell-tests-") as directory:
        temporary = Path(directory)
        # Inherited Runtime settings are dropped; the test timeout scale is not one.
        env = {
            key: value
            for key, value in os.environ.items()
            if key == "CAIRNLY_TEST_TIMEOUT_SCALE" or not key.upper().startswith(("CAIRNLY_", "PYAPP"))
        }
        env.update(
            LOAD_INFRA_ENV="0",
            # scripts/ provides the runtime_test_workers isolation plugin.
            PYTHONPATH=os.pathsep.join([str(runtime), str(repo / "packages" / "cairnly-sdk"), str(repo / "scripts")]),
            RUNTIME_TEST_ROOT=str(temporary),
            CAIRNLY_HOME=str(temporary / "home"),
            CAIRNLY_DATA_DIR=str(temporary / "data"),
            CAIRNLY_RUNTIME_HOME=str(temporary / "runtime"),
            CAIRNLY_LOG_DIR=str(temporary / "logs"),
        )
        command = [sys.executable, "-m", "pytest", "-vv", "-ra", "--durations=10",
                   "--basetemp", str(temporary / "tests with spaces"), *TESTS]
        if args.workers > 1:
            command += ["-n", str(args.workers), "--dist=loadfile", "--max-worker-restart=0", "-p", "runtime_test_workers"]
        if report:
            command.append(f"--junitxml={report}")
        return subprocess.run(command, cwd=runtime, env=env, check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main())
