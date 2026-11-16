"""The public file-tool protocol and its permission/history consumers."""

import pytest
from local_runtime.harness.auto_review.policy import Tier, TrustBoundary, classify_action
from local_runtime.harness.auto_review.reviewer import AutoReviewer
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.harness.permissions import (
    PermissionEvaluator,
    PermissionRule,
    canonical_target,
    suggest_persist_patterns,
)
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage


async def console(tmp_path):
    toolset = HarnessConsoleCapability(mode="dangerous-edit").get_toolset()
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)),
        model=TestModel(),
        usage=RunUsage(),
    )
    return toolset, ctx, await toolset.get_tools(ctx)


@pytest.mark.asyncio
async def test_dsh_named_tools_write_read_edit_and_find_the_same_file(tmp_path):
    toolset, ctx, tools = await console(tmp_path)

    async def call(name, **args):
        tool = tools[name]
        return await toolset.call_tool(name, tool.args_validator.validate_python(args), ctx, tool)

    await call("write", path="sample.py", content="VALUE = 1\n")
    assert "VALUE = 1" in await call("read", path="sample.py")
    await call("edit", path="sample.py", old_string="VALUE = 1", new_string="VALUE = 2")
    assert (tmp_path / "sample.py").read_bytes() == b"VALUE = 2\n"
    assert "VALUE = 2" in await call(
        "grep", pattern="VALUE", path="sample.py", output_mode="content"
    )
    assert "sample.py" in await call("glob", pattern="*.py")


@pytest.mark.asyncio
async def test_directory_listing_keeps_names_sizes_and_default_workspace_path(tmp_path):
    (tmp_path / "folder").mkdir()
    (tmp_path / "notes.txt").write_bytes(b"abc")
    toolset, ctx, tools = await console(tmp_path)
    tool = tools["ls"]
    args = tool.args_validator.validate_python({})
    result = await toolset.call_tool("ls", args, ctx, tool)
    assert result.startswith("Contents of .:")
    assert "  folder/" in result
    assert "  notes.txt (3 bytes)" in result


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "invalid",
    [
        {},
        {"old_string": "old"},
        {"new_string": "new"},
        {"edits": [{"old_string": "old", "new_string": "new"}]},
        {"old_string": "old", "new_string": "new", "edits": []},
    ],
)
async def test_edit_accepts_one_complete_pair_and_rejects_batch_arguments(tmp_path, invalid):
    target = tmp_path / "sample.py"
    target.write_bytes(b"old\n")
    _, _, tools = await console(tmp_path)
    tool = tools["edit"]
    with pytest.raises(ValueError):
        tool.args_validator.validate_python({"path": "sample.py", **invalid})
    assert target.read_bytes() == b"old\n"


@pytest.mark.parametrize(("name", "action"), [("read", "allow"), ("write", "ask"), ("edit", "ask")])
def test_renamed_tools_keep_native_permission_defaults(name, action):
    assert PermissionEvaluator([]).evaluate(name, {"path": "sample.py"}) == action


@pytest.mark.parametrize(
    ("old", "new"), [("read_file", "read"), ("write_file", "write"), ("edit_file", "edit")]
)
@pytest.mark.parametrize("action", ["allow", "ask", "deny"])
def test_existing_and_new_permission_rules_cover_both_file_tool_names(old, new, action):
    args = {"path": "private/key.txt"}
    for rule_name, called_name in [(old, new), (new, old)]:
        evaluator = PermissionEvaluator([PermissionRule(rule_name, "private/*", action)])
        assert evaluator.evaluate(called_name, args) == action


@pytest.mark.parametrize("name", ["read", "write", "edit"])
def test_renamed_tools_offer_file_scopes_for_the_actual_target(name):
    args = {"path": "src/app.py"}
    assert canonical_target(name, args) == "src/app.py"
    assert suggest_persist_patterns(name, args) == [
        {"label": "This file only", "pattern": "src/app.py"},
        {"label": "All files under src/", "pattern": "src/*"},
        {"label": "All files", "pattern": "*"},
    ]


@pytest.mark.parametrize(
    ("name", "tier"),
    [("read", Tier.ALLOWLIST), ("write", Tier.IN_PROJECT_WRITE), ("edit", Tier.IN_PROJECT_WRITE)],
)
def test_auto_review_classifies_the_renamed_file_tools(tmp_path, name, tier):
    actual, findings = classify_action(
        name, {"path": str(tmp_path / "sample.py")}, TrustBoundary(workspace_root=tmp_path)
    )
    assert actual is tier
    assert not findings


@pytest.mark.parametrize(("name", "field"), [("write", "content"), ("edit", "new_string")])
def test_auto_review_keeps_written_payloads_after_the_rename(tmp_path, name, field):
    reviewer = AutoReviewer(enabled=True, boundary=TrustBoundary(workspace_root=tmp_path))
    reviewer.record_write(name, {"path": "deploy.sh", field: "echo checked"})
    assert reviewer.payloads.referenced_by("sh deploy.sh") == [("deploy.sh", "echo checked")]


@pytest.mark.asyncio
async def test_plan_mode_exposes_reads_and_hides_both_renamed_mutations(tmp_path):
    toolset = HarnessConsoleCapability(mode="plan").get_toolset()
    ctx = RunContext(
        deps=HarnessDeps(backend=build_backend(tmp_path)), model=TestModel(), usage=RunUsage()
    )
    tools = await toolset.get_tools(ctx)
    assert "read" in tools
    assert not {"write", "edit", "write_file", "edit_file"} & tools.keys()
