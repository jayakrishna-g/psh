"""Real Git coverage for Coordinator's bounded, metadata-only worktree view."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.git.lifecycle import WorktreeLifecycle
from local_runtime.git.service import GitRepository, run_git
from local_runtime.manager.archives import WorkspaceArchived
from local_runtime.manager.worktrees import ForeignCheckout, inspect_worktrees


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await manager.manager_thread.configure("test-user", enabled=True)
    yield manager
    await manager.close_all()


@pytest.fixture
async def family(runtime, tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    run_git(root, ["init", "--initial-branch=main"])
    run_git(root, ["config", "user.name", "Coordinator test"])
    run_git(root, ["config", "user.email", "coordinator@example.test"])
    (root / ".gitignore").write_text("ignored-*\n", encoding="utf-8")
    for name in ("base.txt", "staged.txt", "both.txt"):
        (root / name).write_text("initial\n", encoding="utf-8")
    run_git(root, ["add", "."])
    run_git(root, ["commit", "-m", "Initial"])
    main = await runtime.workspace_store.upsert(
        str(root),
        workspace_key="local://project",
        client_context={"manager_workspace_name": "Project", "private": "sensitive-mcp-secret"},
    )
    result = await WorktreeLifecycle(runtime.workspace_store).create(
        main.id,
        {
            "workspaceName": "Managed",
            "branchName": "feat/managed",
            "location": str(tmp_path / "managed"),
        },
    )
    managed = await runtime.workspace_store.get(result["workspaceId"])
    manual_path = tmp_path / "manual"
    run_git(root, ["worktree", "add", "-b", "feat/manual", str(manual_path)])
    manual = await runtime.workspace_store.upsert(
        str(manual_path),
        client_context={"manager_workspace_name": "Manual"},
    )
    return main, managed, manual


async def inspect(service, source_workspace_id, **kwargs):
    return await inspect_worktrees(service, "test-user", source_workspace_id, **kwargs)


@pytest.mark.parametrize("source_kind", ["main", "linked"])
async def test_family_view_excludes_foreign_unregistered_and_independent_repositories(
    runtime, family, tmp_path, source_kind
):
    main, managed, manual = family
    repo = GitRepository(main.workspace_root)
    hidden_paths = []
    for label, owners in (("foreign", ["another-user"]), ("shared", ["test-user", "another-user"])):
        path = tmp_path / label
        repo.run(["worktree", "add", "-b", f"feat/{label}", str(path)])
        row = await runtime.workspace_store.upsert(str(path))
        for owner in owners:
            await runtime.store.create_chat(user_id=owner, workspace_id=row.id)
        hidden_paths.append(str(path))
    unregistered = tmp_path / "unregistered"
    repo.run(["worktree", "add", "-b", "feat/unregistered", str(unregistered)])
    hidden_paths.append(str(unregistered))
    clone = tmp_path / "independent"
    run_git(tmp_path, ["clone", str(repo.root), str(clone)])
    await runtime.workspace_store.upsert(str(clone))
    hidden_paths.append(str(clone))
    await runtime.workspace_store.upsert(main.workspace_root, workspace_key="cairnly-internal:fixture")

    result = await inspect(runtime.manager_thread, main.id if source_kind == "main" else managed.id)

    assert result["total_worktrees"] == 3
    assert result["next_offset"] is None
    rows = {row["workspace_id"]: row for row in result["worktrees"]}
    assert set(rows) == {main.id, managed.id, manual.id}
    assert rows[main.id]["is_main"] is True
    assert rows[main.id]["is_worktree"] is False
    assert rows[main.id]["branch"] == "main"
    assert rows[managed.id]["branch"] == "feat/managed"
    assert rows[managed.id]["managed"] is True
    assert rows[managed.id]["worktree_id"] == managed.worktree["worktreeId"]
    assert rows[manual.id]["branch"] == "feat/manual"
    assert rows[manual.id]["managed"] is False
    assert rows[manual.id]["is_worktree"] is True
    assert rows[manual.id]["head"] == repo.head_commit()
    assert rows[manual.id]["error"] is None
    assert all(row["inspected_at"] for row in rows.values())
    encoded = json.dumps(result)
    assert not any(path in encoded for path in hidden_paths)
    assert "sensitive-mcp-secret" not in encoded
    assert "gitCommonDir" not in encoded
    assert "base.txt" not in encoded


async def test_pagination_and_archive_filters_preserve_the_registered_family(runtime, family):
    main, managed, manual = family
    await runtime.manager_thread.archive_workspace("test-user", managed.id)

    first = await inspect(runtime.manager_thread, main.id, limit=1)
    second = await inspect(runtime.manager_thread, main.id, limit=1, offset=first["next_offset"])
    third = await inspect(runtime.manager_thread, main.id, limit=1, offset=second["next_offset"])
    assert first["total_worktrees"] == second["total_worktrees"] == third["total_worktrees"] == 3
    assert third["next_offset"] is None
    assert {page["worktrees"][0]["workspace_id"] for page in (first, second, third)} == {
        main.id,
        managed.id,
        manual.id,
    }

    active = await inspect(runtime.manager_thread, managed.id, status="active")
    archived = await inspect(runtime.manager_thread, main.id, status="archived")
    assert {row["workspace_id"] for row in active["worktrees"]} == {main.id, manual.id}
    assert [row["workspace_id"] for row in archived["worktrees"]] == [managed.id]
    assert archived["worktrees"][0]["archived"] is True


async def test_dirty_counts_and_locks_do_not_change_files_index_refs_or_identity(
    runtime, family, monkeypatch
):
    main, managed, manual = family
    root = Path(managed.workspace_root)
    repo = GitRepository(root)
    (root / "base.txt").write_text("unstaged\n", encoding="utf-8")
    (root / "staged.txt").write_text("staged\n", encoding="utf-8")
    (root / "both.txt").write_text("staged first\n", encoding="utf-8")
    repo.run(["add", "staged.txt", "both.txt"])
    (root / "both.txt").write_text("unstaged second\n", encoding="utf-8")
    (root / "untracked-private-name.txt").write_text("private body\n", encoding="utf-8")
    (root / "ignored-private-name.txt").write_text("ignored body\n", encoding="utf-8")
    repo.run(["worktree", "lock", "--reason", "private lock reason", str(root)])
    before_files = {path.name: path.read_bytes() for path in root.iterdir() if path.is_file()}
    before_index = (repo.git_dir / "index").read_bytes()
    before_refs = {
        str(path.relative_to(repo.common_dir)): path.read_bytes()
        for path in (repo.common_dir / "refs").rglob("*")
        if path.is_file()
    }
    before_identity = (repo.git_dir / "cairnly-worktree-id").read_bytes()
    manual_repo = GitRepository(manual.workspace_root)
    assert not (manual_repo.git_dir / "cairnly-worktree-id").exists()

    def forbidden_diff(_self):
        raise AssertionError("Metadata inspection must not calculate a working-file diff")

    monkeypatch.setattr(GitRepository, "diff_stats", forbidden_diff)
    result = await inspect(runtime.manager_thread, main.id)
    row = next(row for row in result["worktrees"] if row["workspace_id"] == managed.id)
    assert row["dirty"] == {
        "staged": 2,
        "unstaged": 2,
        "untracked": 1,
        "ignored": 1,
        "conflicted": 0,
        "total": 5,
    }
    assert row["locked"] is True
    assert row["error"] is None
    encoded = json.dumps(result)
    assert "private-name" not in encoded
    assert "private body" not in encoded
    assert "private lock reason" not in encoded
    assert before_files == {
        path.name: path.read_bytes() for path in root.iterdir() if path.is_file()
    }
    assert before_index == (repo.git_dir / "index").read_bytes()
    assert before_refs == {
        str(path.relative_to(repo.common_dir)): path.read_bytes()
        for path in (repo.common_dir / "refs").rglob("*")
        if path.is_file()
    }
    assert before_identity == (repo.git_dir / "cairnly-worktree-id").read_bytes()
    assert not (manual_repo.git_dir / "cairnly-worktree-id").exists()


async def test_missing_managed_checkout_is_reported_unavailable_without_claiming_clean(
    runtime, family
):
    main, managed, manual = family
    repo = GitRepository(main.workspace_root)
    repo.run(["worktree", "remove", managed.workspace_root])

    result = await inspect(runtime.manager_thread, main.id)
    row = next(row for row in result["worktrees"] if row["workspace_id"] == managed.id)
    assert row["error"]
    assert row["dirty"] is None
    assert row["head"] is None
    assert row["managed"] is False
    assert {item["workspace_id"] for item in result["worktrees"]} == {
        main.id,
        managed.id,
        manual.id,
    }


async def test_replaced_checkout_does_not_reuse_stale_worktree_provenance(runtime, family):
    main, managed, _ = family
    repo = GitRepository(main.workspace_root)
    repo.run(["worktree", "remove", managed.workspace_root])
    root = Path(managed.workspace_root)
    root.mkdir()
    run_git(root, ["init", "--initial-branch=unrelated"])

    result = await inspect(runtime.manager_thread, main.id)
    row = next(row for row in result["worktrees"] if row["workspace_id"] == managed.id)
    assert row["error"]
    assert row["managed"] is False
    assert row["head"] is None
    assert row["branch"] is None


async def test_restore_validation_leaves_ordinary_non_git_projects_to_folder_check(tmp_path):
    from local_runtime.manager.worktrees import validate_restore_target

    row = SimpleNamespace(workspace_root=str(tmp_path / "ordinary"), worktree=None)
    assert await asyncio.to_thread(validate_restore_target, row) is None


async def test_restore_validation_preserves_managed_dirty_checkout_without_inspecting_files(
    runtime, family, monkeypatch
):
    from local_runtime.manager.worktrees import validate_restore_target

    _, managed, _ = family
    root = Path(managed.workspace_root)
    repo = GitRepository(root)
    (root / "private.txt").write_text("unfinished private work", encoding="utf-8")
    (root / "ignored-private.txt").write_text("ignored private work", encoding="utf-8")
    before = {path.name: path.read_bytes() for path in root.iterdir() if path.is_file()}
    metadata = {
        name: (repo.git_dir / name).read_bytes() for name in ("HEAD", "index", "cairnly-worktree-id")
    }

    def forbidden_status(*args, **kwargs):
        raise AssertionError("Restore identity validation must not inspect project files")

    monkeypatch.setattr(GitRepository, "status", forbidden_status)
    assert await asyncio.to_thread(validate_restore_target, managed) is None
    assert before == {path.name: path.read_bytes() for path in root.iterdir() if path.is_file()}
    assert metadata == {name: (repo.git_dir / name).read_bytes() for name in metadata}


@pytest.mark.parametrize("replacement", ["missing", "non-git", "repository", "incarnation"])
async def test_restore_validation_rejects_missing_or_replaced_managed_checkout(
    runtime, family, replacement
):
    from local_runtime.manager.worktrees import validate_restore_target

    main, managed, _ = family
    repo = GitRepository(main.workspace_root)
    root = Path(managed.workspace_root)
    repo.run(["worktree", "remove", str(root)])
    if replacement != "missing":
        if replacement == "incarnation":
            repo.run(["worktree", "add", "-b", "feat/replacement", str(root)])
            replacement_repo = GitRepository(root)
            assert not (replacement_repo.git_dir / "cairnly-worktree-id").exists()
        else:
            root.mkdir()
            if replacement == "repository":
                run_git(root, ["init", "--initial-branch=unrelated"])

    with pytest.raises(ValueError, match="checkout|repository") as error:
        await asyncio.to_thread(validate_restore_target, managed)
    assert str(root) not in str(error.value)
    assert str(repo.common_dir) not in str(error.value)
    if replacement != "missing":
        assert isinstance(error.value, ForeignCheckout), "A verifiably different folder is not an unknown failure"
    if replacement == "incarnation":
        assert not (replacement_repo.git_dir / "cairnly-worktree-id").exists()


@pytest.mark.parametrize("replacement", ["incarnation", "non-git"])
async def test_explicit_open_of_a_recreated_managed_path_opens_it_as_an_ordinary_project(
    runtime, family, replacement
):
    """Removing a managed worktree and recreating its path must not leave the
    folder unopenable: there is no original checkout left to restore."""
    from local_runtime.manager.archives import register_workspace, workspace_archived, write_state
    from local_runtime.schemas.workspace import WorkspaceCreateRequest

    main, managed, _ = family
    root = Path(managed.workspace_root)
    await write_state(runtime.manager_thread, "test-user", managed, True)
    GitRepository(main.workspace_root).run(["worktree", "remove", str(root)])
    if replacement == "incarnation":
        GitRepository(main.workspace_root).run(["worktree", "add", "-b", "feat/recreated", str(root)])
    else:
        root.mkdir()
    body = WorkspaceCreateRequest(workspace_root=str(root), workspace_key=managed.workspace_key)

    with pytest.raises(WorkspaceArchived):
        await register_workspace(runtime.manager_thread, "test-user", body)
    row = await register_workspace(
        runtime.manager_thread, "test-user", body.model_copy(update={"restore_archived": True}),
    )
    assert row.id == managed.id
    assert row.worktree is None, "Stale managed provenance must not survive onto another checkout"
    assert not await workspace_archived(runtime, "test-user", row.id)


async def test_branch_and_head_are_refreshed_after_git_topology_changes(
    runtime, family, monkeypatch
):
    from local_runtime.git.worktrees import GitWorktrees

    main, managed, _ = family
    original_list = GitWorktrees.list
    changed = False

    def concurrent_change(trees):
        nonlocal changed
        snapshot = original_list(trees)
        if not changed:
            changed = True
            run_git(Path(managed.workspace_root), ["checkout", "-b", "feat/after-topology"])
            run_git(
                Path(managed.workspace_root), ["commit", "--allow-empty", "-m", "Concurrent change"]
            )
        return snapshot

    monkeypatch.setattr(GitWorktrees, "list", concurrent_change)
    result = await inspect(runtime.manager_thread, main.id)
    row = next(row for row in result["worktrees"] if row["workspace_id"] == managed.id)
    assert row["branch"] == "feat/after-topology"
    assert row["head"] == GitRepository(managed.workspace_root).head_commit()
    assert row["managed"] is True


async def test_unavailable_source_only_reports_its_registered_workspace(runtime, family, tmp_path):
    _, managed, _ = family
    missing = await runtime.workspace_store.upsert(str(tmp_path / "missing-project"))
    result = await inspect(runtime.manager_thread, missing.id)
    assert result["repository_id"] is None
    assert result["total_worktrees"] == 1
    assert [row["workspace_id"] for row in result["worktrees"]] == [missing.id]
    assert result["worktrees"][0]["error"]
    assert managed.workspace_root not in json.dumps(result)


@pytest.mark.parametrize(
    "kwargs", [{"limit": 0}, {"limit": 51}, {"offset": -1}, {"status": "unknown"}]
)
async def test_invalid_page_arguments_are_rejected_before_inspection(runtime, family, kwargs):
    main, _, _ = family
    with pytest.raises(ValueError):
        await inspect(runtime.manager_thread, main.id, **kwargs)


async def test_foreign_source_cannot_expose_its_git_family(runtime, family):
    main, _, _ = family
    await runtime.store.create_chat(user_id="another-user", workspace_id=main.id)
    with pytest.raises(PermissionError):
        await inspect(runtime.manager_thread, main.id)


async def test_worktree_activity_includes_durable_queued_work(runtime, family, tmp_session_factory):
    from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
    from cairnly_sdk.client.ws_protocol import PromptMessage

    main, managed, _ = family
    worker = await runtime.store.create_chat(user_id="test-user", workspace_id=managed.id)
    queue = SqlitePromptQueueStore(tmp_session_factory)
    await queue.enqueue(
        PromptMessage(chat_id=worker.chat_id, prompt="Private queued assignment", enqueue=True)
    )
    # A removed integration message stays as a tombstone so a retry cannot revive it; it is not work.
    removed = await queue.enqueue(
        PromptMessage(chat_id=worker.chat_id, prompt="Removed", enqueue=True, queue_id="external:removed")
    )
    assert await queue.remove(worker.chat_id, removed.queue_id)

    result = await inspect(runtime.manager_thread, main.id)
    row = next(row for row in result["worktrees"] if row["workspace_id"] == managed.id)
    assert row["activity"] == {
        "active_chats": 1,
        "active_turns": 0,
        "background_tasks": 0,
        "queued_prompts": 1,
    }
    assert "Private queued assignment" not in json.dumps(result)


def test_counts_only_git_status_skips_working_file_diff(tmp_path, monkeypatch):
    root = tmp_path / "repo"
    root.mkdir()
    run_git(root, ["init", "--initial-branch=main"])
    run_git(root, ["config", "user.name", "Coordinator test"])
    run_git(root, ["config", "user.email", "coordinator@example.test"])
    (root / "tracked").write_text("initial\n", encoding="utf-8")
    run_git(root, ["add", "."])
    run_git(root, ["commit", "-m", "Initial"])
    (root / "tracked").write_text("modified\n", encoding="utf-8")

    def forbidden_diff(_self):
        raise AssertionError("Counts-only status must not calculate working-file diff stats")

    monkeypatch.setattr(GitRepository, "diff_stats", forbidden_diff)
    result = GitRepository(root).status(include_diff_stats=False)
    assert len(result["files"]) == 1
    assert result["files"][0]["unstaged"] is True
    assert "diffStats" not in result
