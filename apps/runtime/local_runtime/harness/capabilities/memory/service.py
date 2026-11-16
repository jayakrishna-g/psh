"""Read-only personal and workspace memory viewer service."""

from __future__ import annotations

from pathlib import Path

from fastapi import HTTPException
from local_runtime.memory import MarkdownMemoryStore, provision_machine_memory
from local_runtime.memory.migration import migrate_legacy_memory
from local_runtime.memory.store import INDEX_NAME
from local_runtime.persistence.files.file_layout import global_memory_dir, workspace_memory_dir
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.schemas.memory import (
    WorkspaceMemoryFileItem,
    WorkspaceMemoryFileMetadata,
    WorkspaceMemoryFileResponse,
    WorkspaceMemoryIndexResponse,
)
from local_runtime.settings import RuntimeSettings

MemoryStore = MarkdownMemoryStore


def memory_store_for_global(*, settings: RuntimeSettings) -> MemoryStore:
    """Return personal memory for the current user-scoped runtime data root."""

    store = MemoryStore(global_memory_dir(settings.resolved_data_dir))
    provision_machine_memory(store)
    return store


async def memory_store_for_workspace(
    *,
    settings: RuntimeSettings,
    workspace_store: WorkspaceStore,
    workspace_id: str,
) -> MemoryStore:
    try:
        workspace = await workspace_store.get_required(workspace_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="Workspace not found") from exc

    # ChatAgent reaches this same location via Workspace.memory_root(). The
    # route stays on RuntimeSettings so the viewer can read memory without
    # booting the full workspace agent stack.
    memory_root = workspace_memory_dir(settings.resolved_data_dir, workspace_id)
    migrate_legacy_memory(
        workspace_root=Path(workspace.workspace_root),
        memory_root=memory_root,
        workspace_id=workspace_id,
    )
    return MemoryStore(memory_root)


def list_memory_files(store: MemoryStore) -> WorkspaceMemoryIndexResponse:
    files = [
        WorkspaceMemoryFileItem(path=INDEX_NAME, name=INDEX_NAME),
    ]
    for entry in store.list_entries():
        files.append(
            WorkspaceMemoryFileItem(
                path=f"{entry.slug}.md",
                name=entry.name,
                type=entry.type,
                description=entry.description,
            )
        )
    return WorkspaceMemoryIndexResponse(default_path=INDEX_NAME, files=files)


def read_memory_file(store: MemoryStore, path: str) -> WorkspaceMemoryFileResponse:
    normalized = _validate_memory_path(path)
    if normalized == INDEX_NAME:
        return WorkspaceMemoryFileResponse(
            path=INDEX_NAME,
            markdown=_display_index_markdown(store),
            metadata=WorkspaceMemoryFileMetadata(kind="index", name=INDEX_NAME),
        )

    slug = normalized.removesuffix(".md")
    if slug not in set(store.list_entry_slugs()):
        raise HTTPException(status_code=404, detail="Memory file not found")
    entry = store.read_entry(slug)
    if entry is None:
        raise HTTPException(status_code=404, detail="Memory file not found")
    return WorkspaceMemoryFileResponse(
        path=normalized,
        markdown=entry.body,
        metadata=WorkspaceMemoryFileMetadata(
            kind="entry",
            slug=entry.slug,
            name=entry.name,
            description=entry.description,
            type=entry.type,
        ),
    )


def _validate_memory_path(path: str) -> str:
    # The route uses ``:path`` so encoded slashes reach validation. Memory v1
    # intentionally exposes only the flat MEMORY.md + entry.md layout.
    normalized = path.strip()
    if (
        not normalized
        or normalized in {".", ".."}
        or "/" in normalized
        or "\\" in normalized
        or ".." in normalized.split(".")
    ):
        raise HTTPException(status_code=400, detail="Invalid memory path")
    if normalized == INDEX_NAME:
        return normalized
    if not normalized.endswith(".md"):
        raise HTTPException(status_code=400, detail="Memory path must be a Markdown file")
    slug = normalized.removesuffix(".md")
    if not slug or slug.startswith(".") or slug.endswith("."):
        raise HTTPException(status_code=400, detail="Invalid memory path")
    return normalized


def _display_index_markdown(store: MemoryStore) -> str:
    markdown = store.virtual_index_markdown()
    for slug in store.list_entry_slugs():
        markdown = markdown.replace(f"]({slug}.md)", f"](./{slug}.md)")
    return markdown
