from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Literal

import pytest
from local_runtime.harness.capabilities.console.capability import (
    HarnessConsoleCapability,
    _execute_description,
)
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.harness.permissions import PermissionEvaluator, PermissionRule
from local_runtime.harness.shell_results import ExecuteResponse
from local_runtime.harness.task_listener import BackgroundTaskListener
from local_runtime.scratchpad.schema import ScratchpadRunScope
from pydantic_ai import ApprovalRequired, BinaryContent
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage


@pytest.mark.asyncio
async def test_console_exposes_task_listener_when_the_chat_can_receive_wakeups(tmp_path) -> None:
    wakeups = []

    async def deliver(wakeup):
        wakeups.append(wakeup)
        return True

    backend = build_backend(tmp_path)
    listener = BackgroundTaskListener(deliver)
    deps = HarnessDeps(backend=backend, chat_id="chat", task_listener=listener)
    ctx = RunContext(deps=deps, model=TestModel(), usage=RunUsage())
    tools = await HarnessConsoleCapability(mode="dangerous-edit").get_toolset().get_tools(ctx)
    assert "task_listen" in tools
    shell = backend.execute_background(
        "sleep 30" if os.name != "nt" else "ping -n 30 127.0.0.1 > NUL"
    )
    try:
        toolset = HarnessConsoleCapability(mode="dangerous-edit").get_toolset()
        tool = (await toolset.get_tools(ctx))["task_listen"]
        args = tool.args_validator.validate_python({"shell_id": shell.shell_id})
        result = await toolset.call_tool("task_listen", args, ctx, tool)
        assert result["listening"]
        kill = (await toolset.get_tools(ctx))["kill_shell"]
        await toolset.call_tool("kill_shell", {"shell_id": shell.shell_id}, ctx, kill)
        await listener.observe("chat", backend, backend.background_task_snapshots())
        assert len(wakeups) == 1
        assert wakeups[0].shell_id == shell.shell_id
    finally:
        backend.kill_all_background()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,include_background", [("plan", None), ("edit", False)])
async def test_foreground_only_agents_have_no_task_listener(tmp_path, mode, include_background):
    async def deliver(_):
        return True

    deps = HarnessDeps(
        backend=build_backend(tmp_path),
        chat_id="chat",
        task_listener=BackgroundTaskListener(deliver),
    )
    ctx = RunContext(deps=deps, model=TestModel(), usage=RunUsage())
    tools = (
        await HarnessConsoleCapability(mode=mode, include_background=include_background)
        .get_toolset()
        .get_tools(ctx)
    )
    assert "task_listen" not in tools
    assert deps.clone_for_subagent().task_listener is None


@pytest.mark.asyncio
async def test_console_without_wakeup_transport_omits_task_listener(tmp_path):
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path), chat_id="chat"),
        model=TestModel(),
        usage=RunUsage(),
    )
    tools = await HarnessConsoleCapability(mode="edit").get_toolset().get_tools(ctx)
    assert "task_listen" not in tools


@pytest.mark.asyncio
async def test_tasks_inventory_combines_described_background_work_and_subagents(tmp_path):
    from subagents_pydantic_ai.message_bus import TaskManager
    from subagents_pydantic_ai.types import TaskHandle, TaskStatus

    async def deliver(_):
        return True

    backend = build_backend(tmp_path)
    child_manager = TaskManager()
    child = TaskHandle(task_id="child-one", subagent_name="general-purpose", description="Inspect the authentication flow")
    child.status = TaskStatus.RUNNING
    child_manager.handles[child.task_id] = child
    listener = BackgroundTaskListener(deliver)
    deps = HarnessDeps(backend=backend, chat_id="chat", task_listener=listener, task_managers=(child_manager,))
    ctx = RunContext(deps=deps, model=TestModel(), usage=RunUsage())
    toolset = HarnessConsoleCapability(mode="dangerous-edit").get_toolset()
    tools = await toolset.get_tools(ctx)
    try:
        command = "sleep 30" if os.name != "nt" else "ping -n 30 127.0.0.1 > NUL"
        args = tools["run_in_background"].args_validator.validate_python({"command": command, "description": "Run the build"})
        await toolset.call_tool("run_in_background", args, ctx, tools["run_in_background"])
        shell = backend.background_task_snapshots()[0]
        assert shell["description"] == "Run the build"
        listener.listen_many("chat", backend, [shell["shell_id"], child.task_id], task_managers=(child_manager,))
        inventory = await toolset.call_tool("list_tasks", {}, ctx, tools["list_tasks"])
        by_id = {task["task_id"]: task for task in inventory["tasks"]}
        assert by_id[shell["shell_id"]]["description"] == "Run the build"
        assert by_id[shell["shell_id"]]["kind"] == "shell"
        assert by_id[child.task_id]["description"] == "Inspect the authentication flow"
        assert by_id[child.task_id]["kind"] == "subagent"
        assert all(task["monitored"] for task in by_id.values())
    finally:
        listener.clear()
        backend.kill_all_background()


@pytest.mark.parametrize("mode", ["edit", "plan", "dangerous-edit"])
def test_console_instructions_use_actual_mode_without_tool_name_inventory(
    mode: Literal["edit", "plan", "dangerous-edit"],
) -> None:
    instructions = HarnessConsoleCapability(mode=mode).get_instructions()

    # Stated once, in the identity prompt.
    assert "authoritative operation list" not in instructions
    assert "missing agent function" not in instructions
    assert "function identifiers" not in instructions
    assert "Prefer the dedicated file operations" in instructions
    assert "does not accept image input" in instructions
    assert "does not accept document input" in instructions
    assert "will block" in instructions
    assert "use a script or an available local utility" in instructions
    assert "another representation this model can inspect" in instructions
    assert "Never claim to have seen content you could not inspect" in instructions
    assert "write_file" not in instructions
    assert "edit_file" not in instructions
    if mode == "plan":
        assert "no filesystem mutation operation" in instructions
        assert "No background-process operation" in instructions
    else:
        assert "exposes filesystem mutation operations" in instructions
        assert "Foreground shell execution waits up to" in instructions
        assert "continues in background without restarting" in instructions
        assert "subscribe to task status notifications" in instructions


def test_console_omits_script_processing_guidance_when_binary_input_is_supported() -> None:
    instructions = HarnessConsoleCapability(
        mode="edit",
        image_support=True,
        document_support=True,
    ).get_instructions()

    assert "can send supported image files directly" in instructions
    assert "can send supported PDF files directly" in instructions
    assert "use a script or an available local utility" not in instructions


async def _read_with_console(
    path: Path,
    workspace_root: Path,
    *,
    image_support: bool = False,
    document_support: bool = False,
) -> Any:
    capability = HarnessConsoleCapability(
        mode="edit",
        image_support=image_support,
        document_support=document_support,
    )
    toolset = capability.get_toolset()
    assert toolset is not None
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(workspace_root)),
        model=TestModel(),
        usage=RunUsage(),
    )
    tools = await toolset.get_tools(ctx)
    return await toolset.call_tool(
        "read",
        {"path": str(path)},
        ctx,
        tools["read"],
    )


def _scratchpad_scope(tmp_path: Path) -> ScratchpadRunScope:
    data_root = tmp_path / "runtime-data"
    root = data_root / "workspaces" / "ws_test" / "chats" / "chat_test" / "scratchpad"
    work_dir = root / "work"
    work_dir.mkdir(parents=True)
    return ScratchpadRunScope(
        workspace_id="ws_test",
        chat_id="chat_test",
        runtime_data_root=data_root,
        root=root,
        work_dir=work_dir,
        references=[],
    )


async def _scratchpad_console(
    workspace_root: Path,
    scope: ScratchpadRunScope,
    *,
    rules: list[PermissionRule] | None = None,
    auto_review=None,
) -> tuple[Any, RunContext[HarnessDeps], dict[str, Any]]:
    capability = HarnessConsoleCapability(
        mode="edit",
        auto_review=auto_review,
        permissions=PermissionEvaluator(
            list(rules or []),
            workspace_root=workspace_root,
        ),
    )
    toolset = capability.get_toolset()
    assert toolset is not None
    ctx = RunContext(
        deps=HarnessDeps(
            backend=build_backend(workspace_root, scratchpad=scope),
            scratchpad=scope,
        ),
        model=TestModel(),
        usage=RunUsage(),
    )
    return toolset, ctx, await toolset.get_tools(ctx)


@pytest.mark.asyncio
async def test_console_writes_to_active_scratchpad_without_approval(
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    toolset, ctx, tools = await _scratchpad_console(workspace_root, scope)
    target = scope.work_dir / "notes" / "result.md"

    await toolset.call_tool(
        "write",
        {"path": str(target), "content": "scratchpad result"},
        ctx,
        tools["write"],
    )

    assert target.read_text(encoding="utf-8") == "scratchpad result"


@pytest.mark.asyncio
async def test_console_edits_active_scratchpad_without_approval(
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    target = scope.work_dir / "draft.md"
    target.write_text("before\n", encoding="utf-8")
    toolset, ctx, tools = await _scratchpad_console(workspace_root, scope)

    await toolset.call_tool(
        "read",
        {"path": str(target)},
        ctx,
        tools["read"],
    )
    await toolset.call_tool(
        "edit",
        {
            "path": str(target),
            "old_string": "before",
            "new_string": "after",
        },
        ctx,
        tools["edit"],
    )

    assert target.read_text(encoding="utf-8") == "after\n"


@pytest.mark.asyncio
async def test_console_does_not_auto_approve_legacy_outputs_directory(
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    target = scope.root / "agent" / "outputs" / "result.md"
    toolset, ctx, tools = await _scratchpad_console(workspace_root, scope)

    with pytest.raises(ApprovalRequired):
        await toolset.call_tool(
            "write",
            {"path": str(target), "content": "must not be written"},
            ctx,
            tools["write"],
        )

    assert not target.exists()


@pytest.mark.asyncio
async def test_console_edit_exemption_is_scoped_to_active_scratchpad(tmp_path: Path) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    inactive_root = scope.root.parent.parent / "chat_other" / "scratchpad" / "work"
    inactive_root.mkdir(parents=True)
    target = inactive_root / "draft.md"
    target.write_text("before\n", encoding="utf-8")
    toolset, ctx, tools = await _scratchpad_console(workspace_root, scope)

    with pytest.raises(ApprovalRequired):
        await toolset.call_tool(
            "edit",
            {"path": str(target), "old_string": "before", "new_string": "after"},
            ctx,
            tools["edit"],
        )

    assert target.read_text(encoding="utf-8") == "before\n"


@pytest.mark.asyncio
async def test_console_resolves_relative_scratchpad_write_from_backend_root(
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    toolset, ctx, tools = await _scratchpad_console(workspace_root, scope)
    target = scope.work_dir / "relative.md"
    relative_target = os.path.relpath(target, workspace_root)

    await toolset.call_tool(
        "write",
        {"path": relative_target, "content": "relative scratchpad result"},
        ctx,
        tools["write"],
    )

    assert target.read_text(encoding="utf-8") == "relative scratchpad result"


@pytest.mark.asyncio
async def test_console_preserves_explicit_deny_for_scratchpad_write(
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    target = scope.work_dir / "denied.md"
    relative_target = os.path.relpath(target, workspace_root)
    toolset, ctx, tools = await _scratchpad_console(
        workspace_root,
        scope,
        rules=[
            PermissionRule(
                tool="write",
                pattern=str(target),
                action="deny",
            )
        ],
    )

    with pytest.raises(PermissionError, match="denied"):
        await toolset.call_tool(
            "write",
            {"path": relative_target, "content": "must not be written"},
            ctx,
            tools["write"],
        )

    assert not target.exists()


@pytest.mark.asyncio
async def test_console_does_not_exempt_scratchpad_symlink_escape(
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    escape = scope.work_dir / "escape"
    try:
        escape.symlink_to(outside, target_is_directory=True)
    except OSError as exc:  # pragma: no cover - platform permission limitation
        pytest.skip(f"symlink creation unavailable: {exc}")
    target = escape / "escaped.md"
    toolset, ctx, tools = await _scratchpad_console(workspace_root, scope)

    with pytest.raises(ApprovalRequired):
        await toolset.call_tool(
            "write",
            {"path": str(target), "content": "must not be auto-approved"},
            ctx,
            tools["write"],
        )

    assert not (outside / "escaped.md").exists()


@pytest.mark.asyncio
async def test_console_still_requires_approval_for_workspace_write(
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    target = workspace_root / "review-me.md"
    toolset, ctx, tools = await _scratchpad_console(workspace_root, scope)

    with pytest.raises(ApprovalRequired):
        await toolset.call_tool(
            "write",
            {"path": str(target), "content": "workspace change"},
            ctx,
            tools["write"],
        )

    assert not target.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_name", ["execute", "run_in_background"])
async def test_console_does_not_exempt_shell_writes_to_scratchpad(
    tmp_path: Path,
    tool_name: str,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    scope = _scratchpad_scope(tmp_path)
    target = scope.work_dir / "shell-write.txt"
    toolset, ctx, tools = await _scratchpad_console(workspace_root, scope)

    with pytest.raises(ApprovalRequired):
        await toolset.call_tool(
            tool_name,
            {"command": f"printf scratch > {target}"},
            ctx,
            tools[tool_name],
        )

    assert not target.exists()


def test_execute_description_states_cwd_and_avoids_cd_nudges() -> None:
    desc = _execute_description()

    # Tells the model the shell already starts at the root, in a fresh shell,
    # and not to prefix commands with cd into it.
    assert "starts in the workspace root" in desc
    assert "fresh shell" in desc
    assert "Do not `cd` into the workspace root" in desc

    # None of the upstream phrasings that nudge toward `cd <root> &&`.
    assert "Prefer absolute paths" not in desc
    assert "cd /project" not in desc

    # Sync / non-interactive constraints the model can't infer.
    assert "synchronously" in desc
    assert "no stdin" in desc.lower()

    # Stall watchdog is mentioned so the model knows interactive prompts are
    # detected early, not silently timed out.
    assert "stall watchdog" in desc.lower()
    assert "60 seconds" in desc
    assert "cannot be increased" in desc
    assert "Anything that may take longer or must keep running" in desc
    assert "uncertain runtime" in desc
    assert "head/tail preview" in desc
    assert "complete chronological" in desc
    # The description is hand-wrapped; compare phrases across line breaks.
    flat = " ".join(desc.split())
    assert "inspect only the relevant sections with `read`" in flat

    # Points long-lived work at run_in_background; not the old (removed)
    # detach-to-tmp-file / psutil workaround.
    assert "run_in_background" in desc
    assert ".cairnly/tmp" not in desc
    assert "psutil" not in desc

    # Kept the dedicated-tools steer, under the renamed tools.
    assert "For file work prefer the dedicated tools: `read` over cat/head/tail" in flat
    assert "`edit` over sed/awk" in flat
    assert "`write` over `echo >`/heredocs" in flat
    assert "`grep` over shell grep/rg" in flat




@pytest.mark.asyncio
async def test_execute_tool_default_reaches_backend_as_60(tmp_path, monkeypatch) -> None:
    backend = build_backend(tmp_path)
    received = []

    async def execute(command, timeout=None):
        received.append(timeout)
        return ExecuteResponse(output="ok", exit_code=0, truncated=False)

    monkeypatch.setattr(backend, "async_execute", execute)
    toolset = HarnessConsoleCapability(mode="dangerous-edit").get_toolset()
    ctx = RunContext(deps=HarnessDeps(backend=backend), model=TestModel(), usage=RunUsage())
    tool = (await toolset.get_tools(ctx))["execute"]
    args = tool.args_validator.validate_python({"command": "echo ok"})
    result = await toolset.call_tool("execute", args, ctx, tool)
    assert result.startswith("Command succeeded (exit code 0, ")
    assert result.endswith("):\nok")
    assert received == [60]
    for timeout, expected in ((None, 60), (15, 15)):
        args = tool.args_validator.validate_python({"command": "echo ok", "timeout": timeout})
        assert (await toolset.call_tool("execute", args, ctx, tool)).endswith("):\nok")
        assert received[-1] == expected
    schema = tool.tool_def.parameters_json_schema["properties"]["timeout"]
    assert schema["default"] == 60
    assert "120" not in str(schema)
    for timeout in (0, -1, 61):
        with pytest.raises(ValueError):
            tool.args_validator.validate_python({"command": "echo ok", "timeout": timeout})


async def _tool_descriptions(capability: HarnessConsoleCapability, tmp_path: Path) -> dict[str, str]:
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)), model=TestModel(), usage=RunUsage(),
    )
    tools = await capability.get_toolset().get_tools(ctx)
    return {name: tool.tool_def.description or "" for name, tool in tools.items()}


SHELL_TOOLS = ("execute", "run_in_background", "read_output", "kill_shell", "list_shells")


@pytest.mark.asyncio
async def test_the_shell_tools_read_the_same_in_every_workspace(tmp_path) -> None:
    """A path in a tool description would make each workspace's tool list
    different, and a new chat elsewhere could not reuse the cached prefix."""
    described = [
        await _tool_descriptions(
            HarnessConsoleCapability(mode="edit", permissions=PermissionEvaluator([], workspace_root=root)),
            tmp_path,
        )
        for root in ("/ws/proj", "/Users/me/other-project")
    ]

    assert described[0] == described[1]
    assert "proj" not in described[0]["execute"]


def test_the_runtime_imports_no_upstream_backend_package() -> None:
    """The console tools are Cairnly's own; ``pydantic_ai_backends`` is not a dependency."""
    import ast

    import local_runtime

    package = Path(local_runtime.__file__).parent
    importers = []
    for source in package.rglob("*.py"):
        for node in ast.walk(ast.parse(source.read_text(encoding="utf-8"))):
            names = (
                [alias.name for alias in node.names]
                if isinstance(node, ast.Import)
                else [node.module or ""] if isinstance(node, ast.ImportFrom) else []
            )
            if any(name.split(".")[0] == "pydantic_ai_backends" for name in names):
                importers.append(str(source.relative_to(package)))
    assert importers == []


@pytest.mark.asyncio
async def test_every_console_tool_is_cairnly_owned(tmp_path) -> None:
    capability = HarnessConsoleCapability(mode="dangerous-edit")
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)), model=TestModel(), usage=RunUsage(),
    )
    tools = await capability.get_toolset().get_tools(ctx)
    assert list(tools)[:6] == ["ls", "read", "write", "edit", "glob", "grep"]
    assert not {"read_file", "write_file", "edit_file"} & tools.keys()
    assert "hashline_edit" not in tools


@pytest.mark.asyncio
async def test_shell_tools_are_cairnly_owned_with_runtime_descriptions(tmp_path) -> None:
    from local_runtime.harness.capabilities.console import background, execute

    capability = HarnessConsoleCapability(
        mode="edit", permissions=PermissionEvaluator([], workspace_root="/ws/proj"),
    )
    descriptions = await _tool_descriptions(capability, tmp_path)
    for name in SHELL_TOOLS:
        assert descriptions.get(name), name
    for module, names in ((execute, ("execute",)), (background, SHELL_TOOLS[1:])):
        for name in names:
            assert getattr(module, name).__module__ == module.__name__
    assert "starts in the workspace root" in descriptions["execute"]
    run = descriptions["run_in_background"].lower()
    for phrase in ("no stall watchdog", "no foreground timeout", "may exceed 60", "uncertain runtime",
                   "still not interactive", "chronological stream", "complete"):
        assert phrase in run, phrase
    assert "does not mean the command has finished" in descriptions["run_in_background"]
    assert "output log" in descriptions["read_output"].lower()
    assert "bounded page" in descriptions["read_output"].lower()
    assert "not proof of success" in " ".join(descriptions["read_output"].lower().split())
    assert "child process tree" in descriptions["kill_shell"].lower()
    assert "rediscover a shell" in descriptions["list_shells"].lower()


@pytest.mark.asyncio
async def test_plan_mode_disables_background(tmp_path) -> None:
    capability = HarnessConsoleCapability(
        mode="plan",
        permissions=PermissionEvaluator([], workspace_root="/ws/proj").for_read_only_execute(),
    )
    descriptions = await _tool_descriptions(capability, tmp_path)
    assert "execute" in descriptions
    for name in SHELL_TOOLS[1:]:
        assert name not in descriptions


def _file_tool_caller(tmp_path: Path):
    toolset = HarnessConsoleCapability(mode="dangerous-edit").get_toolset()
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)), model=TestModel(), usage=RunUsage(),
    )

    async def call(name: str, **args: Any) -> Any:
        tools = await toolset.get_tools(ctx)
        return await toolset.call_tool(name, {"path": "notes.txt", **args}, ctx, tools[name])

    return call


@pytest.mark.asyncio
async def test_edit_file_needs_no_reread_until_the_file_changes_outside_the_tool(tmp_path) -> None:
    # The edit_file description promises exactly this.
    target = tmp_path / "notes.txt"
    target.write_bytes(b"alpha\nbeta\n")
    call = _file_tool_caller(tmp_path)

    await call("read")
    assert (await call("edit", old_string="alpha", new_string="one")).startswith("Edited")
    assert (await call("edit", old_string="beta", new_string="two")).startswith("Edited")
    assert target.read_text(encoding="utf-8") == "one\ntwo\n"

    target.write_bytes(b"one\ntwo\nformatted\n")  # e.g. a formatter run through `execute`
    stale = await call("edit", old_string="two", new_string="2")
    assert "changed since you last read it" in stale
    assert target.read_bytes() == b"one\ntwo\nformatted\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("filename", "payload", "media_type"),
    [
        ("diagram.png", b"\x89PNG\r\n\x1a\nraw-image", "image/png"),
        ("report.pdf", b"%PDF-1.7\nraw-pdf", "application/pdf"),
    ],
)
async def test_console_reads_supported_binary_content_directly(
    tmp_path: Path,
    filename: str,
    payload: bytes,
    media_type: str,
) -> None:
    path = tmp_path / filename
    path.write_bytes(payload)

    result = await _read_with_console(
        path,
        tmp_path,
        image_support=media_type.startswith("image/"),
        document_support=media_type == "application/pdf",
    )

    assert isinstance(result, BinaryContent)
    assert result.data == payload
    assert result.media_type == media_type


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("filename", "payload", "expected_kind"),
    [
        ("diagram.png", b"\x89PNG\r\n\x1a\nraw-image", "image"),
        ("report.pdf", b"%PDF-1.7\nraw-pdf", "document"),
    ],
)
async def test_console_blocks_unsupported_binary_content(
    tmp_path: Path,
    filename: str,
    payload: bytes,
    expected_kind: str,
) -> None:
    path = tmp_path / filename
    path.write_bytes(payload)

    result = await _read_with_console(path, tmp_path)

    assert isinstance(result, str)
    assert f"does not support {expected_kind} input" in result
    assert "did not send binary data" in result
    assert "raw-image" not in result
    assert "raw-pdf" not in result


@pytest.mark.asyncio
async def test_console_does_not_convert_office_files(tmp_path: Path) -> None:
    path = tmp_path / "report.docx"
    path.write_bytes(b"PK\x03\x04raw-office-container")

    result = await _read_with_console(path, tmp_path)

    assert isinstance(result, str)
    assert "raw-office-container" in result


@pytest.mark.asyncio
@pytest.mark.parametrize("denied", [False, True])
async def test_auto_mode_defers_to_console_scratchpad_permission(tmp_path, denied):
    from local_runtime.harness.auto_review.policy import TrustBoundary
    from local_runtime.harness.auto_review.reviewer import AutoReviewer

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    scope = _scratchpad_scope(tmp_path)
    reviewer = AutoReviewer(enabled=True, boundary=TrustBoundary(workspace_root=workspace))
    target = scope.work_dir / "note.txt"
    rules = (
        [PermissionRule(tool="write", pattern=str(target), action="deny")] if denied else []
    )
    toolset, ctx, tools = await _scratchpad_console(
        workspace, scope, auto_review=reviewer, rules=rules
    )
    if denied:
        with pytest.raises(PermissionError):
            await toolset.call_tool(
                "write",
                {"path": str(target), "content": "temporary"},
                ctx,
                tools["write"],
            )
        assert not target.exists()
    else:
        await toolset.call_tool(
            "write", {"path": str(target), "content": "temporary"}, ctx, tools["write"]
        )
        assert target.read_text() == "temporary"
    assert reviewer.budget.total == 0


@pytest.mark.parametrize("mode,include_background", [("plan", None), ("edit", False)])
async def test_foreground_only_execute_keeps_240_second_budget(tmp_path, monkeypatch, mode, include_background):
    backend = build_backend(tmp_path)
    toolset = HarnessConsoleCapability(mode=mode, include_background=include_background).get_toolset()
    ctx = RunContext(deps=HarnessDeps(backend=backend), model=TestModel(), usage=RunUsage())
    tool = (await toolset.get_tools(ctx))["execute"]
    args = tool.args_validator.validate_python({"command": "echo ok", "timeout": 120})
    # The output under its status line (``command_result``).
    assert (await toolset.call_tool("execute", args, ctx, tool)).endswith("):\nok\n")
    assert backend.list_background() == []
    received = []

    async def execute(command, timeout=None):
        received.append(timeout)
        return ExecuteResponse(output="ok", exit_code=0, truncated=False)

    monkeypatch.setattr(backend, "async_execute", execute)
    for extra in ({}, {"timeout": None}):
        args = tool.args_validator.validate_python({"command": "echo ok", **extra})
        assert (await toolset.call_tool("execute", args, ctx, tool)).endswith("):\nok")
    assert received == [240, 240]
    with pytest.raises(ValueError):
        tool.args_validator.validate_python({"command": "echo ok", "timeout": 241})
