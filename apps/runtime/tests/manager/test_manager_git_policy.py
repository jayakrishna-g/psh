"""Management Git never executes ambient project code or blocks on identity IO."""

from __future__ import annotations

import os
import shlex
import subprocess
import sys
from pathlib import Path

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.git import service as git_service
from local_runtime.git.lifecycle import WorktreeLifecycle
from local_runtime.git.service import GitError, GitRepository, run_git
from local_runtime.git.worktrees import worktree_id
from local_runtime.manager.worktrees import _incarnation


@pytest.fixture
async def project(tmp_db, tmp_session_factory, runtime_settings, tmp_path):
    runtime = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await runtime.manager_thread.configure("test-user", enabled=True)
    root = tmp_path / "source"
    root.mkdir()
    run_git(root, ["init", "--initial-branch=main"])
    run_git(root, ["config", "user.name", "Test"])
    run_git(root, ["config", "user.email", "test@example.invalid"])
    run_git(root, ["config", "core.autocrlf", "false"])
    (root / "tracked.txt").write_bytes(b"committed content\n")
    (root / ".gitattributes").write_bytes(b"tracked.txt filter=probe\n")
    run_git(root, ["add", "."])
    run_git(root, ["commit", "-m", "Initial"])
    source = await runtime.workspace_store.upsert(str(root))
    yield runtime, source, GitRepository(root)
    await runtime.close_all()


def install_probe(repo, base, kind):
    marker = base / f"{kind}-executed"
    script = base / f"{kind}.py"
    prefix = f"from pathlib import Path\nimport sys\nPath({str(marker)!r}).write_text('executed')\n"
    if kind == "process":
        body = """
source, target = sys.stdin.buffer, sys.stdout.buffer
def block():
    items = []
    while True:
        header = source.read(4)
        if not header:
            raise EOFError
        count = int(header, 16)
        if count == 0:
            return items
        items.append(source.read(count - 4))
def send(items):
    for item in items:
        target.write(f'{len(item) + 4:04x}'.encode() + item)
    target.write(b'0000')
    target.flush()
try:
    block()
    send([b'git-filter-server\\n', b'version=2\\n'])
    block()
    send([b'capability=clean\\n', b'capability=smudge\\n'])
    while True:
        block()
        content = block()
        send([b'status=success\\n'])
        send(content)
        send([])
except EOFError:
    pass
"""
    elif kind in {"smudge", "clean"}:
        body = "sys.stdout.buffer.write(sys.stdin.buffer.read())\n"
    elif kind == "fsmonitor":
        body = "sys.stdout.buffer.write(b'1\\0')\n"
    else:
        body = ""
    script.write_text(prefix + body, encoding="utf-8")
    command = f"{shlex.quote(Path(sys.executable).as_posix())} {shlex.quote(script.as_posix())}"
    if kind == "hooks":
        directory = base / "configured hooks"
        directory.mkdir()
        hook = directory / "post-checkout"
        hook.write_text(f"#!/bin/sh\n{command}\n", encoding="utf-8")
        hook.chmod(0o755)
        repo.run(["config", "core.hooksPath", str(directory)])
    elif kind == "fsmonitor":
        hook = base / "fsmonitor.sh"
        hook.write_text(f"#!/bin/sh\n{command}\n", encoding="utf-8")
        hook.chmod(0o755)
        repo.run(["config", "core.fsmonitor", str(hook)])
    else:
        repo.run(["config", f"filter.probe.{kind}", command])
        repo.run(["config", "filter.probe.required", "true"])
    return marker


def add_initialized_submodule(repo, base):
    source = base / "submodule-source"
    source.mkdir()
    run_git(source, ["init", "--initial-branch=main"])
    run_git(source, ["config", "user.name", "Test"])
    run_git(source, ["config", "user.email", "test@example.invalid"])
    run_git(source, ["config", "core.autocrlf", "false"])
    (source / "tracked.txt").write_bytes(b"committed content\n")
    (source / ".gitattributes").write_bytes(b"tracked.txt filter=probe\n")
    run_git(source, ["add", "."])
    run_git(source, ["commit", "-m", "Initial nested repository"])
    repo.run(["-c", "protocol.file.allow=always", "submodule", "add", "--", str(source), "nested"])
    repo.run(["commit", "-am", "Add nested repository"])
    return GitRepository(repo.root / "nested")


@pytest.mark.parametrize("kind", ["clean", "process"])
async def test_management_status_skips_nested_programs_and_preserves_gitlink_head_changes(
    project, tmp_path, kind
):
    runtime, source, repo = project
    child = add_initialized_submodule(repo, tmp_path)
    marker = install_probe(child, tmp_path, kind)
    (child.root / "tracked.txt").write_bytes(b"modified content!\n")
    result = await runtime.manager_thread.list_worktrees("test-user", source.id)
    assert not marker.exists(), "Nested status executed a child-only configured filter"
    assert result["worktrees"][0]["dirty"]["submodules_uninspected"] == 1
    child.run(
        [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "Advance nested HEAD",
        ]
    )
    marker.unlink(missing_ok=True)
    changed = await runtime.manager_thread.list_worktrees("test-user", source.id)
    assert not marker.exists()
    assert changed["worktrees"][0]["dirty"]["unstaged"] == 1
    assert changed["worktrees"][0]["dirty"]["submodules_uninspected"] == 1
    child.status(include_diff_stats=False)
    assert marker.exists(), "Ordinary child Git retains its configured filter"


async def test_management_checkout_does_not_recurse_into_configured_submodules(project, tmp_path):
    runtime, source, repo = project
    child = add_initialized_submodule(repo, tmp_path)
    marker = install_probe(child, tmp_path, "process")
    repo.run(["config", "submodule.recurse", "true"])
    created = await runtime.manager_thread.create_worktree(
        "test-user",
        source.id,
        name="Submodules",
        branch="feat/submodules",
        location=str(tmp_path / "managed"),
    )
    assert not marker.exists()
    root = Path(created["workspaceRoot"])
    assert (root / "tracked.txt").read_bytes() == b"committed content\n"
    assert (root / ".gitmodules").is_file()
    assert not (root / "nested" / ".git").exists()
    status = GitRepository(root).status(include_diff_stats=False)
    assert status["files"] == []


async def test_management_dirty_checks_are_counts_only_without_diff_statistics(project, tmp_path):
    _, _, repo = project
    (repo.root / ".gitattributes").write_bytes(b"tracked.txt filter=probe diff=probe\n")
    repo.run(["add", ".gitattributes"])
    repo.run(["commit", "-m", "Configure diff attribute"])
    marker = tmp_path / "textconv-executed"
    script = tmp_path / "textconv.py"
    script.write_text(
        f"from pathlib import Path\nimport sys\nPath({str(marker)!r}).write_text('executed')\nsys.stdout.buffer.write(Path(sys.argv[-1]).read_bytes())\n"
    )
    command = f"{shlex.quote(Path(sys.executable).as_posix())} {shlex.quote(script.as_posix())}"
    repo.run(["config", "diff.probe.textconv", command])
    (repo.root / "tracked.txt").write_bytes(b"modified content!\n")
    status = GitRepository(repo.root, management_only=True).status()
    assert not marker.exists(), "Management status executed configured diff textconv"
    assert status["files"]
    assert "diffStats" not in status
    repo.run(["diff", "HEAD"])
    assert marker.exists(), "Ordinary Git still supports the configured textconv"


@pytest.mark.parametrize("lazy_fetch_support", ["native", "ignored"])
async def test_management_missing_promisor_blob_cannot_launch_a_transport_helper(
    project, tmp_path, monkeypatch, lazy_fetch_support
):
    runtime, source, repo = project
    marker = tmp_path / "transport-executed"
    script = tmp_path / "transport.py"
    script.write_text(
        f"from pathlib import Path\nPath({str(marker)!r}).write_text('executed')\nraise SystemExit(1)\n"
    )
    # remote-ext has its own percent escaping, not shell quote semantics.
    command = " ".join(
        path.as_posix().replace("%", "%%").replace(" ", "% ")
        for path in (Path(sys.executable), script)
    )
    repo.run(["config", "core.repositoryFormatVersion", "1"])
    repo.run(["config", "extensions.partialClone", "missing"])
    repo.run(["config", "remote.missing.url", f"ext::{command}"])
    repo.run(["config", "remote.missing.promisor", "true"])
    repo.run(["config", "remote.missing.partialCloneFilter", "blob:none"])
    repo.run(["config", "protocol.ext.allow", "always"])
    blob = repo.run(["rev-parse", "HEAD:tracked.txt"])[0].strip()
    (repo.common_dir / "objects" / blob[:2] / blob[2:]).unlink()
    monkeypatch.setenv("GIT_NO_LAZY_FETCH", "0")
    monkeypatch.setenv("GIT_ALLOW_PROTOCOL", "ext")
    if lazy_fetch_support == "ignored":
        original = git_service.run_git

        def older_git(root, args, **kwargs):
            # Model older Git ignoring the advisory no-lazy environment flag;
            # the transport whitelist must still reject all helper execution.
            extra = dict(kwargs.pop("extra_env", {}) or {})
            extra.pop("GIT_NO_LAZY_FETCH", None)
            return original(root, args, extra_env=extra, **kwargs)

        monkeypatch.setattr(git_service, "run_git", older_git)
    with pytest.raises(GitError):
        GitRepository(repo.root, management_only=True).run(
            ["cat-file", "-p", blob],
            timeout=5,
            extra_env={"GIT_NO_LAZY_FETCH": "0", "GIT_ALLOW_PROTOCOL": "ext"},
        )
    assert not marker.exists(), "Caller/inherited transport allowances overrode management policy"
    destination = tmp_path / "missing-blob"
    with pytest.raises(GitError):
        await runtime.manager_thread.create_worktree(
            "test-user", source.id, name="Partial", branch="feat/partial", location=str(destination)
        )
    assert not marker.exists(), "Management object lookup launched a configured transport helper"
    assert not destination.exists()
    assert repo.run(["branch", "--list", "feat/partial"])[0].strip() == ""
    with pytest.raises(GitError):
        repo.run(["cat-file", "-p", blob], timeout=5)
    assert marker.exists(), "Ordinary Git retains its configured lazy transport behavior"


@pytest.mark.parametrize("kind", ["hooks", "smudge", "process"])
async def test_coordinator_creation_skips_project_hooks_and_checkout_filters(
    project, tmp_path, kind
):
    runtime, source, repo = project
    marker = install_probe(repo, tmp_path, kind)
    result = await runtime.manager_thread.create_worktree(
        "test-user",
        source.id,
        name="Managed",
        branch="feat/managed",
        location=str(tmp_path / "managed"),
    )
    assert not marker.exists(), f"Coordinator executed the configured {kind} program"
    assert (Path(result["workspaceRoot"]) / "tracked.txt").read_bytes() == b"committed content\n"
    assert (
        Path(result["workspaceRoot"]) / ".gitattributes"
    ).read_bytes() == b"tracked.txt filter=probe\n"
    assert GitRepository(result["workspaceRoot"]).head_commit() == repo.head_commit()
    # Ordinary Git retains the user's configured execution behavior.
    await WorktreeLifecycle(runtime.workspace_store).create(
        source.id,
        {
            "workspaceName": "Ordinary",
            "branchName": "feat/ordinary",
            "location": str(tmp_path / "ordinary"),
        },
    )
    assert marker.exists()


@pytest.mark.parametrize("condition", ["gitdir", "onbranch"])
async def test_coordinator_creation_suppresses_filters_enabled_only_in_linked_worktree(
    project, tmp_path, condition
):
    runtime, source, repo = project
    marker = install_probe(repo, tmp_path, "smudge")
    command = repo.run(["config", "--get", "filter.probe.smudge"])[0].strip()
    conditional = tmp_path / "linked-config"
    repo.run(["config", "--file", str(conditional), "filter.probe.smudge", command])
    repo.run(["config", "--file", str(conditional), "filter.probe.required", "true"])
    repo.run(["config", "--remove-section", "filter.probe"])
    match = (
        f"gitdir:{repo.common_dir.as_posix()}/worktrees/"
        if condition == "gitdir"
        else "onbranch:feat/conditional"
    )
    repo.run(["config", f"includeIf.{match}.path", str(conditional)])
    assert repo.run(["config", "--get-regexp", r"^filter\.probe\."], allowed=(0, 1))[1] == 1
    created = await runtime.manager_thread.create_worktree(
        "test-user",
        source.id,
        name="Conditional",
        branch="feat/conditional",
        location=str(tmp_path / "conditional"),
    )
    assert not marker.exists(), "A conditional worktree-only filter escaped management suppression"
    assert (Path(created["workspaceRoot"]) / "tracked.txt").read_bytes() == b"committed content\n"


async def test_failed_management_checkout_rolls_back_its_private_files_branch_and_registration(
    project, tmp_path, monkeypatch
):
    runtime, source, repo = project
    (repo.root / "unfinished.txt").write_bytes(b"source work remains\n")
    original = GitRepository.run

    def failing_checkout(repository, args, **kwargs):
        if repository.management_only and "read-tree" in args:
            original(repository, args, **kwargs)
            raise GitError("Test checkout failed after writing files")
        return original(repository, args, **kwargs)

    monkeypatch.setattr(GitRepository, "run", failing_checkout)
    destination = tmp_path / "failed"
    with pytest.raises(GitError, match="checkout failed"):
        await runtime.manager_thread.create_worktree(
            "test-user", source.id, name="Failure", branch="feat/failure", location=str(destination)
        )
    assert not destination.exists()
    assert repo.run(["branch", "--list", "feat/failure"])[0].strip() == ""
    assert {row.id for row in await runtime.workspace_store.list()} == {source.id}
    assert (repo.root / "unfinished.txt").read_bytes() == b"source work remains\n"
    assert not list(tmp_path.glob(".cairnly-checkout-*"))


async def test_management_registration_failure_cleans_up_without_conditional_process_execution(
    project, tmp_path, monkeypatch
):
    runtime, source, repo = project
    marker = install_probe(repo, tmp_path, "process")
    command = repo.run(["config", "--get", "filter.probe.process"])[0].strip()
    conditional = tmp_path / "linked-config"
    repo.run(["config", "--file", str(conditional), "filter.probe.process", command])
    repo.run(["config", "--file", str(conditional), "filter.probe.required", "true"])
    repo.run(["config", "--remove-section", "filter.probe"])
    repo.run(
        [
            "config",
            f"includeIf.gitdir:{repo.common_dir.as_posix()}/worktrees/.path",
            str(conditional),
        ]
    )

    async def fail_registration(root, metadata):
        # Invalidate the checkout's stat cache without changing committed bytes,
        # so Git's internal removal status must consider clean conversion.
        tracked = Path(root) / "tracked.txt"
        current = tracked.stat()
        os.utime(tracked, ns=(current.st_atime_ns, current.st_mtime_ns + 2_000_000_000))
        raise RuntimeError("Test registration failed")

    monkeypatch.setattr(runtime.workspace_store, "create_worktree", fail_registration)
    destination = tmp_path / "failed"
    with pytest.raises(RuntimeError, match="registration failed"):
        await runtime.manager_thread.create_worktree(
            "test-user", source.id, name="Failure", branch="feat/failure", location=str(destination)
        )
    assert not marker.exists()
    assert not destination.exists()
    assert repo.run(["branch", "--list", "feat/failure"])[0].strip() == ""
    assert {row.id for row in await runtime.workspace_store.list()} == {source.id}


@pytest.mark.parametrize("kind", ["clean", "process", "fsmonitor"])
async def test_coordinator_inspection_skips_project_clean_filters_and_fsmonitor(
    project, tmp_path, kind
):
    runtime, source, repo = project
    marker = install_probe(repo, tmp_path, kind)
    # Matching length forces Git's clean conversion instead of its size shortcut.
    (repo.root / "tracked.txt").write_bytes(b"modified content!\n")
    result = await runtime.manager_thread.list_worktrees("test-user", source.id)
    assert not marker.exists(), f"Coordinator executed the configured {kind} program"
    assert result["worktrees"][0]["error"] is None
    assert result["worktrees"][0]["dirty"]["unstaged"] == 1
    repo.status(include_diff_stats=False)
    assert marker.exists()


async def test_management_git_uses_host_null_device_without_changing_project_config(
    project, tmp_path, monkeypatch
):
    _, _, repo = project
    marker = install_probe(repo, tmp_path, "fsmonitor")
    config = (repo.common_dir / "config").read_bytes()
    commands = []
    original = git_service.run_git

    def observed(root, args, **kwargs):
        commands.append(args)
        return original(root, args, **kwargs)

    monkeypatch.setattr(git_service, "run_git", observed)
    GitRepository(repo.root, management_only=True).status(include_diff_stats=False)
    assert not marker.exists()
    status = next(args for args in commands if "status" in args)
    assert f"core.hooksPath={os.devnull}" in status
    assert "core.fsmonitor=false" in status
    assert (repo.common_dir / "config").read_bytes() == config


@pytest.mark.parametrize("failure", ["command-error", "too-many-drivers", "invalid-name"])
async def test_management_git_fails_closed_when_filter_configuration_cannot_be_bounded(
    project, tmp_path, monkeypatch, failure
):
    _, _, repo = project
    marker = install_probe(repo, tmp_path, "fsmonitor")
    original = git_service.run_git

    def unreadable(root, args, **kwargs):
        if "--name-only" in args:
            if failure == "command-error":
                raise GitError("Test config enumeration unavailable")
            if failure == "invalid-name":
                return "unexpected.config\0", 0
            return "\0".join(f"filter.driver-{number}.clean" for number in range(200)) + "\0", 0
        return original(root, args, **kwargs)

    monkeypatch.setattr(git_service, "run_git", unreadable)
    with pytest.raises(GitError):
        GitRepository(repo.root, management_only=True).status(include_diff_stats=False)
    assert not marker.exists()


@pytest.mark.parametrize("reader", ["manager", "shared"])
@pytest.mark.parametrize("invalid", ["symlink", "oversized", "replacement"])
async def test_identity_reader_rejects_nonregular_or_replaced_markers(
    project, tmp_path, monkeypatch, reader, invalid
):
    runtime, source, _ = project
    created = await WorktreeLifecycle(runtime.workspace_store).create(
        source.id,
        {
            "workspaceName": "Identity",
            "branchName": "feat/identity",
            "location": str(tmp_path / "identity"),
        },
    )
    repo = GitRepository(created["workspaceRoot"])
    marker = repo.git_dir / "cairnly-worktree-id"
    target = tmp_path / "foreign-id"
    target.write_bytes(b"b" * 64)
    marker.write_bytes(b"a" * 64)
    if invalid == "oversized":
        marker.write_bytes(b"a" * 64 + b" " * 100)
    elif invalid == "symlink":
        marker.unlink()
        try:
            marker.symlink_to(target)
        except OSError as error:
            pytest.skip(f"Host cannot create a file symlink: {error}")
    else:
        original = Path.lstat
        swapped = False

        def replace_after_check(path, *args, **kwargs):
            nonlocal swapped
            result = original(path, *args, **kwargs)
            if path == marker and not swapped:
                swapped = True
                marker.unlink()
                try:
                    marker.symlink_to(target)
                except OSError as error:
                    pytest.skip(f"Host cannot create a file symlink: {error}")
            return result

        monkeypatch.setattr(Path, "lstat", replace_after_check)
    with pytest.raises((GitError, ValueError), match="identity"):
        (_incarnation if reader == "manager" else worktree_id)(repo)


@pytest.mark.skipif(os.name == "nt", reason="Windows has no POSIX FIFO filesystem node")
@pytest.mark.parametrize("reader", ["manager", "shared"])
async def test_identity_reader_rejects_fifo_without_blocking(project, tmp_path, reader):
    runtime, source, _ = project
    created = await WorktreeLifecycle(runtime.workspace_store).create(
        source.id,
        {
            "workspaceName": "Identity",
            "branchName": "feat/identity",
            "location": str(tmp_path / "identity"),
        },
    )
    repo = GitRepository(created["workspaceRoot"])
    marker = repo.git_dir / "cairnly-worktree-id"
    marker.unlink()
    os.mkfifo(marker)
    program = """
import sys
from local_runtime.git.service import GitError, GitRepository
from local_runtime.git.worktrees import worktree_id
from local_runtime.manager.worktrees import _incarnation
repo = GitRepository(sys.argv[1])
try:
    (_incarnation if sys.argv[2] == 'manager' else worktree_id)(repo)
except (GitError, ValueError):
    print('unavailable')
else:
    raise AssertionError('FIFO was treated as a regular identity marker')
"""
    result = subprocess.run(
        [sys.executable, "-c", program, str(repo.root), reader],
        cwd=Path(__file__).resolve().parents[2],
        capture_output=True,
        text=True,
        timeout=3,
        check=True,
    )
    assert result.stdout.strip() == "unavailable"


@pytest.mark.parametrize("reader", ["manager", "shared"])
async def test_identity_reader_accepts_a_regular_bounded_hex_id_without_writing(
    project, tmp_path, reader
):
    runtime, source, _ = project
    created = await WorktreeLifecycle(runtime.workspace_store).create(
        source.id,
        {
            "workspaceName": "Identity",
            "branchName": "feat/identity",
            "location": str(tmp_path / "identity"),
        },
    )
    repo = GitRepository(created["workspaceRoot"])
    marker = repo.git_dir / "cairnly-worktree-id"
    marker.write_bytes(b"a" * 64 + b"\n")
    before = marker.read_bytes()
    assert (_incarnation if reader == "manager" else worktree_id)(repo) == "a" * 64
    assert marker.read_bytes() == before
