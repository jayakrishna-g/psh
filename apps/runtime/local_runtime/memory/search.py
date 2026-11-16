"""Bounded full-text ranking for scoped memory entries."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from local_runtime.memory.models import (
    MemoryValidationError,
    ScopedMemoryEntry,
    ScopedMemorySearchMatch,
)
from local_runtime.text_search import bm25_rank, search_terms

DEFAULT_MEMORY_SEARCH_RESULTS = 10
MAX_MEMORY_SEARCH_FILES = 1_000
MAX_MEMORY_SEARCH_CORPUS_BYTES = 16 * 1024 * 1024
MAX_MEMORY_SEARCH_OUTPUT_CHARS = 8_000
MAX_MEMORY_SEARCH_QUERY_CHARS = 1_000
MAX_MEMORY_SEARCH_RESULTS = 20
MAX_MEMORY_SEARCH_SNIPPET_CHARS = 500
MAX_MEMORY_SEARCH_TERMS = 32

MemorySearchAlgorithm = Literal["bm25", "literal"]

_FTS5_BM25_WEIGHTS = (0.0, 4.0, 4.0, 2.0, 1.0, 1.0)


@dataclass(frozen=True)
class MemoryRankingResult:
    matches: tuple[ScopedMemorySearchMatch, ...]
    truncated: bool
    algorithm: MemorySearchAlgorithm


def rank_memory_corpus(
    corpus: list[ScopedMemoryEntry],
    *,
    query: str,
    limit: int = DEFAULT_MEMORY_SEARCH_RESULTS,
) -> MemoryRankingResult:
    """Rank one global/workspace corpus with SQLite FTS5 BM25 when available."""

    terms = normalize_search_terms(query)
    bounded_limit = max(1, min(limit, MAX_MEMORY_SEARCH_RESULTS))
    ranked = _rank_with_bm25(corpus, terms)
    algorithm: MemorySearchAlgorithm = "bm25"
    if ranked is None:
        ranked = _rank_with_literal_counts(corpus, terms)
        algorithm = "literal"

    truncated = len(ranked) > bounded_limit
    return MemoryRankingResult(
        matches=tuple(ranked[:bounded_limit]),
        truncated=truncated,
        algorithm=algorithm,
    )


def normalize_search_terms(query: str) -> tuple[str, ...]:
    try:
        return search_terms(
            query, max_chars=MAX_MEMORY_SEARCH_QUERY_CHARS, max_terms=MAX_MEMORY_SEARCH_TERMS
        )
    except ValueError as error:
        raise MemoryValidationError(f"memory {error}") from error


def _rank_with_bm25(
    corpus: list[ScopedMemoryEntry],
    terms: tuple[str, ...],
) -> list[ScopedMemorySearchMatch] | None:
    """Return ``None`` when this SQLite build cannot execute the FTS5 search."""

    if not corpus:
        return []
    ranked = bm25_rank(
        ("scope UNINDEXED", "slug", "name", "description", "entry_type", "body"),
        (
            (
                item.scope,
                item.entry.slug,
                item.entry.name,
                item.entry.description,
                item.entry.type,
                item.entry.body,
            )
            for item in corpus
        ),
        terms,
        weights=_FTS5_BM25_WEIGHTS,
    )
    if ranked is None:
        return None
    matches = [_search_match(corpus[index], terms, score=score) for index, score in ranked]
    matches.sort(key=_match_sort_key)
    return matches


def _rank_with_literal_counts(
    corpus: list[ScopedMemoryEntry],
    terms: tuple[str, ...],
) -> list[ScopedMemorySearchMatch]:
    matches: list[ScopedMemorySearchMatch] = []
    for item in corpus:
        entry = item.entry
        metadata = " ".join((entry.slug, entry.name, entry.description, entry.type)).casefold()
        body = entry.body.casefold()
        score = float(sum(body.count(term) + 2 * metadata.count(term) for term in terms))
        if score <= 0:
            continue
        matches.append(_search_match(item, terms, score=score))
    matches.sort(key=_match_sort_key)
    return matches


def _search_match(
    item: ScopedMemoryEntry,
    terms: tuple[str, ...],
    *,
    score: float,
) -> ScopedMemorySearchMatch:
    entry = item.entry
    body = entry.body.casefold()
    snippet_source = (
        entry.body
        if any(term in body for term in terms)
        else " ".join((entry.name, entry.description))
    )
    return ScopedMemorySearchMatch(
        scope=item.scope,
        entry=entry,
        snippet=_search_snippet(
            snippet_source,
            terms,
            MAX_MEMORY_SEARCH_SNIPPET_CHARS,
        ),
        score=score,
    )


def _match_sort_key(match: ScopedMemorySearchMatch) -> tuple[float, int, str]:
    return (
        -match.score,
        0 if match.scope == "workspace" else 1,
        match.entry.slug,
    )


def _search_snippet(source: str, terms: tuple[str, ...], max_chars: int) -> str:
    collapsed = " ".join(source.split())
    if len(collapsed) <= max_chars:
        return collapsed

    folded = collapsed.casefold()
    positions = [folded.find(term) for term in terms]
    earliest = min((position for position in positions if position >= 0), default=0)
    start = max(0, earliest - max_chars // 3)
    end = min(len(collapsed), start + max_chars)
    if end - start < max_chars:
        start = max(0, end - max_chars)
    snippet = collapsed[start:end]
    if start:
        snippet = f"...{snippet}"
    if end < len(collapsed):
        snippet = f"{snippet}..."
    if len(snippet) <= max_chars:
        return snippet
    if max_chars <= 3:
        return snippet[:max_chars]
    return f"{snippet[: max_chars - 3]}..."


__all__ = [
    "DEFAULT_MEMORY_SEARCH_RESULTS",
    "MAX_MEMORY_SEARCH_CORPUS_BYTES",
    "MAX_MEMORY_SEARCH_FILES",
    "MAX_MEMORY_SEARCH_OUTPUT_CHARS",
    "MAX_MEMORY_SEARCH_QUERY_CHARS",
    "MAX_MEMORY_SEARCH_RESULTS",
    "MAX_MEMORY_SEARCH_SNIPPET_CHARS",
    "MAX_MEMORY_SEARCH_TERMS",
    "MemoryRankingResult",
    "MemorySearchAlgorithm",
    "normalize_search_terms",
    "rank_memory_corpus",
]
