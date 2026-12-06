from pathlib import Path

import pytest
from local_runtime.chat.sessions import ActiveWorkspaceAgentsError
from local_runtime.git.lifecycle import WorktreeLifecycle
from local_runtime.git.service import GitError
from local_runtime.git.worktrees import GitWorktrees
from local_runtime.persistence.sql.workspace_store import WorkspaceStore


@pytest.fixture
async def lifecycle(repo, tmp_session_factory, tmp_path):
    (repo.root / "file").write_text("base\n")
    repo.commit("initial", all_files=True)
    store = WorkspaceStore(tmp_session_factory)
    source = await store.upsert(str(repo.root))
    service = WorktreeLifecycle(store, home=tmp_path / "home")
    return service, source


@pytest.mark.asyncio
async def test_creation_registers_metadata_and_reuses_runtime_registration(lifecycle):
    service, source = lifecycle
    result = await service.create(source.id, {"workspaceName": "Feature", "branchName": "feature"})
    row = await service.store.get(result["workspaceId"])
    assert row.worktree["gitCommonDir"] == result["worktree"]["gitCommonDir"]
    assert row.worktree["sourceWorkspaceId"] == source.id
    assert row.worktree["path"] == row.workspace_root
    assert not result["gitWorktree"]["locked"]
    assert not result["warnings"]
    same = await service.store.upsert(row.workspace_root, client_context={"host_client": "desktop"})
    assert same.id == row.id
    assert same.worktree == row.worktree
    nested = await service.create(row.id, {"workspaceName": "Nested", "branchName": "nested"})
    assert nested["worktree"]["sourceWorkspaceId"] == source.id
    assert Path(nested["workspaceRoot"]).parent == Path(row.workspace_root).parent


@pytest.mark.asyncio
async def test_registration_failure_removes_created_tree_and_branch(lifecycle, repo, monkeypatch):
    service, source = lifecycle

    async def fail(*args):
        raise RuntimeError("DB write failed")

    monkeypatch.setattr(service.store, "create_worktree", fail)
    with pytest.raises(RuntimeError, match="DB write failed"):
        await service.create(source.id, {"workspaceName": "Failure", "branchName": "failure"})
    assert len(GitWorktrees(repo).list()) == 1
    assert "failure" not in repo.branches()["branches"]
    assert len(await service.store.list()) == 1


@pytest.mark.asyncio
async def test_uncertain_registration_is_resolved_before_rollback(lifecycle, repo, monkeypatch):
    service, source = lifecycle
    original = service.store.create_worktree
    quiesced = []

    class Manager:
        async def quiesce_workspace(self, workspace_id, *, force):
            quiesced.append((workspace_id, force))

    service.manager = Manager()

    async def fail_after_commit(*args):
        await original(*args)
        raise RuntimeError("DB reply failed after commit")

    monkeypatch.setattr(service.store, "create_worktree", fail_after_commit)
    with pytest.raises(RuntimeError, match="reply failed"):
        await service.create(source.id, {"workspaceName": "Uncertain", "branchName": "uncertain"})
    assert len(quiesced) == 1
    assert quiesced[0][1] is False
    assert len(await service.store.list()) == 1
    assert len(GitWorktrees(repo).list()) == 1
    assert "uncertain" not in repo.branches()["branches"]


@pytest.mark.asyncio
async def test_failed_quiescence_preserves_registered_worktree(lifecycle, repo, monkeypatch):
    service, source = lifecycle
    original = service.store.create_worktree

    class Manager:
        async def quiesce_workspace(self, *args, **kwargs):
            raise GitError("Active agents still use this workspace")

    service.manager = Manager()

    async def fail_after_commit(*args):
        await original(*args)
        raise RuntimeError("registration reply failed")

    monkeypatch.setattr(service.store, "create_worktree", fail_after_commit)
    with pytest.raises(GitError, match="Active agents"):
        await service.create(source.id, {"workspaceName": "Active", "branchName": "active"})
    assert len(await service.store.list()) == 2
    assert len(GitWorktrees(repo).list()) == 2
    assert GitWorktrees(repo).list()[1]["locked"]


@pytest.mark.asyncio
async def test_existing_registration_blocks_creation_before_disk_mutation(
    lifecycle, repo, tmp_path
):
    service, source = lifecycle
    path = tmp_path / "reserved"
    await service.store.upsert(str(path))
    with pytest.raises(GitError, match="already registered"):
        await service.create(
            source.id,
            {"workspaceName": "Reserved", "branchName": "reserved", "location": str(path)},
        )
    assert not path.exists()
    assert "reserved" not in repo.branches()["branches"]


@pytest.mark.asyncio
async def test_unlock_failure_returns_committed_workspace_with_warning(lifecycle, monkeypatch):
    service, source = lifecycle

    def fail(*args):
        raise GitError("lock ownership changed")

    monkeypatch.setattr(GitWorktrees, "unlock", fail)
    result = await service.create(source.id, {"workspaceName": "Locked", "branchName": "locked"})
    assert result["gitWorktree"]["locked"]
    assert result["warnings"]
    assert (await service.store.get(result["workspaceId"])).worktree
    assert Path(result["workspaceRoot"]).is_dir()


@pytest.mark.asyncio
async def test_removal_requires_active_agent_confirmation_and_quiesces_nested_registrations(
    lifecycle,
):
    from local_runtime.chat.sessions import ActiveWorkspaceAgentsError

    service, source = lifecycle
    result = await service.create(source.id, {"workspaceName": "Remove", "branchName": "remove"})
    nested_path = Path(result["workspaceRoot"]) / "nested"
    nested_path.mkdir()
    nested = await service.store.upsert(str(nested_path))
    calls = []

    class Manager:
        async def quiesce_workspace(self, workspace_id, *, force):
            calls.append((workspace_id, force))
            if workspace_id == nested.id and not force:
                raise ActiveWorkspaceAgentsError(workspace_id, 1)

    service.manager = Manager()
    with pytest.raises(ActiveWorkspaceAgentsError):
        await service.remove(source.id, result["workspaceRoot"])
    assert Path(result["workspaceRoot"]).is_dir()
    await service.remove(source.id, result["workspaceRoot"], True)
    assert not Path(result["workspaceRoot"]).exists()
    assert (nested.id, True) in calls
    assert (result["workspaceId"], True) in calls


def test_worktree_schema_upgrade_preserves_existing_workspace_rows():
    from importlib import import_module

    import sqlalchemy as sa
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    migration = import_module(
        "local_runtime.persistence.sql.migrations.versions.0005_workspace_worktree"
    )
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        connection.execute(
            sa.text("CREATE TABLE workspace (id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL)")
        )
        connection.execute(sa.text("INSERT INTO workspace VALUES ('existing', '/existing/repo')"))
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        row = connection.execute(
            sa.text("SELECT id, workspace_root, worktree FROM workspace")
        ).one()
        assert tuple(row) == ("existing", "/existing/repo", None)
    engine.dispose()


@pytest.mark.asyncio
async def test_concurrent_creation_cannot_duplicate_a_branch_or_leave_a_reservation(
    lifecycle, repo
):
    import asyncio

    service, source = lifecycle
    results = await asyncio.gather(
        service.create(source.id, {"workspaceName": "One", "branchName": "shared"}),
        service.create(source.id, {"workspaceName": "Two", "branchName": "shared"}),
        return_exceptions=True,
    )
    assert sum(isinstance(result, dict) for result in results) == 1
    assert sum(isinstance(result, GitError) for result in results) == 1
    assert len(GitWorktrees(repo).list()) == 2
    assert len(await service.store.list()) == 2
    failed_name = "One" if isinstance(results[0], Exception) else "Two"
    assert not GitWorktrees(repo, service.home).managed_path(failed_name).exists()


@pytest.mark.asyncio
async def test_rollback_preserves_concurrently_registered_nested_workspace(
    lifecycle, repo, monkeypatch
):
    service, source = lifecycle
    create = service.store.create_worktree
    nested = []

    async def register_then_fail(path, metadata):
        await create(path, metadata)
        child = Path(path) / "nested"
        child.mkdir()
        nested.append(
            await service.store.upsert(str(child), workspace_key="cairnly-internal:concurrent")
        )
        raise RuntimeError("registration reply failed")

    monkeypatch.setattr(service.store, "create_worktree", register_then_fail)
    with pytest.raises(GitError, match="preserv"):
        await service.create(
            source.id, {"workspaceName": "Concurrent nested", "branchName": "concurrent-nested"}
        )
    assert Path(nested[0].workspace_root).is_dir()
    assert (await service.store.get(nested[0].id)).id == nested[0].id
    assert len(GitWorktrees(repo).list()) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("key_prefix", ["local://", "ssh://user@host:22/"])
async def test_desktop_keyed_attachment_reuses_worktree_registration(lifecycle, key_prefix):
    from urllib.parse import quote

    service, source = lifecycle
    result = await service.create(source.id, {"workspaceName": "Keyed", "branchName": "keyed"})
    attached = await service.store.upsert(
        result["workspaceRoot"],
        workspace_key=key_prefix + quote(result["workspaceRoot"], safe=""),
        client_context={"host_client": "desktop"},
    )
    assert attached.id == result["workspaceId"]
    assert attached.worktree == result["worktree"]
    rows = await service.store.list(include_internal=True)
    assert len([row for row in rows if row.workspace_root == result["workspaceRoot"]]) == 1


@pytest.mark.asyncio
async def test_concurrent_keyed_attachments_keep_one_worktree_identity(lifecycle):
    import asyncio

    service, source = lifecycle
    result = await service.create(
        source.id, {"workspaceName": "Concurrent", "branchName": "concurrent"}
    )
    rows = await asyncio.gather(
        *(
            service.store.upsert(result["workspaceRoot"], workspace_key=key)
            for key in ("local://first", "ssh://second", "local://third")
        )
    )
    assert {row.id for row in rows} == {result["workspaceId"]}


@pytest.mark.asyncio
async def test_worktree_registration_rejects_existing_keyed_workspace(lifecycle, tmp_path):
    service, _ = lifecycle
    destination = tmp_path / "already-attached"
    destination.mkdir()
    existing = await service.store.upsert(str(destination), workspace_key="local://existing")
    with pytest.raises(ValueError, match="already registered"):
        await service.store.create_worktree(str(destination), {"creationId": "new"})
    assert (await service.store.get(existing.id)).worktree is None


@pytest.mark.asyncio
async def test_managed_worktree_status_and_removal_by_path_alone(lifecycle, repo):
    service, source = lifecycle
    result = await service.create(source.id, {"workspaceName": "Storage", "branchName": "storage"})
    tree = Path(result["workspaceRoot"])
    assert tree.parent.parent == service.managed_root()
    (repo.common_dir / "info").mkdir(exist_ok=True)
    (repo.common_dir / "info" / "exclude").write_text("build/\n")
    (tree / "file").write_text("changed\n")
    (tree / "notes.txt").write_text("untracked\n")
    (tree / "build").mkdir()
    (tree / "build" / "out.bin").write_bytes(b"0")

    status = await service.managed_status(str(tree))
    assert status["branch"] == "storage"
    assert (status["changedCount"], status["changed"]) == (1, ["file"])
    assert (status["untrackedCount"], status["untracked"]) == (1, ["notes.txt"])
    assert status["ignoredCount"] == 1

    # Changes are never lost without force.
    with pytest.raises(GitError):
        await service.remove_managed(str(tree))
    assert tree.is_dir()
    await service.remove_managed(str(tree), True)
    assert not tree.exists()
    # The branch and its commits stay in the repository.
    assert "storage" in repo.run(["branch", "--list", "storage"])[0]
    assert all(Path(item["path"]) != tree for item in GitWorktrees(repo).list())


@pytest.mark.asyncio
async def test_managed_worktree_status_counts_agents_and_removal_stops_them_only_when_asked(lifecycle, repo):
    service, source = lifecycle
    result = await service.create(source.id, {"workspaceName": "Busy", "branchName": "busy"})
    tree = Path(result["workspaceRoot"])
    (tree / "notes.txt").write_text("untracked\n")
    quiesced = []

    class Manager:
        def active_agents(self, workspace_id):
            return [("agent", "turn")] if workspace_id == result["workspaceId"] else []

        async def quiesce_workspace(self, workspace_id, *, force):
            quiesced.append((workspace_id, force))
            if not force:
                raise ActiveWorkspaceAgentsError(workspace_id, 1)

    service.manager = Manager()
    assert (await service.managed_status(str(tree)))["activeAgentCount"] == 1

    # Forcing past the untracked file does not stop the agent.
    with pytest.raises(ActiveWorkspaceAgentsError):
        await service.remove_managed(str(tree), True)
    assert quiesced == [(result["workspaceId"], False)]
    assert tree.is_dir()
    await service.remove_managed(str(tree), True, True)
    assert quiesced[-1] == (result["workspaceId"], True)
    assert not tree.exists()


@pytest.mark.asyncio
async def test_managed_worktrees_are_only_those_under_the_managed_folder(lifecycle, repo, tmp_path):
    service, source = lifecycle
    outside = await service.create(
        source.id, {"workspaceName": "Elsewhere", "branchName": "elsewhere", "location": str(tmp_path / "elsewhere")}
    )
    for path in (outside["workspaceRoot"], str(repo.root), "relative/path", str(service.managed_root())):
        with pytest.raises(ValueError):
            await service.managed_status(path)
        with pytest.raises(ValueError):
            await service.remove_managed(path, True)
    assert Path(outside["workspaceRoot"]).is_dir()
    assert repo.root.is_dir()
