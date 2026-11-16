"""Letting the agent see an artifact the way the user does.

Rendering takes a browser and the runtime has none, so the desktop app does it:
its hidden MCP host has an ``artifact_render`` tool that draws the artifact
offscreen in the same sandbox as the Artifacts panel, runs a probe over the
result and, when asked, captures a screenshot (desktop
``services/artifact-render``). The model never sees that tool; ``view_artifact``
reads the artifact file, calls it through ``DesktopArtifactRenderer`` and hands
the model ``describe_render``'s report, plus the screenshot when the model can
look at images.

The report is the part every model gets: render errors, console errors and
layout problems located by slide and source line. A model that cannot see the
screenshot also gets an outline of where each piece of text sits.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any, Protocol

from pydantic_ai.messages import BinaryContent

DESKTOP_ARTIFACT_RENDER_TOOL = "artifact_render"

# Kinds that are pages. Markdown kinds are read as text.
RENDERABLE_KINDS = frozenset({"html", "react", "slides", "poster"})

_MAX_LISTED_ISSUES = 30
# The desktop gives a render about 25 s (mount, settle, capture). If the app
# goes away mid-call the MCP client would otherwise wait out its 300 s read
# timeout; stop well before that.
RENDER_TIMEOUT_SECONDS = 45.0
_MAX_CONSOLE_ERRORS = 5


class ArtifactRenderError(RuntimeError):
    """The render could not happen (no desktop, a timeout, a bad answer)."""


@dataclass(frozen=True, slots=True)
class ArtifactRender:
    # The desktop's report (see desktop ``render-artifact.ts`` ``ArtifactRenderReport``).
    report: dict[str, Any]
    image: BinaryContent | None = None


class ArtifactRenderer(Protocol):
    async def render(
        self,
        *,
        kind: str,
        title: str,
        content: str,
        slide: int | None,
        width: int | None,
        image: bool,
        outline: bool,
        assets: dict[str, str] | None = None,
        appearance: str | None = None,
    ) -> ArtifactRender: ...


@dataclass(frozen=True, slots=True)
class DesktopArtifactRenderer:
    """Renders through the desktop MCP host this chat is connected to."""

    # The chat's desktop toolset (``mcp.desktop.DesktopSessionToolset``), the
    # one its agent holds; renders go to whatever session is current.
    toolset: Any

    async def render(
        self,
        *,
        kind: str,
        title: str,
        content: str,
        slide: int | None,
        width: int | None,
        image: bool,
        outline: bool,
        assets: dict[str, str] | None = None,
        appearance: str | None = None,
    ) -> ArtifactRender:
        args: dict[str, Any] = {
            "kind": kind,
            "title": title,
            "content": content,
            "image": image,
            "outline": outline,
        }
        if assets:
            # Its images and fonts as ``data:`` URLs, by ``assets/…`` path.
            args["assets"] = assets
        if slide is not None:
            args["slide"] = slide
        if width is not None:
            args["width"] = width
        if appearance is not None:
            # Inline pages (``preview_html``): the colour mode to draw them in.
            args["appearance"] = appearance
        try:
            async with asyncio.timeout(RENDER_TIMEOUT_SECONDS):
                result = await self.toolset.direct_call_tool(DESKTOP_ARTIFACT_RENDER_TOOL, args)
        except TimeoutError as exc:
            raise ArtifactRenderError(
                f"the desktop app did not answer within {RENDER_TIMEOUT_SECONDS:.0f} s"
            ) from exc
        except Exception as exc:  # any failure is "could not render", told to the model
            raise ArtifactRenderError(str(exc) or type(exc).__name__) from exc
        parts = result if isinstance(result, list) else [result]
        report = next((part for part in parts if isinstance(part, dict)), None)
        if report is None:
            raise ArtifactRenderError("the desktop app answered without a render report")
        shot = next(
            (part for part in parts if isinstance(part, BinaryContent) and part.is_image),
            None,
        )
        return ArtifactRender(report=report, image=shot)


def describe_render(
    render: ArtifactRender,
    *,
    kind: str,
    title: str,
    slide: int | None,
) -> str:
    """What the model reads after looking at an artifact."""
    report = render.report
    lines = [_headline(report, kind=kind, title=title, slide=slide)]

    error = report.get("error")
    if error:
        lines += [
            "",
            f"Render error: {error}",
            "Fix this first: what follows only covers what did render.",
        ]
    elif report.get("status") == "timeout":
        lines += [
            "",
            "It did not finish loading in time. A library may be failing to load from its CDN, "
            "or the code may never finish rendering.",
        ]

    console = [str(message) for message in report.get("consoleErrors") or []]
    if console:
        lines += ["", "Console errors:"]
        lines += [f"- {message}" for message in console[:_MAX_CONSOLE_ERRORS]]

    issues = [issue for issue in report.get("issues") or [] if isinstance(issue, dict)]
    if issues:
        lines += ["", f"Problems ({len(issues)}):"]
        lines += [f"- {_issue(issue)}" for issue in issues[:_MAX_LISTED_ISSUES]]
        if len(issues) > _MAX_LISTED_ISSUES:
            lines.append(f"- … and {len(issues) - _MAX_LISTED_ISSUES} more")
        lines += ["", "Fix them in the file, then call view_artifact again to check."]
    elif not error:
        lines += [
            "",
            "No layout problems found: nothing outside the canvas, cut off, too small, "
            "overlapping, hidden or low in contrast, and no empty space left behind.",
        ]

    outline = [entry for entry in report.get("outline") or [] if isinstance(entry, dict)]
    if outline:
        lines += ["", "Where the text sits (x, y, size in canvas pixels):"]
        lines += [f"- {_outline(entry)}" for entry in outline]

    if render.image is not None:
        lines += ["", _screenshot_note(kind=kind, slide=slide)]
    return "\n".join(lines)


def describe_preview(
    render: ArtifactRender, *, appearance: str, height_range: tuple[int, int]
) -> str:
    """What the model reads after ``preview_html``: the height to pass on, and what to fix.

    ``height_range`` is what ``show_html`` accepts; the height suggested is
    kept inside it, so a very short page is not told to pass one it rejects.
    """
    report = render.report
    size = report.get("size") or {}
    width = size.get("width")
    height = report.get("contentHeight")
    # Heights measured before the page finished loading are not its own.
    rendered = report.get("status") == "rendered"
    suggested = min(max(height, height_range[0]), height_range[1]) if height else None
    lines = [
        f"Previewed the page {width}px wide in {appearance} mode"
        + (
            f": {height}px tall. Pass height={suggested} to show_html."
            if height and rendered
            else "."
        )
    ]
    heights = [pair for pair in report.get("heights") or [] if isinstance(pair, list | tuple)]
    if heights and rendered:
        lines.append(
            "Height by reply width: "
            + ", ".join(f"{pair[0]}px → {pair[1]}px" for pair in heights if len(pair) == 2)
            + "."
        )
    error = report.get("error")
    if error:
        lines += ["", f"Render error: {error}"]
    elif report.get("status") == "timeout":
        lines += [
            "",
            "It did not finish loading in time: a library may be failing to load, or a script "
            "never finishes.",
        ]
    console = [str(message) for message in report.get("consoleErrors") or []]
    if console:
        lines += ["", "Console errors:"]
        lines += [f"- {message}" for message in console[:_MAX_CONSOLE_ERRORS]]
    issues = [issue for issue in report.get("issues") or [] if isinstance(issue, dict)]
    if issues:
        lines += ["", f"Problems ({len(issues)}):"]
        lines += [f"- {_issue(issue)}" for issue in issues[:_MAX_LISTED_ISSUES]]
        lines += ["", "Fix them, then preview again."]
    elif not error:
        lines += ["", "No layout problems found."]
    outline = [entry for entry in report.get("outline") or [] if isinstance(entry, dict)]
    if outline:
        lines += ["", "Where the text sits (x, y, size in pixels):"]
        lines += [f"- {_outline(entry)}" for entry in outline]
    if render.image is not None:
        lines += [
            "",
            "The screenshot shows the page on the chat background as the reply will. Judge "
            "alignment, spacing, colour and whether every label and number reads correctly.",
        ]
    return "\n".join(lines)


def _headline(report: dict[str, Any], *, kind: str, title: str, slide: int | None) -> str:
    size = report.get("size") or {}
    width, height = size.get("width"), size.get("height")
    canvases = report.get("canvases") or []
    seconds = (report.get("elapsedMs") or 0) / 1000
    what = {
        "slides": f'slide {slide} of the deck "{title}"'
        if slide
        else f'the deck "{title}" ({len(canvases)} slides)',
        "poster": f'the poster "{title}"',
        "react": f'"{title}"',
        "html": f'the page "{title}"',
    }.get(kind, f'"{title}"')
    area = ""
    if kind == "poster" and canvases:
        area = f" on its {canvases[0].get('width')}×{canvases[0].get('height')} canvas"
    elif kind in {"react", "html"} and width and height:
        area = f" in a {width}px-wide window ({height}px tall)"
    return f"Rendered {what}{area} in {seconds:.1f} s."


def _issue(issue: dict[str, Any]) -> str:
    where = []
    if issue.get("slide"):
        where.append(f"slide {issue['slide']}")
    if issue.get("line"):
        where.append(f"line {issue['line']}")
    element = f"<{issue.get('element', '?')}>"
    if issue.get("count"):
        element += f" ×{issue['count']}"
    text = f' "{issue["text"]}"' if issue.get("text") else ""
    prefix = ", ".join(where)
    return f"{prefix + ': ' if prefix else ''}{element}{text} {issue.get('detail', '')}".rstrip()


def _outline(entry: dict[str, Any]) -> str:
    where = f"slide {entry['slide']}, " if entry.get("slide") else ""
    line = f", line {entry['line']}" if entry.get("line") else ""
    weight = " bold" if (entry.get("fontWeight") or 400) >= 600 else ""
    return (
        f"{where}x {entry.get('x')}, y {entry.get('y')}, {entry.get('width')}×{entry.get('height')}: "
        f'{entry.get("fontSize")}px{weight} {entry.get("color")}{line}: "{entry.get("text")}"'
    )


def _screenshot_note(*, kind: str, slide: int | None) -> str:
    if kind == "slides" and slide is None:
        return (
            "The screenshot is an overview of every slide, numbered. Look at it for balance, "
            "hierarchy and consistency; pass `slide` to see one slide at full size."
        )
    return (
        "The screenshot shows it as the user sees it. The checks above cover text only: judge "
        "the composition, alignment, spacing and whether it fits the brief from the image."
    )
