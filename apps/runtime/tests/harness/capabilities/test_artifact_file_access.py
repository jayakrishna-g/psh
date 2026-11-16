"""The agent edits artifact files in the data dir with its regular file tools.

Artifacts live in ``<data-root>/artifacts/``, outside every workspace. That
folder is a writable root of the file sandbox (also when Scratchpad fences off
the rest of the data dir), and edits to existing artifact files need no
approval; anything else there still asks.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from local_runtime.chat.runtime_builder import chat_artifact_root
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.harness.permissions import PermissionEvaluator, PermissionRule
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from local_runtime.scratchpad.schema import ScratchpadRunScope
from pydantic_ai import ApprovalRequired
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage


def _scope(data_root: Path) -> ScratchpadRunScope:
    root = data_root / "workspaces" / "ws_1" / "chats" / "chat_a" / "scratchpad"
    (root / "work").mkdir(parents=True)
    return ScratchpadRunScope(
        workspace_id="ws_1",
        chat_id="chat_a",
        runtime_data_root=data_root,
        root=root,
        work_dir=root / "work",
        references=[],
    )


async def _console(
    tmp_path: Path,
    *,
    scratchpad: bool = True,
    rules: list[PermissionRule] | None = None,
    incognito: bool = False,
) -> tuple[Any, RunContext[HarnessDeps], dict[str, Any], ArtifactStore]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    data_root = tmp_path / "data"
    store = ArtifactStore(data_root)
    scope = _scope(data_root) if scratchpad else None
    capability = HarnessConsoleCapability(
        mode="edit",
        permissions=PermissionEvaluator(list(rules or []), workspace_root=workspace),
    )
    toolset = capability.get_toolset()
    assert toolset is not None
    ctx = RunContext(
        deps=HarnessDeps(
            backend=build_backend(
                workspace,
                scratchpad=scope,
                artifact_root=chat_artifact_root(data_root, incognito=incognito),
            ),
            scratchpad=scope,
        ),
        model=TestModel(),
        usage=RunUsage(),
    )
    return toolset, ctx, await toolset.get_tools(ctx), store


def _artifact(store: ArtifactStore) -> Path:
    return store.create(
        workspace_id="ws_1", chat_id="chat_a", kind="document", title="Report", content="before\n"
    ).path


@pytest.mark.asyncio
@pytest.mark.parametrize("scratchpad", [True, False])
async def test_artifact_files_are_edited_without_approval(tmp_path: Path, scratchpad: bool) -> None:
    toolset, ctx, tools, store = await _console(tmp_path, scratchpad=scratchpad)
    target = _artifact(store)

    await toolset.call_tool("read", {"path": str(target)}, ctx, tools["read"])
    await toolset.call_tool(
        "edit",
        {"path": str(target), "old_string": "before", "new_string": "after"},
        ctx,
        tools["edit"],
    )
    assert target.read_text(encoding="utf-8") == "after\n"

    await toolset.call_tool(
        "write", {"path": str(target), "content": "rewritten\n"}, ctx, tools["write"]
    )
    assert target.read_text(encoding="utf-8") == "rewritten\n"


@pytest.mark.asyncio
async def test_incognito_chats_get_no_way_into_the_artifacts_folder(tmp_path: Path) -> None:
    # They get no artifact tools either; an artifact outlives its chat.
    toolset, ctx, tools, store = await _console(tmp_path, incognito=True)
    target = _artifact(store)

    assert ctx.deps.backend.artifact_root is None
    with pytest.raises(ApprovalRequired):
        await toolset.call_tool(
            "write", {"path": str(target), "content": "rewritten\n"}, ctx, tools["write"]
        )
    assert target.read_text(encoding="utf-8") == "before\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["new-report.md", "notes.txt", "assets/new.md"])
@pytest.mark.parametrize("where", ["top", "artifact folder"])
async def test_other_files_in_the_artifacts_folder_still_ask(
    tmp_path: Path, name: str, where: str
) -> None:
    toolset, ctx, tools, store = await _console(tmp_path)
    artifact_path = _artifact(store)
    target = (store.directory if where == "top" else Path(artifact_path).parent) / name

    with pytest.raises(ApprovalRequired):
        await toolset.call_tool(
            "write", {"path": str(target), "content": "x"}, ctx, tools["write"]
        )
    assert not target.exists()


@pytest.mark.asyncio
async def test_a_link_out_of_the_folder_does_not_inherit_the_exemption(tmp_path: Path) -> None:
    toolset, ctx, tools, store = await _console(tmp_path)
    _artifact(store)
    outside = tmp_path / "workspace" / "elsewhere.md"
    outside.write_text("before\n", encoding="utf-8")
    link = store.directory / "linked.md"
    link.symlink_to(outside)

    with pytest.raises(ApprovalRequired):
        await toolset.call_tool(
            "write", {"path": str(link), "content": "x"}, ctx, tools["write"]
        )
    assert outside.read_text(encoding="utf-8") == "before\n"


@pytest.mark.asyncio
async def test_a_deny_rule_still_applies_to_artifact_files(tmp_path: Path) -> None:
    toolset, ctx, tools, store = await _console(
        tmp_path, rules=[PermissionRule(tool="write", pattern="*report.md", action="deny")]
    )
    target = _artifact(store)

    with pytest.raises(PermissionError):
        await toolset.call_tool(
            "write", {"path": str(target), "content": "x"}, ctx, tools["write"]
        )
    assert target.read_text(encoding="utf-8") == "before\n"


@pytest.mark.asyncio
async def test_the_rest_of_the_data_dir_stays_out_of_reach(tmp_path: Path) -> None:
    toolset, ctx, tools, store = await _console(tmp_path)
    _artifact(store)
    registry = tmp_path / "data" / "artifacts.json"

    result = await toolset.call_tool("read", {"path": str(registry)}, ctx, tools["read"])

    assert "denied" in str(result).lower() or "outside" in str(result).lower()
