"""Inline HTML: a small page shown inside the reply.

``show_html`` puts a chart, a small tool or an explainer in the reply, above
its final text, where it stays when the turn's work folds away (as T3 Code's
``html_render`` does). ``preview_html`` lets the model check a page first:
the desktop app draws it offscreen and reports its height, console errors and
layout problems, with a screenshot. The call itself is the record: Desktop reads the page from the
tool call's arguments, which the chat's history keeps like any other call, so
a reloaded chat shows it again and deleting the chat deletes it. Nothing is
written anywhere.

Desktop runs the page in the same sandbox as HTML artifacts
(``artifact-sandbox.html``: an opaque origin whose CSP allows only
:data:`ARTIFACT_CDN_ORIGINS`), sizes the frame to the page and passes the
app's theme in as CSS custom properties. Artifacts are for what the user keeps,
shares or revises; this is for what belongs to one answer.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

import structlog
from local_runtime.harness.capabilities.artifact.capability import ARTIFACT_CDN_ORIGINS
from local_runtime.harness.capabilities.artifact.render import (
    ArtifactRenderer,
    ArtifactRenderError,
    describe_preview,
)
from local_runtime.harness.deps import HarnessDeps
from pydantic import Field
from pydantic_ai import ModelRetry
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.tools import Tool
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset

logger = structlog.get_logger(__name__)

INLINE_HTML_SERVER_ID = "inline-html"
SHOW_HTML_TOOL_NAME = "show_html"
PREVIEW_HTML_TOOL_NAME = "preview_html"

# The page stays in the model's history for the rest of the chat, so it is
# kept small; anything bigger is an artifact.
MAX_INLINE_HTML_BYTES = 64 * 1024
MAX_INLINE_HTML_TITLE = 120
# The heights a page may ask the reply to hold for it (Desktop clamps the
# frame further; runtime-bindings `INLINE_HTML_MIN_HEIGHT`).
MIN_INLINE_HTML_HEIGHT = 24
MAX_INLINE_HTML_FIT_HEIGHT = 20_000

# The custom properties Desktop sets on the page's :root (cairnly-runtime-bindings
# `INLINE_HTML_THEME_TOKENS`; a test keeps the two lists equal).
INLINE_HTML_THEME_TOKENS: tuple[str, ...] = (
    "--background",
    "--foreground",
    "--muted",
    "--muted-foreground",
    "--card",
    "--card-foreground",
    "--popover",
    "--popover-foreground",
    "--secondary",
    "--secondary-foreground",
    "--border",
    "--input",
    "--ring",
    "--primary",
    "--primary-foreground",
    "--accent",
    "--accent-foreground",
    "--accent-surface",
    "--accent-surface-foreground",
    "--destructive",
    "--destructive-foreground",
    "--destructive-surface",
    "--warning",
    "--warning-foreground",
    "--warning-surface",
    "--success",
    "--success-foreground",
    "--info",
    "--info-foreground",
    "--code-background",
    "--code-foreground",
    "--chart-1",
    "--chart-2",
    "--chart-3",
    "--chart-4",
    "--chart-5",
    "--chart-6",
    "--radius",
    "--font-sans",
    "--font-mono",
)

# The event a page's window gets after Desktop restyles it, so a canvas chart
# can redraw (cairnly-runtime-bindings `INLINE_HTML_THEME_EVENT`; a test keeps the
# two equal).
INLINE_HTML_THEME_EVENT = "cairnly:theme"

# The design kit Desktop adds to inline pages and ```svg blocks
# (cairnly-runtime-bindings `DESIGN_KIT_COLOR_CLASSES`, `DESIGN_KIT_IMPORTS`). The
# drawing guide names them; tests keep the guide, these lists and the
# bindings equal.
DESIGN_KIT_COLOR_CLASSES: tuple[str, ...] = (
    "c-blue",
    "c-teal",
    "c-amber",
    "c-purple",
    "c-pink",
    "c-green",
    "c-red",
    "c-gray",
)
DESIGN_KIT_LIBRARIES: tuple[str, ...] = (
    "three",
    "three/addons/",
    "d3",
    "chart.js",
    "chart.js/auto",
)

# The page rules live in the tool descriptions, as T3 Code's `html_render`
# has them: a model reads them when it is about to make a page, and a chat
# that never makes one only pays for the short section below.
_LAYOUT_GUIDE = (
    "The frame is as wide as the reply (about 760px in a desktop window, 360px when narrow), "
    "borderless on the chat background. Leave html, body and the outer element without a "
    "background, outer card, border, banner title or side padding. A box that needs its own "
    "background gets 16px padding and var(--radius) corners. Give charts fixed pixel heights. "
    "Let content set the height: never viewport-height units (vh, svh, dvh) or height:100% on "
    "html or body."
)
_THEME_GUIDE = (
    "Colour with the theme's CSS variables on :root, never fixed colours, so the page follows "
    "light and dark mode: --background, --foreground, --muted, --card, --popover, --secondary, "
    "--border, --input, --ring, --primary, --accent (the brand colour), --destructive, --warning, "
    "--success, --info, --code-background (most have a -foreground; accent, destructive and "
    "warning also have a -surface), --chart-1 to --chart-6, --radius, --font-sans, --font-mono. "
    "A canvas cannot read them: take colours from cairnly.color('--chart-1') "
    "(cairnly.color(name, 0.2) for a translucent fill) and redraw on the window's "
    f"'{INLINE_HTML_THEME_EVENT}' event. The base font, text colour, inputs, buttons "
    '(class="primary" for the main one), sliders and tables are already styled. A module '
    f"script imports {', '.join(DESIGN_KIT_LIBRARIES)} by name. A button may call "
    "cairnly.sendPrompt(text) to put a follow-up in the user's message box, only from a click."
)
_PAGE_RULES = (
    f"One self-contained document, at most {MAX_INLINE_HTML_BYTES // 1024} KB: inline <style> and "
    f"<script>, libraries only from {', '.join(ARTIFACT_CDN_ORIGINS)}, data embedded, only data: "
    "images. Every other request is blocked."
)

INLINE_HTML_INSTRUCTIONS = f"""\
## Visuals in the reply

Draw in the reply when a picture shows what prose would leave the reader to
assemble in their head: how parts connect, a layout, a mechanism at work, a
shape, numbers worth comparing. Not for step lists, code answers, or what a
sentence or a table says as well. Pick the lightest form:
- A standard diagram (flowchart, sequence, class, state, ER, gantt, timeline,
  mindmap): a ```mermaid code block.
- A custom static drawing (architecture, mechanism, layout, annotated shape):
  a ```svg code block holding one `<svg>`.
- A chart, or anything with interaction or computation (hover, sliders, a
  calculator, a 3D model): `{SHOW_HTML_TOOL_NAME}`, after checking it with
  `{PREVIEW_HTML_TOOL_NAME}`.

Once the reply ends, its work folds away: only pages and the last text stay
in view. So show a page last, right before the reply, and write the reply
(any ```svg or ```mermaid drawing included) after your last tool call. The
text explains; a picture holds no title or paragraphs, and the text does not
announce or restate it.

An ```svg drawing: `<svg width="100%" viewBox="0 0 680 H">`, H the lowest
point plus 24. Colour it with the classes {", ".join(f"`{name}`" for name in DESIGN_KIT_COLOR_CLASSES)}
(on a shape or `<g>`: a tint and an outline; two or three per drawing, by
meaning) and `line`, `box`; text with `t` (14px), `ts` (12px, muted) or `th`
(14px heading). SVG text does not wrap: a 14px Latin character is about 7.5px
wide, a CJK one 14px, and a box is its longest label plus 32px. Centre labels
with `text-anchor="middle" dominant-baseline="central"`; no arrow crosses a
box or a label. Scripts, `<style>`, links and images are removed. To check a
complex drawing, preview it inside a page with `{PREVIEW_HTML_TOOL_NAME}`.

None of these is an artifact. Make an artifact instead for anything the user
would open on its own, keep, share or ask you to revise later: reports, decks,
posters, dashboards and apps, anything with images or fonts, anything long.
Never both for the same content. Inline pages cannot be edited (to change one,
show a new one) and do not appear in the Artifacts panel.
"""

_SHOW_HTML_DESCRIPTION = (
    "Show a finished HTML page inline in this chat, above your final reply: a chart, explainer "
    "or small tool that belongs to this answer. Call it after your other work, then write the "
    "reply; do not announce or restate the page. Check it with "
    f"{PREVIEW_HTML_TOOL_NAME} first and pass its height. Static diagrams go in ```mermaid or "
    "```svg blocks; anything the user keeps, shares or revises is an artifact. "
    f"{_PAGE_RULES} {_LAYOUT_GUIDE} {_THEME_GUIDE}"
)

_PREVIEW_HTML_DESCRIPTION = (
    f"Check an HTML page before {SHOW_HTML_TOOL_NAME}: the desktop app draws it offscreen the way "
    "the reply will, and returns its height at the reply's widths, console errors, layout "
    "problems (cut off, overlapping, low contrast, text too small) and, when you can see images, "
    "a screenshot. Fix what it finds and preview again; check light mode and a 360px width too "
    f"when the page depends on them. Rules for the page are in {SHOW_HTML_TOOL_NAME}."
)

# Only stylesheets and style attributes are checked, so page text that mentions
# a unit passes; comments match first so their contents are skipped. An
# unclosed comment, tag or quote runs to the end, keeping both patterns linear.
_CSS_SOURCE = re.compile(
    r"<!--[\s\S]*?(?:-->|$)"
    r"|<style\b[^>]*(?:>|$)([\s\S]*?)(?:</style\s*>|$)"
    r"|\sstyle\s*=\s*(?:\"([^\"]*)(?:\"|$)|'([^']*)(?:'|$)|([^\s>]+))",
    re.IGNORECASE,
)
# The lookbehind skips base64 runs, such as an inlined image containing "1vh".
_VIEWPORT_HEIGHT_UNIT = re.compile(
    r"(?<![\w.+/])(?:\d+(?:\.\d+)?|\.\d+)[sld]?vh(?![\w-])", re.IGNORECASE
)

# Resources the page would load, as opposed to links the reader follows.
_REMOTE_RESOURCE = re.compile(
    r"""(?:\bsrc\s*=\s*["']?|url\(\s*["']?|@import\s+["']|<link\b[^>]*\bhref\s*=\s*["']?)"""
    r"""(https?://[^"'\s)>]+)""",
    re.IGNORECASE,
)


def viewport_height_unit(html: str) -> str | None:
    """The first viewport-height length in the page's CSS, if any."""
    for match in _CSS_SOURCE.finditer(html):
        css = next((group for group in match.groups() if group is not None), "")
        found = _VIEWPORT_HEIGHT_UNIT.search(css)
        if found:
            return found.group(0)
    return None


def blocked_resources(html: str) -> list[str]:
    """Remote URLs the page loads from hosts the sandbox blocks, in order, each once."""
    blocked: dict[str, None] = {}
    for match in _REMOTE_RESOURCE.finditer(html):
        url = match.group(1)
        parts = urlsplit(url)
        origin = f"{parts.scheme.lower()}://{(parts.hostname or '').lower()}"
        if origin not in ARTIFACT_CDN_ORIGINS:
            blocked[url] = None
    return list(blocked)


def check_inline_html(title: str, html: str) -> None:
    """Raise :class:`ModelRetry` saying what to fix when the page cannot be shown."""
    if not title.strip():
        raise ModelRetry("Give the page a short title.")
    if not html.strip():
        raise ModelRetry("The page is empty.")
    size = len(html.encode("utf-8"))
    if size > MAX_INLINE_HTML_BYTES:
        raise ModelRetry(
            f"The page is {size // 1024} KB; inline pages are at most "
            f"{MAX_INLINE_HTML_BYTES // 1024} KB. Make it smaller, or make an artifact if the "
            "user will keep or share it."
        )
    unit = viewport_height_unit(html)
    if unit is not None:
        raise ModelRetry(
            f"The page uses a viewport-height unit ({unit}). The frame grows to fit the page, "
            "so a size that follows the viewport grows again and again. Let content set the "
            "height, or use fixed pixel heights."
        )
    blocked = blocked_resources(html)
    if blocked:
        raise ModelRetry(
            "The sandbox blocks these requests: "
            + ", ".join(blocked[:5])
            + ". Load libraries only from "
            + ", ".join(ARTIFACT_CDN_ORIGINS)
            + ", embed data in the page, and use data: images."
        )


@dataclass
class InlineHtmlCapability(AbstractCapability[HarnessDeps]):
    """``show_html`` and ``preview_html``: display only, so they need no approval and work in plan mode."""

    # Draws pages offscreen for ``preview_html`` (the desktop app); None
    # leaves the preview out.
    renderer: ArtifactRenderer | None = None
    # Whether the model can look at the preview's screenshot.
    can_see_images: bool = False

    def get_instructions(self) -> str:
        return INLINE_HTML_INSTRUCTIONS

    def get_toolset(self) -> AbstractToolset[Any] | None:
        def show_html(
            title: Annotated[
                str,
                Field(
                    min_length=1,
                    max_length=MAX_INLINE_HTML_TITLE,
                    description="Short name for the page, shown to the user while it loads.",
                ),
            ],
            html: Annotated[
                str, Field(min_length=1, description="A complete, self-contained HTML document.")
            ],
            height: Annotated[
                int | None,
                Field(
                    description=(
                        f"The page's height from {PREVIEW_HTML_TOOL_NAME}, in CSS pixels: the reply "
                        "holds that much room before the page loads, so nothing below it jumps."
                    ),
                ),
            ] = None,
        ) -> str:
            check_inline_html(title, html)
            if (
                height is not None
                and not MIN_INLINE_HTML_HEIGHT <= height <= MAX_INLINE_HTML_FIT_HEIGHT
            ):
                raise ModelRetry(
                    f"`height` is the page's height in CSS pixels, {MIN_INLINE_HTML_HEIGHT} to "
                    f"{MAX_INLINE_HTML_FIT_HEIGHT}; take it from {PREVIEW_HTML_TOOL_NAME}."
                )
            return (
                "Shown to the user above your final reply. Write the reply now; do not announce "
                "or restate the page."
            )

        tools: list[Tool[Any]] = [
            Tool[Any](show_html, name=SHOW_HTML_TOOL_NAME, description=_SHOW_HTML_DESCRIPTION)
        ]
        renderer, can_see_images = self.renderer, self.can_see_images
        if renderer is not None:

            async def preview_html(
                html: Annotated[
                    str,
                    Field(min_length=1, description="A complete, self-contained HTML document."),
                ],
                width: Annotated[
                    int | None,
                    Field(
                        description="CSS pixels, 320 to 1600. Default 760; 360 is a narrow window."
                    ),
                ] = None,
                appearance: Annotated[
                    Literal["dark", "light"] | None, Field(description="Default dark.")
                ] = None,
            ) -> str | list[Any]:
                check_inline_html("Preview", html)
                if width is not None and not 320 <= width <= 1600:
                    raise ModelRetry("`width` must be between 320 and 1600 pixels.")
                try:
                    render = await renderer.render(
                        kind="inline",
                        title="Preview",
                        content=html,
                        slide=None,
                        width=width,
                        image=can_see_images,
                        outline=not can_see_images,
                        appearance=appearance or "dark",
                    )
                except ArtifactRenderError as exc:
                    logger.warning("preview_html_render_failed", error=str(exc))
                    return (
                        f"Could not preview the page: {exc}. You can still show it with "
                        f"{SHOW_HTML_TOOL_NAME}, without a height."
                    )
                report = describe_preview(
                    render,
                    appearance=appearance or "dark",
                    height_range=(MIN_INLINE_HTML_HEIGHT, MAX_INLINE_HTML_FIT_HEIGHT),
                )
                return [report, render.image] if render.image is not None else report

            tools.append(
                Tool[Any](
                    preview_html,
                    name=PREVIEW_HTML_TOOL_NAME,
                    description=_PREVIEW_HTML_DESCRIPTION,
                )
            )

        return FunctionToolset[Any](tools, id=INLINE_HTML_SERVER_ID)
