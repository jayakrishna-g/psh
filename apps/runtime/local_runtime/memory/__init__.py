"""Persistent personal and workspace memory domain."""

from local_runtime.memory.machine import (
    MACHINE_MEMORY_DESCRIPTION,
    MACHINE_MEMORY_NAME,
    MACHINE_MEMORY_SLUG,
    MACHINE_MEMORY_TEMPLATE,
    MACHINE_MEMORY_TYPE,
    ensure_machine_memory,
    provision_machine_memory,
    reset_machine_memory,
    with_detected_profile,
)
from local_runtime.memory.models import (
    MEMORY_TYPES,
    MemoryConflictError,
    MemoryEntry,
    MemoryScope,
    MemoryScopeQuery,
    MemorySearchResult,
    MemoryType,
    MemoryValidationError,
    ScopedMemoryEntry,
    ScopedMemorySearchMatch,
    slugify,
)
from local_runtime.memory.repository import (
    MAX_MEMORY_SEARCH_CORPUS_BYTES,
    MAX_MEMORY_SEARCH_OUTPUT_CHARS,
    ScopedMemoryRepository,
)
from local_runtime.memory.store import MarkdownMemoryStore

__all__ = [
    "MACHINE_MEMORY_DESCRIPTION",
    "MACHINE_MEMORY_NAME",
    "MACHINE_MEMORY_SLUG",
    "MACHINE_MEMORY_TEMPLATE",
    "MACHINE_MEMORY_TYPE",
    "MEMORY_TYPES",
    "MAX_MEMORY_SEARCH_CORPUS_BYTES",
    "MAX_MEMORY_SEARCH_OUTPUT_CHARS",
    "MarkdownMemoryStore",
    "MemoryConflictError",
    "MemoryEntry",
    "MemorySearchResult",
    "MemoryScope",
    "MemoryScopeQuery",
    "MemoryType",
    "MemoryValidationError",
    "ScopedMemoryEntry",
    "ScopedMemorySearchMatch",
    "ScopedMemoryRepository",
    "ensure_machine_memory",
    "provision_machine_memory",
    "reset_machine_memory",
    "with_detected_profile",
    "slugify",
]
