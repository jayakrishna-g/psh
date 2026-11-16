"""Reading an image asset's size and transparency from its header."""

from __future__ import annotations

import struct
import zlib
from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness.capabilities.artifact.capability import ArtifactsCapability
from local_runtime.harness.capabilities.artifact.image_info import ImageInfo, image_info
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from tests.harness.capabilities.test_artifact_assets_and_checks import POSTER, _ctx


def _chunk(kind: bytes, body: bytes) -> bytes:
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def png(width: int, height: int, color_type: int, *, trns: bool = False) -> bytes:
    header = _chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0))
    extra = _chunk(b"tRNS", b"\x00\x00") if trns else b""
    return b"\x89PNG\r\n\x1a\n" + header + extra + _chunk(b"IDAT", b"x") + _chunk(b"IEND", b"")


def jpeg(width: int, height: int) -> bytes:
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + b"JFIF\x00" + b"\x00" * 9
    sof0 = b"\xff\xc0" + struct.pack(">HBHH", 11, 8, height, width) + b"\x01\x01\x11\x00"
    return b"\xff\xd8" + app0 + sof0 + b"\xff\xd9"


def webp_vp8x(width: int, height: int, *, alpha: bool) -> bytes:
    body = (
        bytes([0x10 if alpha else 0, 0, 0, 0])
        + (width - 1).to_bytes(3, "little")
        + (height - 1).to_bytes(3, "little")
    )
    chunk = b"VP8X" + struct.pack("<I", len(body)) + body
    return b"RIFF" + struct.pack("<I", 4 + len(chunk)) + b"WEBP" + chunk


def webp_lossless(width: int, height: int, *, alpha: bool) -> bytes:
    bits = (width - 1) | ((height - 1) << 14) | (int(alpha) << 28)
    body = b"\x2f" + bits.to_bytes(4, "little")
    chunk = b"VP8L" + struct.pack("<I", len(body)) + body
    return b"RIFF" + struct.pack("<I", 4 + len(chunk)) + b"WEBP" + chunk


def gif(width: int, height: int, *, transparent: bool) -> bytes:
    control = b"\x21\xf9\x04" + bytes([0x01 if transparent else 0x00]) + b"\x00\x00\x00\x00"
    return b"GIF89a" + struct.pack("<HH", width, height) + b"\x00\x00\x00" + control + b"\x3b"


def test_formats_say_their_size_and_whether_they_are_cut_outs() -> None:
    assert image_info(png(645, 420, 6)) == ImageInfo(645, 420, transparent=True)
    assert image_info(png(800, 600, 2)) == ImageInfo(800, 600, transparent=False)
    assert image_info(png(64, 64, 3, trns=True)) == ImageInfo(64, 64, transparent=True), (
        "a palette PNG with tRNS"
    )
    assert image_info(jpeg(1920, 1280)) == ImageInfo(1920, 1280, transparent=False)
    assert image_info(webp_vp8x(1200, 900, alpha=True)) == ImageInfo(1200, 900, transparent=True)
    assert image_info(webp_lossless(300, 200, alpha=False)) == ImageInfo(
        300, 200, transparent=False
    )
    assert image_info(gif(40, 30, transparent=True)) == ImageInfo(40, 30, transparent=True)
    assert image_info(b"<?xml version='1.0'?><svg viewBox='0 0 10 10'/>") == ImageInfo(
        None, None, transparent=True, vector=True
    )
    assert image_info(b"wOF2 font") is None
    assert image_info(b"\x89PNG\r\n\x1a\n" + b"0" * 4) is None, (
        "a truncated header is unknown, not an error"
    )


def test_the_description_says_how_to_use_it() -> None:
    assert (
        ImageInfo(645, 420, transparent=True)
        .describe()
        .startswith("645×420 px, with a transparent background")
    )
    assert (
        "opaque (it has its own background)" in ImageInfo(1920, 1280, transparent=False).describe()
    )


def _tools(tmp_path: Path) -> dict[str, Any]:
    capability = ArtifactsCapability(
        workspace_id="ws_1",
        chat_id="chat_a",
        artifact_store=ArtifactStore(tmp_path / "data"),
        can_see_images=True,
    )
    toolset = capability.get_toolset()
    assert toolset is not None
    return {name: tool.function for name, tool in toolset.tools.items()}


@pytest.mark.asyncio
async def test_an_added_image_is_described_and_judged_in_place(tmp_path: Path) -> None:
    tools = _tools(tmp_path)
    created = tools["create_artifact"](kind="poster", title="Launch", content=POSTER)

    photo = await tools["add_artifact_asset"](
        _ctx({"/w/car.jpg": jpeg(1920, 1280)}), created["path"], "/w/car.jpg"
    )
    cut_out = await tools["add_artifact_asset"](
        _ctx({"/w/car.png": png(645, 420, 6)}), created["path"], "/w/car.png"
    )

    # Text only, even for a model that can see: the image itself would be resent
    # (megabytes) with every later model request of the turn.
    assert isinstance(photo, str) and "1920×1280 px, opaque" in photo
    assert "645×420 px, with a transparent background" in cut_out
    assert "look at the artifact: if the image does not fit it, take the image out" in photo
