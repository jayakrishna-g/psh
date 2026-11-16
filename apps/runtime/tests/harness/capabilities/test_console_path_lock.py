"""Parallel native file mutations: one file serializes, different files overlap.

pydantic-ai runs one model step's tool calls concurrently, and ``edit_file``
does read-modify-write in a worker thread. Two edits to one file in a step used
to both report "Edited" while one change was lost on disk.
"""

from __future__ import annotations

import asyncio
import os
import sys
import threading
from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness import file_paths
from local_runtime.harness.capabilities.console.capability import (
    HarnessConsoleCapability,
    _mutation_lock_key,
)
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage


async def _console(
    workspace_root: Path,
) -> tuple[Any, RunContext[HarnessDeps], dict[str, Any]]:
    toolset = HarnessConsoleCapability(mode="dangerous-edit").get_toolset()
    assert toolset is not None
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(workspace_root)),
        model=TestModel(),
        usage=RunUsage(),
    )
    return toolset, ctx, await toolset.get_tools(ctx)


def _hold_edits_between_read_and_write(
    monkeypatch: pytest.MonkeyPatch,
    targets: set[Path],
    *,
    timeout: float,
    tolerate_serial: bool,
) -> None:
    """Hold each edit of ``targets`` after its read until two edits have read.

    ``edit_file`` reads with ``Path.read_bytes`` and writes back in the same
    worker thread, so a rendezvous right after the read pins the worst
    interleaving: both edits read the original before either writes.

    With ``tolerate_serial`` a lone edit waits out ``timeout`` and proceeds —
    serialized edits never meet. Without it the broken barrier raises out of
    the edit, which fails a test that requires the two edits to overlap.
    """

    both_read = threading.Barrier(2, timeout=timeout)
    original_read_bytes = Path.read_bytes

    def read_bytes(self: Path, *args: Any, **kwargs: Any) -> bytes:
        content = original_read_bytes(self, *args, **kwargs)
        if self in targets:
            try:
                both_read.wait()
            except threading.BrokenBarrierError:
                if not tolerate_serial:
                    raise
        return content

    monkeypatch.setattr(Path, "read_bytes", read_bytes)


@pytest.mark.asyncio
async def test_parallel_edits_to_one_file_both_land(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "module.py"
    target.write_bytes(b"".join(f"line_{i} = {i}\n".encode() for i in range(3000)))
    toolset, ctx, tools = await _console(tmp_path)
    # A prior read arms the staleness guard, so the second edit must also see
    # the fingerprint the first one recorded, not the pre-edit one.
    await toolset.call_tool("read", {"path": "module.py"}, ctx, tools["read"])
    _hold_edits_between_read_and_write(
        monkeypatch, {target.resolve()}, timeout=1.0, tolerate_serial=True
    )

    results = await asyncio.gather(
        toolset.call_tool(
            "edit",
            {
                "path": "module.py",
                "old_string": "line_10 = 10\n",
                "new_string": "line_10 = 'first'\n",
            },
            ctx,
            tools["edit"],
        ),
        toolset.call_tool(
            "edit",
            {
                "path": "module.py",
                "old_string": "line_2000 = 2000\n",
                "new_string": "line_2000 = 'second'\n",
            },
            ctx,
            tools["edit"],
        ),
    )

    monkeypatch.undo()  # read the result without the rendezvous
    assert all(result.startswith("Edited") for result in results), results
    on_disk = target.read_bytes()
    assert b"line_10 = 'first'\n" in on_disk
    assert b"line_2000 = 'second'\n" in on_disk


@pytest.mark.asyncio
async def test_parallel_edits_to_different_files_still_overlap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = tmp_path / "first.py"
    second = tmp_path / "second.py"
    first.write_bytes(b"value = 1\n")
    second.write_bytes(b"value = 1\n")
    toolset, ctx, tools = await _console(tmp_path)
    # Each edit waits after its read for the other one to read too; a lock
    # wider than one path would serialize them and break the barrier.
    _hold_edits_between_read_and_write(
        monkeypatch,
        {first.resolve(), second.resolve()},
        timeout=5.0,
        tolerate_serial=False,
    )

    results = await asyncio.gather(
        *(
            toolset.call_tool(
                "edit",
                {"path": path.name, "old_string": "value = 1", "new_string": "value = 2"},
                ctx,
                tools["edit"],
            )
            for path in (first, second)
        )
    )

    monkeypatch.undo()  # read the result without the rendezvous
    assert all(result.startswith("Edited") for result in results), results
    assert first.read_bytes() == b"value = 2\n"
    assert second.read_bytes() == b"value = 2\n"


def test_every_spelling_of_one_file_shares_a_lock_key(tmp_path: Path) -> None:
    target = tmp_path / "pkg" / "module.py"
    target.parent.mkdir()
    target.write_bytes(b"value = 1\n")
    alias = tmp_path / "alias.py"
    try:
        alias.symlink_to(target)
    except OSError:
        pytest.skip("symlinks unavailable on this host")
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)),
        model=TestModel(),
        usage=RunUsage(),
    )

    key = _mutation_lock_key(ctx, "pkg/module.py")

    assert _mutation_lock_key(ctx, str(target)) == key
    assert _mutation_lock_key(ctx, "./pkg/../pkg/module.py") == key
    assert _mutation_lock_key(ctx, "alias.py") == key
    assert _mutation_lock_key(ctx, "pkg/other.py") != key


@pytest.mark.parametrize("state", ["existing", "not created yet", "write-only"])
def test_case_spellings_of_one_file_share_a_lock_key(case_insensitive_tmp: Path, state: str) -> None:
    """Default macOS and Windows volumes ignore case: `notes.md` is `Notes.md`,
    also while two writes are about to create it, or when it cannot be read."""
    tmp_path = case_insensitive_tmp
    (tmp_path / "docs").mkdir()
    target = tmp_path / "docs" / "Notes.md"
    if state != "not created yet":
        target.write_bytes(b"x\n")
    if state == "write-only":
        if os.name == "nt" or os.geteuid() == 0:
            pytest.skip("needs POSIX permissions that bind this user")
        target.chmod(0o200)
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)),
        model=TestModel(),
        usage=RunUsage(),
    )

    key = _mutation_lock_key(ctx, "docs/Notes.md")
    assert _mutation_lock_key(ctx, "docs/notes.md") == key
    assert _mutation_lock_key(ctx, "DOCS/NOTES.MD") == key
    assert _mutation_lock_key(ctx, "docs/Other.md") != key
    # APFS and NTFS also fold the Greek final sigma.
    assert _mutation_lock_key(ctx, "docs/σ.md") == _mutation_lock_key(ctx, "docs/ς.md")


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS asks each volume about case")
@pytest.mark.parametrize("mode", [0o755, 0o333], ids=["readable", "unreadable"])
def test_a_case_sensitive_volume_inside_keeps_case_only_below_its_mount_point(
    case_insensitive_tmp: Path, monkeypatch: pytest.MonkeyPatch, mode: int
) -> None:
    """`CaseMount` is a name on the case-insensitive volume; the names inside
    the case-sensitive volume mounted there keep their case. The volume's
    answer is faked here, since a test cannot mount one."""
    tmp_path = case_insensitive_tmp
    mount = tmp_path / "CaseMount"
    (mount / "src").mkdir(parents=True)
    real_pathconf = os.pathconf

    def pathconf(path: Any, name: Any) -> int:
        value = real_pathconf(path, name)  # still raises for a missing path
        below_mount = any(
            os.path.samefile(candidate, mount) for candidate in (Path(path), *Path(path).parents)
        )
        return 1 if name == file_paths._PC_CASE_SENSITIVE and below_mount else value

    monkeypatch.setattr(os, "pathconf", pathconf)
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)),
        model=TestModel(),
        usage=RunUsage(),
    )
    mount.chmod(mode)
    try:
        key = _mutation_lock_key(ctx, "CaseMount/src/Notes.md")
        assert _mutation_lock_key(ctx, "casemount/src/Notes.md") == key
        assert _mutation_lock_key(ctx, "CaseMount/src/notes.md") != key
        # A directory not created yet will be on the case-sensitive volume too.
        assert _mutation_lock_key(ctx, "casemount/New/a.md") == _mutation_lock_key(
            ctx, "CaseMount/New/a.md"
        )
        assert _mutation_lock_key(ctx, "CaseMount/new/a.md") != _mutation_lock_key(
            ctx, "CaseMount/New/a.md"
        )
    finally:
        mount.chmod(0o755)


@pytest.mark.asyncio
async def test_parallel_edits_through_two_case_spellings_both_land(
    case_insensitive_tmp: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tmp_path = case_insensitive_tmp
    target = tmp_path / "Module.py"
    target.write_bytes(b"first = 1\nsecond = 1\n")
    toolset, ctx, tools = await _console(tmp_path)
    _hold_edits_between_read_and_write(
        monkeypatch,
        {(tmp_path / "Module.py").resolve(), (tmp_path / "module.py").resolve()},
        timeout=1.0,
        tolerate_serial=True,
    )

    results = await asyncio.gather(
        toolset.call_tool(
            "edit",
            {"path": "Module.py", "old_string": "first = 1", "new_string": "first = 2"},
            ctx,
            tools["edit"],
        ),
        toolset.call_tool(
            "edit",
            {"path": "module.py", "old_string": "second = 1", "new_string": "second = 2"},
            ctx,
            tools["edit"],
        ),
    )

    monkeypatch.undo()
    assert all(result.startswith("Edited") for result in results), results
    assert target.read_bytes() == b"first = 2\nsecond = 2\n"


@pytest.mark.asyncio
async def test_a_cancelled_write_keeps_the_lock_until_its_thread_finishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A worker thread cannot be stopped, so the next write must wait for it."""
    target = tmp_path / "f.txt"
    target.write_bytes(b"original\n")
    toolset, ctx, tools = await _console(tmp_path)
    started, release = threading.Event(), threading.Event()
    real_write = ctx.deps.backend.files.write

    def slow_write(path: str, content: str) -> Any:
        if content == "first\n":
            started.set()
            release.wait(5)
        return real_write(path, content)

    monkeypatch.setattr(ctx.deps.backend.files, "write", slow_write)

    def write(content: str) -> asyncio.Task[Any]:
        return asyncio.create_task(
            toolset.call_tool("write", {"path": "f.txt", "content": content}, ctx, tools["write"])
        )

    first = write("first\n")
    assert await asyncio.to_thread(started.wait, 5)
    first.cancel()
    second = write("second\n")
    await asyncio.sleep(0.2)

    assert not second.done(), "the cancelled write's thread is still writing"
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await first
    assert (await second).startswith("Wrote")
    assert target.read_bytes() == b"second\n"
