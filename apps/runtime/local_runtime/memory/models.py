"""Typed contracts shared by memory storage and agent adapters."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Literal, cast

MemoryScope = Literal["global", "workspace"]
MemoryScopeQuery = Literal["all", "global", "workspace"]
MemoryType = Literal["user", "feedback", "project", "reference"]

MEMORY_TYPES: frozenset[str] = frozenset(("user", "feedback", "project", "reference"))
MEMORY_SCOPES: frozenset[str] = frozenset(("global", "workspace"))

_SLUG_RE = re.compile(r"[^a-z0-9]+")
_VALID_SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9_]{0,95})$")


class MemoryValidationError(ValueError):
    """Memory input or storage layout is invalid."""


class MemoryConflictError(ValueError):
    """An entry changed between the caller's read and write."""


def slugify(name: str) -> str:
    normalized = name.strip().lower()
    base = _SLUG_RE.sub("_", normalized).strip("_")
    if base:
        return base[:96].rstrip("_")
    if not normalized:
        return "entry"
    digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:12]
    return f"entry_{digest}"


def validate_slug(slug: str) -> str:
    if _VALID_SLUG_RE.fullmatch(slug) is None:
        raise MemoryValidationError("invalid memory entry slug")
    return slug


def validate_scope(scope: str) -> MemoryScope:
    if scope not in MEMORY_SCOPES:
        raise MemoryValidationError("memory scope must be 'global' or 'workspace'")
    return cast(MemoryScope, scope)  # validated just above


@dataclass(frozen=True)
class MemoryEntry:
    name: str
    description: str
    type: MemoryType
    body: str
    slug: str
    revision: str


@dataclass(frozen=True)
class ScopedMemoryEntry:
    scope: MemoryScope
    entry: MemoryEntry


@dataclass(frozen=True)
class ScopedMemorySearchMatch:
    """One ranked text match with its authorization scope attached."""

    scope: MemoryScope
    entry: MemoryEntry
    snippet: str
    score: float


@dataclass(frozen=True)
class MemorySearchResult:
    """Bounded search results plus completeness metadata."""

    matches: tuple[ScopedMemorySearchMatch, ...]
    scanned_files: int
    truncated: bool


__all__ = [
    "MEMORY_SCOPES",
    "MEMORY_TYPES",
    "MemoryConflictError",
    "MemoryEntry",
    "MemorySearchResult",
    "MemoryScope",
    "MemoryScopeQuery",
    "MemoryType",
    "MemoryValidationError",
    "ScopedMemoryEntry",
    "ScopedMemorySearchMatch",
    "slugify",
    "validate_scope",
    "validate_slug",
]
