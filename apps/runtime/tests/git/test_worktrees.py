import os
import shutil
from pathlib import Path

import pytest
from local_runtime.git.service import GitError, GitRepository
from local_runtime.git.worktrees import GitWorktrees, safe_segment


@pytest.fixture
def trees(repo, tmp_path):
    (repo.root / "base").write_text("base\n")
    repo.commit("initial", all_files=True)
    return GitWorktrees(repo, home=tmp_path / "home")


def test_create_list_remove_and_same_family_from_nested_worktree(trees):
    created = trees.create_workspace_tree({"workspaceName": "First", "branchName": "first"})
    assert created["locked"]
    assert created["branch"] == "first"
    assert Path(created["path"]).parent.parent.name == "worktrees"
    nested = GitWorktrees(GitRepository(created["path"]), trees.home)
    assert nested.managed_path("Second").parent == Path(created["path"]).parent
    trees.unlock(created["path"], created["creationId"])
    trees.remove(created["path"])
    assert not Path(created["path"]).exists()
    assert len(trees.list()) == 1


def test_existing_branch_attach_and_owned_rollback(trees):
    trees.repo.create_branch("existing")
    created = trees.create_workspace_tree(
        {"workspaceName": "Existing", "branchName": "existing", "allowExistingBranch": True}
    )
    assert not created["createdBranch"]
    trees.rollback(created, False)
    assert "existing" in trees.repo.branches()["branches"]
    created = trees.create_workspace_tree({"workspaceName": "New", "branchName": "new"})
    trees.rollback(created, True)
    assert "new" not in trees.repo.branches()["branches"]


def test_ignored_files_lock_and_main_repository_are_protected(trees):
    created = trees.create_workspace_tree({"workspaceName": "Protected", "branchName": "protected"})
    with pytest.raises(GitError):
        trees.remove(created["path"], force=True)
    trees.unlock(created["path"], created["creationId"])
    target = GitRepository(created["path"])
    (target.root / ".gitignore").write_text("secret\n")
    target.commit("ignore secret", all_files=True)
    (target.root / "secret").write_text("important")
    target.run(["config", "status.showUntrackedFiles", "no"])
    with pytest.raises(GitError, match="ignored"):
        trees.remove(created["path"])
    assert (target.root / "secret").read_text() == "important"
    with pytest.raises(ValueError):
        trees.remove(str(trees.repo.root), True, True)


def test_branch_or_lock_changes_during_creation_preserve_worktree(trees):
    created = trees.create_workspace_tree({"workspaceName": "Owner", "branchName": "owner"})
    trees.unlock(created["path"], created["creationId"])
    trees.repo.run(["worktree", "lock", "--reason", "external owner", created["path"]])
    with pytest.raises(GitError, match="ownership changed"):
        trees.rollback(created, True)
    assert Path(created["path"]).is_dir()
    assert "owner" in trees.repo.branches()["branches"]


def test_failed_add_rolls_back_only_reserved_directory_and_owned_branch(
    trees, monkeypatch, tmp_path
):
    original = trees.repo.run

    def fail(args, **kwargs):
        if args[:2] == ["worktree", "add"]:
            raise GitError("simulated checkout failure")
        return original(args, **kwargs)

    monkeypatch.setattr(trees.repo, "run", fail)
    destination = tmp_path / "failed"
    with pytest.raises(GitError, match="checkout failure"):
        trees.create(str(destination), "failed")
    assert not destination.exists()
    assert "failed" not in trees.repo.branches()["branches"]


def test_failed_creation_does_not_remove_concurrent_files(trees, monkeypatch, tmp_path):
    original = trees.repo.run
    destination = tmp_path / "concurrent"

    def fail(args, **kwargs):
        if args[:2] == ["worktree", "add"]:
            (destination / "user-file").write_text("keep")
            raise GitError("simulated checkout failure")
        return original(args, **kwargs)

    monkeypatch.setattr(trees.repo, "run", fail)
    with pytest.raises(GitError, match="rollback was incomplete"):
        trees.create(str(destination), "concurrent")
    assert (destination / "user-file").read_text() == "keep"


def test_successful_add_survives_failed_list_enrichment(trees, monkeypatch, tmp_path):
    original = trees.list
    calls = 0

    def fail_second():
        nonlocal calls
        calls += 1
        if calls == 2:
            raise GitError("list unavailable")
        return original()

    monkeypatch.setattr(trees, "list", fail_second)
    result = trees.create(str(tmp_path / "created"), "created")
    assert Path(result["path"]).is_dir()
    assert result["branch"] == "created"
    assert result["head"] == trees.repo.head_commit()


def test_validation_happens_before_reservation(trees, tmp_path):
    destination = tmp_path / "invalid"
    with pytest.raises((ValueError, GitError)):
        trees.create(str(destination), "HEAD")
    assert not destination.exists()
    with pytest.raises(ValueError):
        trees.create(str(trees.repo.common_dir / "bad"), "bad")
    with pytest.raises(ValueError):
        trees.create_workspace_tree(
            {
                "workspaceName": "Bad",
                "branchName": "bad",
                "location": str(tmp_path / "missing/leaf"),
            }
        )


def test_managed_path_refuses_symlink_redirect(trees, tmp_path):
    parent = trees.managed_path("bad").parent
    parent.parent.mkdir(parents=True)
    parent.symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        trees.create_workspace_tree({"workspaceName": "Bad", "branchName": "bad"})
    assert not (tmp_path / "Bad").exists()


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("CON.txt", "_CON.txt"),
        ("foo///bar", "foo-bar"),
        ("...", "worktree"),
        ("élève", "e\u0301le\u0300ve"),
    ],
)
def test_managed_segment_matches_existing_desktop_paths(value, expected):
    assert safe_segment(value) == expected


def test_managed_paths_are_deterministic_host_local_and_separate_same_named_repositories(
    trees, tmp_path
):
    from local_runtime.git.service import GitRepository, run_git

    name = "My workspace: one"
    first = trees.managed_path(name)
    assert first == trees.managed_path(name)
    assert first.name == "My workspace- one"
    assert first.parent.parent == trees.home / ".cairnly-workspaces" / "worktrees"
    second_repo = tmp_path / "another" / trees.repo.root.name
    second_repo.parent.mkdir()
    run_git(tmp_path, ["init", "--", str(second_repo)])
    second = GitWorktrees(GitRepository(second_repo), trees.home).managed_path(name)
    assert first != second


def test_managed_repository_and_workspace_segments_both_honor_byte_limit(trees, monkeypatch):
    # Exercise naming independently of the host's total-path limit (MAX_PATH
    # on Windows). Creating an oversized source directory is not needed here.
    root = trees.repo.root.parent / ("repository-" * 20)
    monkeypatch.setattr(trees, "list", lambda: [{"path": str(root), "bare": False}])
    path = trees.managed_path("工作区" * 100)
    assert len(path.name.encode()) <= 120
    assert len(path.parent.name.encode()) <= 120


def test_worktree_identity_survives_pointer_metadata_change_but_not_recreation(trees):
    from local_runtime.git.worktrees import worktree_id

    created = trees.create_workspace_tree({"workspaceName": "Identity", "branchName": "identity"})
    trees.unlock(created["path"], created["creationId"])
    target = GitRepository(created["path"])
    original = worktree_id(target)
    assert (target.git_dir / "cairnly-worktree-id").read_text() == original
    pointer = target.root / ".git"
    pointer.chmod(pointer.stat().st_mode ^ 0o100)
    assert worktree_id(target) == original
    trees.remove(created["path"])
    trees.repo.run(["worktree", "add", created["path"], "identity"])
    assert worktree_id(GitRepository(created["path"])) != original


@pytest.mark.parametrize("ending", [b"", b"\n", b"\r\n"])
def test_worktree_marker_line_endings_preserve_checkout_identity(trees, ending):
    from local_runtime.git.worktrees import worktree_id

    created = trees.create_workspace_tree({"workspaceName": "Line endings", "branchName": "line-endings"})
    repo = GitRepository(created["path"])
    original = worktree_id(repo)
    (repo.git_dir / "cairnly-worktree-id").write_bytes(original.encode("ascii") + ending)
    assert worktree_id(repo) == original


@pytest.mark.parametrize("ids_agree", [True, False], ids=["posix", "windows"])
def test_handle_file_ids_are_only_compared_with_path_ids_where_they_agree(trees, monkeypatch, ids_agree):
    """Windows can report a handle's file ID differently from the path's
    (128-bit ReFS IDs, network volumes); that alone must not fail worktree reads."""
    from types import SimpleNamespace

    import local_runtime.git.worktrees as worktrees_module

    created = trees.create_workspace_tree({"workspaceName": "File ids", "branchName": "file-ids"})
    repo = GitRepository(created["path"])
    original = worktrees_module.worktree_id(repo)
    real_fstat = os.fstat

    def handle_stat(descriptor):
        value = real_fstat(descriptor)
        return SimpleNamespace(
            st_mode=value.st_mode, st_size=value.st_size, st_dev=value.st_dev,
            st_ino=value.st_ino + 2**64, st_ctime_ns=value.st_ctime_ns,
        )

    monkeypatch.setattr(worktrees_module, "_PATH_AND_HANDLE_IDS_AGREE", ids_agree)
    monkeypatch.setattr(worktrees_module.os, "fstat", handle_stat)
    if ids_agree:
        with pytest.raises(GitError, match="Invalid worktree identity marker"):
            worktrees_module.worktree_id(repo)
    else:
        assert worktrees_module.worktree_id(repo) == original


def test_worktree_listing_parses_porcelain_without_nul_separators(trees):
    """Git 2.34 (Ubuntu 22.04) has no ``worktree list -z``; parse the newline form."""
    sample = (
        "worktree /repo\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n\n"
        "worktree /repo-feature\nHEAD 2222222222222222222222222222222222222222\ndetached\n"
        "locked cairnly-worktree-create:reason\nprunable gitdir file points to non-existent location\n\n"
    )
    trees.repo.run = lambda args, **kwargs: ("", 129) if "-z" in args else (sample, 0)
    main, linked = trees.list()
    assert main["branch"] == "main" and not main["detached"] and not main["locked"]
    assert linked["detached"] and linked["locked"] and linked["prunable"]
    assert linked["lockReason"] == "cairnly-worktree-create:reason"
    assert linked["pruneReason"].startswith("gitdir file")


@pytest.mark.parametrize("legacy", [False, True])
def test_listing_preserves_unicode_separators_and_quoted_lock_reasons(trees, legacy):
    target = trees.repo.root.parent / "feature\u2028name"
    trees.repo.run(["worktree", "add", "-b", "special", str(target)])
    reason = 'portable\tdisk\n中文 "quoted" \\ backup'
    trees.repo.run(["worktree", "lock", "--reason", reason, str(target)])
    run = trees.repo.run
    if legacy:
        # Exercise real Git's legacy output; only emulate the unsupported option.
        trees.repo.run = lambda args, **kwargs: ("", 129) if "-z" in args else run(args, **kwargs)
    entries = trees.list()
    linked = next(item for item in entries if item["path"] == str(target.resolve()))
    assert linked["lockReason"] == reason
    assert linked["branch"] == "special"
    assert len(entries) == 2


@pytest.mark.skipif(os.name == "nt", reason="Windows paths cannot contain newlines")
def test_modern_listing_preserves_external_newline_paths(trees):
    _, code = trees.repo.run(["worktree", "list", "--porcelain", "-z"], allowed=(0, 129))
    if code == 129:
        pytest.skip("NUL-delimited worktree listing requires Git 2.36+")
    target = trees.repo.root.parent / "external\nworktree"
    trees.repo.run(["worktree", "add", "-b", "external", str(target)])
    assert str(target.resolve()) in [item["path"] for item in trees.list()]


@pytest.mark.skipif(os.name == "nt", reason="Windows paths cannot contain newlines")
def test_legacy_listing_rejects_ambiguous_external_newline_paths(trees):
    target = trees.repo.root.parent / "external\nworktree"
    trees.repo.run(["worktree", "add", "-b", "external", str(target)])
    run = trees.repo.run
    trees.repo.run = lambda args, **kwargs: ("", 129) if "-z" in args else run(args, **kwargs)
    with pytest.raises(GitError, match="line break"):
        trees.list()


def test_legacy_listing_ignores_non_registration_files(trees):
    trees.repo.run(["worktree", "add", "-b", "linked", str(trees.repo.root.parent / "linked")])
    (trees.repo.common_dir / "worktrees" / "README").write_text("not a registration")
    run = trees.repo.run
    trees.repo.run = lambda args, **kwargs: ("", 129) if "-z" in args else run(args, **kwargs)
    assert len(trees.list()) == 2


def test_prune_clears_a_deleted_folder_and_names_what_it_dropped(trees):
    """A pruned registration frees its path again, and the report says so.

    The report is asserted because its only consumer is a log line: ``-v``
    writes to stderr, so reading stdout alone returns nothing and logs that
    nothing was dropped on exactly the run that dropped something.
    """
    created = trees.create_workspace_tree({"workspaceName": "Gone", "branchName": "gone"})
    path = Path(created["path"])
    trees.unlock(str(path), created["creationId"])
    shutil.rmtree(path)
    # Still registered, so the path cannot be used again until it is pruned.
    assert str(path.resolve()) in [item["path"] for item in trees.list()]

    dropped = trees.prune()

    assert dropped, "prune reported nothing after pruning a deleted checkout"
    assert any(path.name in line for line in dropped)
    assert str(path.resolve()) not in [item["path"] for item in trees.list()]


def test_prune_reports_nothing_when_every_checkout_is_live(trees):
    """So an empty report means "nothing went", not "stdout was read"."""
    trees.create_workspace_tree({"workspaceName": "Live", "branchName": "live"})
    assert trees.prune() == []
