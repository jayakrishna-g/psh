"""Compatibility imports for the standalone memory domain.

New code should import from :mod:`local_runtime.memory`.
"""

from local_runtime.memory.migration import migrate_legacy_memory
from local_runtime.memory.models import MEMORY_TYPES, MemoryEntry, MemoryType, slugify
from local_runtime.memory.store import (
    EMPTY_INDEX_MARKDOWN,
    INDEX_HEADER,
    INDEX_NAME,
    MarkdownMemoryStore,
)

WorkspaceMemoryEntry = MemoryEntry
WorkspaceMemoryFileStore = MarkdownMemoryStore
MemoryStore = MarkdownMemoryStore

__all__ = [
    "EMPTY_INDEX_MARKDOWN",
    "INDEX_HEADER",
    "INDEX_NAME",
    "MEMORY_TYPES",
    "MemoryEntry",
    "MemoryStore",
    "MemoryType",
    "WorkspaceMemoryEntry",
    "WorkspaceMemoryFileStore",
    "migrate_legacy_memory",
    "slugify",
]
