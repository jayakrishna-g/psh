"""Helpers for comparing public release versions.

The JS/npm side uses prereleases like ``26.515.0-beta.1``. Python packaging
normalizes that same version to ``26.515.0b1``. These helpers keep runtime
compatibility checks on the public release semantics instead of raw strings.
"""

from __future__ import annotations

import re

_RELEASE_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)(?:(?:-beta\.|b)(\d+))?$")


def _parse_release(value: str) -> tuple[int, int, int, int | None] | None:
    match = _RELEASE_RE.match(value.strip())
    if not match:
        return None
    beta = match.group(4)
    return (
        int(match.group(1)),
        int(match.group(2)),
        int(match.group(3)),
        int(beta) if beta else None,
    )


def normalize_public_release_version(value: str) -> str:
    parsed = _parse_release(value)
    if not parsed:
        return value
    major, minor, patch, beta = parsed
    stable = f"{major}.{minor}.{patch}"
    return stable if beta is None else f"{stable}-beta.{beta}"


def release_version_key(value: str) -> tuple[int, ...]:
    parsed = _parse_release(value)
    if parsed:
        major, minor, patch, beta = parsed
        if beta is None:
            return (major, minor, patch, 1, 0)
        return (major, minor, patch, 0, beta)

    parts = [int(chunk) for chunk in re.findall(r"\d+", value)]
    return tuple(parts or [0])


def release_versions_equal(left: str, right: str) -> bool:
    return release_version_key(left) == release_version_key(right)


def release_version_is_older(left: str, right: str) -> bool:
    return release_version_key(left) < release_version_key(right)
