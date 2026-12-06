"""Bounded file operations on the host that owns a registered workspace.

Paths on the wire are workspace-relative, with forward slashes. Content hashes
are the concurrency token, shared by text and binary editors. Blocking disk and
Git operations run in FastAPI's thread pool, never on the daemon event loop.
"""

from __future__ import annotations

import hashlib
import mimetypes
import os
import re
import stat
import subprocess
import tempfile
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path, PureWindowsPath
from typing import Any, BinaryIO

from fastapi import HTTPException

MAX_WRITE_BYTES = 5 * 1024 * 1024
DEFAULT_PREVIEW_BYTES = 256 * 1024
MAX_INDEX_PATHS = 25_000
_SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build"}
_locks: dict[str, tuple[threading.Lock, int]] = {}
_locks_guard = threading.Lock()


def revision(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


@contextmanager
def _write_lock(path: Path) -> Generator[None]:
    # Count waiters as well as holders so a lock cannot be retired under a waiter.
    key = str(path)
    with _locks_guard:
        lock, users = _locks.get(key, (threading.Lock(), 0))
        _locks[key] = (lock, users + 1)
    try:
        with lock:
            yield
    finally:
        with _locks_guard:
            _, users = _locks[key]
            if users == 1:
                del _locks[key]
            else:
                _locks[key] = (lock, users - 1)


def media_kind(path: str) -> str | None:
    ext = Path(path).suffix.lower()
    for kind, extensions in {
        "image": {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif"},
        "pdf": {".pdf"},
        "video": {".mp4", ".m4v", ".webm", ".ogv", ".mov"},
        "audio": {".mp3", ".wav", ".m4a", ".flac", ".aac", ".oga", ".ogg", ".opus"},
        "markdown": {".md", ".markdown"},
        "html": {".html", ".htm"},
        "pptx": {".ppt", ".pptx"},
        "spreadsheet": {".csv", ".tsv", ".xls", ".xlsx", ".xlsm", ".xlsb", ".ods"},
    }.items():
        if ext in extensions:
            return kind
    return None


def mime_for(path: str) -> str:
    # These types must not depend on the host's MIME registry.
    overrides = {
        ".md": "text/markdown", ".markdown": "text/markdown",
        ".js": "text/javascript", ".mjs": "text/javascript",
        ".tsv": "text/tab-separated-values", ".csv": "text/csv",
        ".yaml": "text/yaml", ".yml": "text/yaml", ".opus": "audio/ogg",
    }
    return overrides.get(Path(path).suffix.lower()) or mimetypes.guess_type(path)[0] or "application/octet-stream"


class WorkspaceFilesystem:
    def __init__(self, root: str) -> None:
        self.root = Path(root).resolve(strict=True)
        if not self.root.is_dir():
            raise NotADirectoryError(root)

    def resolve(self, value: str = "", *, exists: bool = True) -> Path:
        # Reject drive letters/UNC and backslashes on every host, including Unix.
        if "\x00" in value or "\\" in value or PureWindowsPath(value).drive or value.startswith("/"):
            raise HTTPException(403, "A workspace-relative path is required")
        if ".." in value.split("/"):
            raise HTTPException(403, "Path is outside the workspace")
        target = (self.root / value).resolve(strict=exists)
        if not target.is_relative_to(self.root):
            raise HTTPException(403, "Path is outside the workspace")
        return target

    @contextmanager
    def open_file(self, path: str) -> Generator[BinaryIO]:
        target = self.resolve(path)
        # Never block on a FIFO/device. Recheck the opened descriptor's type.
        if not target.is_file():
            raise HTTPException(400, "Not a regular file")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        fd = os.open(target, flags)
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise HTTPException(400, "Not a regular file")
            yield handle

    @staticmethod
    def _entry(path: str, target: Path) -> dict[str, Any]:
        info = target.stat()
        return {
            "name": Path(path).name, "path": path,
            "kind": "directory" if stat.S_ISDIR(info.st_mode) else "file",
            "sizeBytes": info.st_size, "mtimeMs": info.st_mtime_ns / 1_000_000,
            "hidden": Path(path).name.startswith("."),
            # Reserved Git administrative paths are not .gitignore matches.
            # This includes worktree/submodule .git files and descendants.
            "gitMetadata": ".git" in Path(path).parts,
        }

    def list_children(self, path: str, include_hidden: bool, directories_only: bool, limit: int) -> dict[str, Any]:
        target = self.resolve(path)
        entries = []
        with os.scandir(target) as children:
            for child in children:
                if not include_hidden and child.name.startswith("."):
                    continue
                relative = "/".join(filter(None, [path.rstrip("/"), child.name]))
                try:
                    resolved = self.resolve(relative)
                    if directories_only and not resolved.is_dir():
                        continue
                    entries.append(self._entry(relative, resolved))
                except (OSError, HTTPException):
                    # Don't reveal metadata from links that leave this workspace.
                    continue
                if len(entries) > limit:
                    break
        visible_entries = entries[:limit]
        self._mark_git_ignored(visible_entries)
        return {
            "root": str(self.root), "path": path,
            "parent": ("" if Path(path).parent == Path(".") else Path(path).parent.as_posix()) if path else None,
            "entries": sorted(visible_entries, key=lambda item: (item["kind"] != "directory", item["name"].casefold())),
            "truncated": len(entries) > limit,
        }

    def _mark_git_ignored(self, entries: list[dict[str, Any]]) -> None:
        entries = [entry for entry in entries if not entry.get("gitMetadata")]
        if not entries:
            return
        # GitPython resolves Git when imported. Keep a machine without Git able
        # to browse files, even if its first ignore check cannot initialize it.
        try:
            from git import Git
            from git.exc import GitError
        except ImportError:
            return
        # One bounded batch per directory. Git handles nested rules, exclusions,
        # negation and tracked files; NUL delimiters preserve unusual filenames.
        # Preserve directory identity so Git reads rules inside self-ignoring
        # directories such as mypy's .mypy_cache/.gitignore before expansion.
        git_paths = [entry["path"] + ("/" if entry["kind"] == "directory" else "") for entry in entries]
        try:
            with tempfile.TemporaryFile() as paths_input:
                paths_input.write(b"".join(os.fsencode(path) + b"\0" for path in git_paths))
                paths_input.seek(0)
                process = Git(str(self.root)).check_ignore(
                    stdin=True, z=True, istream=paths_input, as_process=True,
                )
                # GitPython's kill_after_timeout is unavailable on Windows.
                # Bound its underlying process with communicate on every OS.
                try:
                    stdout, _ = process.proc.communicate(timeout=2)
                except subprocess.TimeoutExpired:
                    process.proc.kill()
                    process.proc.communicate()
                    return
                returncode = process.proc.returncode
        except (OSError, GitError):
            return
        if returncode not in (0, 1):
            return  # A non-Git workspace still has a usable file tree.
        ignored = {os.fsdecode(path) for path in stdout.split(b"\0") if path}
        for entry, git_path in zip(entries, git_paths, strict=True):
            entry["gitIgnored"] = git_path in ignored

    def create_folder(self, parent_path: str, name: str) -> dict[str, Any]:
        if not name.strip() or name in {".", ".."} or any(c in name for c in '/\\\x00') or PureWindowsPath(name).drive:
            raise HTTPException(400, "Enter a single folder name")
        parent = self.resolve(parent_path)
        target = parent / name
        target.mkdir()
        path = "/".join(filter(None, [parent_path.rstrip("/"), name]))
        return {"root": str(self.root), "entry": self._entry(path, target)}

    def index(self, include_hidden: bool, limit: int) -> dict[str, Any]:
        # NUL delimiters preserve spaces, quotes and newlines in filenames.
        # Spool Git output to disk to bound resident memory on very large repos.
        try:
            with tempfile.TemporaryFile() as output:
                result = subprocess.run(
                    ["git", "-C", str(self.root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                    stdout=output, stderr=subprocess.DEVNULL, timeout=5, check=False,
                )
                if result.returncode == 0:
                    output.seek(0)
                    raw = output.read(4 * 1024 * 1024 + 1)
                    capped = len(raw) > 4 * 1024 * 1024
                    paths = []
                    seen = set()
                    for entry in raw.split(b"\0")[:-1]:
                        value = os.fsdecode(entry)
                        if value in seen or (not include_hidden and any(p.startswith(".") for p in value.split("/"))):
                            continue
                        try:
                            if not self.resolve(value).is_file():
                                continue
                        except (OSError, HTTPException):
                            continue
                        seen.add(value)
                        paths.append(value)
                        if len(paths) > limit:
                            break
                    return {"root": str(self.root), "paths": paths[:limit], "source": "git", "truncated": capped or len(paths) > limit}
        except (OSError, subprocess.TimeoutExpired):
            pass
        paths = []
        for directory, dirs, files in os.walk(self.root, followlinks=False):
            dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS and (include_hidden or not d.startswith(".")))
            for name in sorted(files):
                if not include_hidden and name.startswith("."):
                    continue
                value = (Path(directory) / name).relative_to(self.root).as_posix()
                try:
                    if not self.resolve(value).is_file():
                        continue
                except (OSError, HTTPException):
                    continue
                paths.append(value)
                if len(paths) > limit:
                    return {"root": str(self.root), "paths": paths[:limit], "source": "filesystem", "truncated": True}
        return {"root": str(self.root), "paths": paths, "source": "filesystem", "truncated": False}

    def search(self, query: str, case_sensitive: bool, whole_word: bool, limit: int) -> dict[str, Any]:
        from local_runtime.harness.file_paths import FilePathPolicy
        from local_runtime.harness.local_files import LocalFiles

        local_files = LocalFiles(FilePathPolicy(self.root))
        pattern = re.escape(query)
        if whole_word:
            pattern = r"\b" + pattern + r"\b"
        if not case_sensitive:
            pattern = "(?i)" + pattern
        matcher = re.compile(pattern)
        index = self.index(True, MAX_INDEX_PATHS)
        files = []
        count = skipped = total_bytes = 0
        truncated = index["truncated"]
        deadline = time.monotonic() + 5
        for path in index["paths"]:
            if time.monotonic() > deadline or total_bytes >= 32 * 1024 * 1024:
                truncated = True
                break
            if ".git" in Path(path).parts:
                continue
            try:
                with self.open_file(path) as handle:
                    data = handle.read(1024 * 1024 + 1)
                total_bytes += len(data)
                if len(data) > 1024 * 1024 or b"\0" in data:
                    skipped += 1
                    continue
                data.decode("utf-8")  # Reject non-text input before the shared grep backend.
            except (OSError, HTTPException, UnicodeError):
                skipped += 1
                continue
            # Reuse the console tool's grep, scoped to bounded Git-filtered files.
            try:
                raw_matches = local_files.grep_raw(pattern, path=str(self.resolve(path)), ignore_hidden=False)
            except (OSError, HTTPException):
                skipped += 1
                continue
            if isinstance(raw_matches, str):
                skipped += 1
                continue
            matches = []
            for raw_match in raw_matches:
                number, line = raw_match["line_number"], raw_match["line"]
                if time.monotonic() > deadline:
                    truncated = True
                    break
                for match in matcher.finditer(line):
                    if count >= limit or time.monotonic() > deadline:
                        truncated = True
                        break
                    start, end = match.span()
                    left, right = max(0, start - 60), min(len(line), end + 120)
                    snippet = line[left:right]
                    # Monaco and JavaScript use UTF-16 offsets, unlike Python.
                    def utf16(value: str) -> int:
                        return len(value.encode("utf-16-le")) // 2

                    matches.append({"line": number, "column": utf16(line[:start]) + 1,
                                    "text": snippet, "start": utf16(line[left:start]),
                                    "end": utf16(line[left:end])})
                    count += 1
                if count >= limit:
                    truncated = True
                    break
            if matches:
                files.append({"path": path, "matches": matches})
            if count >= limit or time.monotonic() > deadline:
                break
        return {"files": files, "count": count, "truncated": truncated, "skippedFiles": skipped}

    def preview(self, path: str, max_bytes: int) -> dict[str, Any]:
        try:
            target = self.resolve(path)
        except FileNotFoundError:
            return {"path": path, "kind": "missing", "error": "File not found"}
        info = target.stat()
        base = {"path": path, "sizeBytes": info.st_size}
        if target.is_dir():
            return {**base, "kind": "directory"}
        kind = media_kind(path)
        if kind and kind != "markdown":
            return {**base, "kind": kind, "mime": mime_for(path)}
        if info.st_size > max_bytes:
            return {**base, "kind": "large", "truncated": True}
        with self.open_file(path) as handle:
            data = handle.read(max_bytes + 1)
        if len(data) > max_bytes:
            return {**base, "kind": "large", "truncated": True}
        try:
            if b"\0" in data:
                raise UnicodeError()
            content = data.decode("utf-8", errors="strict")
        except UnicodeError:
            return {**base, "kind": "binary", "error": "This file is not UTF-8 text"}
        return {**base, "sizeBytes": len(data), "kind": kind or "text", "content": content, "revision": revision(data)}

    def write(self, path: str, expected_revision: str, data: bytes) -> dict[str, Any]:
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", expected_revision):
            raise HTTPException(400, "A valid expected revision is required")
        if len(data) > MAX_WRITE_BYTES:
            raise HTTPException(413, "File exceeds the 5 MiB editing limit")
        target = self.resolve(path)
        with _write_lock(target):
            with self.open_file(path) as handle:
                info = os.fstat(handle.fileno())
                current = handle.read(MAX_WRITE_BYTES + 1)
            if len(current) > MAX_WRITE_BYTES:
                raise HTTPException(413, "File exceeds the 5 MiB editing limit")
            current_revision, next_revision = revision(current), revision(data)
            # A lost save acknowledgement can be retried without a false conflict.
            if current_revision != expected_revision and current_revision != next_revision:
                return {"status": "conflict", "path": path, "currentRevision": current_revision}
            if current_revision != next_revision:
                fd, temp_name = tempfile.mkstemp(prefix=".cairnly-save-", dir=target.parent)
                try:
                    with os.fdopen(fd, "wb") as handle:
                        os.chmod(temp_name, stat.S_IMODE(info.st_mode))
                        handle.write(data)
                        handle.flush()
                        os.fsync(handle.fileno())
                    # Detect external edits made while preparing the atomic save.
                    if self.resolve(path) != target:
                        raise HTTPException(409, "File target changed while saving")
                    with self.open_file(path) as handle:
                        latest = handle.read(MAX_WRITE_BYTES + 1)
                    if revision(latest) != current_revision:
                        return {"status": "conflict", "path": path, "currentRevision": revision(latest)}
                    os.replace(temp_name, target)
                finally:
                    Path(temp_name).unlink(missing_ok=True)
            saved = target.stat()
            return {"status": "saved", "path": path, "revision": next_revision, "sizeBytes": len(data), "mtimeMs": saved.st_mtime_ns / 1_000_000}
