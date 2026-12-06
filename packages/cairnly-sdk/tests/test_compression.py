"""Bounded single-member decoding shared by request and transcript consumers."""

import gzip

import pytest


def test_valid_gzip_at_exact_limit_preserves_bytes():
    from cairnly_sdk.compression import gunzip_bounded

    body = b"hello\n\x00\xff"
    assert gunzip_bounded(gzip.compress(body), len(body)) == body


def test_gzip_expansion_stops_at_limit():
    from cairnly_sdk.compression import GzipSizeLimitError, gunzip_bounded

    with pytest.raises(GzipSizeLimitError):
        gunzip_bounded(gzip.compress(b"x" * 1000000), 4096)


@pytest.mark.parametrize(
    "body",
    [
        b"not gzip",
        gzip.compress(b"hello")[:-1],
        gzip.compress(b"hello") + b"trailing",
        gzip.compress(b"hello") + gzip.compress(b"world"),
    ],
)
def test_invalid_incomplete_and_multiple_members_are_rejected(body):
    from cairnly_sdk.compression import InvalidGzipError, gunzip_bounded

    with pytest.raises(InvalidGzipError):
        gunzip_bounded(body, 4096)
