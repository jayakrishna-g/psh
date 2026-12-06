"""A shell command the permission policy refuses never starts a process.

Denies are enforced where the console builds its toolset: every ``execute``
and ``run_in_background`` call goes through the approval predicate, which
evaluates the command and raises on a deny before the tool runs. The backend
spawns whatever it is given. Upstream ``LocalBackend`` had a
``_check_permission_sync`` hook here, but it only checked a ruleset Cairnly never
passed, so it allowed everything; these tests hold the boundary that actually
refuses.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.harness.permissions import PermissionEvaluator, PermissionRule
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage


@pytest.fixture
def spawned(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Commands that reached a shell spawn (none actually starts)."""
    commands: list[str] = []

    async def _record(args: Any, *, command: str, **kwargs: Any) -> Any:
        commands.append(command)
        raise RuntimeError("spawning is stubbed out in this test")

    monkeypatch.setattr("local_runtime.harness.backend.spawn_shell", _record)
    # The real child environment publishes rg into the
    # runtime install root (the developer's own ~/.cairnly) before spawning.
    monkeypatch.setattr("local_runtime.harness.backend.child_shell_env", lambda: {})
    return commands


async def _console(workspace: Path, evaluator: PermissionEvaluator):
    toolset = HarnessConsoleCapability(
        mode="edit", include_background=True, permissions=evaluator
    ).get_toolset()
    assert toolset is not None
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(workspace)),
        model=TestModel(),
        usage=RunUsage(),
        tool_call_id="call",
    )
    return toolset, ctx, await toolset.get_tools(ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", ["execute", "run_in_background"])
async def test_a_denied_command_never_spawns(tmp_path: Path, spawned: list[str], tool: str) -> None:
    evaluator = PermissionEvaluator(
        [PermissionRule(tool="execute", pattern="rm *", action="deny")],
        workspace_root=tmp_path,
    )
    toolset, ctx, tools = await _console(tmp_path, evaluator)

    with pytest.raises(PermissionError):
        await toolset.call_tool(tool, {"command": "rm -rf build"}, ctx, tools[tool])

    assert spawned == []


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", ["execute", "run_in_background"])
async def test_the_read_only_shell_refuses_a_write_before_spawning(
    tmp_path: Path, spawned: list[str], tool: str
) -> None:
    evaluator = PermissionEvaluator([], workspace_root=tmp_path, read_only_execute=True)
    toolset, ctx, tools = await _console(tmp_path, evaluator)

    with pytest.raises(PermissionError):
        await toolset.call_tool(tool, {"command": "touch made.txt"}, ctx, tools[tool])

    assert spawned == []


@pytest.mark.asyncio
async def test_an_allowed_command_does_reach_the_spawn(tmp_path: Path, spawned: list[str]) -> None:
    """The control: the stub above would have seen a command that got through."""
    evaluator = PermissionEvaluator([], workspace_root=tmp_path, read_only_execute=True)
    toolset, ctx, tools = await _console(tmp_path, evaluator)

    await toolset.call_tool("execute", {"command": "ls"}, ctx, tools["execute"])

    assert spawned == ["ls"]
