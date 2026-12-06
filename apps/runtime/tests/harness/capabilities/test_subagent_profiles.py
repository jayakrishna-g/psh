from pathlib import Path

import pytest
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.capabilities.subagent.profiles import load_workspace_subagents
from pydantic_ai.models.test import TestModel


def _load(root: Path):
    return load_workspace_subagents(
        root, subagent_model=TestModel(), context_window=32000, compact_threshold=0.85
    )


def _write(root: Path, name: str, text: str):
    directory = root / ".cairnly" / "agents"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / name
    path.write_text(text)
    return path


def test_workspace_profile_is_advertised_and_keeps_runtime_capabilities(tmp_path):
    _write(
        tmp_path,
        "Test_Runner.agent.md",
        "---\nname: Test Runner\ndescription: Run tests\n---\nRun focused tests and report failures.\n",
    )
    builder = HarnessCapabilityBuilder(
        CapabilityBuildContext(mode="edit", workspace_root=tmp_path, subagent_model=TestModel())
    )
    builder.add_subagents()
    configs = builder.capabilities[0].subagents
    assert [c["name"] for c in configs] == ["general-purpose", "Test_Runner"]
    custom = configs[1]
    assert "Run focused tests" in custom["instructions"]
    assert "Test Runner: Run tests" == custom["description"]
    assert {type(c).__name__ for c in custom["agent_kwargs"]["capabilities"]} >= {
        "SubAgentInternalsCapability",
        "ScratchpadCapability",
        "SubAgentContextManagerCapability",
        "ToolErrorShield",
        "ToolRetryFloorCapability",
    }


@pytest.mark.parametrize(
    "text",
    [
        "no frontmatter",
        "---\n[bad]\n---\nInstructions",
        "---\ndescription: [bad]\n---\nInstructions",
        "---\ndescription: valid\nenabled: maybe\n---\nInstructions",
        "---\ndescription: valid\nid: ../outside\n---\nInstructions",
        "---\ndescription: valid\nid: general-purpose\n---\nInstructions",
        "---\ndescription: valid\nmodel: arbitrary\n---\nInstructions",
        "---\ndescription: valid\n---\n",
        "---\ndescription: valid\nenabled: false\n---\nInstructions",
        pytest.param("x" * (128 * 1024 + 1), id="oversized-profile"),
    ],
)
def test_invalid_or_disabled_profile_does_not_break_valid_sibling(tmp_path, text):
    _write(tmp_path, "bad.agent.md", text)
    _write(tmp_path, "good.agent.md", "---\ndescription: Good\n---\nInstructions")
    assert [c["name"] for c in _load(tmp_path)] == ["good"]


def test_duplicate_ids_and_external_symlinks_are_skipped(tmp_path):
    _write(tmp_path, "a.agent.md", "---\nid: same\ndescription: First\n---\nInstructions")
    _write(tmp_path, "b.agent.md", "---\nid: SAME\ndescription: Second\n---\nInstructions")
    external = tmp_path / "outside.agent.md"
    external.write_text("---\ndescription: Outside\n---\nInstructions")
    (tmp_path / ".cairnly/agents/link.agent.md").symlink_to(external)
    assert [c["name"] for c in _load(tmp_path)] == ["same"]


def test_reload_observes_edit_and_removal(tmp_path):
    assert _load(tmp_path) == []
    path = _write(tmp_path, "agent.agent.md", "---\ndescription: Old\n---\nOld body")
    assert "Old body" in _load(tmp_path)[0]["instructions"]
    path.write_text("---\ndescription: New\n---\nNew body")
    assert "New body" in _load(tmp_path)[0]["instructions"]
    path.unlink()
    assert _load(tmp_path) == []


def test_only_agent_suffix_is_discovered(tmp_path):
    _write(tmp_path, 'review.agent.md', '---\ndescription: Review\n---\nReview changes.')
    _write(tmp_path, 'ignored.md', '---\ndescription: Ignored\n---\nDo not load.')
    assert [c['name'] for c in _load(tmp_path)] == ['review']
