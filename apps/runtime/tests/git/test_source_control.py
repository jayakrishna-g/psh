import pytest
from local_runtime.git.service import GitError, GitRepository, run_git


def seed(repo):
    (repo.root / "file.txt").write_text("first\n")
    repo.commit("initial", all_files=True)


def test_staged_and_unstaged_diffs_show_distinct_versions(repo):
    seed(repo)
    (repo.root / "file.txt").write_text("staged\n")
    repo.stage(["file.txt"])
    (repo.root / "file.txt").write_text("working\n")
    staged = repo.file_patch("file.txt", "M", area="staged")["patch"]
    unstaged = repo.file_patch("file.txt", "M", area="unstaged")["patch"]
    assert "+staged" in staged and "working" not in staged
    assert "-staged" in unstaged and "+working" in unstaged
    repo.discard([{"path": "file.txt", "status": "M"}], area="unstaged")
    assert (repo.root / "file.txt").read_text() == "staged\n"
    assert repo.status()["files"][0]["staged"]
    assert not repo.status()["files"][0]["unstaged"]


def test_graph_includes_branches_and_merge_parents(repo):
    seed(repo)
    initial = repo.head_commit()
    repo.create_branch("feature")
    repo.checkout("feature")
    (repo.root / "feature.txt").write_text("feature")
    repo.commit("feature commit", all_files=True)
    feature = repo.head_commit()
    repo.checkout("main")
    (repo.root / "main.txt").write_text("main")
    repo.commit("main commit", all_files=True)
    main = repo.head_commit()
    repo.run(["merge", "--no-ff", "feature", "-m", "merge feature"])
    merge = repo.head_commit()
    graph = repo.graph(count=2)
    assert graph["hasMore"]
    assert graph["commits"][0]["hash"] == merge
    assert graph["commits"][0]["parents"] == [main, feature]
    all_commits = repo.graph(count=20)["commits"]
    assert {c["hash"] for c in all_commits} == {initial, feature, main, merge}
    assert "feature" in next(c for c in all_commits if c["hash"] == feature)["refs"]


def test_unborn_repository_graph_is_empty(repo):
    assert repo.graph()["commits"] == []


def test_graph_attaches_annotated_and_lightweight_tags_to_commit(repo):
    seed(repo)
    repo.run(["tag", "-a", "release-v1", "-m", "Release one"])
    repo.run(["tag", "checkpoint"])
    commit = repo.graph()["commits"][0]
    assert {"release-v1", "checkpoint", "main"} <= set(commit["refs"])


def test_unstaging_rename_restores_both_index_paths(repo):
    seed(repo)
    repo.run(["mv", "file.txt", "renamed.txt"])
    repo.unstage(["renamed.txt"])
    assert repo.run(["diff", "--cached", "--name-only"])[0] == ""
    assert (repo.root / "renamed.txt").read_text() == "first\n"


def test_pull_only_fast_forwards_and_refuses_local_changes(repo, tmp_path):
    seed(repo)
    bare = tmp_path / "remote.git"
    run_git(tmp_path, ["clone", "--bare", str(repo.root), str(bare)])
    repo.run(["remote", "add", "origin", str(bare)])
    repo.push()
    peer = tmp_path / "peer"
    run_git(tmp_path, ["clone", str(bare), str(peer)])
    other = GitRepository(peer)
    other.run(["config", "user.name", "Test"])
    other.run(["config", "user.email", "test@example.test"])
    (peer / "new.txt").write_text("remote")
    other.commit("remote update", all_files=True)
    other.push()
    repo.fetch()
    assert repo.status()["behind"] == 1
    repo.pull()
    assert (repo.root / "new.txt").read_text() == "remote"
    (repo.root / "file.txt").write_text("local unstaged")
    with pytest.raises(GitError):
        repo.pull()
    assert (repo.root / "file.txt").read_text() == "local unstaged"


def test_auto_graph_includes_upstream_and_base_but_not_unrelated_branches(repo):
    seed(repo)
    initial = repo.head_commit()
    for branch in ("feature", "incoming", "unrelated"):
        repo.create_branch(branch)
    repo.checkout("feature")
    repo.run(["commit", "--allow-empty", "-m", "local feature"])
    local = repo.head_commit()
    repo.checkout("incoming")
    repo.run(["commit", "--allow-empty", "-m", "incoming feature"])
    incoming = repo.head_commit()
    repo.run(["update-ref", "refs/remotes/origin/feature", incoming])
    repo.checkout("main")
    repo.run(["commit", "--allow-empty", "-m", "base update"])
    base = repo.head_commit()
    repo.run(["update-ref", "refs/remotes/origin/main", base])
    repo.run(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
    repo.checkout("unrelated")
    repo.run(["commit", "--allow-empty", "-m", "unrelated work"])
    unrelated = repo.head_commit()
    repo.run(["remote", "add", "origin", "/unused"])
    repo.run(["config", "branch.feature.remote", "origin"])
    repo.run(["config", "branch.feature.merge", "refs/heads/feature"])
    repo.checkout("feature")
    auto = repo.graph()["commits"]
    assert {c["hash"] for c in auto} == {initial, local, incoming, base}
    assert unrelated in {c["hash"] for c in repo.graph(scope="all")["commits"]}
    first = repo.graph(count=2)
    second = repo.graph(count=2, skip=2)
    assert first["hasMore"] and not second["hasMore"]
    assert {c["hash"] for c in first["commits"] + second["commits"]} == {
        initial,
        local,
        incoming,
        base,
    }
    repo.run(["checkout", "--detach", local])
    assert {c["hash"] for c in repo.graph()["commits"]} == {initial, local}
    repo.run(["checkout", "--orphan", "empty"])
    assert repo.graph()["commits"] == []
    assert repo.graph(scope="all")["commits"]


def test_auto_graph_local_base_and_invalid_scope(repo):
    seed(repo)
    repo.create_branch("feature")
    repo.run(["commit", "--allow-empty", "-m", "base update"])
    base = repo.head_commit()
    repo.checkout("feature")
    assert base in {c["hash"] for c in repo.graph()["commits"]}
    with pytest.raises(ValueError):
        repo.graph(scope="invalid")


def test_commit_patch_is_historical_and_handles_root_and_merge(repo):
    seed(repo)
    root = repo.head_commit()
    assert "+first" in repo.commit_patch(root)["patch"]
    repo.create_branch("feature")
    repo.checkout("feature")
    (repo.root / "feature.txt").write_text("feature content")
    repo.commit("feature", all_files=True)
    repo.checkout("main")
    repo.run(["commit", "--allow-empty", "-m", "main update"])
    repo.run(["merge", "--no-ff", "feature", "-m", "merge"])
    merge = repo.head_commit()
    (repo.root / "feature.txt").write_text("uncommitted content")
    assert repo.commit_files(merge) == [{"path": "feature.txt", "status": "A"}]
    patch = repo.commit_patch(merge)
    assert "+feature content" in patch["patch"]
    assert "uncommitted content" not in patch["patch"]
    assert patch["fileCount"] == 1
    assert repo.commit_patch(root)["patch"] != patch["patch"]


def test_commit_files_and_single_file_patch_preserve_historical_renames(repo):
    (repo.root / "old name.txt").write_text("original\n")
    (repo.root / "other.txt").write_text("other\n")
    repo.commit("root", all_files=True)
    root = repo.head_commit()
    assert {f["path"] for f in repo.commit_files(root)} == {"old name.txt", "other.txt"}
    repo.run(["mv", "old name.txt", "new name.txt"])
    (repo.root / "other.txt").unlink()
    repo.commit("rename and delete", all_files=True)
    revision = repo.head_commit()
    assert repo.commit_files(revision) == [
        {"path": "new name.txt", "status": "R", "oldPath": "old name.txt"},
        {"path": "other.txt", "status": "D"},
    ]
    (repo.root / "new name.txt").write_text("uncommitted\n")
    patch = repo.commit_patch(revision, "new name.txt")["patch"]
    assert "rename from old name.txt" in patch
    assert "other.txt" not in patch and "uncommitted" not in patch
    assert "-other" in repo.commit_patch(revision, "other.txt")["patch"]
    with pytest.raises(ValueError):
        repo.commit_patch(revision, "../outside")


def test_checkout_cannot_restore_a_file_when_branch_does_not_exist(repo):
    seed(repo)
    (repo.root / "file.txt").write_text("keep my edits\n")
    with pytest.raises(GitError):
        repo.checkout("file.txt")
    assert (repo.root / "file.txt").read_text() == "keep my edits\n"


def test_failed_create_and_switch_does_not_leave_a_branch(repo):
    seed(repo)
    repo.create_branch("feature")
    repo.checkout("feature")
    (repo.root / "file.txt").write_text("feature\n")
    repo.commit("feature", all_files=True)
    repo.checkout("main")
    (repo.root / "file.txt").write_text("local edits\n")
    with pytest.raises(GitError):
        repo.create_branch("new", "feature", checkout=True)
    assert "new" not in repo.branches()["branches"]
    assert (repo.root / "file.txt").read_text() == "local edits\n"


def test_discarding_staged_rename_restores_source_and_removes_destination(repo):
    seed(repo)
    repo.run(["mv", "file.txt", "renamed.txt"])
    repo.discard([{"path": "renamed.txt", "status": "R"}])
    assert (repo.root / "file.txt").read_text() == "first\n"
    assert not (repo.root / "renamed.txt").exists()
    assert repo.status()["files"] == []


def test_hunk_mutations_refuse_renamed_files_and_rename_headers(repo):
    seed(repo)
    repo.run(["mv", "file.txt", "renamed.txt"])
    (repo.root / "renamed.txt").write_text("first\nmore\n")
    repo.stage(["renamed.txt"])
    before = repo.run(["diff", "--cached", "--name-status", "-M"])[0]
    assert before.startswith("R")
    patch = repo.file_patch("renamed.txt", "R", area="staged")["patch"]
    assert "new file mode" in patch  # pathspec-limited diffs hide the rename
    with pytest.raises(ValueError, match="whole files"):
        repo.stage_hunk(patch, reverse=True)
    with pytest.raises(ValueError, match="whole files"):
        repo.stage_hunk(
            "diff --git a/file.txt b/renamed.txt\nrename from file.txt\nrename to renamed.txt\n"
        )
    assert repo.run(["diff", "--cached", "--name-status", "-M"])[0] == before
    assert (repo.root / "renamed.txt").read_text() == "first\nmore\n"


def test_hunk_patch_paths_handle_spaces_and_quoting(repo):
    from local_runtime.git.service import patch_paths

    (repo.root / "a file.txt").write_text("first\n")
    repo.commit("spaces", all_files=True)
    (repo.root / "a file.txt").write_text("first\nsecond\n")
    patch = repo.file_patch("a file.txt", "M", area="unstaged")["patch"]
    assert patch_paths(patch) == {"a file.txt"}
    quoted = '--- "a/\\344\\270\\255 file"\n+++ "b/\\344\\270\\255 file"\n'
    assert patch_paths(quoted) == {"\u4e2d file"}
    repo.stage_hunk(patch)
    assert repo.run(["diff", "--cached", "--name-only"])[0].strip() == "a file.txt"
