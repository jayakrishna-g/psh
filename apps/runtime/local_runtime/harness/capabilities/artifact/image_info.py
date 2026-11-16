"""What an image asset is, read from its header: its size and whether it is transparent.

`add_artifact_asset` tells the agent this beside the image it shows it. The
runtime has no image library, so this reads the few header bytes each format
keeps that in, without decoding.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

_JPEG_FRAME_MARKERS = frozenset(range(0xC0, 0xD0)) - {0xC4, 0xC8, 0xCC}


@dataclass(frozen=True, slots=True)
class ImageInfo:
    width: int | None
    height: int | None
    # True: has a transparent background (or may: SVG); False: opaque; None: unknown.
    transparent: bool | None
    vector: bool = False

    def describe(self) -> str:
        """One phrase for the agent: "1280×853 px, opaque (it has its own background)"."""
        size = f"{self.width}×{self.height} px" if self.width and self.height else None
        if self.vector:
            kind = "a vector image"
        elif self.transparent:
            kind = "with a transparent background"
        elif self.transparent is False:
            kind = "opaque (it has its own background)"
        else:
            kind = None
        return ", ".join(part for part in (size, kind) if part)


def image_info(data: bytes) -> ImageInfo | None:
    """The size and transparency of a PNG, JPEG, GIF, WebP or SVG; None for anything else."""
    try:
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            return _png(data)
        if data.startswith(b"\xff\xd8"):
            return _jpeg(data)
        if data[:6] in (b"GIF87a", b"GIF89a"):
            width, height = struct.unpack("<HH", data[6:10])
            return ImageInfo(width, height, transparent=_gif_transparent(data))
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            return _webp(data)
        if b"<svg" in data[:2048]:
            return ImageInfo(None, None, transparent=True, vector=True)
    except (struct.error, IndexError):
        return None
    return None


def _png(data: bytes) -> ImageInfo:
    width, height, _depth, color_type = struct.unpack(">IIBB", data[16:26])
    # Colour types 4 and 6 carry alpha; others are transparent only with a tRNS chunk.
    transparent = color_type in (4, 6)
    offset = 8
    while not transparent and offset + 8 <= len(data):
        length, chunk = struct.unpack(">I4s", data[offset : offset + 8])
        if chunk in (b"IDAT", b"IEND"):
            break
        transparent = chunk == b"tRNS"
        offset += 12 + length
    return ImageInfo(width, height, transparent=transparent)


def _jpeg(data: bytes) -> ImageInfo:
    offset = 2
    while offset + 9 < len(data):
        if data[offset] != 0xFF:
            offset += 1
            continue
        marker = data[offset + 1]
        if marker in _JPEG_FRAME_MARKERS:
            height, width = struct.unpack(">HH", data[offset + 5 : offset + 9])
            return ImageInfo(width, height, transparent=False)
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            offset += 2
            continue
        (length,) = struct.unpack(">H", data[offset + 2 : offset + 4])
        offset += 2 + length
    return ImageInfo(None, None, transparent=False)


def _gif_transparent(data: bytes) -> bool:
    # A graphic control extension whose flags set the transparent-colour bit.
    index = data.find(b"\x21\xf9\x04")
    return index != -1 and bool(data[index + 3] & 0x01)


def _webp(data: bytes) -> ImageInfo:
    chunk = data[12:16]
    if chunk == b"VP8X":
        flags = data[20]
        width = 1 + int.from_bytes(data[24:27], "little")
        height = 1 + int.from_bytes(data[27:30], "little")
        return ImageInfo(width, height, transparent=bool(flags & 0x10))
    if chunk == b"VP8L":
        bits = int.from_bytes(data[21:25], "little")
        width = 1 + (bits & 0x3FFF)
        height = 1 + ((bits >> 14) & 0x3FFF)
        return ImageInfo(width, height, transparent=bool((bits >> 28) & 0x1))
    if chunk == b"VP8 ":
        width, height = struct.unpack("<HH", data[26:30])
        return ImageInfo(width & 0x3FFF, height & 0x3FFF, transparent=False)
    return ImageInfo(None, None, transparent=None)
