"""Artifact assets (``add_artifact_asset``) and the check before replying."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from local_runtime.harness.auto_review.policy import Tier, TrustBoundary, classify_action
from local_runtime.harness.capabilities.artifact import capability as capability_module
from local_runtime.harness.capabilities.artifact.capability import ArtifactsCapability
from local_runtime.harness.capabilities.artifact.checks import CHECK_FIRST, unchecked_artifacts
from local_runtime.harness.capabilities.artifact.render import ArtifactRender
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from pydantic_ai import ModelRetry
from pydantic_ai.messages import (
    ModelRequest,
    ModelResponse,
    RetryPromptPart,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16
POSTER = "export default () => <img src='assets/logo.png' />;"


class FakeFiles:
    def __init__(self, contents: dict[str, bytes]) -> None:
        self.contents = contents

    def read_bytes(self, path: str) -> bytes:
        return self.contents.get(path, b"")


class FakeBackend:
    def __init__(self, contents: dict[str, bytes]) -> None:
        self.files = FakeFiles(contents)


class NoRenderer:
    async def render(
        self, **request: Any
    ) -> ArtifactRender:  # pragma: no cover - never called here
        raise AssertionError("not rendered in these tests")


def _capability(tmp_path: Path, *, renderer: Any = None) -> tuple[ArtifactsCapability, dict]:
    capability = ArtifactsCapability(
        workspace_id="ws_1",
        chat_id="chat_a",
        artifact_store=ArtifactStore(tmp_path / "data"),
        renderer=renderer,
    )
    toolset = capability.get_toolset()
    assert toolset is not None
    return capability, {name: tool.function for name, tool in toolset.tools.items()}


def _ctx(files: dict[str, bytes] | None = None, **fields: Any) -> Any:
    return SimpleNamespace(deps=SimpleNamespace(backend=FakeBackend(files or {})), **fields)


@pytest.mark.asyncio
async def test_an_image_from_a_readable_file_becomes_an_asset_named_for_it(tmp_path: Path) -> None:
    capability, tools = _capability(tmp_path)
    created = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)

    named = await tools["add_artifact_asset"](
        _ctx({"/w/Brand Logo.PNG": PNG}), created["path"], "/w/Brand Logo.PNG"
    )
    sniffed = await tools["add_artifact_asset"](
        _ctx({"/w/upload": PNG}), created["artifact_id"], "/w/upload", "hero"
    )

    assert 'Reference it in the artifact as "assets/brand-logo.png"' in named
    assert '"assets/hero.png"' in sniffed, (
        "an extension is taken from the content when the name has none"
    )
    record = capability.artifact_store.get(created["artifact_id"], with_content=False).record
    assert sorted(capability.artifact_store.read_assets(record)) == [
        "assets/brand-logo.png",
        "assets/hero.png",
    ]


@pytest.mark.asyncio
async def test_an_image_url_is_downloaded_into_the_assets(tmp_path: Path, monkeypatch) -> None:
    _, tools = _capability(tmp_path)
    created = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)
    pages: dict[str, httpx.Response] = {
        "https://img.example/photos/Team%20Photo.jpg": httpx.Response(
            200, content=b"\xff\xd8\xff" + b"1" * 8, headers={"content-type": "image/jpeg"}
        ),
        "https://example.com/gallery": httpx.Response(
            200, content=b"<html></html>", headers={"content-type": "text/html; charset=utf-8"}
        ),
    }

    async def fake_download(url: str, **_: Any) -> httpx.Response:
        response = pages[url]
        response.request = httpx.Request("GET", url)
        return response

    monkeypatch.setattr(capability_module, "safe_download", fake_download)

    added = await tools["add_artifact_asset"](
        _ctx(), created["path"], "https://img.example/photos/Team%20Photo.jpg"
    )
    with pytest.raises(ModelRetry, match="a web page, not an image"):
        await tools["add_artifact_asset"](_ctx(), created["path"], "https://example.com/gallery")

    assert '"assets/team-photo.jpg"' in added


@pytest.mark.asyncio
async def test_asset_mistakes_come_back_to_the_model(tmp_path: Path) -> None:
    _, tools = _capability(tmp_path)
    created = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)

    with pytest.raises(ModelRetry, match="no artifact"):
        await tools["add_artifact_asset"](
            _ctx({"/w/a.png": PNG}), "/nowhere/x.poster.jsx", "/w/a.png"
        )
    with pytest.raises(ModelRetry, match="Could not read"):
        await tools["add_artifact_asset"](_ctx(), created["path"], "/w/missing.png")
    with pytest.raises(ModelRetry, match="an image or font extension"):
        await tools["add_artifact_asset"](
            _ctx({"/w/notes.txt": b"hi"}), created["path"], "/w/notes.txt", "notes.txt"
        )
    with pytest.raises(ModelRetry, match="Could not tell what"):
        await tools["add_artifact_asset"](_ctx({"/w/blob": b"???"}), created["path"], "/w/blob")


def test_auto_review_treats_adding_an_asset_as_an_in_project_write_unless_it_is_a_secret(
    tmp_path: Path,
) -> None:
    boundary = TrustBoundary(workspace_root=tmp_path)

    assert (
        classify_action("add_artifact_asset", {"source": "/w/logo.png"}, boundary)[0]
        == Tier.IN_PROJECT_WRITE
    )
    # A credential never goes in unattended (the secrets floor may block it outright).
    assert classify_action("add_artifact_asset", {"source": "/w/.env"}, boundary)[0] in {
        Tier.REVIEWABLE,
        Tier.FLOOR,
    }


def _call(call_id: str, tool: str, args: dict[str, Any]) -> ModelResponse:
    return ModelResponse(parts=[ToolCallPart(tool_name=tool, args=args, tool_call_id=call_id)])


def _done(call_id: str, tool: str, content: Any = "ok") -> ModelRequest:
    return ModelRequest(
        parts=[ToolReturnPart(tool_name=tool, content=content, tool_call_id=call_id)]
    )


def test_changed_artifacts_need_a_look_after_their_last_change(tmp_path: Path) -> None:
    capability, tools = _capability(tmp_path)
    store = capability.artifact_store
    poster = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)
    report = tools["create_artifact"](kind="document", title="Notes", content="# hi")
    earlier = tools["create_artifact"](kind="html", title="Old", content="<!doctype html>")
    turn = [
        _call("e1", "write_file", {"path": earlier["path"], "content": "x"}),
        _done("e1", "write_file"),
        ModelRequest(parts=[UserPromptPart(content="Make me a poster")]),
        _call("c1", "create_artifact", {"kind": "poster", "title": "AI Day"}),
        _done("c1", "create_artifact", poster),
        _call("v1", "view_artifact", {"artifact": poster["path"]}),
        _done("v1", "view_artifact", "No layout problems found"),
        _call("w1", "edit_file", {"path": poster["path"], "old_string": "a", "new_string": "b"}),
        _done("w1", "edit_file"),
        _call("d1", "write_file", {"path": report["path"], "content": "# hello"}),
        _done("d1", "write_file"),
    ]

    # Edited after its last look; a Markdown document never needs one; an
    # earlier turn's change is not this turn's business.
    assert [a.record.artifact_id for a in unchecked_artifacts(turn, store)] == [
        poster["artifact_id"]
    ]

    looked = [
        *turn,
        _call("v2", "view_artifact", {"artifact": poster["artifact_id"]}),
        _done("v2", "view_artifact"),
    ]
    assert unchecked_artifacts(looked, store) == []

    new_asset = [
        *looked,
        _call("a1", "add_artifact_asset", {"artifact": poster["path"], "source": "/x.png"}),
        _done("a1", "add_artifact_asset"),
    ]
    assert [a.record.title for a in unchecked_artifacts(new_asset, store)] == ["AI Day"]

    reminded = [*new_asset, ModelRequest(parts=[RetryPromptPart(content=f"{CHECK_FIRST} …")])]
    assert unchecked_artifacts(reminded, store) == [], "the reminder is sent once per turn"


@pytest.mark.asyncio
async def test_a_reply_before_looking_is_sent_back_once_with_what_to_check(tmp_path: Path) -> None:
    capability, tools = _capability(tmp_path, renderer=NoRenderer())
    poster = tools["create_artifact"](kind="poster", title="AI Day", content=POSTER)
    messages = [
        ModelRequest(parts=[UserPromptPart(content="Make me a poster")]),
        _call("c1", "create_artifact", {"kind": "poster", "title": "AI Day"}),
        _done("c1", "create_artifact", poster),
        ModelResponse(parts=[TextPart(content="Done!")]),
    ]

    with pytest.raises(
        ModelRetry, match=r"Check your work first: you changed \"AI Day\" .* Call view_artifact"
    ):
        await capability.after_output_process(
            _ctx(messages=messages, partial_output=False), output_context=None, output="Done!"
        )
    # Partial streamed text and approval requests pass; so does any reply without a renderer.
    assert (
        await capability.after_output_process(
            _ctx(messages=messages, partial_output=True), output_context=None, output="Do"
        )
        == "Do"
    )
    deferred = object()
    assert (
        await capability.after_output_process(
            _ctx(messages=messages, partial_output=False), output_context=None, output=deferred
        )
        is deferred
    )
    plain, _ = _capability(tmp_path / "other")
    assert (
        await plain.after_output_process(
            _ctx(messages=messages, partial_output=False), output_context=None, output="Done!"
        )
        == "Done!"
    )
