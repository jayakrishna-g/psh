from __future__ import annotations

import builtins
from types import SimpleNamespace

import httpx
import pytest
from local_runtime.harness.capabilities.web import capability as web_capability
from local_runtime.harness.capabilities.web.capability import RuntimeWebFetchTool
from pydantic_ai.messages import ImageUrl, ToolReturnPart


def _tool(max_content_length: int | None = 50_000) -> RuntimeWebFetchTool:
    return RuntimeWebFetchTool(
        max_content_length=max_content_length,
        allow_local_urls=False,
        timeout_seconds=30,
    )


def _response(
    url: str,
    *,
    content: bytes,
    content_type: str | None,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    response_headers = {}
    if content_type is not None:
        response_headers["content-type"] = content_type
    if headers:
        response_headers.update(headers)
    return httpx.Response(
        200,
        content=content,
        headers=response_headers,
        request=httpx.Request("GET", url),
    )


@pytest.mark.asyncio
async def test_pdf_fetch_is_converted_with_markitdown(monkeypatch) -> None:
    async def fake_safe_download(*args, **kwargs):
        return _response(
            "https://example.test/report.pdf",
            content=b"%PDF-1.7\n...",
            content_type=None,
        )

    def fake_convert(content, *, media_type, filename, extension, url):
        assert content.startswith(b"%PDF")
        assert media_type == "application/pdf"
        assert filename == "report.pdf"
        assert extension == ".pdf"
        assert url == "https://example.test/report.pdf"
        return "# Converted report\n\nBody", "Converted report"

    def fake_write_binary(content, *, filename, extension):
        assert content.startswith(b"%PDF")
        assert filename == "report.pdf"
        assert extension == ".pdf"
        return "/tmp/web-fetch-report.pdf"

    to_thread_calls = []

    async def fake_to_thread(func, /, *args, **kwargs):
        to_thread_calls.append((func, args, kwargs))
        return func(*args, **kwargs)

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)
    monkeypatch.setattr(web_capability, "_convert_with_markitdown", fake_convert)
    monkeypatch.setattr(web_capability, "_write_binary_to_tmp", fake_write_binary)
    monkeypatch.setattr(
        web_capability,
        "asyncio",
        SimpleNamespace(to_thread=fake_to_thread),
    )

    result = await _tool()("https://example.test/report.pdf")

    assert result == {
        "url": "https://example.test/report.pdf",
        "title": "Converted report",
        "content": "# Converted report\n\nBody",
        "local_file_path": "/tmp/web-fetch-report.pdf",
    }
    assert [call[0] for call in to_thread_calls] == [fake_write_binary, fake_convert]


@pytest.mark.asyncio
async def test_pdf_without_content_type_or_extension_is_detected(monkeypatch) -> None:
    async def fake_safe_download(*args, **kwargs):
        return _response(
            "https://example.test/download",
            content=b"%PDF-1.7\n...",
            content_type=None,
        )

    def fake_convert(content, *, media_type, filename, extension, url):
        assert content.startswith(b"%PDF")
        assert media_type == "application/pdf"
        assert filename == "download"
        assert extension == ".pdf"
        assert url == "https://example.test/download"
        return "Converted report", None

    def fake_write_binary(content, *, filename, extension):
        assert content.startswith(b"%PDF")
        assert filename == "download"
        assert extension == ".pdf"
        return "/tmp/web-fetch-download.pdf"

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)
    monkeypatch.setattr(web_capability, "_convert_with_markitdown", fake_convert)
    monkeypatch.setattr(web_capability, "_write_binary_to_tmp", fake_write_binary)

    result = await _tool()("https://example.test/download")

    assert result["content"] == "Converted report"
    assert result["local_file_path"] == "/tmp/web-fetch-download.pdf"


@pytest.mark.asyncio
async def test_binary_conversion_failure_returns_metadata_without_bytes(monkeypatch) -> None:
    async def fake_safe_download(*args, **kwargs):
        return _response(
            "https://example.test/report.pdf",
            content=b"%PDF-1.7\n...",
            content_type="application/pdf",
        )

    def fake_convert(*args, **kwargs):
        raise RuntimeError("converter unavailable")

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)
    monkeypatch.setattr(web_capability, "_convert_with_markitdown", fake_convert)
    monkeypatch.setattr(
        web_capability,
        "_write_binary_to_tmp",
        lambda *args, **kwargs: "/tmp/web-fetch-report.pdf",
    )

    result = await _tool()("https://example.test/report.pdf")

    assert result["type"] == "binary_content"
    assert result["media_type"] == "application/pdf"
    assert result["size_bytes"] == 12
    assert result["filename"] == "report.pdf"
    assert result["extension"] == ".pdf"
    assert result["local_file_path"] == "/tmp/web-fetch-report.pdf"
    assert "converter unavailable" in result["error"]
    assert b"%PDF" not in result.values()


@pytest.mark.asyncio
async def test_image_fetch_returns_only_image_url(monkeypatch) -> None:
    async def fake_safe_download(*args, **kwargs):
        return _response(
            "https://example.test/image.png",
            content=b"\x89PNG\r\n",
            content_type=None,
        )

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)
    monkeypatch.setattr(
        web_capability,
        "_convert_with_markitdown",
        lambda *args, **kwargs: pytest.fail("images should not be sent to MarkItDown"),
    )
    monkeypatch.setattr(
        web_capability,
        "_write_binary_to_tmp",
        lambda *args, **kwargs: pytest.fail("images should not be written to /tmp"),
    )

    result = await _tool()("https://example.test/image.png")

    assert isinstance(result, ImageUrl)
    assert result.url == "https://example.test/image.png"
    assert result.media_type == "image/png"

    tool_return = ToolReturnPart(
        tool_name="web_fetch",
        tool_call_id="call-image",
        content=result,
    )
    # The image reaches the model as image content, not text. (How pydantic-ai
    # frames file content around it differs between versions.)
    tool_text, file_content = tool_return.model_response_str_and_user_content()
    images = [part for part in file_content if isinstance(part, ImageUrl)]
    assert [image.url for image in images] == ["https://example.test/image.png"]
    assert "https://example.test/image.png" not in tool_text

    # Exercise the capability wrapper too: raw web_fetch can return an image
    # correctly while a probe silently nests it in an opaque JSON object.
    from pydantic_ai.models.test import TestModel
    from pydantic_ai.tools import RunContext
    from pydantic_ai.usage import RunUsage

    toolset = web_capability.RuntimeWebFetchCapability().get_toolset()
    context = RunContext(deps=None, model=TestModel(), usage=RunUsage())
    tools = await toolset.get_tools(context)
    wrapped = await toolset.call_tool(
        "web_fetch", {"url": "https://example.test/image.png"}, context, tools["web_fetch"],
    )
    assert isinstance(wrapped, ImageUrl)
    _, native = ToolReturnPart(tool_name="web_fetch", content=wrapped).model_response_str_and_user_content()
    assert wrapped in native


@pytest.mark.asyncio
async def test_large_converted_content_is_saved_to_tmp(monkeypatch) -> None:
    async def fake_safe_download(*args, **kwargs):
        return _response(
            "https://example.test/large.txt",
            content=b"abcdefghij",
            content_type="text/plain",
        )

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)
    monkeypatch.setattr(
        web_capability,
        "_write_text_to_tmp",
        lambda content: "/tmp/web-fetch-content.md",
    )

    result = await _tool(max_content_length=5)("https://example.test/large.txt")

    assert result["content"] == (
        "abcde\n\n[Content truncated; full content saved at /tmp/web-fetch-content.md]"
    )
    assert result["content_file_path"] == "/tmp/web-fetch-content.md"


@pytest.mark.asyncio
async def test_html_fetch_preserves_existing_markdown_conversion(monkeypatch) -> None:
    async def fake_safe_download(*args, **kwargs):
        return _response(
            "https://example.test/page",
            content=b"<html><title>Hello</title><body><h1>Hello</h1></body></html>",
            content_type="text/html; charset=utf-8",
        )

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)

    result = await _tool()("https://example.test/page")

    assert result["url"] == "https://example.test/page"
    assert result["title"] == "Hello"
    assert "Hello" in result["content"]


@pytest.mark.asyncio
async def test_html_fetch_lists_the_pages_images_by_absolute_url(monkeypatch) -> None:
    page = b"""<html><head><title>MONA M03</title>
    <meta property="og:image" content="/media/mona-hero.jpg" /></head>
    <body><h1>MONA M03</h1>
    <img src="/static/logo.svg" alt="ACME  logo" />
    <img src="data:image/gif;base64,R0lGOD" alt="spacer" />
    <img src="https://cdn.example.test/pixel.gif" width="1" height="1" />
    <img data-src="gallery/side.webp" alt="Side view" />
    <img srcset="front-640.jpg 640w, front-1280.jpg 1280w" alt="Front" />
    <img src="/media/mona-hero.jpg" alt="Hero again" />
    """ + b"<p>specs</p>" * 40 + b"</body></html>"

    async def fake_safe_download(*args, **kwargs):
        return _response("https://www.example.test/cars/mona", content=page, content_type="text/html")

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)

    # The page's text is cut short; its images are not.
    result = await _tool(max_content_length=40)("https://www.example.test/cars/mona")

    assert result["images"] == [
        {"url": "https://www.example.test/media/mona-hero.jpg", "alt": ""},
        {"url": "https://www.example.test/static/logo.svg", "alt": "ACME logo"},
        {"url": "https://www.example.test/cars/gallery/side.webp", "alt": "Side view"},
        {"url": "https://www.example.test/cars/front-640.jpg", "alt": "Front"},
    ]
    assert "Content truncated" in result["content"]


def test_page_images_resolve_against_the_pages_base_href() -> None:
    page = (
        '<head><base href="https://cdn.example.test/site/" /></head>'
        '<img src="hero.jpg" alt="Hero">'
        '<a href="press/logo.svg" title="Download logo">Logo</a><a href="about.html">About</a>'
        '<a href="/wiki/File:Logo.svg">File page</a>'
        '<script>self.__data={"render":"https://cdn.example.test/cars/m03-side.png?name=M03","small":"https://cdn.example.test/cars/m03-side.png?w=375","icon":"https://cdn.example.test/site/hero.jpg"}</script>'
    )

    # Links straight to image files (a press kit, a Commons "Original file") come before
    # the page's images; a wiki page about a file is not the file.
    assert web_capability._page_images(page, "https://www.example.test/cars/mona") == [
        {"url": "https://cdn.example.test/site/press/logo.svg", "alt": "Download logo"},
        {"url": "https://cdn.example.test/site/hero.jpg", "alt": "Hero"},
        # Then image URLs only the page's scripts carry, once each.
        {"url": "https://cdn.example.test/cars/m03-side.png?name=M03", "alt": ""},
    ]


@pytest.mark.asyncio
async def test_html_fetch_without_images_has_no_image_list(monkeypatch) -> None:
    async def fake_safe_download(*args, **kwargs):
        return _response("https://example.test/page", content=b"<html><body><p>Text</p></body></html>", content_type="text/html")

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)

    assert "images" not in await _tool()("https://example.test/page")


@pytest.mark.asyncio
async def test_html_fetch_uses_stdlib_fallback_when_document_tools_are_missing(monkeypatch) -> None:
    async def fake_safe_download(*args, **kwargs):
        return _response(
            "https://example.test/page",
            content=b"<html><title>Hello</title><body><script>bad()</script><h1>Hello</h1><p>World</p></body></html>",
            content_type="text/html; charset=utf-8",
        )

    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "markdownify":
            raise ImportError("markdownify unavailable")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(web_capability, "safe_download", fake_safe_download)
    monkeypatch.setattr(builtins, "__import__", fake_import)

    result = await _tool()("https://example.test/page")

    assert result["title"] == "Hello"
    assert "Hello" in result["content"]
    assert "World" in result["content"]
    assert "bad()" not in result["content"]
    assert "<h1>" not in result["content"]


def test_markitdown_missing_reports_lazy_document_tools(monkeypatch) -> None:
    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "markitdown" or name.startswith("markitdown."):
            raise ImportError("markitdown unavailable")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)

    with pytest.raises(RuntimeError, match="document tools are still installing"):
        web_capability._convert_with_markitdown(
            b"%PDF-1.7\n...",
            media_type="application/pdf",
            filename="report.pdf",
            extension=".pdf",
            url="https://example.test/report.pdf",
        )
