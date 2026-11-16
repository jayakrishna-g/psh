"""Backend sandbox tests.

The runtime now sandboxes native tools to a single ``workspace_root``. The
older multi-root + ``sandbox_request`` machinery is gone — every chat runs
``cwd == workspace_root`` and the sandbox is just that one path.
"""

from __future__ import annotations

import os
import shlex
from pathlib import Path

import pytest
from local_runtime.harness.factory import build_backend
from local_runtime.scratchpad.schema import (
    LocalContentTarget,
    LocalPathTarget,
    ScratchpadRunScope,
    ScratchResolvedRef,
    ScratchType,
)


def test_build_backend_allows_workspace_root(tmp_path: Path) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    backend = build_backend(workspace)
    assert workspace.resolve() in backend.paths.allowed_directories


def test_tool_can_reach_workspace_files(tmp_path: Path) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    (workspace / "note.md").write_text("hello")

    backend = build_backend(workspace)
    matches = backend.files.glob_info("*", path=str(workspace))
    names = {Path(m["path"]).name for m in matches}
    assert "note.md" in names


def test_build_backend_resolves_path(tmp_path: Path) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    backend = build_backend(workspace)
    assert Path(backend.root_dir) == workspace.resolve()


# ── Read-only skill roots ────────────────────────────────────────────────────


def _skill_backend(tmp_path: Path):
    from local_runtime.harness.backend import SandboxedLocalBackend

    workspace = tmp_path / "project"
    workspace.mkdir()
    skills = tmp_path / "skills"
    (skills / "demo").mkdir(parents=True)
    resource = skills / "demo" / "REFERENCE.md"
    resource.write_text("skill doc")
    backend = SandboxedLocalBackend(
        root_dir=str(workspace),
        allowed_directories=[str(workspace), str(skills)],
        read_only_roots=[skills],
    )
    return backend, workspace, resource


def test_read_only_root_files_are_readable(tmp_path: Path) -> None:
    backend, _workspace, resource = _skill_backend(tmp_path)

    assert "skill doc" in backend.files.read(str(resource))


def test_read_only_root_refuses_write_and_edit(tmp_path: Path) -> None:
    backend, _workspace, resource = _skill_backend(tmp_path)

    write_result = backend.files.write(str(resource), "overwritten")
    assert write_result.error is not None
    assert "read-only" in write_result.error

    edit_result = backend.files.edit(str(resource), "skill doc", "hacked")
    assert edit_result.error is not None
    assert "read-only" in edit_result.error

    # New files under the read-only root are refused too.
    create_result = backend.files.write(str(resource.parent / "new.md"), "x")
    assert create_result.error is not None
    assert "read-only" in create_result.error

    assert resource.read_text() == "skill doc"


def test_workspace_stays_writable_alongside_read_only_roots(tmp_path: Path) -> None:
    backend, workspace, _resource = _skill_backend(tmp_path)

    result = backend.files.write(str(workspace / "note.md"), "hello")

    assert result.error is None
    assert (workspace / "note.md").read_text() == "hello"


def test_build_backend_registers_global_skill_roots(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    home = tmp_path / "home"
    agents_skills = home / ".agents" / "skills"
    agents_skills.mkdir(parents=True)
    data = tmp_path / "data"
    (data / "skills").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.setattr("local_runtime.settings.data_dir", lambda user_id=None: data)

    backend = build_backend(workspace)

    assert agents_skills.resolve() in backend.paths.allowed_directories
    assert (data / "skills").resolve() in backend.paths.allowed_directories
    assert backend.paths.read_only_roots == [
        agents_skills.resolve(),
        (data / "skills").resolve(),
    ]


def test_build_backend_without_skill_dirs_stays_workspace_only(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / "home"))
    monkeypatch.setattr("local_runtime.settings.data_dir", lambda user_id=None: tmp_path / "data")

    backend = build_backend(workspace)

    assert backend.paths.allowed_directories == [workspace.resolve()]
    assert backend.paths.read_only_roots == []


def test_read_only_root_guard_is_noop_without_roots(tmp_path: Path) -> None:
    from local_runtime.harness.backend import SandboxedLocalBackend

    workspace = tmp_path / "project"
    workspace.mkdir()
    backend = SandboxedLocalBackend(root_dir=str(workspace), allowed_directories=[str(workspace)])
    assert backend.paths.writable(str(workspace / "note.md")) == (workspace / "note.md").resolve()


def test_exact_read_only_file_is_immutable_without_read_only_roots(
    tmp_path: Path,
) -> None:
    from local_runtime.harness.backend import SandboxedLocalBackend

    workspace = tmp_path / "project"
    workspace.mkdir()
    scratchpad_input = tmp_path / "scratchpad-input.txt"
    scratchpad_input.write_text("immutable")
    backend = SandboxedLocalBackend(
        root_dir=str(workspace),
        allowed_directories=[str(workspace)],
        read_only_files=[scratchpad_input],
    )

    write_result = backend.files.write(str(scratchpad_input), "changed")
    edit_result = backend.files.edit(str(scratchpad_input), "immutable", "changed")

    assert write_result.error is not None and "read-only" in write_result.error
    assert edit_result.error is not None and "read-only" in edit_result.error
    assert scratchpad_input.read_text() == "immutable"


# ── Scratchpad roots ─────────────────────────────────────────────────────────


def _scratchpad_scope(tmp_path: Path) -> ScratchpadRunScope:
    runtime_data_root = tmp_path / "data"
    root = runtime_data_root / "workspaces" / "ws" / "chats" / "chat" / "scratchpad"
    inputs = root / "agent" / "inputs"
    work = root / "work"
    for directory in (inputs, work, root / "objects"):
        directory.mkdir(parents=True, exist_ok=True)
    return ScratchpadRunScope(
        workspace_id="ws",
        chat_id="chat",
        runtime_data_root=runtime_data_root,
        root=root,
        work_dir=work,
        references=[],
    )


def _scope_with_local_file(
    scope: ScratchpadRunScope,
    path: Path,
    *,
    ref_id: str = "ref_active1234",
) -> ScratchpadRunScope:
    reference = ScratchResolvedRef(
        scratch_type=ScratchType.FILE,
        ref_id=ref_id,
        token=f"scratch:file:{ref_id}",
        provider_id="local",
        display_name=path.name,
        target=LocalContentTarget(
            content_id="sha256:" + ("a" * 64),
            media_type="application/octet-stream",
            size_bytes=path.stat().st_size,
            sha256="a" * 64,
        ),
        local_path=path.resolve(),
    )
    return scope.model_copy(update={"references": [reference]})


def test_build_backend_scopes_scratchpad_paths_without_exposing_manifest(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(tmp_path)
    input_file = scope.root / "agent" / "inputs" / "report.pdf"
    input_file.write_bytes(b"pdf")
    scope = _scope_with_local_file(scope, input_file)
    manifest = scope.root / "manifest.json"
    manifest.write_text("secret metadata")
    object_file = scope.root / "objects" / "abc.blob"
    object_file.write_bytes(b"canonical")

    backend = build_backend(workspace, scratchpad=scope)

    assert "pdf" in backend.files.read(str(input_file))
    assert "Access denied" in backend.files.read(str(manifest))
    assert "Access denied" in backend.files.read(str(object_file))


def test_scratchpad_inputs_directory_is_read_only_allowlisted_without_active_projection(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(tmp_path)
    inputs = scope.root / "agent" / "inputs"
    first = inputs / "ref_first.png"
    second = inputs / "ref_second.txt"
    first.write_bytes(b"png")
    second.write_text("context")

    # No active structured references are projected into the backend. Claimed
    # Chat inputs must still be readable through the directory grant.
    backend = build_backend(workspace, scratchpad=scope)

    assert backend.files.read_bytes(str(first)) == b"png"
    assert "context" in backend.files.read(str(second))
    assert {entry["name"] for entry in backend.files.ls_info(str(inputs))} == {
        "ref_first.png",
        "ref_second.txt",
    }

    overwrite = backend.files.write(str(second), "changed")
    create = backend.files.write(str(inputs / "new.txt"), "new")
    assert overwrite.error is not None and "read-only" in overwrite.error
    assert create.error is not None and "read-only" in create.error
    assert second.read_text() == "context"
    assert not (inputs / "new.txt").exists()


def test_scratchpad_chat_inputs_remain_visible_across_active_projection_changes(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(tmp_path)
    active = scope.root / "agent" / "inputs" / "active.txt"
    inactive = scope.root / "agent" / "inputs" / "inactive.txt"
    active.write_text("active")
    inactive.write_text("inactive")
    scope = _scope_with_local_file(scope, active)
    backend = build_backend(workspace, scratchpad=scope)

    assert "active" in backend.files.read(str(active))
    assert "inactive" in backend.files.read(str(inactive))
    assert {entry["name"] for entry in backend.files.ls_info(str(active.parent))} == {
        "active.txt",
        "inactive.txt",
    }

    backend.set_scratchpad_input_files([inactive])
    assert "active" in backend.files.read(str(active))
    assert "inactive" in backend.files.read(str(inactive))


def test_scratchpad_inputs_are_read_only_but_work_is_writable(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(tmp_path)
    input_file = scope.root / "agent" / "inputs" / "source.txt"
    input_file.write_text("immutable")
    scope = _scope_with_local_file(scope, input_file)
    backend = build_backend(workspace, scratchpad=scope)

    overwrite = backend.files.write(str(input_file), "changed")
    work_write = backend.files.write(str(scope.work_dir / "script.py"), "print('ok')")

    assert overwrite.error is not None and "read-only" in overwrite.error
    assert input_file.read_text() == "immutable"
    assert work_write.error is None


def test_legacy_outputs_directory_is_not_agent_writable(tmp_path: Path) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(tmp_path)
    legacy_outputs = scope.root / "agent" / "outputs"
    legacy_outputs.mkdir(parents=True)
    backend = build_backend(workspace, scratchpad=scope)

    result = backend.files.write(str(legacy_outputs / "result.txt"), "blocked")

    assert result.error is not None
    assert not (legacy_outputs / "result.txt").exists()


def test_attached_folder_is_a_live_read_only_root_without_exposing_runtime_data(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    workspace_file = workspace / "editable.txt"
    workspace_file.write_text("workspace")
    external = tmp_path / "external"
    external.mkdir()
    external_file = external / "context.txt"
    external_file.write_text("live context")
    scope = _scratchpad_scope(tmp_path)
    manifest = scope.root / "manifest.json"
    manifest.write_text("private manifest")
    folder_ref = ScratchResolvedRef(
        scratch_type=ScratchType.FOLDER,
        ref_id="ref_folder1234",
        token="scratch:folder:ref_folder1234",
        provider_id="local",
        display_name=tmp_path.name,
        target=LocalPathTarget(canonical_path=str(tmp_path.resolve())),
        local_path=tmp_path.resolve(),
    )
    scope = scope.model_copy(update={"references": [folder_ref]})

    backend = build_backend(workspace, scratchpad=scope)

    assert "live context" in backend.files.read(str(external_file))
    rejected = backend.files.write(str(external_file), "changed")
    assert rejected.error is not None and "attached folders" in rejected.error
    assert external_file.read_text() == "live context"

    # The path grant is additive: a selected parent cannot revoke the
    # workspace's pre-existing write authority.
    assert backend.files.write(str(workspace_file), "changed").error is None
    assert workspace_file.read_text() == "changed"

    # A broad selected parent still cannot expose Scratchpad's protected
    # control-plane subtree.
    assert "protected runtime data" in backend.files.read(str(manifest))


def test_nested_runtime_data_root_never_inherits_workspace_native_access(
    tmp_path: Path,
) -> None:
    """A custom data dir inside the repo must remain a control-plane boundary."""

    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(workspace)
    active = scope.root / "agent" / "inputs" / "active.txt"
    active.write_text("active")
    scope = _scope_with_local_file(scope, active)

    draft_blob = (
        scope.runtime_data_root
        / "workspaces"
        / "ws"
        / "scratchpad"
        / "drafts"
        / "draft_hidden"
        / "items"
        / "ref_hidden.blob"
    )
    draft_blob.parent.mkdir(parents=True)
    draft_blob.write_text("uncommitted secret")
    runtime_db = scope.runtime_data_root / "runtime.db"
    runtime_db.write_text("control plane")
    inactive = scope.root / "agent" / "inputs" / "inactive.txt"
    inactive.write_text("inactive")

    backend = build_backend(workspace, scratchpad=scope)

    assert "active" in backend.files.read(str(active))
    assert "inactive" in backend.files.read(str(inactive))
    assert "protected runtime data" in backend.files.read(str(draft_blob))
    assert "protected runtime data" in backend.files.read(str(runtime_db))
    assert backend.files.ls_info(str(scope.runtime_data_root)) == []

    work_result = backend.files.write(str(scope.work_dir / "script.py"), "print('ok')")
    assert work_result.error is None


@pytest.mark.parametrize(
    "project_path",
    [
        ("handoff-projects", "hp_0123456789abcdef", "app"),
        ("mr-checkouts", "wt", "group-app-42"),
    ],
)
def test_runtime_checkout_in_the_data_dir_is_the_chat_project(
    tmp_path: Path, project_path: tuple[str, ...]
) -> None:
    """A hand-off copy or MR checkout is the Chat's project, not control plane."""

    scope = _scratchpad_scope(tmp_path)
    workspace = scope.runtime_data_root.joinpath(*project_path)
    workspace.mkdir(parents=True)
    readme = workspace / "README.md"
    readme.write_text("hello")
    runtime_db = scope.runtime_data_root / "runtime.db"
    runtime_db.write_text("control plane")
    (workspace / "db-alias").symlink_to(runtime_db)
    sibling = scope.runtime_data_root / project_path[0] / "other" / "secret.txt"
    sibling.parent.mkdir(parents=True)
    sibling.write_text("another project")

    backend = build_backend(workspace, scratchpad=scope)

    assert "hello" in backend.files.read(str(readme))
    assert "README.md" in [entry["name"] for entry in backend.files.ls_info(str(workspace))]
    assert backend.files.write(str(workspace / "NEW.md"), "new").error is None
    assert backend.files.edit(str(readme), "hello", "edited").error is None
    assert readme.read_text() == "edited"
    # The rest of the data dir stays closed, including other checkouts.
    assert "protected runtime data" in backend.files.read(str(runtime_db))
    assert "protected runtime data" in backend.files.read(str(workspace / "db-alias"))
    assert "Access denied" in backend.files.read(str(sibling))
    assert "Access denied" in backend.files.read(str(scope.root / "manifest.json"))


def test_checkout_folder_itself_is_not_a_project_in_the_data_dir(tmp_path: Path) -> None:
    scope = _scratchpad_scope(tmp_path)
    folder = scope.runtime_data_root / "handoff-projects"
    project_file = folder / "hp_0123456789abcdef" / "app" / "README.md"
    project_file.parent.mkdir(parents=True)
    project_file.write_text("hello")

    backend = build_backend(folder, scratchpad=scope)

    assert "protected runtime data" in backend.files.read(str(project_file))


def test_nested_runtime_data_root_cannot_be_reentered_through_workspace_symlink(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(workspace)
    manifest = scope.root / "manifest.json"
    manifest.write_text("private metadata")
    alias = workspace / "scratchpad-alias.json"
    alias.symlink_to(manifest)

    backend = build_backend(workspace, scratchpad=scope)

    assert "protected runtime data" in backend.files.read(str(alias))


def test_global_skills_inside_nested_data_root_remain_read_only(
    tmp_path: Path,
    monkeypatch,
) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(workspace)
    skill_file = scope.runtime_data_root / "skills" / "demo" / "SKILL.md"
    skill_file.parent.mkdir(parents=True)
    skill_file.write_text("global skill")
    monkeypatch.setattr(
        "local_runtime.harness.factory._global_skill_roots",
        lambda: [skill_file.parent.parent.resolve()],
    )

    backend = build_backend(workspace, scratchpad=scope)

    assert "global skill" in backend.files.read(str(skill_file))
    overwrite = backend.files.write(str(skill_file), "changed")
    assert overwrite.error is not None and "read-only" in overwrite.error
    assert skill_file.read_text() == "global skill"


def test_native_projection_does_not_claim_same_user_shell_containment(
    tmp_path: Path,
) -> None:
    """Document the boundary until Console has an OS-sandboxed backend.

    ``FilePathPolicy`` is authoritative for native Console file operations.
    An approved shell is an opaque process under the runtime account, so a
    Python path allowlist cannot prevent that process from opening same-owner
    files. Keeping this executable regression prevents the native protection
    from being misrepresented as hard containment.
    """

    if os.name == "nt":
        # This assertion uses the POSIX shell's ``cat`` only to demonstrate the
        # backend boundary; the same architectural limitation exists on Windows.
        return

    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(workspace)
    private = scope.runtime_data_root / "private-control-plane.txt"
    private.write_text("same-user process can read this")
    backend = build_backend(workspace, scratchpad=scope)

    assert "protected runtime data" in backend.files.read(str(private))
    result = backend.execute(f"cat {shlex.quote(str(private))}")
    assert result.exit_code == 0
    assert result.output == "same-user process can read this"


def test_projection_change_revokes_background_jobs(
    tmp_path: Path,
    monkeypatch,
) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    active = tmp_path / "active.txt"
    inactive = tmp_path / "inactive.txt"
    active.write_text("active")
    inactive.write_text("inactive")
    backend = build_backend(workspace)
    backend.set_scratchpad_input_files([active])

    revoked: list[bool] = []

    def revoke(*, reason: str | None = None) -> None:
        revoked.append(reason)
        backend._bg.clear()

    monkeypatch.setattr(backend, "kill_all_background", revoke)
    backend._bg["bg_test"] = object()

    # Rebinding the same projection leaves a valid job alone.
    backend.set_scratchpad_input_files([active])
    assert revoked == []

    # An additive grant withdraws nothing, so the job keeps running.
    backend.set_scratchpad_input_files([active, inactive])
    assert revoked == []

    # Withdrawing the old file revokes the child before installing the new set.
    backend.set_scratchpad_input_files([inactive])
    assert len(revoked) == 1 and "withdrawn" in revoked[0]
    assert backend.paths.read_only_files == {inactive.resolve()}


def test_attached_folder_projection_revokes_only_on_withdrawal(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "project"
    workspace.mkdir()
    parent = tmp_path / "attached"
    child = parent / "nested"
    other = tmp_path / "other"
    for directory in (child, other):
        directory.mkdir(parents=True)
    backend = build_backend(workspace)
    backend.set_scratchpad_input_projection(files=[], directories=[child])
    revoked: list[str | None] = []
    monkeypatch.setattr(
        backend, "kill_all_background", lambda *, reason=None: revoked.append(reason)
    )
    backend._bg["bg_test"] = object()

    # Adding a folder, or a parent covering the old one, keeps every read grant.
    backend.set_scratchpad_input_projection(files=[], directories=[child, other])
    backend.set_scratchpad_input_projection(files=[], directories=[parent, other])
    assert revoked == []

    backend.set_scratchpad_input_projection(files=[], directories=[parent])
    assert len(revoked) == 1


def test_the_chat_transcript_is_closed_to_the_file_tools(tmp_path: Path) -> None:
    """The agent searches its transcript with the transcript tools, which
    return bounded snippets; the segments sit in protected runtime data."""
    workspace = tmp_path / "project"
    workspace.mkdir()
    scope = _scratchpad_scope(tmp_path)
    segment = scope.root.parent / "segment-000.jsonl"
    segment.write_text('{"kind": "model_message"}\n')

    backend = build_backend(workspace, scratchpad=scope)

    assert "Access denied" in backend.files.read(str(segment))
    assert backend.files.write(str(segment), "rewritten").error is not None
