"""``view_artifact``: the agent looks at its own artifact through the desktop app."""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness.capabilities.artifact.capability import ArtifactsCapability
from local_runtime.harness.capabilities.artifact.render import (
    DESKTOP_ARTIFACT_RENDER_TOOL,
    ArtifactRender,
    ArtifactRenderError,
    DesktopArtifactRenderer,
    describe_render,
)
from local_runtime.harness.factory import build_capabilities
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from pydantic_ai import ModelRetry
from pydantic_ai.messages import BinaryContent, BinaryImage
from structlog.testing import capture_logs

POSTER = 'export const size = "a4";\nexport default () => <p className="text-sm">Fine print</p>;'
SHOT = BinaryImage(data=b"JPEG", media_type="image/jpeg")
REPORT: dict[str, Any] = {
    "status": "rendered",
    "error": None,
    "size": {"width": 1240, "height": 1754},
    "canvases": [{"width": 1240, "height": 1754}],
    "issues": [
        {
            "type": "small-text",
            "line": 2,
            "element": "p",
            "text": "Fine print",
            "detail": "is 14px, too small to read here (under 18px)",
        }
    ],
    "outline": [],
    "consoleErrors": [],
    "elapsedMs": 1900,
}


@dataclass
class FakeRenderer:
    report: dict[str, Any] = field(default_factory=lambda: dict(REPORT))
    image: BinaryContent | None = field(default_factory=lambda: SHOT)
    fail: str | None = None
    calls: list[dict[str, Any]] = field(default_factory=list)

    async def render(self, **request: Any) -> ArtifactRender:
        self.calls.append(request)
        if self.fail:
            raise ArtifactRenderError(self.fail)
        return ArtifactRender(report=self.report, image=self.image if request["image"] else None)


def _tools(
    tmp_path: Path, renderer: FakeRenderer | None, *, can_see_images: bool = True
) -> tuple[dict, ArtifactsCapability]:
    capability = ArtifactsCapability(
        workspace_id="ws_1",
        chat_id="chat_a",
        artifact_store=ArtifactStore(tmp_path / "data"),
        renderer=renderer,
        can_see_images=can_see_images,
    )
    toolset = capability.get_toolset()
    assert toolset is not None
    return {name: tool.function for name, tool in toolset.tools.items()}, capability


@pytest.mark.asyncio
async def test_viewing_renders_the_file_and_returns_the_report_with_the_screenshot(
    tmp_path: Path,
) -> None:
    renderer = FakeRenderer()
    tools, _ = _tools(tmp_path, renderer)
    created = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)

    result = await tools["view_artifact"](artifact=created["path"])

    assert renderer.calls == [
        {
            "kind": "poster",
            "title": "AI Day",
            "content": POSTER,
            "assets": {},
            "slide": None,
            "width": None,
            "image": True,
            "outline": False,
        }
    ]
    report, image = result
    assert image is SHOT
    assert report.startswith('Rendered the poster "AI Day" on its 1240×1754 canvas in 1.9 s.')
    assert '- line 2: <p> "Fine print" is 14px, too small to read here (under 18px)' in report
    assert "call view_artifact again" in report
    assert "judge the composition" in report


@pytest.mark.asyncio
async def test_a_text_only_model_gets_an_outline_instead_of_a_screenshot(tmp_path: Path) -> None:
    renderer = FakeRenderer(
        report={
            **REPORT,
            "issues": [],
            "outline": [
                {
                    "line": 2,
                    "text": "Fine print",
                    "x": 112,
                    "y": 1600,
                    "width": 120,
                    "height": 20,
                    "fontSize": 14,
                    "fontWeight": 400,
                    "color": "#f8fafc",
                },
            ],
        }
    )
    tools, capability = _tools(tmp_path, renderer, can_see_images=False)
    created = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)

    # By id works as well as by path.
    report = await tools["view_artifact"](artifact=created["artifact_id"])

    assert renderer.calls[0]["image"] is False and renderer.calls[0]["outline"] is True
    assert isinstance(report, str)
    assert "No layout problems found" in report
    assert '- x 112, y 1600, 120×20: 14px #f8fafc, line 2: "Fine print"' in report
    instructions = capability.get_instructions() or ""
    assert "call `view_artifact`" in instructions and "returns a screenshot" not in instructions


@pytest.mark.asyncio
async def test_decks_report_by_slide_and_explain_the_overview(tmp_path: Path) -> None:
    renderer = FakeRenderer(
        report={
            **REPORT,
            "status": "error",
            "error": "Slide 4 crashed: Error: missing data",
            "canvases": [{"slide": n, "width": 1920, "height": 1080} for n in range(1, 5)],
            "issues": [
                {
                    "type": "small-text",
                    "slide": 3,
                    "line": 10,
                    "element": "tspan",
                    "text": "Jan, Feb",
                    "count": 2,
                    "detail": "is 16px, too small to read here (under 18px)",
                },
            ],
            "consoleErrors": ["Error: missing data"],
        }
    )
    tools, _ = _tools(tmp_path, renderer)
    created = tools["create_artifact"](
        kind="slides", title="Q3", content="export default [() => <h1/>];"
    )

    report, _image = await tools["view_artifact"](artifact=created["path"])

    assert report.startswith('Rendered the deck "Q3" (4 slides)')
    assert "Render error: Slide 4 crashed: Error: missing data" in report
    assert "Console errors:\n- Error: missing data" in report
    assert '- slide 3, line 10: <tspan> ×2 "Jan, Feb" is 16px' in report
    assert "overview of every slide" in report


@pytest.mark.asyncio
async def test_one_slide_and_a_window_width_reach_the_renderer(tmp_path: Path) -> None:
    renderer = FakeRenderer()
    tools, _ = _tools(tmp_path, renderer)
    deck = tools["create_artifact"](
        kind="slides", title="Q3", content="export default [() => <h1/>];"
    )
    page = tools["create_artifact"](
        kind="react", title="App", content="export default () => <main/>;"
    )

    await tools["view_artifact"](artifact=deck["path"], slide=2)
    await tools["view_artifact"](artifact=page["path"], width=390)

    assert (renderer.calls[0]["slide"], renderer.calls[0]["width"]) == (2, None)
    assert (renderer.calls[1]["slide"], renderer.calls[1]["width"]) == (None, 390)


@pytest.mark.asyncio
async def test_bad_requests_are_retry_prompts_and_markdown_is_read_not_rendered(
    tmp_path: Path,
) -> None:
    renderer = FakeRenderer()
    tools, _ = _tools(tmp_path, renderer)
    poster = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)
    page = tools["create_artifact"](
        kind="react", title="App", content="export default () => <main/>;"
    )
    doc = tools["create_artifact"](kind="document", title="Notes", content="# Notes")

    with pytest.raises(ModelRetry, match="no artifact"):
        await tools["view_artifact"](artifact="/tmp/elsewhere.poster.jsx")
    with pytest.raises(ModelRetry, match="only applies to slides"):
        await tools["view_artifact"](artifact=poster["path"], slide=1)
    with pytest.raises(ModelRetry, match="fixed canvas"):
        await tools["view_artifact"](artifact=poster["path"], width=800)
    with pytest.raises(ModelRetry, match="between 320 and 2560"):
        await tools["view_artifact"](artifact=page["path"], width=100)
    assert "read it with read" in await tools["view_artifact"](artifact=doc["path"])
    assert renderer.calls == []


@pytest.mark.asyncio
async def test_a_failed_render_is_reported_not_retried(tmp_path: Path) -> None:
    tools, _ = _tools(tmp_path, FakeRenderer(fail="timed out"))
    created = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)

    with capture_logs() as logs:
        result = await tools["view_artifact"](artifact=created["path"])

    assert result.startswith("Could not render the artifact: timed out.")
    # Logged too: a renderer that fails every time must show up in runtime.log.
    assert [(e["event"], e["error"]) for e in logs if e["log_level"] == "warning"] == [
        ("view_artifact_render_failed", "timed out")
    ]


def test_without_the_desktop_there_is_no_view_tool_and_no_hint_to_use_it(tmp_path: Path) -> None:
    tools, capability = _tools(tmp_path, None)
    with_view, viewing = _tools(tmp_path / "other", FakeRenderer())

    assert "view_artifact" not in tools
    assert (
        "view_artifact"
        not in tools["create_artifact"](kind="poster", title="A", content=POSTER)["message"]
    )
    assert "view_artifact" not in (capability.get_instructions() or "")
    assert (
        "Call view_artifact"
        in with_view["create_artifact"](kind="poster", title="A", content=POSTER)["message"]
    )
    assert (
        "view_artifact"
        not in with_view["create_artifact"](kind="document", title="D", content="# D")["message"]
    )
    assert "screenshot" in (viewing.get_instructions() or "")


@dataclass
class FakeDesktop:
    result: Any = None
    error: Exception | None = None
    calls: list[tuple[str, dict[str, Any]]] = field(default_factory=list)

    async def direct_call_tool(self, name: str, args: dict[str, Any]) -> Any:
        self.calls.append((name, args))
        if self.error:
            raise self.error
        return self.result


@pytest.mark.asyncio
async def test_the_desktop_renderer_calls_the_hidden_tool_and_splits_report_and_image() -> None:
    desktop = FakeDesktop(result=[REPORT, SHOT])
    renderer = DesktopArtifactRenderer(desktop)

    render = await renderer.render(
        kind="slides", title="Q3", content="x", slide=2, width=None, image=True, outline=False
    )

    assert desktop.calls == [
        (
            DESKTOP_ARTIFACT_RENDER_TOOL,
            {
                "kind": "slides",
                "title": "Q3",
                "content": "x",
                "image": True,
                "outline": False,
                "slide": 2,
            },
        )
    ]
    assert render.report == REPORT and render.image is SHOT

    desktop.result = REPORT
    assert (
        await renderer.render(
            kind="react", title="A", content="x", slide=None, width=390, image=False, outline=True
        )
    ).image is None
    assert desktop.calls[-1][1]["width"] == 390 and "slide" not in desktop.calls[-1][1]


@pytest.mark.asyncio
async def test_a_desktop_that_stops_answering_times_out(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    from local_runtime.harness.capabilities.artifact import render as render_module

    class Hung:
        async def direct_call_tool(self, name: str, args: dict[str, Any]) -> Any:
            await asyncio.sleep(10)

    monkeypatch.setattr(render_module, "RENDER_TIMEOUT_SECONDS", 0.05)
    with pytest.raises(ArtifactRenderError, match="did not answer"):
        await DesktopArtifactRenderer(Hung()).render(
            kind="html", title="A", content="x", slide=None, width=None, image=True, outline=False
        )


@pytest.mark.asyncio
async def test_desktop_failures_become_render_errors() -> None:
    for desktop, message in [
        (FakeDesktop(error=ModelRetry("Desktop MCP tool timed out: artifact_render")), "timed out"),
        (FakeDesktop(result="not a report"), "without a render report"),
    ]:
        with pytest.raises(ArtifactRenderError, match=message):
            await DesktopArtifactRenderer(desktop).render(
                kind="html",
                title="A",
                content="x",
                slide=None,
                width=None,
                image=True,
                outline=False,
            )


def test_an_empty_report_still_reads_sensibly() -> None:
    text = describe_render(
        ArtifactRender(report={"status": "timeout"}), kind="react", title="App", slide=None
    )

    assert text.startswith('Rendered "App" in 0.0 s.')
    assert "did not finish loading in time" in text


def test_the_builder_gives_artifacts_the_desktop_renderer_when_one_is_attached(
    tmp_path: Path,
) -> None:
    desktop = FakeDesktop()
    store = ArtifactStore(tmp_path / "data")

    def artifacts(caps: list[Any]) -> ArtifactsCapability:
        return next(c for c in caps if isinstance(c, ArtifactsCapability))

    with_desktop, _ = build_capabilities(
        "edit",
        workspace_id="ws_1",
        chat_id="chat_a",
        artifact_store=store,
        desktop_mcp=[("desktop_mcp", desktop, None)],
    )
    without, _ = build_capabilities(
        "edit", workspace_id="ws_1", chat_id="chat_a", artifact_store=store
    )

    capability = artifacts(with_desktop)
    assert isinstance(capability.renderer, DesktopArtifactRenderer)
    assert capability.renderer.toolset is desktop
    assert capability.can_see_images is False
    # Without the desktop there is nothing to draw an artifact with, so there are no artifact tools.
    assert not any(isinstance(c, ArtifactsCapability) for c in without)


@pytest.mark.asyncio
async def test_the_render_check_sees_the_artifacts_assets(tmp_path: Path) -> None:
    renderer = FakeRenderer()
    tools, capability = _tools(tmp_path, renderer)
    created = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)
    capability.artifact_store.add_asset(created["artifact_id"], "logo.png", b"\x89PNG-bytes")

    await tools["view_artifact"](artifact=created["path"])

    assert renderer.calls[0]["assets"] == {
        "assets/logo.png": "data:image/png;base64," + base64.b64encode(b"\x89PNG-bytes").decode()
    }
