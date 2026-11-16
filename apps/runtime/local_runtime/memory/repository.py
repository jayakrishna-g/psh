"""Scope-aware facade over personal and workspace memory stores."""

from __future__ import annotations

from dataclasses import dataclass

from local_runtime.memory.machine import (
    MACHINE_MEMORY_DESCRIPTION,
    MACHINE_MEMORY_NAME,
    MACHINE_MEMORY_SLUG,
    MACHINE_MEMORY_TYPE,
    reset_machine_memory,
)
from local_runtime.memory.models import (
    MemoryEntry,
    MemoryScope,
    MemoryScopeQuery,
    MemorySearchResult,
    MemoryType,
    MemoryValidationError,
    ScopedMemoryEntry,
    slugify,
    validate_scope,
)
from local_runtime.memory.search import (
    DEFAULT_MEMORY_SEARCH_RESULTS,
    MAX_MEMORY_SEARCH_CORPUS_BYTES,
    MAX_MEMORY_SEARCH_FILES,
    MAX_MEMORY_SEARCH_OUTPUT_CHARS,
    MAX_MEMORY_SEARCH_QUERY_CHARS,
    MAX_MEMORY_SEARCH_RESULTS,
    MAX_MEMORY_SEARCH_SNIPPET_CHARS,
    MAX_MEMORY_SEARCH_TERMS,
    rank_memory_corpus,
)
from local_runtime.memory.store import MarkdownMemoryStore


@dataclass(frozen=True)
class ScopedMemoryRepository:
    global_store: MarkdownMemoryStore | None = None
    workspace_store: MarkdownMemoryStore | None = None

    @property
    def configured(self) -> bool:
        return self.global_store is not None or self.workspace_store is not None

    def list_entries(
        self,
        *,
        scope: MemoryScopeQuery = "all",
        query: str | None = None,
        limit: int = 20,
    ) -> list[ScopedMemoryEntry]:
        if scope not in {"all", "global", "workspace"}:
            raise MemoryValidationError("memory scope must be 'all', 'global', or 'workspace'")
        bounded_limit = max(1, min(limit, 50))
        normalized_query = (query or "").strip().casefold()
        scopes: tuple[MemoryScope, ...] = (
            ("workspace", "global") if scope == "all" else (validate_scope(scope),)
        )
        results: list[ScopedMemoryEntry] = []
        for selected_scope in scopes:
            store = self.store_for(selected_scope)
            if store is None:
                continue
            for entry in store.list_entries():
                if (
                    normalized_query
                    and normalized_query
                    not in " ".join(
                        (entry.slug, entry.name, entry.description, entry.type)
                    ).casefold()
                ):
                    continue
                results.append(ScopedMemoryEntry(scope=selected_scope, entry=entry))
                if len(results) >= bounded_limit:
                    return results
        return results

    def read_entry(self, *, scope: MemoryScope, name: str) -> MemoryEntry | None:
        store = self.store_for(validate_scope(scope))
        return None if store is None else store.read_entry(slugify(name))

    def search(
        self,
        *,
        query: str,
        scope: MemoryScopeQuery = "all",
        limit: int = DEFAULT_MEMORY_SEARCH_RESULTS,
    ) -> MemorySearchResult:
        """Search bounded entry contents and metadata across selected scopes."""

        if scope not in {"all", "global", "workspace"}:
            raise MemoryValidationError("memory scope must be 'all', 'global', or 'workspace'")
        scopes: tuple[MemoryScope, ...] = (
            ("workspace", "global") if scope == "all" else (validate_scope(scope),)
        )
        configured_scopes = tuple(
            selected_scope
            for selected_scope in scopes
            if self.store_for(selected_scope) is not None
        )
        corpus: list[ScopedMemoryEntry] = []
        scanned_files = 0
        truncated = False
        remaining_files = MAX_MEMORY_SEARCH_FILES
        remaining_bytes = MAX_MEMORY_SEARCH_CORPUS_BYTES
        for index, selected_scope in enumerate(configured_scopes):
            store = self.store_for(selected_scope)
            assert store is not None
            scopes_left = len(configured_scopes) - index
            file_budget = max(1, remaining_files // scopes_left)
            byte_budget = max(1, remaining_bytes // scopes_left)
            entries, scanned, scanned_bytes, store_truncated = store.scan_entries(
                max_files=file_budget,
                max_bytes=byte_budget,
            )
            scanned_files += scanned
            remaining_files -= scanned
            remaining_bytes -= scanned_bytes
            truncated = truncated or store_truncated
            corpus.extend(ScopedMemoryEntry(scope=selected_scope, entry=entry) for entry in entries)

        ranking = rank_memory_corpus(corpus, query=query, limit=limit)
        return MemorySearchResult(
            matches=ranking.matches,
            scanned_files=scanned_files,
            truncated=truncated or ranking.truncated,
        )

    def write_entry(
        self,
        *,
        scope: MemoryScope,
        name: str,
        description: str,
        type: MemoryType,
        body: str,
        expected_revision: str | None = None,
    ) -> MemoryEntry:
        selected_scope = validate_scope(scope)
        store = self.store_for(selected_scope)
        if store is None:
            raise MemoryValidationError(f"{selected_scope} memory is not configured")
        requested_slug = slugify(name)
        if requested_slug == MACHINE_MEMORY_SLUG:
            if selected_scope != "global":
                raise MemoryValidationError("the dedicated Machine entry belongs to global memory")
            name = MACHINE_MEMORY_NAME
            description = MACHINE_MEMORY_DESCRIPTION
            type = MACHINE_MEMORY_TYPE
        return store.write_entry(
            name=name,
            description=description,
            type=type,
            body=body,
            expected_revision=expected_revision,
        )

    def forget(self, *, scope: MemoryScope, name: str) -> bool:
        selected_scope = validate_scope(scope)
        store = self.store_for(selected_scope)
        if store is None:
            return False
        slug = slugify(name)
        if selected_scope == "global" and slug == MACHINE_MEMORY_SLUG:
            reset_machine_memory(store)
            return True
        return store.forget(slug)

    def store_for(self, scope: MemoryScope) -> MarkdownMemoryStore | None:
        return self.global_store if scope == "global" else self.workspace_store


__all__ = [
    "DEFAULT_MEMORY_SEARCH_RESULTS",
    "MAX_MEMORY_SEARCH_CORPUS_BYTES",
    "MAX_MEMORY_SEARCH_FILES",
    "MAX_MEMORY_SEARCH_OUTPUT_CHARS",
    "MAX_MEMORY_SEARCH_QUERY_CHARS",
    "MAX_MEMORY_SEARCH_RESULTS",
    "MAX_MEMORY_SEARCH_SNIPPET_CHARS",
    "MAX_MEMORY_SEARCH_TERMS",
    "ScopedMemoryRepository",
]
