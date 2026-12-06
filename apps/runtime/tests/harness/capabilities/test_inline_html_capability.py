from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness.auto_review.policy import READ_ONLY_TOOLS
from local_runtime.harness.capabilities.artifact.capability import ARTIFACT_CDN_ORIGINS
from local_runtime.harness.capabilities.artifact.render import (
    ArtifactRender,
    ArtifactRenderError,
)
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.capabilities.inline_html import (
    DESIGN_KIT_COLOR_CLASSES,
    DESIGN_KIT_LIBRARIES,
    INLINE_HTML_THEME_EVENT,
    INLINE_HTML_THEME_TOKENS,
    MAX_INLINE_HTML_BYTES,
    PREVIEW_HTML_TOOL_NAME,
    SHOW_HTML_TOOL_NAME,
    InlineHtmlCapability,
    check_inline_html,
)
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from pydantic_ai import ModelRetry
from pydantic_ai.messages import BinaryContent
from tests.builtin_plugins import builtin_snapshot

BINDINGS_CHAT = Path(__file__).resolve().parents[5] / "packages" / "runtime-bindings" / "src" / "chat"
BINDINGS_THEME = BINDINGS_CHAT / "inline-html.ts"
BINDINGS_KIT = BINDINGS_CHAT / "design-kit.ts"

CHART = """<!doctype html>
<html><head><style>.bar{height:120px;background:var(--chart-1)}</style>
<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js"></script>
</head><body><div class="bar"></div><a href="https://example.com/docs">Docs</a></body></html>"""


def _names(mode: str = "edit", **kwargs: Any) -> list[str]:
    result = (
        HarnessCapabilityBuilder(CapabilityBuildContext(mode=mode, plugins=builtin_snapshot(), **kwargs))
        .add_standard_stack()
        .build()
    )
    return [type(capability).__name__ for capability in result.capabilities]


def _desktop_chat(tmp_path: Path) -> dict[str, Any]:
    return {
        "artifact_store": ArtifactStore(tmp_path),
        "workspace_id": "ws_1",
        "chat_id": "chat_a",
        "desktop_mcp": [("desktop_mcp", object(), None)],
    }


def _show_html_tool():
    toolset = InlineHtmlCapability().get_toolset()
    assert toolset is not None
    return toolset.tools[SHOW_HTML_TOOL_NAME]


def _show_html():
    return _show_html_tool().function


@pytest.mark.parametrize("mode", ["edit", "plan", "dangerous-edit"])
def test_offered_in_desktop_chats_in_every_mode(tmp_path: Path, mode: str) -> None:
    names = _names(mode, **_desktop_chat(tmp_path))

    assert "InlineHtmlCapability" in names
    if "ArtifactsCapability" in names:
        assert names.index("InlineHtmlCapability") == names.index("ArtifactsCapability") + 1


def test_incognito_chats_keep_inline_html_but_not_artifacts(tmp_path: Path) -> None:
    names = _names("edit", **_desktop_chat(tmp_path), incognito=True)

    assert "InlineHtmlCapability" in names
    assert "ArtifactsCapability" not in names


def test_not_offered_without_the_desktop_or_a_chat(tmp_path: Path) -> None:
    chat = _desktop_chat(tmp_path)

    # The CLI or VS Code on its own, or an SSH runtime: nothing could draw it.
    assert "InlineHtmlCapability" not in _names(**{**chat, "desktop_mcp": None})
    assert "InlineHtmlCapability" not in _names(**{**chat, "desktop_mcp": []})
    assert "InlineHtmlCapability" not in _names(**{**chat, "chat_id": None})


def test_showing_and_previewing_a_page_need_no_review() -> None:
    assert SHOW_HTML_TOOL_NAME in READ_ONLY_TOOLS
    assert PREVIEW_HTML_TOOL_NAME in READ_ONLY_TOOLS


def test_a_valid_page_is_shown_and_not_echoed() -> None:
    result = _show_html()(title="Latency by region", html=CHART)

    # Clients find shown pages by this opening (runtime-bindings `parseInlineHtmlCall`).
    assert result.startswith("Shown to the user above your final reply")
    assert "<html" not in result


@pytest.mark.parametrize(
    "title, html, message",
    [
        ("Chart", "   ", "empty"),
        ("  ", CHART, "title"),
        ("Chart", "<div>" + "x" * MAX_INLINE_HTML_BYTES + "</div>", "artifact"),
        ("Chart", "<style>.page{min-height:100vh}</style>", r"viewport-height unit \(100vh\)"),
        ("Chart", '<div style="height: 50dvh">x</div>', r"\(50dvh\)"),
        ("Chart", '<img src="https://example.com/a.png">', "https://example.com/a.png"),
        ("Chart", "<style>body{background:url(http://cdn.example.org/bg.jpg)}</style>", "bg.jpg"),
        ("Chart", '<link rel="stylesheet" href="https://cdn.jsdelivr.net/x.css">', "jsdelivr"),
    ],
)
def test_pages_that_cannot_be_shown_are_sent_back(title: str, html: str, message: str) -> None:
    with pytest.raises(ModelRetry, match=message):
        check_inline_html(title, html)


def test_page_text_and_links_may_mention_anything() -> None:
    # Text about a unit, a base64 run that happens to contain one, and links
    # the reader follows are not loaded by the page.
    html = (
        "<p>Use 100vh with care.</p>"
        '<img src="data:image/png;base64,AAAA1vhBBBB">'
        '<a href="https://example.com/report">Report</a>'
    )

    check_inline_html("Notes", html)


def test_cdn_resources_are_allowed() -> None:
    for origin in ARTIFACT_CDN_ORIGINS:
        check_inline_html("Chart", f'<script src="{origin}/lib.js"></script>')


def test_instructions_say_when_to_draw_and_send_keepers_to_artifacts() -> None:
    instructions = InlineHtmlCapability().get_instructions()

    assert "artifact" in instructions
    # Lighter forms first: Markdown diagrams before a page.
    assert instructions.index("```mermaid") < instructions.index("```svg")
    assert instructions.index("```svg") < instructions.index("calculator")
    # When to draw, and when not to.
    assert "leave the reader to\nassemble in their head" in instructions
    assert "Not for step lists, code answers" in instructions
    # Only pages and the last text survive the work fold, so a page comes last
    # and the reply follows the last tool call.
    assert "show a page last, right before the reply" in instructions
    assert "after your last tool call" in instructions
    # SVG has no tool to carry its rules, so the kit is named here.
    for name in DESIGN_KIT_COLOR_CLASSES:
        assert f"`{name}`" in instructions, name


def test_page_rules_travel_with_the_tools() -> None:
    show = _show_html_tool().description
    preview = _toolset(renderer=_FakeRenderer()).tools[PREVIEW_HTML_TOOL_NAME].description

    assert "above your final reply" in show and "do not announce or restate" in show
    assert PREVIEW_HTML_TOOL_NAME in show and SHOW_HTML_TOOL_NAME in preview
    for token in ("--background", "--accent", "--chart-1 to --chart-6", "--code-background"):
        assert token in show, token
    for library in DESIGN_KIT_LIBRARIES:
        assert library in show, library
    for origin in ARTIFACT_CDN_ORIGINS:
        assert origin in show, origin
    assert f"at most {MAX_INLINE_HTML_BYTES // 1024} KB" in show
    assert "cairnly.sendPrompt(text)" in show and "only from a click" in show
    assert "cairnly.color(" in show and f"'{INLINE_HTML_THEME_EVENT}'" in show
    assert "vh" in show


class _FakeRenderer:
    def __init__(self, report: dict[str, Any] | None = None, *, fail: bool = False) -> None:
        self.calls: list[dict[str, Any]] = []
        self.report = report or {
            "status": "rendered",
            "error": None,
            "size": {"width": 760, "height": 312},
            "issues": [],
            "consoleErrors": [],
            "contentHeight": 312,
            "heights": [[360, 540], [760, 312], [900, 300]],
        }
        self.fail = fail

    async def render(self, **kwargs: Any) -> ArtifactRender:
        self.calls.append(kwargs)
        if self.fail:
            raise ArtifactRenderError("the desktop app did not answer within 45 s")
        image = (
            BinaryContent(data=b"\xff\xd8", media_type="image/jpeg") if kwargs["image"] else None
        )
        return ArtifactRender(report=self.report, image=image)


def _toolset(**kwargs: Any):
    toolset = InlineHtmlCapability(**kwargs).get_toolset()
    assert toolset is not None
    return toolset


def test_preview_is_offered_only_with_a_renderer() -> None:
    assert PREVIEW_HTML_TOOL_NAME not in _toolset().tools
    assert PREVIEW_HTML_TOOL_NAME in _toolset(renderer=_FakeRenderer()).tools


def test_desktop_chats_preview_through_the_desktop(tmp_path: Path) -> None:
    result = (
        HarnessCapabilityBuilder(
            CapabilityBuildContext(mode="plan", plugins=builtin_snapshot(), **_desktop_chat(tmp_path))
        )
        .add_standard_stack()
        .build()
    )
    inline = next(c for c in result.capabilities if isinstance(c, InlineHtmlCapability))

    assert inline.renderer is not None


async def test_a_preview_reports_the_height_to_show_with_and_the_screenshot() -> None:
    renderer = _FakeRenderer()
    preview = (
        _toolset(renderer=renderer, can_see_images=True).tools[PREVIEW_HTML_TOOL_NAME].function
    )

    result = await preview(html=CHART, width=None, appearance=None)

    report, image = result
    assert "760px wide in dark mode: 312px tall. Pass height=312 to show_html." in report
    assert "360px → 540px" in report and "No layout problems found." in report
    assert isinstance(image, BinaryContent)
    call = renderer.calls[0]
    assert call["kind"] == "inline" and call["appearance"] == "dark" and call["outline"] is False


async def test_a_preview_without_vision_reports_problems_and_the_outline() -> None:
    renderer = _FakeRenderer(
        {
            "status": "rendered",
            "error": None,
            "size": {"width": 360, "height": 200},
            "issues": [{"element": "text", "text": "$NaN", "detail": "is cut off on the right"}],
            "consoleErrors": ["TypeError: total is undefined"],
            "outline": [
                {"x": 0, "y": 0, "width": 40, "height": 16, "fontSize": 14, "text": "$NaN"}
            ],
            "contentHeight": 200,
        }
    )
    preview = _toolset(renderer=renderer).tools[PREVIEW_HTML_TOOL_NAME].function

    report = await preview(html=CHART, width=360, appearance="light")

    assert isinstance(report, str)
    assert "in light mode" in report and "TypeError: total is undefined" in report
    assert "is cut off on the right" in report and "Fix them, then preview again." in report
    assert '"$NaN"' in report
    assert renderer.calls[0]["outline"] is True and renderer.calls[0]["image"] is False


async def test_a_tiny_page_is_told_a_height_show_html_accepts() -> None:
    renderer = _FakeRenderer(
        {
            "status": "rendered",
            "error": None,
            "size": {"width": 760, "height": 21},
            "contentHeight": 21,
        }
    )
    preview = _toolset(renderer=renderer).tools[PREVIEW_HTML_TOOL_NAME].function

    report = await preview(html=CHART, width=None, appearance=None)

    assert "21px tall. Pass height=24 to show_html." in report
    assert _show_html()(title="Badge", html=CHART, height=24).startswith("Shown")


async def test_a_page_that_did_not_finish_loading_gets_no_height() -> None:
    renderer = _FakeRenderer(
        {
            "status": "timeout",
            "error": None,
            "size": {"width": 760, "height": 100},
            "contentHeight": 100,
            "heights": [[360, 100], [760, 100]],
        }
    )
    preview = _toolset(renderer=renderer).tools[PREVIEW_HTML_TOOL_NAME].function

    report = await preview(html=CHART, width=None, appearance=None)

    assert "Pass height" not in report and "Height by reply width" not in report
    assert "did not finish loading in time" in report


async def test_a_failed_preview_still_lets_the_page_be_shown() -> None:
    preview = _toolset(renderer=_FakeRenderer(fail=True)).tools[PREVIEW_HTML_TOOL_NAME].function

    report = await preview(html=CHART, width=None, appearance=None)

    assert "Could not preview the page" in report and "without a height" in report


async def test_a_preview_checks_the_page_like_show_html() -> None:
    preview = _toolset(renderer=_FakeRenderer()).tools[PREVIEW_HTML_TOOL_NAME].function

    with pytest.raises(ModelRetry, match="viewport-height"):
        await preview(html="<style>body{height:100vh}</style>", width=None, appearance=None)
    with pytest.raises(ModelRetry, match="between 320 and 1600"):
        await preview(html=CHART, width=200, appearance=None)


def test_show_html_takes_the_previewed_height() -> None:
    show = _show_html()

    assert show(title="Latency", html=CHART, height=312).startswith("Shown to the user")
    with pytest.raises(ModelRetry, match="height"):
        show(title="Latency", html=CHART, height=5)


def test_theme_tokens_match_the_ones_desktop_sets() -> None:
    source = BINDINGS_THEME.read_text(encoding="utf-8")
    block = re.search(r"INLINE_HTML_THEME_TOKENS = \[(.*?)\] as const", source, re.S)
    assert block is not None
    assert tuple(re.findall(r"'(--[a-z0-9-]+)'", block.group(1))) == INLINE_HTML_THEME_TOKENS
    assert f"INLINE_HTML_THEME_EVENT = '{INLINE_HTML_THEME_EVENT}';" in source


def test_design_kit_matches_the_one_desktop_injects() -> None:
    source = BINDINGS_KIT.read_text(encoding="utf-8")
    colors = re.search(r"DESIGN_KIT_COLORS = \{(.*?)\} as const", source, re.S)
    imports = re.search(r"DESIGN_KIT_IMPORTS: .*? = \{(.*?)\};", source, re.S)
    assert colors is not None and imports is not None
    assert tuple(f"c-{name}" for name in re.findall(r"^\s*(\w+):", colors.group(1), re.M)) == (
        DESIGN_KIT_COLOR_CLASSES
    )
    assert tuple(re.findall(r"^\s*'?([\w./-]+)'?:", imports.group(1), re.M)) == DESIGN_KIT_LIBRARIES
