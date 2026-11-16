"""Runtime web-fetch tools."""

from __future__ import annotations

import asyncio
import html
import importlib
import io
import json
import mimetypes
import re
import tempfile
from dataclasses import KW_ONLY, dataclass, field
from email.message import Message
from html.parser import HTMLParser
from pathlib import PurePosixPath
from typing import Any, NotRequired
from urllib.parse import unquote, urljoin, urlparse

import httpx2
from local_runtime.harness.auto_review.injection import wrap_with_injection_probe
from local_runtime.network.download import download_failure, safe_download
from pydantic_ai._utils import is_text_like_media_type
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.exceptions import ModelRetry
from pydantic_ai.messages import ImageUrl
from pydantic_ai.tools import Tool
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset
from typing_extensions import TypedDict

_EXCESSIVE_NEWLINES_RE = re.compile(r"\n{3,}")
_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)
_SCRIPT_STYLE_RE = re.compile(r"<(script|style)[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
_BLOCK_TAG_RE = re.compile(
    r"</?(article|blockquote|br|dd|div|dl|dt|footer|h[1-6]|header|hr|li|main|ol|p|pre|section|table|td|th|tr|ul)[^>]*>",
    re.IGNORECASE,
)
_TAG_RE = re.compile(r"<[^>]+>")
_SAFE_TMP_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SIGNATURE_TYPES = (
    (b"%PDF-", "application/pdf", ".pdf"),
    (b"\x89PNG\r\n\x1a\n", "image/png", ".png"),
    (b"\xff\xd8\xff", "image/jpeg", ".jpg"),
    (b"GIF87a", "image/gif", ".gif"),
    (b"GIF89a", "image/gif", ".gif"),
    (b"BM", "image/bmp", ".bmp"),
    (b"PK\x03\x04", "application/zip", ".zip"),
    (b"PK\x05\x06", "application/zip", ".zip"),
    (b"PK\x07\x08", "application/zip", ".zip"),
)
_UNKNOWN_BINARY_MEDIA_TYPES = {"application/octet-stream", "binary/octet-stream"}
_KNOWN_TEXT_EXTENSIONS = {
    ".csv",
    ".htm",
    ".html",
    ".json",
    ".jsonl",
    ".log",
    ".markdown",
    ".md",
    ".rst",
    ".text",
    ".tsv",
    ".txt",
    ".xml",
    ".yaml",
    ".yml",
}
_EXTENSION_MEDIA_TYPES = {
    ".csv": "text/csv",
    ".htm": "text/html",
    ".html": "text/html",
    ".json": "application/json",
    ".jsonl": "application/json",
    ".markdown": "text/markdown",
    ".md": "text/markdown",
    ".rst": "text/plain",
    ".tsv": "text/tab-separated-values",
    ".txt": "text/plain",
    ".xml": "application/xml",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
}


class PageImage(TypedDict):
    """An image a fetched page shows, by absolute URL."""

    url: str
    alt: str


class WebFetchResult(TypedDict):
    """Result of fetching and converting a web resource."""

    url: str
    title: str
    content: str
    local_file_path: NotRequired[str]
    content_file_path: NotRequired[str]
    # An HTML page's images, its main (share) image first. Kept apart from
    # `content` so truncating a long page never drops them.
    images: NotRequired[list[PageImage]]


class BinaryFetchSummary(TypedDict, total=False):
    """Compact non-binary response for unsupported binary fetches."""

    type: str
    url: str
    media_type: str
    size_bytes: int
    filename: str
    extension: str
    local_file_path: str
    message: str
    error: str


@dataclass
class RuntimeWebFetchTool:
    """Fetch URLs safely and convert text or supported binary documents to markdown."""

    _: KW_ONLY

    max_content_length: int | None
    allow_local_urls: bool
    timeout_seconds: int
    allowed_domains: list[str] | None = field(default=None)
    blocked_domains: list[str] | None = field(default=None)
    headers: dict[str, str] | None = field(default=None)

    async def __call__(self, url: str) -> WebFetchResult | BinaryFetchSummary | ImageUrl:
        """Fetch a URL and return markdown content without returning raw bytes."""

        request_headers = {"Accept": "text/markdown, text/html;q=0.9, */*;q=0.8"}
        if self.headers:
            request_headers.update(self.headers)

        try:
            response = await safe_download(
                url,
                allow_local=self.allow_local_urls,
                timeout=self.timeout_seconds,
                headers=request_headers,
                allowed_domains=self.allowed_domains,
                blocked_domains=self.blocked_domains,
            )
        except (ValueError, httpx2.HTTPStatusError, httpx2.RequestError) as exc:
            raise ModelRetry(f"Failed to fetch {url}: {download_failure(exc)}") from exc

        media_type = _response_media_type(response)
        filename = _response_filename(response, url)
        extension = _extension_for_response(media_type, filename)
        detected_media_type, detected_extension = _detect_content_type(response.content)
        media_type = media_type or _media_type_for_extension(extension)
        if (not media_type or media_type in _UNKNOWN_BINARY_MEDIA_TYPES) and detected_media_type:
            media_type = detected_media_type
        extension = extension or detected_extension
        if _should_convert_as_text(
            media_type=media_type,
            extension=extension,
            content=response.content,
        ):
            return self._convert_text_response(url, response, media_type)

        return await self._convert_binary_response(
            url,
            response,
            media_type,
            filename=filename,
            extension=extension,
        )

    def _convert_text_response(
        self,
        url: str,
        response: httpx2.Response,
        media_type: str,
    ) -> WebFetchResult:
        text = response.text
        title = ""
        images: list[PageImage] = []

        if media_type in ("text/markdown", "text/x-markdown"):
            content = text
        elif not media_type or media_type in ("text/html", "application/xhtml+xml"):
            title = _extract_title(text)
            content = _convert_html_to_markdown(text)
            # The response's own URL is the pinned IP; links resolve against the page's address.
            images = _page_images(text, url)
        elif media_type == "application/json":
            try:
                parsed = json.loads(text)
                content = f"```json\n{json.dumps(parsed, indent=2)}\n```"
            except (json.JSONDecodeError, ValueError):
                content = text
        else:
            content = text

        result = self._build_result(
            url=url,
            title=title,
            content=_clean_whitespace(content),
        )
        if images:
            result["images"] = images
        return result

    async def _convert_binary_response(
        self,
        url: str,
        response: httpx2.Response,
        media_type: str,
        *,
        filename: str | None,
        extension: str | None,
    ) -> WebFetchResult | BinaryFetchSummary | ImageUrl:
        content = response.content

        if _is_image_media_type(media_type):
            return ImageUrl(
                url=url,
                media_type=media_type or None,
                identifier=_image_identifier(
                    url=url,
                    filename=filename,
                    extension=extension,
                ),
            )

        local_file_path = await asyncio.to_thread(
            _write_binary_to_tmp,
            content,
            filename=filename,
            extension=extension,
        )

        try:
            markdown, title = await asyncio.to_thread(
                _convert_with_markitdown,
                content,
                media_type=media_type,
                filename=filename,
                extension=extension,
                url=url,
            )
        except Exception as exc:  # tool output should guide the model, not crash the run.
            return _binary_summary(
                url=url,
                media_type=media_type,
                content=content,
                filename=filename,
                extension=extension,
                local_file_path=local_file_path,
                message="Fetched binary content, but it could not be converted to markdown.",
                error=f"{type(exc).__name__}: {exc}",
            )

        markdown = _clean_whitespace(markdown)
        if not markdown:
            return _binary_summary(
                url=url,
                media_type=media_type,
                content=content,
                filename=filename,
                extension=extension,
                local_file_path=local_file_path,
                message="Fetched binary content, but no text could be extracted.",
            )

        return self._build_result(
            url=url,
            title=title or "",
            content=markdown,
            local_file_path=local_file_path,
        )

    def _build_result(
        self,
        *,
        url: str,
        title: str,
        content: str,
        local_file_path: str | None = None,
    ) -> WebFetchResult:
        result = WebFetchResult(url=url, title=title, content=content)
        if local_file_path:
            result["local_file_path"] = local_file_path
        if self.max_content_length is not None and len(content) > self.max_content_length:
            content_file_path = _write_text_to_tmp(content)
            result["content_file_path"] = content_file_path
            result["content"] = (
                content[: self.max_content_length]
                + f"\n\n[Content truncated; full content saved at {content_file_path}]"
            )
        return result


@dataclass
class RuntimeWebFetchCapability(AbstractCapability[Any]):
    """First-class runtime web_fetch tool capability."""

    max_content_length: int | None = 50_000
    allow_local_urls: bool = False
    timeout_seconds: int = 30
    allowed_domains: list[str] | None = None
    blocked_domains: list[str] | None = None
    headers: dict[str, str] | None = None

    def get_serialization_name(self) -> str:  # pragma: no cover
        return "RuntimeWebFetchCapability"

    def get_toolset(self) -> AbstractToolset[Any] | None:
        return wrap_with_injection_probe(FunctionToolset[Any](
            [
                runtime_web_fetch_tool(
                    max_content_length=self.max_content_length,
                    allow_local_urls=self.allow_local_urls,
                    timeout_seconds=self.timeout_seconds,
                    allowed_domains=self.allowed_domains,
                    blocked_domains=self.blocked_domains,
                    headers=self.headers,
                )
            ],
            id="web_fetch",
        ))


def runtime_web_fetch_tool(
    *,
    max_content_length: int | None = 50_000,
    allow_local_urls: bool = False,
    timeout_seconds: int = 30,
    allowed_domains: list[str] | None = None,
    blocked_domains: list[str] | None = None,
    headers: dict[str, str] | None = None,
) -> Tool[Any]:
    """Create the runtime web_fetch tool."""

    return Tool[Any](
        RuntimeWebFetchTool(
            max_content_length=max_content_length,
            allow_local_urls=allow_local_urls,
            timeout_seconds=timeout_seconds,
            allowed_domains=allowed_domains,
            blocked_domains=blocked_domains,
            headers=headers,
        ).__call__,
        name="web_fetch",
        description=(
            "Fetches the content of a URL and returns markdown. Text and HTML are "
            "converted directly, and an HTML page's images are listed by URL (its "
            "main image first); image responses attach the original fetched URL "
            "as ImageUrl; supported binary documents are converted through "
            "MarkItDown; binary files are saved to /tmp without raw bytes."
        ),
    )


def _convert_with_markitdown(
    content: bytes,
    *,
    media_type: str,
    filename: str | None,
    extension: str | None,
    url: str,
) -> tuple[str, str | None]:
    importlib.invalidate_caches()
    try:
        from markitdown import MarkItDown, StreamInfo
    except ImportError as exc:
        try:
            from markitdown import MarkItDown
            from markitdown._stream_info import StreamInfo
        except ImportError:
            raise RuntimeError("document tools are still installing or unavailable") from exc

    stream_info = StreamInfo(
        mimetype=media_type or None,
        extension=extension,
        filename=filename,
        url=url,
    )
    result = MarkItDown(enable_plugins=False).convert_stream(
        io.BytesIO(content),
        stream_info=stream_info,
    )
    markdown = getattr(result, "markdown", getattr(result, "text_content", ""))
    return markdown, getattr(result, "title", None)


def _convert_html_to_markdown(text: str) -> str:
    importlib.invalidate_caches()
    try:
        from markdownify import markdownify as md
    except ImportError:
        return _convert_html_to_plain_text(text)
    return md(text, strip=["img", "script", "style"])


def _convert_html_to_plain_text(text: str) -> str:
    without_scripts = _SCRIPT_STYLE_RE.sub("\n", text)
    with_breaks = _BLOCK_TAG_RE.sub("\n", without_scripts)
    without_tags = _TAG_RE.sub("", with_breaks)
    return html.unescape(without_tags)


def _response_media_type(response: httpx2.Response) -> str:
    return response.headers.get("content-type", "").split(";")[0].strip().lower()


def _media_type_for_extension(extension: str | None) -> str:
    if not extension:
        return ""

    extension = extension.lower()
    if extension in _EXTENSION_MEDIA_TYPES:
        return _EXTENSION_MEDIA_TYPES[extension]

    guessed, _ = mimetypes.guess_type(f"file{extension}", strict=False)
    return guessed.lower() if guessed else ""


def _detect_content_type(content: bytes) -> tuple[str, str | None]:
    sample = content[:1024]
    for signature, media_type, extension in _SIGNATURE_TYPES:
        if sample.startswith(signature):
            return media_type, extension
    if sample.startswith(b"RIFF") and sample[8:12] == b"WEBP":
        return "image/webp", ".webp"
    return "", None


def _should_convert_as_text(
    *,
    media_type: str,
    extension: str | None,
    content: bytes,
) -> bool:
    if media_type:
        return is_text_like_media_type(media_type)
    if extension and extension.lower() in _KNOWN_TEXT_EXTENSIONS:
        return True
    return not _looks_like_binary(content)


def _is_image_media_type(media_type: str) -> bool:
    return media_type.startswith("image/")


def _looks_like_binary(content: bytes) -> bool:
    sample = content[:1024]
    if not sample:
        return False
    if _detect_content_type(sample)[0]:
        return True
    return b"\x00" in sample


def _response_filename(response: httpx2.Response, url: str) -> str | None:
    disposition = response.headers.get("content-disposition")
    if disposition:
        msg = Message()
        msg["content-disposition"] = disposition
        filename = msg.get_filename()
        if filename:
            return filename

    path = PurePosixPath(unquote(urlparse(url).path))
    return path.name or None


def _extension_for_response(media_type: str, filename: str | None) -> str | None:
    if filename:
        suffix = PurePosixPath(filename).suffix
        if suffix:
            return suffix
    if media_type:
        return mimetypes.guess_extension(media_type, strict=False)
    return None


def _binary_summary(
    *,
    url: str,
    media_type: str,
    content: bytes,
    filename: str | None,
    extension: str | None,
    local_file_path: str,
    message: str,
    error: str | None = None,
) -> BinaryFetchSummary:
    summary = BinaryFetchSummary(
        type="binary_content",
        url=url,
        media_type=media_type or "application/octet-stream",
        size_bytes=len(content),
        local_file_path=local_file_path,
        message=message,
    )
    if filename:
        summary["filename"] = filename
    if extension:
        summary["extension"] = extension
    if error:
        summary["error"] = error
    return summary


def _write_binary_to_tmp(
    content: bytes,
    *,
    filename: str | None,
    extension: str | None,
) -> str:
    suffix = _safe_tmp_suffix(extension)
    prefix = _safe_tmp_prefix(filename)
    with tempfile.NamedTemporaryFile(
        mode="wb",
        prefix=prefix,
        suffix=suffix,
        dir="/tmp",
        delete=False,
    ) as tmp_file:
        tmp_file.write(content)
        return tmp_file.name


def _write_text_to_tmp(content: str) -> str:
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        prefix="web-fetch-content-",
        suffix=".md",
        dir="/tmp",
        delete=False,
    ) as tmp_file:
        tmp_file.write(content)
        return tmp_file.name


def _safe_tmp_prefix(filename: str | None) -> str:
    if not filename:
        return "web-fetch-artifact-"

    stem = PurePosixPath(filename).stem or "artifact"
    stem = _SAFE_TMP_NAME_RE.sub("-", stem).strip("-._")[:48] or "artifact"
    return f"web-fetch-{stem}-"


def _safe_tmp_suffix(extension: str | None) -> str:
    if not extension:
        return ""

    suffix = _SAFE_TMP_NAME_RE.sub("", extension)
    if not suffix:
        return ""
    if not suffix.startswith("."):
        suffix = f".{suffix}"
    return suffix[:32]


def _image_identifier(
    *,
    url: str,
    filename: str | None,
    extension: str | None,
) -> str:
    fallback_name = PurePosixPath(unquote(urlparse(url).path)).name
    stem = PurePosixPath(filename or fallback_name).stem or "image"
    if stem in {"image", "download"} and extension:
        stem = f"{stem}-{extension.lstrip('.')}"
    stem = _SAFE_TMP_NAME_RE.sub("_", stem).strip("_") or "image"
    return f"web_fetch_{stem[:48]}"


MAX_PAGE_IMAGES = 30
# Meta tags naming the image a page is shared with: usually its hero or product shot.
_SHARE_IMAGE_META = frozenset({"og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src"})


_IMAGE_FILE_SUFFIXES = frozenset({".avif", ".gif", ".jpeg", ".jpg", ".png", ".svg", ".webp"})
# Image URLs a page carries only in its scripts or styles (a JavaScript site's
# data, a CSS background): product renders and cut-outs often live there.
_SOURCE_IMAGE_URL_RE = re.compile(
    r"https?://[^\s\"'<>()\\]+?\.(?:avif|gif|jpe?g|png|svg|webp)(?:\?[^\s\"'<>()\\]*)?",
    re.IGNORECASE,
)


class _ImageCollector(HTMLParser):
    """The page's share image, links straight to image files (a press kit's "Download
    logo", a gallery's full-size photo, a Wikimedia Commons "Original file"), then its
    `<img>` sources, each in page order."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.base: str | None = None
        self.share: list[tuple[str, str]] = []
        self.images: list[tuple[str, str]] = []
        self.files: list[tuple[str, str]] = []
        # Sources left out on purpose (tracking pixels), so the page-source scan skips them too.
        self.skipped: set[str] = set()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = {name: value or "" for name, value in attrs}
        if tag == "base" and self.base is None and values.get("href"):
            self.base = values["href"]
        elif tag == "meta":
            if (values.get("property") or values.get("name") or "").lower() in _SHARE_IMAGE_META:
                self.share.append((values.get("content", ""), ""))
        elif tag == "img":
            source = values.get("src") or values.get("data-src") or _first_srcset(values.get("srcset", ""))
            if _is_pixel(values):
                self.skipped.add(source)
            else:
                self.images.append((source, " ".join(values.get("alt", "").split())))
        elif tag == "a" and _is_image_file_link(values.get("href", "")):
            self.files.append((values["href"], " ".join(values.get("title", "").split())))


def _page_images(text: str, base_url: str) -> list[PageImage]:
    """The images an HTML page shows, then other image URLs in its source, as absolute
    http(s) URLs, without repeats."""
    collector = _ImageCollector()
    try:
        collector.feed(text)
        collector.close()
    except Exception:  # a malformed page still has its text
        pass
    base = urljoin(base_url, collector.base) if collector.base else base_url
    images: list[PageImage] = []
    seen: set[str] = set()
    in_source = [
        (url, "")
        for url in (html.unescape(match.group(0)) for match in _SOURCE_IMAGE_URL_RE.finditer(text))
        if url not in collector.skipped
    ]
    # Formats that can be cut-outs (product renders, logos) before photos.
    in_source.sort(key=lambda entry: PurePosixPath(urlparse(entry[0]).path).suffix.lower() in (".jpg", ".jpeg"))
    for source, alt in [*collector.share, *collector.files, *collector.images, *in_source]:
        absolute = urljoin(base, source.strip()) if source.strip() else ""
        parsed = urlparse(absolute)
        # One image at several sizes (`…/car.jpg?resize=w_750`) is listed once, first seen.
        key = parsed._replace(query="", fragment="").geturl() if _is_image_file_link(absolute) else absolute
        if parsed.scheme not in ("http", "https") or key in seen:
            continue
        seen.add(key)
        images.append(PageImage(url=absolute, alt=alt[:160]))
        if len(images) == MAX_PAGE_IMAGES:
            break
    return images


def _is_image_file_link(href: str) -> bool:
    # `File:Logo.svg` and `Special:…` are wiki pages about a file, not the file.
    name = PurePosixPath(urlparse(href).path).name
    return ":" not in name and PurePosixPath(name).suffix.lower() in _IMAGE_FILE_SUFFIXES


def _first_srcset(srcset: str) -> str:
    first = srcset.split(",")[0].strip()
    return first.split()[0] if first else ""


def _is_pixel(attrs: dict[str, str]) -> bool:
    """Tracking pixels and spacers, by their declared size."""
    sizes = [attrs.get("width", ""), attrs.get("height", "")]
    return any(size.strip().rstrip("px").isdigit() and int(size.strip().rstrip("px")) <= 2 for size in sizes)


def _extract_title(html: str) -> str:
    match = _TITLE_RE.search(html)
    return match.group(1).strip() if match else ""


def _clean_whitespace(text: str) -> str:
    return _EXCESSIVE_NEWLINES_RE.sub("\n\n", text).strip()
