"""Windows listing/search commands work in read-only contexts.

The read-only allowlist was POSIX-only (ls/cat/grep/find), so on Windows a
sub-agent or plan-mode run could not list or search at all — a sub-agent hunting
for files hit "command is not in the read-only allowlist: dir". These are the
Windows equivalents and are just as non-mutating.
"""

from __future__ import annotations

import pytest
from local_runtime.harness.permissions import PermissionEvaluator


@pytest.fixture
def read_only() -> PermissionEvaluator:
    return PermissionEvaluator([]).for_read_only_execute()


@pytest.mark.parametrize(
    "cmd",
    [
        # the exact command a sub-agent failed on
        r'dir /b /s "%CAIRNLY_RUNTIME_HOME%" 2>nul | findstr /i "skill docs"',
        "dir /b",
        "where git",
        "findstr /i needle file.txt",
        "ls -la",  # POSIX still fine
    ],
)
def test_read_only_listing_and_search_is_allowed(
    read_only: PermissionEvaluator, cmd: str
) -> None:
    assert not read_only.is_denied("execute", {"command": cmd})


@pytest.mark.parametrize(
    "cmd",
    [
        "del important.txt",
        "rmdir /s /q build",
        "dir > out.txt",  # redirect to a real file is still a write
        "copy a.txt b.txt",
    ],
)
def test_mutating_windows_commands_stay_denied(
    read_only: PermissionEvaluator, cmd: str
) -> None:
    assert read_only.is_denied("execute", {"command": cmd})
