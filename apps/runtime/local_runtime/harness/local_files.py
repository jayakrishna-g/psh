"""Native file operations behind the console file tools.

Synchronous on purpose: each console tool runs one of these methods in a
single worker-thread hop, and each method reads its file once. Every path goes
through the backend's ``FilePathPolicy``.

Text contract (what ``read`` shows and ``edit`` matches): UTF-8, with
``\\r\\n`` and a lone ``\\r`` both read as a line break. Writes are bytes, so
a file keeps its own line endings: an edit changes only the text it replaces,
and new lines get the file's most common ending.
"""

from __future__ import annotations

import hashlib
import io
import os
import re
import shutil
import subprocess
import threading
from bisect import bisect_left
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from fnmatch import fnmatch
from fnmatch import translate as translate_fnmatch
from functools import lru_cache
from pathlib import Path
from stat import S_ISDIR, S_ISREG
from typing import BinaryIO, TypedDict

from local_runtime.harness.bundled_bin import bundled_script, script_names
from local_runtime.harness.file_paths import (
    GLOB_METACHARS,
    FilePathPolicy,
    file_identity,
    split_absolute_pattern,
)
from pydantic_ai.messages import BinaryContent

#: Char ceiling for one ``read`` result. A default read (no explicit
#: offset/limit) that exceeds it is truncated; an explicit range that still
#: exceeds it errors, so the agent narrows its request instead of flooding the
#: context.
MAX_READ_OUTPUT = 200_000
#: The default ``limit`` for ``read``: tells an explicit request apart from the
#: default one.
DEFAULT_READ_LIMIT = 2000

DEFAULT_MAX_MEDIA_BYTES = 50 * 1024 * 1024
#: Longest image edge (px) sent to the model. Larger images are downscaled to
#: fit (Anthropic's recommended size), which keeps big screenshots from wasting
#: tokens. Needs Pillow; without it images are sent as they are.
MAX_IMAGE_DIMENSION = 1568

#: Directories the Python grep fallback skips while ``ignore_hidden`` is on.
#: ripgrep already honors .gitignore; this keeps a grep without ripgrep out of
#: build output and caches.
GREP_SKIP_DIRS = frozenset(
    {
        ".git",
        "node_modules",
        "__pycache__",
        ".venv",
        "venv",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
        ".tox",
        "dist",
        "build",
        ".eggs",
    }
)
_GREP_TIMEOUT_S = 30
#: How much of a file the Python grep fallback checks for a NUL byte, the
#: sign ripgrep takes for binary (it reads a file in buffers this size).
_BINARY_SNIFF_BYTES = 64 * 1024

try:  # installed with the runtime (tiktoken needs it)
    import regex as _regex_engine
except ImportError:  # pragma: no cover - plain ``re`` lacks only ``\p{...}``
    _regex_engine = re
#: Upper bound on the patterns one brace expression expands to.
_MAX_BRACE_EXPANSIONS = 256

_CRLF = re.compile("\r\n")
#: ``O_NONBLOCK`` where it exists (POSIX): opening a FIFO that has no writer,
#: or no reader, then returns or fails at once instead of waiting.
_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
_O_BINARY = getattr(os, "O_BINARY", 0)  # Windows: no newline translation


class NotRegularFileError(OSError):
    """A pipe, socket or device, which the file tools do not open: reading a
    FIFO waits for a writer that may never come, and a device may never end."""

    def __init__(self, path: Path) -> None:
        super().__init__(f"'{path}' is not a regular file")


def _open_regular(path: Path) -> BinaryIO:
    """``path`` opened for reading, once it is known to be a regular file.

    Opened non-blocking and checked on the descriptor, so a FIFO swapped in
    after a ``stat`` cannot block the worker thread either.
    """
    fd = os.open(path, os.O_RDONLY | _NONBLOCK | _O_BINARY)
    try:
        mode = os.fstat(fd).st_mode
        if S_ISDIR(mode):
            raise IsADirectoryError(f"'{path}' is a directory")
        if not S_ISREG(mode):
            raise NotRegularFileError(path)
    except BaseException:
        os.close(fd)
        raise
    return open(fd, "rb")


def _read_regular(path: Path) -> bytes:
    with _open_regular(path) as file:
        return file.read()


def _write_regular(path: Path, data: bytes) -> None:
    """Create or replace ``path`` with ``data``, refusing a pipe or device.

    Checked before opening, and opened non-blocking in case a FIFO appears in
    between: one without a reader then fails at once (``ENXIO``), one with a
    reader is refused before anything is written to it.
    """
    try:
        mode = os.stat(path).st_mode
    except FileNotFoundError:
        pass
    else:
        if not S_ISREG(mode) and not S_ISDIR(mode):  # a directory fails as it did
            raise NotRegularFileError(path)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | _NONBLOCK | _O_BINARY, 0o666)
    try:
        if not S_ISREG(os.fstat(fd).st_mode):
            raise NotRegularFileError(path)
    except BaseException:
        os.close(fd)
        raise
    with open(fd, "wb") as file:
        file.write(data)


def _existing_newline(path: Path) -> str:
    """The dominant line ending of the file at ``path``, judged from where its
    first line ending turns up; ``\\n`` for a new, unreadable or one-line file."""
    try:
        with _open_regular(path) as existing:
            while chunk := existing.read(64 * 1024):
                if b"\n" in chunk or b"\r" in chunk:
                    if chunk.endswith(b"\r"):  # a ``\r\n`` split by the chunk
                        chunk += existing.read(1)
                    return _dominant_newline(chunk.decode("utf-8", errors="replace"))
    except OSError:
        pass
    return "\n"


class FileInfo(TypedDict):
    name: str
    path: str
    is_dir: bool
    size: int | None


class GrepMatch(TypedDict):
    path: str
    line_number: int
    line: str


@dataclass
class WriteResult:
    path: str | None = None
    error: str | None = None


@dataclass
class EditResult:
    path: str | None = None
    error: str | None = None
    occurrences: int | None = None


# ── Text helpers ─────────────────────────────────────────────────────────


def _universal_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n") if "\r" in text else text


def _text_lines(data: bytes) -> list[str]:
    """Lines as ``read`` numbers them, without their line endings."""
    lines = _universal_newlines(data.decode("utf-8", errors="replace")).split("\n")
    if lines[-1] == "":
        lines.pop()
    return lines


def _dominant_newline(text: str) -> str:
    """The file's most common line ending; ``\\n`` on a tie or without any."""
    crlf = text.count("\r\n")
    lone_cr = text.count("\r") - crlf
    lf = text.count("\n") - crlf
    return max((lf, 2, "\n"), (crlf, 1, "\r\n"), (lone_cr, 0, "\r"))[2]


class _LineView:
    """A text with every line ending read as ``\\n``, mapped back to the text.

    ``edit`` matches against this view (it is what ``read`` showed),
    then splices replacements into the original, so bytes outside the
    replaced text keep their endings.
    """

    def __init__(self, text: str) -> None:
        self.text = text
        self.view = _universal_newlines(text)
        # Positions in ``view`` where a two-character ``\r\n`` became ``\n``.
        self._crlf = [match.start() - index for index, match in enumerate(_CRLF.finditer(text))]
        self.newline = _dominant_newline(text) if "\r" in text else "\n"

    def original(self, index: int) -> int:
        return index + bisect_left(self._crlf, index)

    def starts(self, old: str, replace_all: bool) -> list[int]:
        """Where ``old`` occurs, left to right and non-overlapping, like ``str.replace``."""
        if not replace_all:
            return [self.view.find(old)]
        found: list[int] = []
        start = self.view.find(old)
        while start != -1:
            found.append(start)
            start = self.view.find(old, start + (len(old) or 1))
        return found

    def replace(self, old: str, new: str, starts: list[int]) -> str:
        if self.newline != "\n":
            new = new.replace("\n", self.newline)
        pieces: list[str] = []
        cursor = 0
        for start in starts:
            pieces += (self.text[cursor : self.original(start)], new)
            cursor = self.original(start + len(old))
        pieces.append(self.text[cursor:])
        return "".join(pieces)


def _digest(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def _downscale_image(data: bytes, max_dim: int = MAX_IMAGE_DIMENSION) -> bytes:
    """Shrink an image whose longest edge exceeds ``max_dim`` (aspect kept).

    Returns the original bytes when Pillow is missing, the image is already
    small enough, or decoding fails, so it is always safe to call.
    """
    try:
        from PIL import Image
    except ImportError:  # pragma: no cover - Pillow is optional
        return data
    try:
        with Image.open(io.BytesIO(data)) as img:
            fmt = img.format or "PNG"
            if max(img.size) <= max_dim:
                return data
            img.thumbnail((max_dim, max_dim))
            buf = io.BytesIO()
            img.save(buf, format=fmt)
            return buf.getvalue()
    except Exception:  # pragma: no cover - corrupt or unsupported image data
        return data


def expand_braces(pattern: str) -> list[str]:
    """Expand shell-style ``{a,b}`` groups, nested ones included.

    ``pathlib`` globbing has no braces, but the ``glob`` tool's description
    (and every model) uses them for several extensions: ``**/*.{ts,tsx}``.
    Braces without a top-level comma stay literal.
    """
    depth, start = 0, -1
    for index, char in enumerate(pattern):
        if char == "{":
            if depth == 0:
                start = index
            depth += 1
        elif char == "}" and depth:
            depth -= 1
            if depth:
                continue
            alternatives, level, piece = [], 0, ""
            for inner in pattern[start + 1 : index]:
                if inner == "," and level == 0:
                    alternatives.append(piece)
                    piece = ""
                    continue
                level += (inner == "{") - (inner == "}")
                piece += inner
            if not alternatives:
                continue
            alternatives.append(piece)
            head, tail = pattern[:start], pattern[index + 1 :]
            expanded: list[str] = []
            for alternative in alternatives:
                for item in expand_braces(head + alternative + tail):
                    if item not in expanded:
                        expanded.append(item)
                    if len(expanded) >= _MAX_BRACE_EXPANSIONS:
                        return expanded
            return expanded
    return [pattern]


def _parts_below(path: Path, root: Path) -> tuple[str, ...]:
    try:
        return path.relative_to(root).parts
    except ValueError:  # a ``..`` glob reached outside the search root
        return path.parts


def _skipped_name(name: str) -> bool:
    return name in GREP_SKIP_DIRS or name.startswith(".")


def _skipped_by_grep(parts: tuple[str, ...], ignore_hidden: bool) -> bool:
    if not ignore_hidden:
        return ".git" in parts  # as ripgrep's ``--glob !.git``
    return any(_skipped_name(part) for part in parts)


def _walk_files(root: Path, name_patterns: Sequence[str], ignore_hidden: bool) -> Iterator[Path]:
    """Files below ``root`` whose name matches one of ``name_patterns``.

    With ``ignore_hidden``, skipped directories are pruned as the walk reaches
    them, so ``node_modules`` and ``.venv`` are never listed; without it only
    ``.git`` is. Symlinked directories are not followed, as with ``Path.rglob``.
    """
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            name for name in dirnames if not _skipped_by_grep((name,), ignore_hidden)
        ]
        directory = Path(dirpath)
        for name in filenames:
            if any(fnmatch(name, pattern) for pattern in name_patterns):
                yield directory / name


def _split_glob(pattern: str) -> tuple[str, str] | None:
    """``pattern`` as ``(literal leading directories, the rest)``, ``/``-separated.

    ``rg`` never filters the directory it starts in, so starting in the
    literal leading directories lets ``node_modules/react/*.json`` and
    ``.github/workflows/*.yml`` list files inside an ignored or hidden
    directory. ``None`` for a pattern only ``pathlib`` can take: empty, or
    going up with ``..``.
    """
    if os.name == "nt":
        pattern = pattern.replace("\\", "/")
    parts = [part for part in pattern.split("/") if part not in ("", ".")]
    if not parts or ".." in parts:
        return None
    literal = 0
    while literal < len(parts) - 1 and not any(ch in GLOB_METACHARS for ch in parts[literal]):
        literal += 1
    return "/".join(parts[:literal]), "/".join(parts[literal:])


def _glob_component_regex(part: str) -> str:
    """One path component of a glob, read as ``fnmatch`` reads it, never matching ``/``."""
    out: list[str] = []
    i = 0
    while i < len(part):
        char = part[i]
        i += 1
        if char == "*":
            out.append("[^/]*")
        elif char == "?":
            out.append("[^/]")
        elif char == "[":
            # The class ends at the first "]" after an optional "!" and a
            # leading "]"; unclosed, the "[" is literal.
            end = i
            if end < len(part) and part[end] == "!":
                end += 1
            if end < len(part) and part[end] == "]":
                end += 1
            end = part.find("]", end)
            if end < 0:
                out.append(re.escape(char))
                continue
            # fnmatch removes invalid ranges and escapes set operators. Drop
            # its end anchor because another path component may follow; a
            # negated class must still never consume a path separator.
            translated = translate_fnmatch(part[i - 1 : end + 1])
            out.append("(?!/)" + translated.removesuffix(r"\Z").removesuffix(r"\z"))
            i = end + 1
        else:
            out.append(re.escape(char))
    return "".join(out)


def _glob_regex(patterns: Sequence[str]) -> re.Pattern[str]:
    """Match a ``/``-separated relative path against any of ``patterns``.

    Each pattern means what it means to ``pathlib``: ``*``, ``?`` and
    ``[...]`` stay within one component and ``**`` spans any number of them
    (at the end, everything below). Case-insensitive on Windows, as there.
    """
    sources = []
    for pattern in patterns:
        parts = pattern.split("/")
        source = []
        for index, part in enumerate(parts):
            last = index == len(parts) - 1
            if part == "**":
                source.append(".*" if last else "(?:[^/]+/)*")
            else:
                source.append(_glob_component_regex(part) + ("" if last else "/"))
        sources.append("".join(source))
    flags = re.IGNORECASE if os.name == "nt" else 0
    return re.compile("(?:" + "|".join(sources) + r")\Z", flags)


@lru_cache(maxsize=1)
def ripgrep_path() -> str | None:
    """The ``rg`` that ``grep`` and ``glob`` run, or ``None`` for the Python fallback.

    ``PATH`` first, then the binary the cairnly-ripgrep wheel installs next to the
    interpreter, which is not on ``PATH`` when the runtime is started as
    ``.venv/bin/python`` or from a packaged build. Resolved once per process.
    """
    found = shutil.which("rg")
    if found:
        return found
    bundled = bundled_script(script_names("rg", os.name))
    return str(bundled) if bundled is not None else None


def _ripgrep_records(stdout: bytes) -> Iterator[tuple[str, int, str]]:
    """``(path, line number, line)`` from ``rg --null --line-number`` output.

    Each record is ``path NUL number : line LF``. A path may hold any byte
    but NUL, a line any but LF, so records split at NUL first and lines at
    their first LF; the rest of that piece is the next record's path.
    """
    pieces = stdout.split(b"\0")
    path = pieces[0]
    for piece in pieces[1:]:
        record, _, next_path = piece.partition(b"\n")
        number, separator, line = record.partition(b":")
        if separator and number.isdigit():
            # ripgrep writes UTF-8 whatever the locale (cp936 on a Chinese
            # Windows); a CRLF file's line keeps its CR.
            text = line.decode("utf-8", errors="replace").removesuffix("\r")
            yield os.fsdecode(path), int(number), text
        path = next_path


class LocalFiles:
    """File operations for one backend, under its ``FilePathPolicy``.

    Also remembers, per real path, a fingerprint of the content the agent last
    saw (read or wrote). ``edit`` refuses a file that changed on disk since,
    so the agent re-reads instead of editing stale text. Files never seen
    through the tools are not guarded.
    """

    def __init__(self, paths: FilePathPolicy) -> None:
        self.paths = paths
        self._seen: dict[str, bytes] = {}
        self._seen_lock = threading.Lock()

    def _remember(self, resolved: Path, data: bytes) -> None:
        key = file_identity(resolved)
        with self._seen_lock:
            self._seen[key] = _digest(data)

    def _last_seen(self, resolved: Path) -> bytes | None:
        key = file_identity(resolved)
        with self._seen_lock:
            return self._seen.get(key)

    # ── Reading ──────────────────────────────────────────────────────────

    def ls_info(self, path: str) -> list[FileInfo]:
        """Entries of a directory (directories first), or the file itself."""
        try:
            full_path = self.paths.readable(path)
        except PermissionError:
            return []
        if not full_path.exists():
            return []
        if full_path.is_file():
            return [
                FileInfo(
                    name=full_path.name,
                    path=str(full_path),
                    is_dir=False,
                    size=full_path.stat().st_size,
                )
            ]
        results: list[FileInfo] = []
        try:
            for entry in full_path.iterdir():
                try:
                    self.paths.readable(str(entry))
                except PermissionError:
                    continue
                results.append(
                    FileInfo(
                        name=entry.name,
                        path=str(entry),
                        is_dir=entry.is_dir(),
                        size=entry.stat().st_size if entry.is_file() else None,
                    )
                )
        except PermissionError:
            return []
        return sorted(results, key=lambda info: (not info["is_dir"], info["name"]))

    def read_bytes(self, path: str) -> bytes:
        """A readable file's bytes; ``b""`` when it is missing, not a file or denied."""
        try:
            return _read_regular(self.paths.readable(path))
        except OSError:
            return b""

    def read(self, path: str, offset: int = 0, limit: int = DEFAULT_READ_LIMIT) -> str:
        """Numbered lines like ``cat -n`` (``{n:>6}\\t{line}``), or an ``Error: …`` string."""
        # Negative values would slice from the end: `-2` numbers lines -1, 0, …
        if offset < 0:
            return f"Error: offset must be 0 or more (got {offset})"
        if limit < 1:
            return f"Error: limit must be 1 or more (got {limit})"
        try:
            full_path = self.paths.readable(path)
        except PermissionError as exc:
            return f"Error: {exc}"
        try:
            data = _read_regular(full_path)
        except PermissionError:
            if full_path.is_dir():  # Windows opens a directory with EACCES
                return f"Error: '{path}' is a directory"
            return f"Error: Permission denied for '{path}'"
        except (FileNotFoundError, NotADirectoryError):
            return f"Error: File '{path}' not found"
        except IsADirectoryError:
            return f"Error: '{path}' is a directory"
        except NotRegularFileError:
            return f"Error: '{path}' is not a regular file"
        except OSError as exc:
            return f"Error: {exc}"

        lines = _text_lines(data)
        total_lines = len(lines)
        if offset >= total_lines:
            return f"Error: Offset {offset} exceeds file length ({total_lines} lines)"
        end = min(offset + limit, total_lines)
        result = "\n".join(f"{index + 1:>6}\t{lines[index]}" for index in range(offset, end))
        if end < total_lines:
            result += f"\n\n... ({total_lines - end} more lines)"

        # A request is explicit when the caller asked for a specific range; an
        # over-large one errors so the agent narrows it. A default read
        # truncates, so a plain ``read_file(path)`` never hard-fails.
        if len(result) > MAX_READ_OUTPUT:
            if offset != 0 or limit != DEFAULT_READ_LIMIT:
                return (
                    f"Error: The requested range is too large to return "
                    f"({len(result):,} chars, limit {MAX_READ_OUTPUT:,}). "
                    "Read a smaller slice with a lower `limit`, or use `grep` "
                    "to locate the part you need."
                )
            result = (
                result[:MAX_READ_OUTPUT]
                + f"\n\n... (truncated at {MAX_READ_OUTPUT:,} chars — pass a smaller "
                "`limit`/`offset` or use `grep` to read the rest)"
            )
        self._remember(full_path, data)
        return result

    def read_media(
        self,
        path: str,
        *,
        kind: str,
        media_type: str,
        max_bytes: int = DEFAULT_MAX_MEDIA_BYTES,
    ) -> BinaryContent | str:
        """An image (``kind="Image"``, downscaled) or document as ``BinaryContent``."""
        try:
            full_path = self.paths.readable(path)
        except PermissionError as exc:  # the path policy says why, as ``read`` does
            return f"Error: {exc}"
        try:
            with _open_regular(full_path) as file:
                size = os.fstat(file.fileno()).st_size
                if size > max_bytes:
                    return (
                        f"Error: {kind} '{path}' too large ({size / (1024 * 1024):.1f}MB, "
                        f"max {max_bytes / (1024 * 1024):.1f}MB)"
                    )
                data = file.read()
        except OSError:  # missing, unreadable, or not a regular file
            data = b""
        if not data:
            return f"Error: {kind} file '{path}' not found or empty"
        if kind == "Image":
            data = _downscale_image(data)
        return BinaryContent(data=data, media_type=media_type)

    # ── Writing ──────────────────────────────────────────────────────────

    def write(self, path: str, content: str) -> WriteResult:
        """Create or replace a file; an existing file keeps its line endings."""
        try:
            full_path = self.paths.writable(path)
        except PermissionError as exc:
            return WriteResult(error=str(exc))
        try:
            if "\r" not in content and "\n" in content:
                # New, write-only or one-line files keep the endings given.
                newline = _existing_newline(full_path)
                if newline != "\n":
                    content = content.replace("\n", newline)
            data = content.encode("utf-8")
            full_path.parent.mkdir(parents=True, exist_ok=True)
            _write_regular(full_path, data)
        except UnicodeEncodeError as exc:
            return WriteResult(error=f"Content is not valid Unicode text ({exc.reason})")
        except PermissionError:
            return WriteResult(error=f"Permission denied for '{path}'")
        except NotRegularFileError:
            return WriteResult(error=f"'{path}' is not a regular file")
        except OSError as exc:
            return WriteResult(error=str(exc))
        # The agent now knows this file's content, so an edit right after is not stale.
        self._remember(full_path, data)
        return WriteResult(path=str(full_path))

    def edit(
        self, path: str, old_string: str, new_string: str, replace_all: bool = False
    ) -> EditResult:
        """Replace one literal string (or all its occurrences), preserving line endings."""
        if not old_string:
            # "" occurs between every character: replace_all would splice
            # ``new_string`` all through the file.
            return EditResult(
                error="old_string is empty. Quote the text to replace, or use write "
                "to replace the whole file."
            )
        try:
            full_path = self.paths.readable(path)
        except PermissionError as exc:
            return EditResult(error=str(exc))
        data: bytes | None = None
        read_error: str | None = None
        try:
            data = _read_regular(full_path)
        except (FileNotFoundError, NotADirectoryError):
            pass
        except PermissionError:
            read_error = f"Permission denied for '{path}'"
        except NotRegularFileError:
            read_error = f"'{path}' is not a regular file"
        except OSError as exc:
            read_error = str(exc)

        seen = self._last_seen(full_path)
        if seen is not None and _digest(data or b"") != seen:
            return EditResult(
                error=f"'{path}' changed since you last read it. Read it again "
                "before editing so your change applies to the current contents."
            )
        reason = self.paths.read_only_reason(full_path, path)
        if reason is not None:
            return EditResult(error=reason)
        if read_error is not None:
            return EditResult(error=read_error)
        if data is None:
            return EditResult(error=f"File '{path}' not found")
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            return EditResult(
                error=f"'{path}' is not UTF-8 text (invalid byte at offset {exc.start}), so "
                "edit left it unchanged. Change it with a script that keeps its encoding."
            )

        view = _LineView(text)
        old = _universal_newlines(old_string)
        occurrences = view.view.count(old)
        if occurrences == 0:
            return EditResult(error=f"String '{old_string}' not found in file")
        if occurrences > 1 and not replace_all:
            return EditResult(
                error=f"String '{old_string}' found {occurrences} times. "
                "Use replace_all=True to replace all, or provide more context."
            )
        text = view.replace(old, _universal_newlines(new_string), view.starts(old, replace_all))
        try:
            encoded = text.encode("utf-8")
            _write_regular(full_path, encoded)
        except UnicodeEncodeError as exc:
            return EditResult(error=f"The new text is not valid Unicode ({exc.reason})")
        except PermissionError:
            return EditResult(error=f"Permission denied for '{path}'")
        except OSError as exc:
            return EditResult(error=str(exc))
        # The agent's view is now the post-edit content.
        self._remember(full_path, encoded)
        return EditResult(path=str(full_path), occurrences=occurrences if replace_all else 1)

    # ── Finding ──────────────────────────────────────────────────────────

    def glob_info(self, pattern: str, path: str = ".") -> list[FileInfo]:
        """Files matching ``pattern`` under ``path``, most recently modified first.

        With ripgrep, files that .gitignore or .ignore exclude and hidden
        files and directories are left out, unless the pattern starts inside
        one of them, names a hidden one, or is a literal path. Without it,
        ``pathlib`` lists every match. Either way a pattern means what it
        means to ``pathlib``: ``*.py`` is this directory only.

        Absolute patterns search from their literal leading directories, and
        an absolute pattern without glob characters looks up that one file.
        ``{a,b}`` groups expand. An alternative ending in ``/`` names
        directories only, so it lists nothing. Raises ``ValueError`` for an
        invalid pattern and ``TimeoutError`` if ripgrep runs out of time.
        """
        matches: list[Path] = []
        searches: dict[Path, list[str]] = {}
        # Braces may name different absolute roots, or whole literal files.
        # Expand first, validate each root, and keep alternatives sharing a
        # root together so extension braces still need only one listing.
        for expanded in expand_braces(pattern):
            if expanded.endswith(("/", os.sep)):
                continue  # before splitting: ``Path`` drops a trailing separator
            split = split_absolute_pattern(expanded)
            if split is not None:
                search_path, expanded = split
                if not expanded:
                    matches.extend(Path(info["path"]) for info in self._file_info(search_path))
                    continue
            else:
                search_path = path
            try:
                base_path = self.paths.readable(search_path)
            except PermissionError:
                continue
            if base_path.exists():
                searches.setdefault(base_path, []).append(expanded)

        rg = ripgrep_path() if searches else None
        for base_path, patterns in searches.items():
            candidates: list[Path] | None = None
            if rg is not None:
                try:
                    candidates = self._glob_ripgrep(rg, patterns, base_path)
                except TimeoutError:
                    raise
                except OSError:
                    pass  # rg gone or cannot start, as in ``grep_raw``
            if candidates is None:
                candidates = self._glob_pathlib(patterns, base_path)
            matches.extend(candidates)
        return self._newest_first(matches)

    def _glob_ripgrep(
        self, rg: str, patterns: Sequence[str], base_path: Path
    ) -> list[Path] | None:
        """Matches among the files ``rg --files`` lists, or ``None`` if only ``pathlib`` can.

        The pattern is matched here, not with ``rg --glob``: a ``--glob``
        overrides the ignore rules, so ``**/*`` would list ``node_modules``
        and ``.git`` in full.
        """
        found: list[Path] = []
        patterns_by_root: dict[str, list[str]] = {}
        for expanded in patterns:
            split = _split_glob(expanded)
            if split is None:
                return None
            root, rest = split
            if any(ch in GLOB_METACHARS for ch in rest):
                patterns_by_root.setdefault(root, []).append(rest)
            else:  # a literal path: look it up, ignored or hidden or not
                found.append(base_path / root / rest)
        for root, patterns in patterns_by_root.items():
            directory = base_path / root
            if not directory.is_dir():
                continue
            # A pattern that names a hidden file or directory searches hidden ones.
            hidden = any(part.startswith(".") for item in patterns for part in item.split("/"))
            # Do not enumerate descendants a non-recursive pattern cannot match.
            components = [item.split("/") for item in patterns]
            max_depth = (
                None if any("**" in parts for parts in components) else max(map(len, components))
            )
            regex = _glob_regex(patterns)
            found.extend(
                directory / name
                for name in self._ripgrep_files(rg, directory, hidden, max_depth=max_depth)
                if regex.match(name)
            )
        return found

    def _ripgrep_files(
        self, rg: str, directory: Path, hidden: bool, *, max_depth: int | None = None
    ) -> list[str]:
        """``/``-separated paths below ``directory`` that ignore rules leave in."""
        cmd = [rg, "--no-config", "--files", "--null"]
        if hidden:
            cmd.extend(["--hidden", "--glob", "!.git"])
        if max_depth is not None:
            cmd.extend(["--max-depth", str(max_depth)])
        cmd.append(".")
        try:
            completed = subprocess.run(
                cmd, cwd=directory, capture_output=True, timeout=_GREP_TIMEOUT_S
            )
        except subprocess.TimeoutExpired:
            raise TimeoutError("Search timed out") from None
        if completed.returncode not in (0, 1) and not completed.stdout:
            stderr = completed.stderr.decode("utf-8", errors="replace").strip()
            raise OSError(stderr or f"rg exited with {completed.returncode}")
        names = []
        for raw in completed.stdout.split(b"\0"):
            name = os.fsdecode(raw)
            if os.name == "nt":
                name = name.replace("\\", "/")
            if name:
                names.append(name.removeprefix("./"))
        return names

    def _glob_pathlib(self, patterns: Sequence[str], base_path: Path) -> list[Path]:
        found: list[Path] = []
        try:
            for expanded in patterns:
                # A trailing ``**`` means every file below, as it does to rg and
                # to pathlib from Python 3.13; 3.12 lists only directories.
                if expanded == "**" or expanded.endswith(("/**", os.sep + "**")):
                    expanded += "/*"
                found.extend(base_path.glob(expanded))
        except (NotImplementedError, ValueError) as exc:
            raise ValueError(str(exc)) from exc
        except OSError:
            pass
        return found

    def _newest_first(self, matches: Sequence[Path]) -> list[FileInfo]:
        """Readable regular files among ``matches``, newest first, path as the tie-break."""
        collected: dict[str, tuple[float, FileInfo]] = {}
        for match in matches:
            key = str(match)
            if key in collected:
                continue
            try:
                self.paths.readable(key)
                stat = match.stat()
            except OSError:  # PermissionError included: outside the sandbox
                continue
            if S_ISREG(stat.st_mode):
                collected[key] = (
                    stat.st_mtime,
                    FileInfo(name=match.name, path=key, is_dir=False, size=stat.st_size),
                )
        ordered = sorted(collected.items(), key=lambda item: (-item[1][0], item[0]))
        return [info for _key, (_mtime, info) in ordered]

    def _file_info(self, path: str) -> list[FileInfo]:
        try:
            full_path = self.paths.readable(path)
            if not full_path.is_file():
                return []
            size = full_path.stat().st_size
        except OSError:
            return []
        return [FileInfo(name=Path(path).name, path=path, is_dir=False, size=size)]

    def grep_raw(
        self,
        pattern: str,
        path: str | None = None,
        glob: str | None = None,
        ignore_hidden: bool = True,
    ) -> list[GrepMatch] | str:
        """Regex matches under ``path`` (ripgrep when found, else Python).

        An absolute ``glob`` wins over ``path``: its literal leading
        directories become the search root. A string result is an error.
        """
        if glob:
            split = split_absolute_pattern(glob)
            if split is not None:
                path, glob = split[0], split[1] or None
        search_path = path or str(self.paths.root)
        try:
            validated = self.paths.readable(search_path)
        except PermissionError as exc:
            return str(exc)
        if not validated.exists():
            return f"Error: Path '{validated}' not found"
        rg = ripgrep_path()
        if rg is not None and not validated.is_file():
            try:
                return self._grep_ripgrep(rg, pattern, validated, glob, ignore_hidden)
            except OSError:
                # The resolved rg is gone or cannot start (antivirus, a noexec
                # mount): search in Python rather than fail every grep.
                pass
        return self._grep_python(pattern, validated, glob, ignore_hidden)

    def _grep_ripgrep(
        self, rg: str, pattern: str, search_path: Path, glob: str | None, ignore_hidden: bool
    ) -> list[GrepMatch] | str:
        # ``--no-config`` so a user's ``RIPGREP_CONFIG_PATH`` cannot change the
        # output parsed below; ``--regexp`` so a pattern starting with ``-`` is
        # not read as a flag; ``--null`` so a ``:`` or newline in a file name
        # cannot split the path; ``--engine auto`` so look-around and
        # backreferences work, as in the Python fallback.
        cmd = [
            rg, "--no-config", "--line-number", "--no-heading", "--null",
            "--engine", "auto", "--regexp", pattern,
        ]  # fmt: skip
        if glob:
            cmd.extend(["--glob", glob])
        if not ignore_hidden:
            # Hidden and ignored files alike, as the Python fallback searches.
            cmd.extend(["--hidden", "--no-ignore", "--glob", "!.git"])
        cmd.append(".")
        try:
            completed = subprocess.run(
                cmd, cwd=search_path, capture_output=True, timeout=_GREP_TIMEOUT_S
            )
        except subprocess.TimeoutExpired:
            return "Error: Search timed out"
        if completed.returncode == 2 and not completed.stdout.strip():
            # An invalid regex or glob; "no matches" would hide the mistake.
            stderr = completed.stderr.decode("utf-8", errors="replace").strip()
            return f"Error: {stderr[:1000]}" if stderr else f"No matches for '{pattern}'"

        results: list[GrepMatch] = []
        lone_cr: dict[Path, list[GrepMatch]] = {}
        for raw_path, number, content in _ripgrep_records(completed.stdout):
            try:
                full_path = (search_path / raw_path).resolve()
                self.paths.readable(str(full_path))
            except (OSError, ValueError):
                continue
            match = GrepMatch(path=str(full_path), line_number=number, line=content)
            if "\r" in content:
                # ``read`` breaks lines at a lone CR and rg does not, so its
                # line numbers would point elsewhere: search the file in Python.
                lone_cr.setdefault(full_path, []).append(match)
            else:
                results.append(match)
        for full_path, matches in lone_cr.items():
            redone = self._grep_python(pattern, full_path, None, ignore_hidden)
            # A pattern only rg's engine takes keeps rg's own line numbers.
            results.extend(redone if isinstance(redone, list) else matches)
        return results

    def _grep_python(
        self, pattern: str, search_path: Path, glob: str | None, ignore_hidden: bool
    ) -> list[GrepMatch] | str:
        try:
            regex = _regex_engine.compile(pattern)
        except _regex_engine.error as exc:
            return f"Error: Invalid regex pattern: {exc}"

        # A file named outright is searched whatever it holds, as rg does.
        skip_binary = not search_path.is_file()
        if not skip_binary:
            files = [search_path]
        else:
            files = []
            # ripgrep's ``--glob`` semantics: a pattern without ``/`` (or a
            # ``**/`` and then no ``/``) matches a file name at any depth.
            name_patterns: list[str] = []
            for expanded in expand_braces(glob) if glob else ["*"]:
                name = expanded.removeprefix("**/")
                if "/" not in name:
                    name_patterns.append(name)
                    continue
                try:
                    files.extend(search_path.glob(expanded))
                except (NotImplementedError, ValueError) as exc:
                    return f"Error: Invalid glob pattern '{glob}': {exc}"
            if name_patterns:
                files.extend(_walk_files(search_path, name_patterns, ignore_hidden))
            files = list(dict.fromkeys(files))
            # Judge only the parts below the search root, so a workspace that
            # itself lives under a hidden directory (``~/.cairnly/...``) is searched.
            files = [
                file
                for file in files
                if not _skipped_by_grep(_parts_below(file, search_path), ignore_hidden)
            ]

        results: list[GrepMatch] = []
        for file_path in files:
            if not file_path.is_file():
                continue
            try:
                self.paths.readable(str(file_path))
            except PermissionError:
                continue
            try:
                with _open_regular(file_path) as raw:
                    if skip_binary and b"\0" in raw.read(_BINARY_SNIFF_BYTES):
                        continue  # binary, which rg skips too
                    raw.seek(0)
                    handle = io.TextIOWrapper(raw, encoding="utf-8", errors="replace")
                    for index, line in enumerate(handle):
                        if regex.search(line):
                            results.append(
                                GrepMatch(
                                    path=str(file_path),
                                    line_number=index + 1,
                                    line=line.rstrip("\n\r"),
                                )
                            )
            except OSError:
                continue
        return results
