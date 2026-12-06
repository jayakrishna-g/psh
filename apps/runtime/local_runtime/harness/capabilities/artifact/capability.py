"""Artifact tools.

Artifacts are standalone outputs (documents, slide decks, posters, dashboards,
web pages, plans) that Desktop shows in its Artifacts panel and page and can
share as a link on Cairnly web. Each one is a folder in the runtime data dir's
``artifacts/`` folder, outside any project, so it outlives the workspace that
made it: the artifact's file plus an ``assets/`` folder for the images and
fonts it uses, referenced by relative path like a static site's.
``create_artifact`` writes and registers it (kind, title, the workspace and
chat that made it), and from then on the agent reads and edits the file with
its regular file tools by its absolute path; that folder is a writable root of
the file sandbox, and edits to existing artifact files need no approval.
``add_artifact_asset`` copies an image or font into ``assets/`` from a file or
a URL. ``list_artifacts`` says what exists and where. Where the desktop app is
attached, ``view_artifact`` renders one the way the user sees it and reports
what is wrong with it, so the agent can check and fix its own work (see
``render.py``); a reply after changing one is held back until it has looked
(:meth:`ArtifactsCapability.after_output_process`).

Like other writes, the tools do not exist in plan mode.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import unquote, urlparse

import httpx2
import structlog
from local_runtime.harness.capabilities.artifact.bundle import asset_data_urls
from local_runtime.harness.capabilities.artifact.checks import (
    check_first_message,
    unchecked_artifacts,
)
from local_runtime.harness.capabilities.artifact.image_info import image_info
from local_runtime.harness.capabilities.artifact.render import (
    RENDERABLE_KINDS,
    ArtifactRenderer,
    ArtifactRenderError,
    describe_render,
)
from local_runtime.harness.deps import HarnessDeps
from local_runtime.network.download import download_failure, safe_download
from local_runtime.persistence.artifact.artifact_store import (
    ASSET_MEDIA_TYPES,
    EXTENSIONS,
    MAX_ARTIFACT_BYTES,
    MAX_ASSET_BYTES,
    ArtifactError,
    ArtifactFile,
    ArtifactKind,
    ArtifactStore,
)
from pydantic_ai import ModelRetry, RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.output import OutputContext
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset

logger = structlog.get_logger(__name__)

# HTML artifacts may load scripts, styles and fonts from these CDNs and nothing
# else. The Desktop and web-client sandbox pages (artifact-sandbox.html) enforce
# the same list in their Content-Security-Policy; a test keeps the copies equal.
# Each one loads in mainland China (checked from home ISPs there, October
# 2026). Left out on purpose:
# - cdn.jsdelivr.net: refused or reset for most users in mainland China, and
#   its public per-file download counts let an artifact signal data out.
# - BootCDN and Staticfile: run by the operator behind the 2024 polyfill.io
#   attack, which served altered scripts from them.
ARTIFACT_CDN_ORIGINS: tuple[str, ...] = (
    "https://unpkg.com",
    "https://cdnjs.cloudflare.com",
    "https://cdn.tailwindcss.com",
    "https://esm.sh",
    "https://fonts.googleapis.com",
    "https://fonts.gstatic.com",
)

ARTIFACT_TOOL_NAMES = frozenset(
    {"create_artifact", "list_artifacts", "rename_artifact", "add_artifact_asset", "view_artifact"}
)

# Packages a module artifact (`react`, `slides`, `poster`) can import by name.
# They load from esm.sh at pinned versions (cairnly-runtime-bindings
# `REACT_ARTIFACT_PACKAGES`, kept in step by test_artifact_sandbox_policy.py);
# other npm packages load from esm.sh too.
REACT_ARTIFACT_PACKAGES: tuple[str, ...] = (
    "react",
    "react-dom",
    "recharts",
    "lucide-react",
    "d3",
    "lodash",
    "date-fns",
    "mathjs",
    "papaparse",
    "three",
    "chart.js",
    "framer-motion",
    "clsx",
)

# Poster canvas presets (cairnly-runtime-bindings `POSTER_SIZES`, same test).
POSTER_SIZES: tuple[str, ...] = (
    "a4",
    "a4-landscape",
    "a3",
    "portrait",
    "square",
    "story",
    "landscape",
)

# The bundled skill with the full guide for each kind of artifact people make.
ARTIFACT_SKILLS: dict[str, str] = {
    "document": "artifact-reports",
    "slides": "artifact-slides",
    "poster": "artifact-posters",
    "react": "artifact-dashboards",
}
# What each skill is for, as the instructions name them: a report is an
# `html` page, or a Markdown `document` when it has to be Markdown.
ARTIFACT_SKILL_PURPOSES: dict[str, str] = {
    "reports, memos and other documents": "artifact-reports",
    "decks": "artifact-slides",
    "posters": "artifact-posters",
    "dashboards, tools and other pages": "artifact-dashboards",
}

_INSTRUCTIONS = f"""\
## Artifacts

Artifacts are standalone pieces of output the user previews in the Artifacts
panel beside this chat and on the Artifacts page, and can share as a link on
Cairnly web. Each artifact is a folder in the user's Cairnly artifacts folder, outside
this project, so it stays when the project is cleaned up.

Create one with `create_artifact` when the user asks for it, or when your
answer is a substantial, self-contained piece they will likely keep, reuse or
share:
- `document`: Markdown, only for text headed somewhere else (pasted into chat,
  GitLab, a wiki or an email, or kept as a spec beside code) or when the user
  asks for Markdown.
- `slides`: a presentation deck, written as React slides (never a .pptx).
- `poster`: a poster, flyer, one-pager or social image on a fixed canvas.
- `react`: an interactive UI written as one React component — an app, tool,
  calculator, game, form, or a dashboard with filters and state. Prefer this
  for anything interactive.
- `html`: a complete web page — a designed report, brief, review, proposal,
  memo or summary to read and share (the default for anything written to be
  read, even a short one), a landing page, or a page built on a non-React
  library.
- `plan`: a Markdown plan with goals, steps and checklists the user wants to
  keep or share (independent of plan mode's `write_plan`).

`create_artifact` makes the artifact's folder, laid out like a small static
site: the file (named from the title:
{", ".join(f"`{ext}` for {kind}" for kind, ext in EXTENSIONS.items())}) with an
`assets/` folder beside it, and returns the file's absolute path. After that
the artifact is an ordinary file: read it with `read` and change it with
your normal editing tools (targeted edits for small changes) using that
absolute path, never by creating a new artifact. Edits to an artifact need no
approval. The panel shows the file as it is on disk. `list_artifacts` lists
the artifacts made in this workspace and their paths. Comments the user
leaves on an artifact arrive as annotations naming its path and lines.

The images an artifact uses (a logo, a product shot, a photo, a capture of an
app) go in its `assets/` folder: add each with `add_artifact_asset` (from a
file you can read: one in the project, one the user attached, one you made;
or from an `https://` URL), and reference it by its relative path exactly as
written, the way a static site does: `<img src="assets/logo.png" />`,
`url(assets/hero.jpg)`, or `![Logo](assets/logo.png)` in Markdown. Fonts work
the same way. Never point at an image on another host directly: artifacts run
sandboxed and cannot load it, so add it as an asset instead.

Use an image only where the subject has to be seen (a product launch shows
the product); otherwise type, colour and shape do the job. When a real
subject needs one, use its real image, never a drawn imitation of a real
product, logo or person: from the user's files or project, the brand's own
site (`web_fetch` lists a page's images), or openly licensed sources such as
Wikimedia Commons. After you place an image, look at the artifact: if the
image does not fit, take it out and find another, or leave the image out and
say so. Say
where the images came from, credit an openly licensed one on the artifact the
way its licence asks (small: "Photo: Jane Doe, CC BY-SA 4.0"), and do not
pass off a stock photo as the user's own.

An artifact may be the user's copy of someone else's shared artifact: theirs
to change freely. When you rework one into something new, give it a fitting
title with `rename_artifact` (its file keeps its name).

Choose the kind that fits the request. A report, memo, review, brief or
summary is an `html` page (create it with `report: true`, so the user finds it
with their documents): it reads as finished work, carries tables, charts and
diagrams, and prints and shares cleanly, where Markdown shows plain text. Make
a `document` only when the user asks for Markdown or the words are headed for
a wiki, GitLab or an email.

Before a report, a deck, a poster or a dashboard, load its bundled skill
for the full format and design guide: {", ".join(f"`{skill}` ({purpose})" for purpose, skill in ARTIFACT_SKILL_PURPOSES.items())}.

Do not create artifacts for short or conversational answers, for code that
belongs in the project (edit those files instead), or to restate content the
user already has. A chart, table or diagram that belongs to this answer only
goes inline in the reply with `show_html` instead.

React, slides and poster artifacts are a single JSX (or TSX) file:
- `react` default-exports a component taking no required props.
- `slides` default-exports an array of slide components, each drawn on a
  1920×1080 canvas; `export const notes = [...]` adds speaker notes.
- `poster` default-exports a component drawn on a fixed canvas;
  `export const size` is one of {", ".join(f"`{name}`" for name in POSTER_SIZES)}, or
  `{{ width, height }}` in pixels.

Import hooks from `react` (`import {{ useState }} from "react"`). Style with
Tailwind classes, which are available. You may import these packages by name: {", ".join(f"`{name}`" for name in REACT_ARTIFACT_PACKAGES)};
other npm packages also load from esm.sh, but prefer the listed ones. There is
no bundler: no relative or `@/` imports (shadcn/ui is not available), no CSS
imports, and everything lives in the one file.

HTML artifacts must be one complete document starting with `<!doctype html>`.
Inline your own CSS and JavaScript. Libraries may be loaded only from these
CDNs: {", ".join(ARTIFACT_CDN_ORIGINS)}.

All of them run sandboxed: every other network request is blocked, so never
call external APIs or load remote data from other hosts: embed the data, and
add images and fonts as assets. Make them responsive and readable in light and
dark surroundings.

An artifact's file is limited to {MAX_ARTIFACT_BYTES // (1024 * 1024)} MB and each asset to
{MAX_ASSET_BYTES // (1024 * 1024)} MB. After creating or changing an artifact, mention it briefly
in your reply instead of repeating its content.
"""

_VIEW_INSTRUCTIONS = """
You must check your work before you reply: after creating or changing a
`slides`, `poster`, `react` or `html` artifact, call `view_artifact` with its
path. It renders the artifact exactly as the user sees it (with its assets)
and reports render errors and layout problems (text outside the canvas, cut
off, too small, overlapping, hidden or low in contrast; panels running into
shapes; a slide or poster leaving its lower part empty) with the line to fix.
Fix them, then view it again; stop after three rounds and tell the user about
anything left. A reply that comes before you have looked at what you changed
is sent back to you.
"""

# What an external (ACP) agent is told differently: it works with its own
# tools under its own permissions, and no reply gate checks it looked.
_EXTERNAL_AGENT_EDITS = (
    (
        "read it with `read` and change it with\nyour normal editing tools",
        "read it and change it with\nyour own file tools",
    ),
    (" Edits to an artifact need no\napproval.", ""),
    (" (`web_fetch` lists a page's images)", ""),
    (" A reply that comes before you have looked at what you changed\nis sent back to you.", ""),
)

_VIEW_SCREENSHOT_INSTRUCTIONS = """\
It also returns a screenshot: look at it for what the checks cannot judge
(balance, alignment, hierarchy, whether it fits the brief) and fix what looks
wrong. For a deck, the screenshot is an overview of every slide; pass `slide`
to see one at full size.
"""


_REVIEW_INSTRUCTIONS = """
You have looked at your own work for too long to see it fresh. For a deck, a
poster, a report page or a dashboard of any substance, once it renders clean
and before you reply, get a neutral review: call `subagent` with
`subagent_type: "artifact-reviewer"`, and put in the prompt only the
artifact's id and what the user asked for, in their words (the request, the
audience, the facts and the brand they gave). Say nothing about how you built
it or how good you think it is: the reviewer looks at it the way a stranger
would, and returns a verdict and ranked findings. Fix the ones that matter,
keep what it says works, and do not ask again unless you changed the design.
A review that failed or timed out is not a pass: say so. Skip it for small
edits.
"""


@dataclass
class ArtifactsCapability(AbstractCapability[HarnessDeps]):
    workspace_id: str | None = None
    chat_id: str | None = None
    artifact_store: ArtifactStore | None = None
    # Draws artifacts for `view_artifact`; None (no desktop app attached)
    # means the tool does not exist.
    renderer: ArtifactRenderer | None = None
    # Whether the model can look at a screenshot, itself or through the image
    # assistance model. Without that it gets an outline of the text instead.
    can_see_images: bool = False
    # Whether an `artifact-reviewer` subagent exists to ask for a neutral review.
    review: bool = False
    # An external (ACP) agent reads these, not a native run.
    external_agent: bool = False

    _toolset: FunctionToolset[Any] | None = field(default=None, init=False, repr=False)
    _review_toolset: FunctionToolset[Any] | None = field(default=None, init=False, repr=False)

    def __post_init__(self) -> None:
        tools = FunctionToolset[Any](id="artifacts")
        store = self.artifact_store
        workspace_id = self.workspace_id
        chat_id = self.chat_id
        renderer = self.renderer
        can_see_images = self.can_see_images

        def _store() -> ArtifactStore:
            if store is None:
                raise ModelRetry("Artifacts are not available in this chat.")
            return store

        @tools.tool_plain
        def create_artifact(
            kind: ArtifactKind, title: str, content: str, report: bool = False
        ) -> dict[str, Any]:
            """Create an artifact: write it to a new file in the user's artifacts folder and show it to the user.

            Afterwards, change it by editing that file (its absolute `path`) with your normal file tools.

            Args:
                kind: `document` (Markdown), `slides` (one JSX module default-exporting an array of
                    slide components), `poster` (one JSX module default-exporting a component, with
                    `export const size`), `react` (one JSX module default-exporting a component),
                    `html` (a complete self-contained page) or `plan` (Markdown).
                title: Short human-readable title; the file name is derived from it.
                content: The full Markdown, JSX or HTML.
                report: For `html` only: true when the page is a report, brief, review, proposal,
                    memo or summary to read (the user finds it with their documents); false for a
                    page, tool or app.
            """
            try:
                created = _store().create(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                    kind=kind,
                    title=title,
                    content=content,
                    report=report,
                )
            except (ArtifactError, OSError) as exc:
                raise ModelRetry(str(exc)) from exc
            record = created.record
            message = (
                f"Written to {created.path} and shown in the Artifacts panel. Edit that file to change it; "
                f"put images and fonts it uses in {created.path.parent / 'assets'} with add_artifact_asset."
            )
            if renderer is not None and record.kind in RENDERABLE_KINDS:
                message += " Call view_artifact to check how it looks."
            return {
                "status": "created",
                "artifact_id": record.artifact_id,
                "kind": record.kind,
                "report": record.report,
                "title": record.title,
                "path": str(created.path),
                "message": message,
            }

        @tools.tool_plain
        def list_artifacts() -> str:
            """List the artifacts made in this workspace: id, kind, title and absolute file path."""
            listed = _store().list_artifacts(workspace_id=workspace_id)
            if not listed:
                return "No artifacts made in this workspace yet."
            lines = [
                f"- {item.record.artifact_id} · {item.record.kind} · {item.record.title} · {item.path}"
                + ("" if item.exists else " (file missing)")
                for item in listed
            ]
            return "\n".join(lines)

        def _find(artifact: str) -> ArtifactFile | None:
            found = _store().get(artifact.strip())
            if found is not None:
                return found
            record = _store().find_by_path(artifact.strip())
            return _store().get(record.artifact_id) if record is not None else None

        @tools.tool_plain
        def rename_artifact(artifact: str, title: str) -> str:
            """Give an artifact a new title, shown in the Artifacts panel and page; its file keeps its name.

            Use it when you rework an artifact into something different, such as a copy of
            someone's shared artifact turned into a new deck.

            Args:
                artifact: The artifact's absolute file path (or its id).
                title: The new short, human-readable title.
            """
            found = _find(artifact)
            if found is None:
                raise ModelRetry(
                    f"There is no artifact {artifact!r}; pass a path from list_artifacts."
                )
            try:
                renamed = _store().rename(found.record.artifact_id, title)
            except ArtifactError as exc:
                raise ModelRetry(str(exc)) from exc
            if renamed is None:
                raise ModelRetry(
                    f"There is no artifact {artifact!r}; pass a path from list_artifacts."
                )
            return f'Renamed to "{renamed.record.title}". Its file is still {renamed.path}.'

        @tools.tool
        async def add_artifact_asset(
            ctx: RunContext[HarnessDeps], artifact: str, source: str, name: str | None = None
        ) -> str:
            """Put an image or font into an artifact's `assets/` folder, for the artifact to use by relative path.

            Then reference it exactly as `assets/<name>`, the way a static site does:
            `<img src="assets/logo.png" />`, `url(assets/hero.jpg)`, `![Logo](assets/logo.png)`.
            An asset of the same name is replaced.

            Args:
                artifact: The artifact's absolute file path (or its id).
                source: A file you can read (in the project, attached by the user, or one you
                    made), or an `https://` URL to download.
                name: The asset's file name, such as `logo.png`; defaults to the source's. The
                    extension says what it is: png, jpg, gif, webp, avif, svg, ico, woff, woff2,
                    ttf or otf.
            """
            found = await asyncio.to_thread(_find, artifact)
            if found is None:
                raise ModelRetry(
                    f"There is no artifact {artifact!r}; pass a path from list_artifacts."
                )
            data, source_name, media_type = await _read_asset_source(ctx, source.strip())
            file_name = _asset_file_name(name or source_name, data, media_type)
            try:
                _, asset = await asyncio.to_thread(
                    _store().add_asset, found.record.artifact_id, file_name, data
                )
            except (ArtifactError, OSError) as exc:
                raise ModelRetry(str(exc)) from exc
            info = image_info(data)
            described = f"; it is {info.describe()}" if info and info.describe() else ""
            message = (
                f"Added {asset.path} ({_size(asset.size_bytes)}) to \"{found.record.title}\"{described}. "
                f'Reference it in the artifact as "{asset.path}", for example <img src="{asset.path}" alt="…" />.'
            )
            if not ASSET_MEDIA_TYPES.get(PurePosixPath(asset.path).suffix.lower(), "").startswith("image/"):
                return message
            # The agent judges an image in place, in view_artifact's screenshot: returning the
            # image itself would resend megabytes with every later model request of the turn.
            return f"{message} {_LOOK_IN_PLACE}"

        if renderer is not None:

            @tools.tool_plain
            async def view_artifact(
                artifact: str, slide: int | None = None, width: int | None = None
            ) -> str | list[Any]:
                """Look at an artifact the way the user sees it: render it and report what is wrong.

                Reports render errors, console errors and layout problems (text outside the
                canvas, cut off, too small, overlapping, hidden or low in contrast; panels
                running into shapes; empty space left on a slide or poster), each with the
                source line to fix. Use it after creating or changing a `slides`, `poster`,
                `react` or `html` artifact, and again after fixing what it found.

                Args:
                    artifact: The artifact's absolute file path (or its id).
                    slide: Slides only: one slide to see at full size. Without it, every slide is checked.
                    width: React and HTML only: the window width in pixels (default 1280; 390 is a phone).
                """
                found = await asyncio.to_thread(_find, artifact)
                if found is None:
                    raise ModelRetry(
                        f"There is no artifact {artifact!r}; pass a path from list_artifacts."
                    )
                kind = found.record.kind
                if kind not in RENDERABLE_KINDS:
                    return f"A {kind} artifact is Markdown, shown as formatted text: read it with read to check it."
                if not found.exists or not found.content:
                    return f"The file of this artifact ({found.path}) is missing or empty."
                if slide is not None and kind != "slides":
                    raise ModelRetry("`slide` only applies to slides artifacts.")
                if width is not None and kind not in {"react", "html"}:
                    raise ModelRetry(
                        "`width` only applies to react and html artifacts; slides and posters have a fixed canvas."
                    )
                if width is not None and not 320 <= width <= 2560:
                    raise ModelRetry("`width` must be between 320 and 2560 pixels.")
                assets = await asyncio.to_thread(
                    lambda: asset_data_urls(_store().read_assets(found.record))
                )
                try:
                    render = await renderer.render(
                        kind=kind,
                        title=found.record.title,
                        content=found.content,
                        assets=assets,
                        slide=slide,
                        width=width,
                        image=can_see_images,
                        outline=not can_see_images,
                    )
                except ArtifactRenderError as exc:
                    # The model is told and carries on; without this line a
                    # renderer that always fails leaves no trace in the logs.
                    logger.warning(
                        "view_artifact_render_failed", kind=kind, chat_id=chat_id, error=str(exc)
                    )
                    return (
                        f"Could not render the artifact: {exc}. It is still saved; "
                        "check it by reading the file, or try view_artifact again later."
                    )
                report = describe_render(render, kind=kind, title=found.record.title, slide=slide)
                return [report, render.image] if render.image is not None else report

            # What a reviewer subagent may use: look, never change.
            review_tools = FunctionToolset[Any](id="artifact-review")
            review_tools.tool_plain(list_artifacts)
            review_tools.tool_plain(view_artifact)
            self._review_toolset = review_tools

        self._toolset = tools

    def get_toolset(self) -> AbstractToolset[Any] | None:
        return self._toolset

    def get_review_toolset(self) -> AbstractToolset[Any] | None:
        """The read-only tools for a reviewer subagent, or None without a desktop to render with."""
        return self._review_toolset

    async def after_output_process(
        self, ctx: RunContext[HarnessDeps], *, output_context: OutputContext, output: Any
    ) -> Any:
        """Hold back a reply that comes before the agent has looked at what it changed.

        Once per turn, and only where ``view_artifact`` exists: the reply is
        sent back with a reminder naming the artifacts to check.
        """
        if (
            self.renderer is None
            or self.artifact_store is None
            or ctx.partial_output
            or not isinstance(output, str)
        ):
            return output
        unchecked = await asyncio.to_thread(unchecked_artifacts, ctx.messages, self.artifact_store)
        if unchecked:
            raise ModelRetry(check_first_message(unchecked))
        return output

    def get_instructions(self) -> str | None:
        if self.artifact_store is None:
            return None
        if self.renderer is None:
            return _INSTRUCTIONS
        text = (
            _INSTRUCTIONS
            + _VIEW_INSTRUCTIONS
            + (_VIEW_SCREENSHOT_INSTRUCTIONS if self.can_see_images else "")
            + (_REVIEW_INSTRUCTIONS if self.review else "")
        )
        if self.external_agent:
            for native, external in _EXTERNAL_AGENT_EDITS:
                text = text.replace(native, external)
        return text


_ASSET_TYPES_BY_MEDIA = {media: ext for ext, media in reversed(list(ASSET_MEDIA_TYPES.items()))}
_LOOK_IN_PLACE = (
    "Once it is placed, look at the artifact: if the image does not fit it, take the image out."
)

_SIGNATURES: tuple[tuple[bytes, str], ...] = (
    (b"\x89PNG", ".png"),
    (b"\xff\xd8\xff", ".jpg"),
    (b"GIF8", ".gif"),
    (b"wOFF", ".woff"),
    (b"wOF2", ".woff2"),
)


async def _read_asset_source(ctx: RunContext[HarnessDeps], source: str) -> tuple[bytes, str, str | None]:
    """The bytes of an asset source, its file name, and its media type when the server said."""
    if source.startswith(("https://", "http://")):
        try:
            response = await safe_download(source, timeout=30, headers={"Accept": "image/*, font/*, */*;q=0.5"})
        except (ValueError, httpx2.HTTPError) as exc:
            raise ModelRetry(f"Could not download {source}: {download_failure(exc)}") from exc
        media_type = response.headers.get("content-type", "").split(";")[0].strip().lower() or None
        if media_type in {"text/html", "application/xhtml+xml"}:
            raise ModelRetry(f"{source} is a web page, not an image or font: find the file's own URL.")
        data = response.content
        name = unquote(PurePosixPath(urlparse(str(response.url)).path).name) or "asset"
    else:
        data = await asyncio.to_thread(ctx.deps.backend.files.read_bytes, source)
        media_type = None
        name = PurePosixPath(source.replace("\\", "/")).name
        if not data:
            raise ModelRetry(
                f"Could not read {source}: it is missing, empty, or outside the folders you can read."
            )
    if len(data) > MAX_ASSET_BYTES:
        raise ModelRetry(
            f"{source} is {_size(len(data))}; an asset can be at most {MAX_ASSET_BYTES // (1024 * 1024)} MB. Use a smaller image."
        )
    return data, name, media_type


def _asset_file_name(name: str, data: bytes, media_type: str | None) -> str:
    """``name``, given the extension its content has when it lacks a known one."""
    if PurePosixPath(name).suffix.lower() in ASSET_MEDIA_TYPES:
        return name
    extension = next((ext for signature, ext in _SIGNATURES if data.startswith(signature)), None)
    if extension is None and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        extension = ".webp"
    if extension is None and b"<svg" in data[:1024]:
        extension = ".svg"
    extension = extension or _ASSET_TYPES_BY_MEDIA.get(media_type or "")
    if extension is None:
        raise ModelRetry(
            f"Could not tell what {name!r} is: give `name` an image or font extension "
            f"({', '.join(sorted(ASSET_MEDIA_TYPES))})."
        )
    return f"{PurePosixPath(name).stem or 'asset'}{extension}"


def _size(size_bytes: int) -> str:
    return f"{size_bytes / 1024:.0f} KB" if size_bytes < 1024 * 1024 else f"{size_bytes / (1024 * 1024):.1f} MB"
