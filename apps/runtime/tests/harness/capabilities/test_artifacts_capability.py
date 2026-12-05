"""``ArtifactsCapability``: tools, instructions, wiring and auto-review policy."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness.auto_review.policy import (
    ARTIFACT_WRITE_TOOLS,
    READ_ONLY_TOOLS,
    Tier,
    classify_action,
)
from local_runtime.harness.capabilities.artifact.capability import (
    ARTIFACT_CDN_ORIGINS,
    ARTIFACT_SKILLS,
    ARTIFACT_TOOL_NAMES,
    REACT_ARTIFACT_PACKAGES,
    ArtifactsCapability,
)
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from pydantic_ai import ModelRetry
from tests.builtin_plugins import builtin_snapshot


def _tools(tmp_path: Path, workspace_id: str = "ws_1") -> tuple[dict, ArtifactStore]:
    store = ArtifactStore(tmp_path / "data")
    capability = ArtifactsCapability(
        workspace_id=workspace_id, chat_id="chat_a", artifact_store=store
    )
    toolset = capability.get_toolset()
    assert toolset is not None
    return {name: tool.function for name, tool in toolset.tools.items()}, store


def test_the_tool_surface_is_create_list_rename_and_assets(tmp_path: Path) -> None:
    tools, _ = _tools(tmp_path)

    # view_artifact needs the desktop app to draw with (test_artifact_view.py).
    assert set(tools) == ARTIFACT_TOOL_NAMES - {"view_artifact"}
    assert set(tools) == {"create_artifact", "list_artifacts", "rename_artifact", "add_artifact_asset"}
    # Listing and viewing only read; creating writes a new file, renaming a title.
    assert {"list_artifacts", "view_artifact"} <= READ_ONLY_TOOLS
    assert "create_artifact" not in READ_ONLY_TOOLS
    assert ARTIFACT_WRITE_TOOLS == {"create_artifact", "rename_artifact"}


def test_create_writes_the_file_in_the_data_dir_and_list_points_at_it(tmp_path: Path) -> None:
    tools, store = _tools(tmp_path)

    created = tools["create_artifact"](
        kind="html", title="Chart", content="<!doctype html><p>v1</p>"
    )
    listed = tools["list_artifacts"]()

    path = (tmp_path / "data" / "artifacts" / "chart" / "chart.html").resolve()
    assert created["status"] == "created" and created["path"] == str(path)
    assert path.read_text() == "<!doctype html><p>v1</p>"
    assert "Edit that file" in created["message"]
    assert f"{path.parent / 'assets'} with add_artifact_asset" in created["message"]
    assert created["artifact_id"] in listed and str(path) in listed and "html" in listed
    [record] = store.list_artifacts()
    assert (record.record.workspace_id, record.record.chat_id) == ("ws_1", "chat_a")


def test_list_shows_the_artifacts_made_in_this_workspace(tmp_path: Path) -> None:
    tools, _ = _tools(tmp_path)
    other, _ = _tools(tmp_path, workspace_id="ws_2")
    tools["create_artifact"](kind="document", title="Mine", content="m")
    other["create_artifact"](kind="document", title="Theirs", content="t")

    listed = tools["list_artifacts"]()

    assert "Mine" in listed and "Theirs" not in listed


def test_bad_requests_become_retry_prompts_for_the_model(tmp_path: Path) -> None:
    tools, _ = _tools(tmp_path)

    with pytest.raises(ModelRetry, match="kind must be one of"):
        tools["create_artifact"](kind="pdf", title="x", content="x")
    assert tools["list_artifacts"]() == "No artifacts made in this workspace yet."


def test_instructions_teach_files_kinds_and_the_cdn_allowlist(tmp_path: Path) -> None:
    capability = ArtifactsCapability(
        workspace_id="ws_1", chat_id="chat_a", artifact_store=ArtifactStore(tmp_path)
    )

    text = capability.get_instructions()

    assert text is not None
    for needle in (
        "`document`",
        "`html`",
        "`react`",
        "`slides`",
        "`poster`",
        "`plan`",
        "outside\nthis project",
        "absolute path",
        "need no\napproval",
        "`read`",
        "add_artifact_asset",
        '`<img src="assets/logo.png" />`',
        "Use an image only where the subject has to be seen",
        "After you place an image, look at the artifact",
        "<!doctype html>",
        *ARTIFACT_CDN_ORIGINS,
    ):
        assert needle in text, needle
    for needle in (
        ".slides.jsx",
        ".poster.jsx",
        "annotations naming its path",
        "never by creating a new artifact",
    ):
        assert needle in text, needle
    for package in REACT_ARTIFACT_PACKAGES:
        assert f"`{package}`" in text
    for skill in ARTIFACT_SKILLS.values():
        assert f"`{skill}`" in text
    # Images are welcome, as assets; only loading them from other hosts is not.
    assert "no remote images" not in text.lower() and "images or fonts from other hosts" not in text
    assert ArtifactsCapability().get_instructions() is None


def test_auto_mode_treats_create_artifact_as_an_in_project_write(tmp_path: Path) -> None:
    from local_runtime.harness.auto_review.policy import TrustBoundary

    tier, findings = classify_action(
        "create_artifact",
        {"kind": "document", "title": "x", "content": "y"},
        TrustBoundary(workspace_root=tmp_path),
    )

    assert (tier, findings) == (Tier.IN_PROJECT_WRITE, [])


def _capability_names(mode: str, **context: Any) -> list[str]:
    result = (
        HarnessCapabilityBuilder(CapabilityBuildContext(mode=mode, plugins=builtin_snapshot(), **context))
        .add_standard_stack()
        .build()
    )
    return [type(c).__name__ for c in result.capabilities]


def _chat_with_desktop(tmp_path: Path) -> dict[str, Any]:
    return {
        "artifact_store": ArtifactStore(tmp_path),
        "workspace_id": "ws_1",
        "chat_id": "chat_a",
        "desktop_mcp": [("desktop_mcp", object(), None)],
    }


@pytest.mark.parametrize("mode", ["edit", "dangerous-edit"])
def test_artifacts_come_right_after_plans_in_chats_the_desktop_can_show(
    tmp_path: Path, mode: str
) -> None:
    chat = _chat_with_desktop(tmp_path)
    with_desktop = _capability_names(mode, **chat)

    assert with_desktop.index("ArtifactsCapability") == with_desktop.index("PlanCapability") + 1
    assert "ArtifactsCapability" not in _capability_names(mode)
    # No chat (SDK, tests): nothing to file an artifact under.
    assert "ArtifactsCapability" not in _capability_names(mode, **{**chat, "chat_id": None})


@pytest.mark.parametrize("mode", ["edit", "dangerous-edit"])
def test_no_artifact_tools_without_the_desktop_to_show_them(tmp_path: Path, mode: str) -> None:
    # The CLI on its own, or an SSH runtime: the agent could make an artifact
    # but neither it nor the user could look at it.
    chat = {**_chat_with_desktop(tmp_path), "desktop_mcp": None}

    assert "ArtifactsCapability" not in _capability_names(mode, **chat)
    assert "ArtifactsCapability" not in _capability_names(mode, **{**chat, "desktop_mcp": []})


def test_incognito_chats_have_no_artifact_tools(tmp_path: Path) -> None:
    # An artifact outlives its chat in the user's artifacts folder.
    assert "ArtifactsCapability" not in _capability_names(
        "edit", **_chat_with_desktop(tmp_path), incognito=True
    )


def test_plan_mode_has_no_artifact_tools(tmp_path: Path) -> None:
    assert "ArtifactsCapability" not in _capability_names("plan", **_chat_with_desktop(tmp_path))


def test_rename_gives_an_artifact_a_new_title_and_keeps_its_file(tmp_path: Path) -> None:
    tools, store = _tools(tmp_path)
    created = tools["create_artifact"](kind="slides", title="Q3 review", content="export default [];")

    by_path = tools["rename_artifact"](artifact=created["path"], title="Q4 plan")
    by_id = tools["rename_artifact"](artifact=created["artifact_id"], title="Q4 plan, v2")

    assert by_path == f'Renamed to "Q4 plan". Its file is still {created["path"]}.'
    assert "Q4 plan, v2" in by_id
    [record] = store.list_artifacts()
    assert record.record.title == "Q4 plan, v2" and str(record.path) == created["path"]
    with pytest.raises(ModelRetry, match="no artifact"):
        tools["rename_artifact"](artifact="/elsewhere/deck.slides.jsx", title="X")
    with pytest.raises(ModelRetry, match="title must not be empty"):
        tools["rename_artifact"](artifact=created["path"], title="  ")
