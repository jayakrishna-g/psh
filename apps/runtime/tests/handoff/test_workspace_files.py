"""Project-folder hand-off between two hosts (two Runtime data roots)."""

from __future__ import annotations

import os
import tarfile
from io import BytesIO
from pathlib import Path

import pytest
from git import Repo
from local_runtime.git.service import GitRepository, run_git
from local_runtime.handoff.archive import HandoffError
from local_runtime.handoff.projects import MANAGED_DIR, HandoffProjects
from local_runtime.handoff.schemas import HandoffFilesExportRequest
from local_runtime.handoff.workspace_files import (
    FILES_PREFIX,
    GIT_BUNDLE,
    describe_project,
    pack_workspace,
    plan_destination,
    unpack_workspace,
)


def _git(root: Path, *args: str) -> str:
    return run_git(root, list(args))[0].rstrip()


@pytest.fixture
def mac(tmp_path: Path) -> HandoffProjects:
    return HandoffProjects(tmp_path / "data-mac")


@pytest.fixture
def devbox(tmp_path: Path) -> HandoffProjects:
    return HandoffProjects(tmp_path / "data-devbox")


@pytest.fixture
def repo(tmp_path: Path) -> GitRepository:
    root = tmp_path / "source" / "project"
    root.mkdir(parents=True)
    with Repo.init(root, initial_branch="main") as git_repo:
        with git_repo.config_writer() as config:
            config.set_value("user", "name", "Hand-off Test")
            config.set_value("user", "email", "handoff@example.test")
    repo = GitRepository(root)
    (root / ".gitignore").write_text("build/\n*.log\n")
    (root / "src").mkdir()
    (root / "src" / "app.py").write_text("print('v1')\n")
    (root / "README.md").write_text("# Project\n")
    repo.commit("initial", all_files=True)
    return repo


def _handoff(source: Path, source_projects: HandoffProjects, target_projects: HandoffProjects,
             *, include_ignored: bool = False):
    """Describe on the source, plan on the target, pack, unpack — as Desktop does."""

    info = describe_project(str(source), source_projects)
    plan = plan_destination(
        target_projects, info.project_id, info.name, info.git.root_commits if info.git else None
    )
    archive = source_projects.managed_root.parent / f"archive-{plan.mode}-{os.urandom(4).hex()}.tar.gz"
    archive.parent.mkdir(parents=True, exist_ok=True)
    pack_workspace(
        str(source),
        HandoffFilesExportRequest(
            mode=plan.mode, include_ignored=include_ignored, known_commits=plan.known_commits
        ),
        archive,
        source_projects,
    )
    return plan, archive, unpack_workspace(archive, target_projects, plan.mode)


def test_first_handoff_copies_the_checkout_into_a_managed_folder(repo, mac, devbox):
    root = repo.root
    (root / "src" / "app.py").write_text("print('v2')\n")  # modified, unstaged
    (root / "notes.txt").write_text("untracked\n")  # untracked, not ignored
    (root / "build").mkdir()
    (root / "build" / "out.bin").write_text("ignored\n")
    (root / "debug.log").write_text("ignored\n")

    plan, _, result = _handoff(root, mac, devbox)

    project_id = describe_project(str(root), mac).project_id
    destination = devbox.managed_root / project_id / "project"
    assert plan.mode == "create" and plan.origin is False
    assert plan.path == str(destination)
    assert result.workspace_root == str(destination)
    assert result.files == 4  # .gitignore, README.md, src/app.py, notes.txt
    assert result.branch == "main"
    assert result.head == repo.head_commit()
    assert (destination / "src" / "app.py").read_text() == "print('v2')\n"
    assert (destination / "notes.txt").read_text() == "untracked\n"
    assert not (destination / "build").exists()
    assert not (destination / "debug.log").exists()
    assert _git(destination, "rev-parse", "HEAD") == repo.head_commit()
    assert _git(destination, "symbolic-ref", "--short", "HEAD") == "main"
    status = _git(destination, "status", "--porcelain")
    assert " M src/app.py" in status
    assert "?? notes.txt" in status
    # Nothing is left beside the copy.
    assert sorted(path.name for path in destination.parent.iterdir()) == ["project"]


def test_a_project_keeps_its_id_and_comes_back_to_the_same_folder(repo, mac, devbox):
    first = describe_project(str(repo.root), mac)
    assert describe_project(str(repo.root), mac).project_id == first.project_id
    assert first.git is not None and first.git.root_commits == [repo.head_commit()]

    plan, _, _ = _handoff(repo.root, mac, devbox)
    again = plan_destination(devbox, first.project_id, first.name, first.git.root_commits)

    assert again.mode == "update"
    assert again.path == plan.path
    assert again.origin is False
    home = plan_destination(mac, first.project_id, first.name, first.git.root_commits)
    assert home.mode == "update" and home.origin is True and home.path == str(repo.root)


def test_ignored_files_come_along_on_request(repo, mac, devbox):
    (repo.root / "build").mkdir()
    (repo.root / "build" / "out.bin").write_text("artifact\n")

    plan, _, _ = _handoff(repo.root, mac, devbox, include_ignored=True)

    destination = Path(plan.path)
    assert (destination / "build" / "out.bin").read_text() == "artifact\n"
    assert _git(destination, "rev-parse", "HEAD") == repo.head_commit()


def test_a_linked_worktree_becomes_a_standalone_repository(repo, tmp_path, mac, devbox):
    linked = tmp_path / "source" / "feature"
    repo.run(["worktree", "add", "-b", "feature", str(linked)])
    (linked / "feature.py").write_text("print('feature')\n")
    run_git(linked, ["add", "feature.py"])
    run_git(linked, ["commit", "-m", "feature work"])
    (linked / "wip.py").write_text("wip\n")
    run_git(linked, ["add", "wip.py"])  # staged in the worktree's own index
    feature_head = _git(linked, "rev-parse", "HEAD")

    plan, _, result = _handoff(linked, mac, devbox)

    destination = Path(plan.path)
    assert destination.name == "feature"
    assert result.branch == "feature"
    assert (destination / ".git").is_dir()
    assert not (destination / ".git" / "worktrees").exists()
    assert _git(destination, "rev-parse", "HEAD") == feature_head
    assert _git(destination, "symbolic-ref", "--short", "HEAD") == "feature"
    assert "A  wip.py" in _git(destination, "status", "--porcelain")
    # The main repository's branch and history came along too.
    assert _git(destination, "rev-parse", "main") == repo.head_commit()
    assert _git(destination, "config", "--bool", "core.bare") == "false"


def test_hand_back_sends_only_new_commits_and_mirrors_the_tree(repo, mac, devbox):
    original = repo.root
    plan, _, _ = _handoff(original, mac, devbox)
    remote = Path(plan.path)

    # Work continues on the other machine.
    (remote / "src" / "app.py").write_text("print('remote')\n")
    run_git(remote, ["rm", "-q", "README.md"])
    (remote / "src" / "new.py").write_text("new\n")
    run_git(remote, ["add", "-A"])
    run_git(remote, ["commit", "-q", "-m", "remote work"])
    (remote / "scratch.txt").write_text("uncommitted\n")
    remote_head = _git(remote, "rev-parse", "HEAD")

    back, archive, result = _handoff(remote, devbox, mac)

    with tarfile.open(archive, "r:gz") as tar:
        names = tar.getnames()
    assert GIT_BUNDLE in names
    assert not any(name.startswith(f"{FILES_PREFIX}.git/") for name in names)
    assert back.mode == "update" and back.origin is True
    assert result.workspace_root == str(original)
    assert result.head == remote_head
    assert result.deleted == 1
    assert result.backups == []
    assert _git(original, "rev-parse", "HEAD") == remote_head
    assert _git(original, "symbolic-ref", "--short", "HEAD") == "main"
    assert not (original / "README.md").exists()
    assert (original / "src" / "new.py").read_text() == "new\n"
    assert (original / "src" / "app.py").read_text() == "print('remote')\n"
    assert _git(original, "status", "--porcelain") == "?? scratch.txt"


def test_hand_back_without_new_commits_sends_no_bundle(repo, mac, devbox):
    plan, _, _ = _handoff(repo.root, mac, devbox)
    remote = Path(plan.path)
    (remote / "README.md").write_text("edited remotely\n")

    _, archive, result = _handoff(remote, devbox, mac)

    with tarfile.open(archive, "r:gz") as tar:
        assert GIT_BUNDLE not in tar.getnames()
    assert result.head == repo.head_commit()
    assert (repo.root / "README.md").read_text() == "edited remotely\n"
    assert _git(repo.root, "status", "--porcelain") == " M README.md"


def test_hand_back_keeps_diverged_commits_and_uncommitted_work(repo, mac, devbox):
    original = repo.root
    plan, _, _ = _handoff(original, mac, devbox)
    remote = Path(plan.path)
    (remote / "remote.txt").write_text("remote\n")
    run_git(remote, ["add", "remote.txt"])
    run_git(remote, ["commit", "-q", "-m", "remote"])
    # Meanwhile the original moved on and has local edits too.
    (original / "local.txt").write_text("local\n")
    repo.commit("local", all_files=True)
    local_head = repo.head_commit()
    (original / "README.md").write_text("local edit\n")

    _, _, result = _handoff(remote, devbox, mac)

    assert len(result.backups) == 2
    uncommitted, diverged = sorted(result.backups, key=lambda ref: not ref.endswith("uncommitted"))
    assert uncommitted.endswith("/uncommitted")
    assert diverged.endswith("/main")
    assert _git(original, "rev-parse", diverged) == local_head
    assert "local edit" in _git(original, "show", f"{uncommitted}:README.md")
    assert _git(original, "rev-parse", "HEAD") == _git(remote, "rev-parse", "HEAD")
    assert not (original / "local.txt").exists()


def test_hand_back_refuses_a_branch_checked_out_in_another_worktree(repo, tmp_path, mac, devbox):
    plan, _, _ = _handoff(repo.root, mac, devbox)
    remote = Path(plan.path)
    run_git(remote, ["checkout", "-q", "-b", "feature"])
    (remote / "f.txt").write_text("f\n")
    run_git(remote, ["add", "f.txt"])
    run_git(remote, ["commit", "-q", "-m", "feature"])
    repo.run(["worktree", "add", "-q", str(tmp_path / "other"), "-b", "feature"])

    with pytest.raises(HandoffError) as error:
        _handoff(remote, devbox, mac)

    assert error.value.code == "handoff_branch_in_use"
    assert _git(repo.root, "symbolic-ref", "--short", "HEAD") == "main"


def _plain_project(tmp_path: Path) -> Path:
    source = tmp_path / "plain" / "notes"
    (source / "nested" / "empty").mkdir(parents=True)
    (source / "nested" / "file.txt").write_text("hello\n")
    (source / "a.txt").write_text("a original\n")
    (source / "b.txt").write_text("b original\n")
    (source / "run.sh").write_text("#!/bin/sh\n")
    os.chmod(source / "run.sh", 0o755)
    return source


def _age(path: Path, seconds: int = 120) -> None:
    """Make a file look older than the transfer, as it would be in practice."""

    info = path.stat()
    os.utime(path, (info.st_atime - seconds, info.st_mtime - seconds))


def test_plain_folders_copy_everything(tmp_path, mac, devbox):
    source = _plain_project(tmp_path)

    plan, _, result = _handoff(source, mac, devbox)

    destination = Path(plan.path)
    assert destination.name == "notes"
    assert result.files == 4
    assert (destination / "nested" / "file.txt").read_text() == "hello\n"
    assert (destination / "nested" / "empty").is_dir()
    assert os.stat(destination / "run.sh").st_mode & 0o111


def test_plain_folder_round_trip_mirrors_and_backs_up_local_changes(tmp_path, mac, devbox):
    source = _plain_project(tmp_path)
    for path in source.rglob("*"):
        if path.is_file():
            _age(path)
    plan, _, _ = _handoff(source, mac, devbox)
    remote = Path(plan.path)

    # The other machine edits, deletes and adds files.
    (remote / "a.txt").write_text("a edited on devbox\n")
    (remote / "b.txt").unlink()
    (remote / "d.txt").write_text("new on devbox\n")
    # Here, someone edited a file after the hand-off and added another.
    (source / "nested" / "file.txt").write_text("edited here after hand-off\n")
    (source / "local-only.txt").write_text("mine\n")

    back, _, result = _handoff(remote, devbox, mac)

    assert back.mode == "update" and back.origin is True
    assert result.workspace_root == str(source)
    assert (source / "a.txt").read_text() == "a edited on devbox\n"
    assert not (source / "b.txt").exists()
    assert (source / "d.txt").read_text() == "new on devbox\n"
    assert (source / "nested" / "file.txt").read_text() == "hello\n"
    assert (source / "local-only.txt").read_text() == "mine\n"
    assert result.deleted == 1
    assert len(result.backups) == 1
    backup = Path(result.backups[0])
    assert backup.is_relative_to(mac.managed_root.parent / "handoff" / "backups")
    assert (backup / "nested" / "file.txt").read_text() == "edited here after hand-off\n"
    # Unchanged files were not backed up.
    assert not (backup / "a.txt").exists()

    # Handing it out again updates the same copy on devbox.
    again, _, _ = _handoff(source, mac, devbox)
    assert again.mode == "update" and again.path == str(remote)
    assert (remote / "local-only.txt").read_text() == "mine\n"


def test_a_project_that_changed_kind_gets_a_fresh_copy(tmp_path, mac, devbox):
    source = _plain_project(tmp_path)
    plan, _, _ = _handoff(source, mac, devbox)
    with Repo.init(source, initial_branch="main") as git_repo:
        with git_repo.config_writer() as config:
            config.set_value("user", "name", "Hand-off Test")
            config.set_value("user", "email", "handoff@example.test")
        git_repo.git.add(A=True)
        git_repo.git.commit(m="now under git")

    again, _, _ = _handoff(source, mac, devbox)

    assert again.mode == "create"
    assert again.path == f"{plan.path}-2"
    assert (Path(again.path) / ".git").is_dir()
    assert (Path(plan.path) / "a.txt").exists(), "the earlier copy is left alone"


def test_transfers_of_one_project_are_serialized(tmp_path, mac):
    with mac.locked("hp_0123456789abcdef"):
        with pytest.raises(HandoffError) as error:
            with mac.locked("hp_0123456789abcdef"):
                pass
    assert error.value.code == "handoff_project_busy"
    with mac.locked("hp_0123456789abcdef"):
        pass


def _archive(tmp_path: Path, manifest: bytes, members: list[tuple[tarfile.TarInfo, bytes | None]]) -> Path:
    archive = tmp_path / f"crafted-{os.urandom(4).hex()}.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        info = tarfile.TarInfo("handoff-files.json")
        info.size = len(manifest)
        tar.addfile(info, BytesIO(manifest))
        for member, data in members:
            tar.addfile(member, BytesIO(data) if data is not None else None)
    return archive


def test_unpack_skips_links_that_escape_the_destination(tmp_path, devbox):
    manifest = (
        b'{"format": "cairnly.handoff-files/v1", "mode": "create", "project_id": "hp_0123456789abcdef",'
        b' "name": "evil", "git": {"kind": "none"}}'
    )
    link = tarfile.TarInfo(f"{FILES_PREFIX}escape")
    link.type = tarfile.SYMTYPE
    link.linkname = "/etc/passwd"
    traversal = tarfile.TarInfo(f"{FILES_PREFIX}../outside.txt")
    traversal.size = 1
    ok = tarfile.TarInfo(f"{FILES_PREFIX}ok.txt")
    ok.size = 2
    archive = _archive(tmp_path, manifest, [(link, None), (traversal, b"x"), (ok, b"ok")])

    result = unpack_workspace(archive, devbox, "create")

    destination = Path(result.workspace_root)
    assert destination == devbox.managed_root / "hp_0123456789abcdef" / "evil"
    assert (destination / "ok.txt").read_text() == "ok"
    assert not os.path.lexists(destination / "escape")
    assert not (destination.parent / "outside.txt").exists()
    assert result.files == 1
    assert len(result.warnings) == 2


@pytest.mark.parametrize(
    ("manifest", "code"),
    [
        (b'{"format": "something-else"}', "handoff_archive_unsupported"),
        (b'{"format": "cairnly.handoff-files/v1", "project_id": "../x", "name": "x", "git": {"kind": "none"}}',
         "handoff_archive_invalid"),
    ],
)
def test_unpack_rejects_unknown_or_invalid_archives(tmp_path, devbox, manifest, code):
    with pytest.raises(HandoffError) as error:
        unpack_workspace(_archive(tmp_path, manifest, []), devbox, "create")

    assert error.value.code == code
    assert not devbox.managed_root.exists()


def test_import_refuses_a_mode_the_destination_no_longer_matches(tmp_path, mac, devbox):
    source = _plain_project(tmp_path)
    info = describe_project(str(source), mac)
    archive = tmp_path / "files.tar.gz"
    pack_workspace(str(source), HandoffFilesExportRequest(mode="update"), archive, mac)

    with pytest.raises(HandoffError) as error:
        unpack_workspace(archive, devbox, "update")

    assert error.value.code == "handoff_destination_changed"
    assert not (devbox.managed_root / info.project_id).exists()


def test_hand_back_backs_up_untracked_files_it_overwrites(repo, mac, devbox):
    original = repo.root
    (original / "notes.txt").write_text("untracked original\n")
    plan, _, _ = _handoff(original, mac, devbox)
    remote = Path(plan.path)
    (remote / "notes.txt").write_text("edited on devbox\n")
    (original / "notes.txt").write_text("edited here after the hand-off\n")
    (original / "ignored.log").write_text("local log\n")  # ignored and not incoming: untouched

    _, _, result = _handoff(remote, devbox, mac)

    assert (original / "notes.txt").read_text() == "edited on devbox\n"
    folders = [Path(entry) for entry in result.backups if not entry.startswith("refs/")]
    assert len(folders) == 1
    assert (folders[0] / "notes.txt").read_text() == "edited here after the hand-off\n"
    assert (original / "ignored.log").read_text() == "local log\n"


def _held_plain_project(projects: HandoffProjects, project_id: str) -> Path:
    from local_runtime.handoff.projects import HandoffProject

    destination = projects.new_managed_path(project_id, "proj")
    destination.mkdir(parents=True)
    (destination / "keep.txt").write_text("keep\n")
    projects.save(HandoffProject(project_id=project_id, path=str(destination), origin=False, synced={}))
    return destination


def test_update_never_touches_paths_outside_the_destination(tmp_path, devbox):
    project_id = "hp_00000000000000aa"
    destination = _held_plain_project(devbox, project_id)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "x").write_text("must survive\n")
    (destination / "link").symlink_to(outside, target_is_directory=True)
    victim = destination.parent / "victim.txt"
    victim.write_text("must survive\n")
    manifest = (
        b'{"format": "cairnly.handoff-files/v1", "mode": "update", "project_id": "%s", "name": "proj",'
        b' "git": {"kind": "none"}}' % project_id.encode()
    )
    climbing_dir = tarfile.TarInfo(f"{FILES_PREFIX}../victim.txt")
    climbing_dir.type = tarfile.DIRTYPE
    climbing_file = tarfile.TarInfo(f"{FILES_PREFIX}../escape.txt")
    climbing_file.size = 1
    through_link_dir = tarfile.TarInfo(f"{FILES_PREFIX}link/x")
    through_link_dir.type = tarfile.DIRTYPE
    through_link_file = tarfile.TarInfo(f"{FILES_PREFIX}link/y")
    through_link_file.size = 1
    archive = _archive(tmp_path, manifest, [
        (climbing_dir, None), (climbing_file, b"x"), (through_link_dir, None), (through_link_file, b"y"),
    ])

    result = unpack_workspace(archive, devbox, "update")

    assert victim.read_text() == "must survive\n"
    assert not (destination.parent / "escape.txt").exists()
    assert (outside / "x").read_text() == "must survive\n"
    assert not (outside / "y").exists()
    assert (destination / "keep.txt").exists()
    assert len(result.warnings) == 4


def test_plain_folder_detects_edits_within_the_same_second(tmp_path, mac, devbox):
    source = _plain_project(tmp_path)
    for path in source.rglob("*"):
        if path.is_file():
            _age(path)
    plan, _, _ = _handoff(source, mac, devbox)
    remote = Path(plan.path)
    (remote / "a.txt").write_text("a edited on devbox\n")
    # A same-size edit here whose time differs from the recorded one by
    # less than a second.
    recorded = mac.load(describe_project(str(source), mac).project_id).synced["a.txt"]
    (source / "a.txt").write_text("a ORIGINAL\n")
    assert (source / "a.txt").stat().st_size == recorded[0]
    os.utime(source / "a.txt", ns=(recorded[1] + 1, recorded[1] + 1))

    _, _, result = _handoff(remote, devbox, mac)

    assert len(result.backups) == 1
    assert (Path(result.backups[0]) / "a.txt").read_text() == "a ORIGINAL\n"


def _repo_with_submodule(tmp_path: Path) -> Path:
    lib = tmp_path / "sub-src" / "lib"
    lib.mkdir(parents=True)
    with Repo.init(lib, initial_branch="main") as git_repo:
        with git_repo.config_writer() as config:
            config.set_value("user", "name", "Hand-off Test")
            config.set_value("user", "email", "handoff@example.test")
    (lib / "lib.txt").write_text("lib\n")
    run_git(lib, ["add", "-A"])
    run_git(lib, ["commit", "-q", "-m", "lib"])
    app = tmp_path / "sub-src" / "app"
    app.mkdir()
    with Repo.init(app, initial_branch="main") as git_repo:
        with git_repo.config_writer() as config:
            config.set_value("user", "name", "Hand-off Test")
            config.set_value("user", "email", "handoff@example.test")
    (app / "a.txt").write_text("a\n")
    run_git(app, ["add", "-A"])
    run_git(app, ["commit", "-q", "-m", "app"])
    run_git(app, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", str(lib), "sub"])
    run_git(app, ["commit", "-q", "-m", "add sub"])
    return app


def test_submodules_travel_with_a_full_copy(tmp_path, mac, devbox):
    app = _repo_with_submodule(tmp_path)

    plan, _, result = _handoff(app, mac, devbox)

    destination = Path(plan.path)
    assert _git(destination / "sub", "status", "--porcelain") == ""
    assert _git(destination, "status", "--porcelain") == ""
    assert not any("Submodule" in warning for warning in result.warnings)


def test_submodules_of_a_linked_worktree_arrive_as_files_with_a_warning(tmp_path, mac, devbox):
    app = _repo_with_submodule(tmp_path)
    worktree = tmp_path / "sub-src" / "wt"
    run_git(app, ["worktree", "add", "-q", "-b", "feature", str(worktree)])
    run_git(worktree, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"])

    plan, _, result = _handoff(worktree, mac, devbox)

    destination = Path(plan.path)
    assert (destination / "sub" / "lib.txt").read_text() == "lib\n"
    assert not os.path.lexists(destination / "sub" / ".git"), "no dangling pointer"
    assert any("Submodule sub was copied without its repository" in warning for warning in result.warnings)


def test_an_update_keeps_the_destination_submodule_repository(tmp_path, mac, devbox):
    app = _repo_with_submodule(tmp_path)
    plan, _, _ = _handoff(app, mac, devbox)
    destination = Path(plan.path)
    pointer = (destination / "sub" / ".git").read_text()
    (app / "a.txt").write_text("changed\n")

    _, archive, result = _handoff(app, mac, devbox)

    with tarfile.open(archive, "r:gz") as tar:
        assert f"{FILES_PREFIX}sub/.git" not in tar.getnames()
    assert (destination / "sub" / ".git").read_text() == pointer
    assert any("Submodule sub keeps the destination's own repository" in warning for warning in result.warnings)


def test_staging_prunes_archives_left_by_interrupted_transfers(tmp_path):
    from local_runtime.handoff.archive import STALE_ARCHIVE_SECONDS, staging_dir

    directory = staging_dir(tmp_path)
    stale = directory / "files-old.tar.gz"
    fresh = directory / "files-new.tar.gz"
    stale.write_bytes(b"x")
    fresh.write_bytes(b"y")
    old = stale.stat().st_mtime - STALE_ARCHIVE_SECONDS - 60
    os.utime(stale, (old, old))
    managed = tmp_path / MANAGED_DIR / "hp_0123456789abcdef" / "project"
    managed.mkdir(parents=True)
    os.utime(managed, (old, old))

    staging_dir(tmp_path)

    assert not stale.exists()
    assert fresh.exists()
    assert managed.exists(), "handed-off projects are never pruned"
