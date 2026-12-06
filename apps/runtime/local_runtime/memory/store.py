"""Safe Markdown-backed memory entry store."""

from __future__ import annotations

import hashlib
import heapq
import os
import re
import stat
import tempfile
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import cast

import frontmatter
from filelock import FileLock

from local_runtime.memory.models import (
    MEMORY_TYPES,
    MemoryConflictError,
    MemoryEntry,
    MemoryType,
    MemoryValidationError,
    slugify,
    validate_slug,
)
from local_runtime.persistence.files.atomic import atomic_replace

INDEX_NAME = "MEMORY.md"
INDEX_HEADER = "# Memory Index\n"
EMPTY_INDEX_MARKDOWN = "# Memory Index\n\nNo memory entries."
_MANAGED_INDEX_START = "<!-- cairnly-memory-entries:v1:begin -->"
_MANAGED_INDEX_END = "<!-- cairnly-memory-entries:v1:end -->"
_LEGACY_MANAGED_ENTRY_RE = re.compile(r"^- \[[^\]]+\]\(\./[a-z0-9][a-z0-9_]{0,95}\.md\) - .*?$")

MAX_ENTRY_NAME_CHARS = 128
MAX_ENTRY_DESCRIPTION_CHARS = 512
MAX_ENTRY_BODY_BYTES = 256 * 1024
MAX_ENTRY_FILE_BYTES = 512 * 1024
MAX_TOTAL_BODY_BYTES = 32 * 1024 * 1024


class MarkdownMemoryStore:
    """File-backed memory store rooted at one already-authorized scope."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def read_full(self) -> str:
        entries = self.list_entries()
        if not entries:
            return self.read_index() or "No memory entries."
        parts = [self.virtual_index_markdown()]
        for entry in entries:
            parts.append(
                f"## {entry.name}\n\n_revision: {entry.revision}_  \n"
                f"_type: {entry.type}_  \n_description: {entry.description}_\n\n{entry.body}"
            )
        return "\n\n".join(parts).strip()

    def read_index(self, max_lines: int | None = None) -> str:
        path = self.index_path()
        if not self._is_safe_regular_file(path, missing_ok=True):
            return ""
        text = path.read_text(encoding="utf-8", errors="replace").strip()
        if not text:
            return ""
        if max_lines is None:
            return text
        lines = text.splitlines()
        if len(lines) <= max_lines:
            return "\n".join(lines)
        truncated = "\n".join(lines[:max_lines])
        return f"{truncated}\n... [{len(lines) - max_lines} more lines truncated]"

    def virtual_index_markdown(self) -> str:
        entries = self.list_entries()
        existing = self.read_index()
        if not entries:
            return existing or EMPTY_INDEX_MARKDOWN
        return self._render_index(entries, preserved=self._preserved_index_text(existing))

    def list_entry_slugs(self) -> list[str]:
        return [entry.slug for entry in self.list_entries()]

    def list_entries(self) -> list[MemoryEntry]:
        if not self._is_safe_root(missing_ok=True):
            return []
        entries: list[MemoryEntry] = []
        with os.scandir(self.root) as children:
            names = sorted(
                child.name
                for child in children
                if child.name.endswith(".md") and child.name != INDEX_NAME
            )
        for name in names:
            slug = name.removesuffix(".md")
            try:
                validate_slug(slug)
                entry = self.read_entry(slug)
            except MemoryValidationError:
                continue
            if entry is not None:
                entries.append(entry)
        return entries

    def read_entry(self, slug: str) -> MemoryEntry | None:
        normalized = validate_slug(slug)
        path = self.entry_path(normalized)
        if not self._is_safe_regular_file(path, missing_ok=True):
            return None
        return _parse_entry(path, normalized)

    def scan_entries(
        self,
        *,
        max_files: int,
        max_bytes: int,
    ) -> tuple[list[MemoryEntry], int, int, bool]:
        """Read a deterministic, bounded corpus for repository-level ranking."""

        if max_files < 1:
            raise MemoryValidationError("memory scan bound must be positive")
        if max_bytes < 1:
            raise MemoryValidationError("memory scan byte bound must be positive")
        if not self._is_safe_root(missing_ok=True):
            return [], 0, 0, False

        with os.scandir(self.root) as children:
            names = heapq.nsmallest(
                max_files + 1,
                (
                    child.name
                    for child in children
                    if child.name.endswith(".md") and child.name != INDEX_NAME
                ),
            )
        file_scan_truncated = len(names) > max_files
        names = names[:max_files]

        entries: list[MemoryEntry] = []
        scanned_bytes = 0
        byte_scan_truncated = False
        for name in names:
            slug = name.removesuffix(".md")
            try:
                validate_slug(slug)
                path = self.entry_path(slug)
                if not self._is_safe_regular_file(path, missing_ok=True):
                    continue
                file_bytes = path.stat(follow_symlinks=False).st_size
                if file_bytes > MAX_ENTRY_FILE_BYTES:
                    continue
                if file_bytes > max_bytes - scanned_bytes:
                    byte_scan_truncated = True
                    continue
                scanned_bytes += file_bytes
                entry = _parse_entry(path, slug)
            except (MemoryValidationError, OSError):
                # One malformed, oversized, inaccessible, or unsafe entry must not
                # make all other durable memory undiscoverable.
                continue
            if entry is None:
                continue
            entries.append(entry)

        return (
            entries,
            len(names),
            scanned_bytes,
            file_scan_truncated or byte_scan_truncated,
        )

    def write_entry(
        self,
        *,
        name: str,
        description: str,
        type: MemoryType,
        body: str,
        expected_revision: str | None = None,
    ) -> MemoryEntry:
        self._validate_entry_fields(
            name=name,
            description=description,
            type=type,
            body=body,
        )
        slug = slugify(name)
        with self._write_lock():
            existing = self.read_entry(slug)
            self._validate_revision(existing, expected_revision)

            normalized_body = body.rstrip()
            total_bytes = sum(
                len(entry.body.encode("utf-8"))
                for entry in self.list_entries()
                if entry.slug != slug
            ) + len(normalized_body.encode("utf-8"))
            if total_bytes > MAX_TOTAL_BODY_BYTES:
                raise MemoryValidationError("memory scope exceeds its total content limit")

            payload = _dump_entry(
                name=name.strip(),
                description=description.strip(),
                type=type,
                body=normalized_body,
            )
            self._atomic_write_text(self.entry_path(slug), payload)
            entry = _parse_entry(self.entry_path(slug), slug)
            self._rebuild_index_locked()
            return entry

    def append_scratch(self, content: str) -> str:
        """Compatibility helper; the agent capability no longer exposes it."""

        slug = "scratch"
        existing = self.read_entry(slug)
        body = content.rstrip()
        if existing is not None:
            body = f"{existing.body.rstrip()}\n\n{content.strip()}"
        self.write_entry(
            name="scratch",
            description="Quick notes the agent jotted without typing.",
            type="reference",
            body=body,
            expected_revision=existing.revision if existing is not None else None,
        )
        return slug

    def forget(self, slug: str) -> bool:
        normalized = validate_slug(slug)
        with self._write_lock():
            path = self.entry_path(normalized)
            if not self._is_safe_regular_file(path, missing_ok=True):
                return False
            path.unlink()
            self._rebuild_index_locked()
            return True

    def absorb(self, other: MarkdownMemoryStore) -> int:
        """Add the entries ``other`` has and this scope lacks; a slug both have
        keeps this scope's version. Free-form index lines only ``other`` kept
        are appended so they stay in view. Returns the number of entries added."""

        incoming = other.list_entries()
        incoming_text = self._preserved_index_text(other.read_index())
        if not incoming and not incoming_text:
            return 0
        with self._write_lock():
            added = 0
            for entry in incoming:
                target = self.entry_path(entry.slug)
                if self._is_safe_regular_file(target, missing_ok=True):
                    continue
                payload = other.entry_path(entry.slug).read_text(encoding="utf-8")
                self._atomic_write_text(target, payload)
                added += 1
            existing = self.read_index()
            own_lines = set(self._preserved_index_text(existing).splitlines())
            new_lines = [
                line for line in incoming_text.splitlines() if not line.strip() or line not in own_lines
            ]
            appended = any(line.strip() for line in new_lines)
            if appended:
                text = "\n".join(new_lines).strip()
                self._atomic_write_text(self.index_path(), f"{existing.rstrip()}\n\n{text}\n")
            if added or appended:
                self._rebuild_index_locked()
            return added

    def ensure_index_marker(self, marker: str) -> bool:
        """Atomically add one internal single-line migration marker."""

        if not marker or "\n" in marker or "\r" in marker or len(marker) > 256:
            raise MemoryValidationError("invalid memory index marker")
        with self._write_lock():
            existing = self.read_index()
            if marker in existing.splitlines():
                return False
            self._atomic_write_text(
                self.index_path(),
                f"{existing.rstrip()}\n\n{marker}\n",
            )
            return True

    def index_path(self) -> Path:
        return self.root / INDEX_NAME

    def entry_path(self, slug: str) -> Path:
        return self.root / f"{validate_slug(slug)}.md"

    def _validate_entry_fields(
        self,
        *,
        name: str,
        description: str,
        type: str,
        body: str,
    ) -> None:
        _validate_entry_fields(
            name=name,
            description=description,
            type=type,
            body=body,
        )

    @staticmethod
    def _validate_revision(
        existing: MemoryEntry | None,
        expected_revision: str | None,
    ) -> None:
        if existing is None:
            if expected_revision is not None:
                raise MemoryConflictError("memory entry no longer exists; list memory again")
            return
        if expected_revision is None:
            raise MemoryConflictError(
                "memory entry already exists; read it and provide its revision before replacing it"
            )
        if expected_revision != existing.revision:
            raise MemoryConflictError("memory entry changed; read it again before replacing it")

    def _rebuild_index_locked(self) -> None:
        existing = self.read_index()
        self._atomic_write_text(
            self.index_path(),
            self._render_index(
                self.list_entries(),
                preserved=self._preserved_index_text(existing),
            ),
        )

    @staticmethod
    def _render_index(entries: list[MemoryEntry], *, preserved: str = "") -> str:
        lines = [INDEX_HEADER.strip()]
        if preserved:
            lines.extend(("", preserved))
        if entries:
            lines.extend(("", _MANAGED_INDEX_START))
            lines.extend(
                f"- [{_markdown_text(entry.name)}](./{entry.slug}.md) - "
                f"{_markdown_text(entry.description)}"
                for entry in entries
            )
            lines.append(_MANAGED_INDEX_END)
        elif not preserved:
            lines.extend(("", "No memory entries."))
        return "\n".join(lines).strip() + "\n"

    @staticmethod
    def _preserved_index_text(existing: str) -> str:
        """Keep legacy free-form index content while rebuilding managed links."""

        if not existing:
            return ""
        lines = existing.splitlines()
        preserved: list[str] = []
        in_managed_block = False
        for line in lines:
            stripped = line.strip()
            if stripped == _MANAGED_INDEX_START:
                in_managed_block = True
                continue
            if stripped == _MANAGED_INDEX_END:
                in_managed_block = False
                continue
            if in_managed_block:
                continue
            if not preserved and stripped == INDEX_HEADER.strip():
                continue
            if stripped == "No memory entries.":
                continue
            # Older versions emitted managed entry links without sentinels.
            if _LEGACY_MANAGED_ENTRY_RE.fullmatch(line):
                continue
            preserved.append(line)
        return "\n".join(preserved).strip()

    def _atomic_write_text(self, path: Path, payload: str) -> None:
        transaction: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.root,
                prefix=f".{path.name}.",
                suffix=".tmp",
                delete=False,
            ) as stream:
                transaction = Path(stream.name)
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            atomic_replace(transaction, path)
            transaction = None
        finally:
            if transaction is not None:
                transaction.unlink(missing_ok=True)

    def _is_safe_root(self, *, missing_ok: bool) -> bool:
        try:
            info = self.root.lstat()
        except FileNotFoundError:
            if missing_ok:
                return False
            raise
        if stat.S_ISLNK(info.st_mode) or bool(getattr(self.root, "is_junction", lambda: False)()):
            raise MemoryValidationError("memory root must not be a symlink or junction")
        if not stat.S_ISDIR(info.st_mode):
            raise MemoryValidationError("memory root must be a directory")
        return True

    @staticmethod
    def _is_safe_regular_file(path: Path, *, missing_ok: bool) -> bool:
        try:
            info = path.lstat()
        except FileNotFoundError:
            if missing_ok:
                return False
            raise
        if stat.S_ISLNK(info.st_mode) or bool(getattr(path, "is_junction", lambda: False)()):
            raise MemoryValidationError("memory entries must be regular files")
        if not stat.S_ISREG(info.st_mode):
            raise MemoryValidationError("memory entries must be regular files")
        return True

    @contextmanager
    def _write_lock(self) -> Generator[None]:
        self.root.mkdir(parents=True, exist_ok=True)
        self._is_safe_root(missing_ok=False)
        with FileLock(str(self.root / ".memory.lock")):
            yield


def _parse_entry(path: Path, slug: str) -> MemoryEntry:
    text = _read_bounded_text(path, MAX_ENTRY_FILE_BYTES)
    revision = hashlib.sha256(text.encode("utf-8")).hexdigest()
    if not _has_frontmatter_block(text):
        entry = _fallback_entry(slug, text, revision)
        _validate_parsed_entry(entry)
        return entry
    try:
        post = frontmatter.loads(text)
    except Exception:
        entry = _fallback_entry(slug, text, revision)
        _validate_parsed_entry(entry)
        return entry

    raw_type = _metadata_string(post.metadata, "type", "reference")
    if raw_type not in MEMORY_TYPES:
        raw_type = "reference"
    entry = MemoryEntry(
        name=_metadata_string(post.metadata, "name", slug),
        description=_metadata_string(post.metadata, "description", ""),
        type=cast(MemoryType, raw_type),  # one of MEMORY_TYPES, checked above
        body=post.content.strip(),
        slug=slug,
        revision=revision,
    )
    _validate_parsed_entry(entry)
    return entry


def _read_bounded_text(path: Path, max_bytes: int) -> str:
    with path.open("rb") as stream:
        payload = stream.read(max_bytes + 1)
    if len(payload) > max_bytes:
        raise MemoryValidationError(f"memory entry file is limited to {max_bytes} bytes")
    return payload.decode("utf-8", errors="replace")


def _validate_parsed_entry(entry: MemoryEntry) -> None:
    _validate_entry_fields(
        name=entry.name,
        description=entry.description,
        type=entry.type,
        body=entry.body,
    )


def _validate_entry_fields(
    *,
    name: str,
    description: str,
    type: str,
    body: str,
) -> None:
    if type not in MEMORY_TYPES:
        raise MemoryValidationError(
            f"unknown memory type {type!r} - must be one of {sorted(MEMORY_TYPES)}"
        )
    if not name.strip() or len(name) > MAX_ENTRY_NAME_CHARS:
        raise MemoryValidationError(
            f"memory entry name must be 1-{MAX_ENTRY_NAME_CHARS} characters"
        )
    if len(description) > MAX_ENTRY_DESCRIPTION_CHARS:
        raise MemoryValidationError(
            f"memory description is limited to {MAX_ENTRY_DESCRIPTION_CHARS} characters"
        )
    if len(body.encode("utf-8")) > MAX_ENTRY_BODY_BYTES:
        raise MemoryValidationError(
            f"memory entry content is limited to {MAX_ENTRY_BODY_BYTES} UTF-8 bytes"
        )


def _dump_entry(*, name: str, description: str, type: MemoryType, body: str) -> str:
    post = frontmatter.Post(
        body.rstrip(),
        name=name,
        description=description,
        type=type,
    )
    return frontmatter.dumps(post).rstrip() + "\n"


def _fallback_entry(slug: str, text: str, revision: str) -> MemoryEntry:
    return MemoryEntry(
        name=slug,
        description="",
        type="reference",
        body=text.strip(),
        slug=slug,
        revision=revision,
    )


def _metadata_string(metadata: dict[str, object], key: str, default: str) -> str:
    value = metadata.get(key)
    if isinstance(value, str):
        return value
    if value is None:
        return default
    return str(value)


def _has_frontmatter_block(text: str) -> bool:
    lines = text.splitlines()
    return bool(
        lines and lines[0].strip() == "---" and any(line.strip() == "---" for line in lines[1:])
    )


def _markdown_text(value: str) -> str:
    """Render entry metadata as one inert Markdown text fragment."""

    one_line = " ".join(value.split())
    for character in ("\\", "`", "[", "]", "<", ">"):
        one_line = one_line.replace(character, f"\\{character}")
    return one_line


__all__ = [
    "EMPTY_INDEX_MARKDOWN",
    "INDEX_HEADER",
    "INDEX_NAME",
    "MAX_ENTRY_BODY_BYTES",
    "MAX_ENTRY_FILE_BYTES",
    "MAX_TOTAL_BODY_BYTES",
    "MarkdownMemoryStore",
]
