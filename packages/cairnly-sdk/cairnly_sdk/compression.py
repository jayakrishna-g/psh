"""Bounded gzip decoding for first-party request and share-upload consumers."""

from __future__ import annotations

import zlib

GZIP_CAPABILITY_HEADER = "X-Cairnly-Request-Gzip"


class InvalidGzipError(ValueError):
    """Invalid, incomplete or multiple-member gzip input."""


class GzipSizeLimitError(InvalidGzipError):
    """Expansion would exceed the caller's decoded byte limit."""


def gunzip_bounded(body: bytes, max_decoded_bytes: int) -> bytes:
    """Decode exactly one member without allocating beyond limit + one byte."""
    if max_decoded_bytes < 0:
        raise ValueError("Decoded byte limit must be nonnegative")
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        data = decoder.decompress(body, max_decoded_bytes + 1)
    except zlib.error as error:
        raise InvalidGzipError("Body is not valid gzip") from error
    if len(data) > max_decoded_bytes or decoder.unconsumed_tail:
        raise GzipSizeLimitError("Decompressed body exceeds size limit")
    if not decoder.eof:
        raise InvalidGzipError("Body is truncated gzip")
    if decoder.unused_data:
        raise InvalidGzipError("Body has trailing gzip data")
    return data
