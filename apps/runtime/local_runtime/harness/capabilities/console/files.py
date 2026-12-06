"""Cairnly-owned file tools: ls, read, write, edit, glob and grep."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any, Literal

from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.local_files import DEFAULT_READ_LIMIT, GrepMatch
from pydantic_ai.tools import RunContext
from pydantic_ai.toolsets import FunctionToolset

MUTATING_FILE_TOOLS = frozenset({"write", "edit"})

IMAGE_MEDIA_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
}
DOCUMENT_MEDIA_TYPES = {"pdf": "application/pdf"}

_LS_DESCRIPTION = """\
List files and directories at the given path, showing names and sizes.

Use `glob` instead when you need to find files by pattern (e.g., all *.py files).
Use `ls` when you need to see the full contents of a specific directory."""

_READ_FILE_DESCRIPTION = """\
Read file content with line numbers. ALWAYS read a file before editing it.

Results are returned with line numbers (like `cat -n`).

Usage:
- For large files (>200 lines), use pagination: first scan with `limit=100` \
to understand structure, then read targeted sections with `offset` and `limit`.
- For small files, read the whole file by not providing offset/limit.
- You can read multiple files in parallel — call read multiple times \
in a single response for maximum efficiency.
- If a file doesn't exist, an error is returned.
- Read existing files before modifying them — understand the codebase first.
- Mimic existing code style, naming conventions, and patterns."""

_WRITE_FILE_DESCRIPTION = """\
Write content to a file. Creates the file if it doesn't exist, \
or completely overwrites it if it does. Parent directories are created as needed.

IMPORTANT:
- ALWAYS prefer `edit` over `write` for existing files — \
`edit` makes targeted changes while `write` replaces the entire file.
- Only use `write` for: (1) creating new files, or (2) complete rewrites.
- NEVER create new files unless explicitly required — prefer editing existing ones.
- Do NOT create README, documentation, or summary files unless asked.
- Never write secrets (.env, credentials.json, API keys) to files."""

_EDIT_FILE_DESCRIPTION = """\
Edit a file by performing exact string replacement. This is the preferred \
way to modify existing files.

IMPORTANT:
- You MUST `read` first before editing — you need to see the exact content \
to construct a correct `old_string`.
- Preserve exact indentation (tabs vs spaces) as it appears in the file.
- The edit will FAIL if `old_string` is not found, or if it appears more \
than once (unless `replace_all=True`). If it fails, provide more surrounding \
context to make `old_string` unique.
- After editing a file, re-read it before making subsequent edits to the same \
file — auto-formatters or pre-commit hooks may have changed content on disk.
- When making substitutions or replacements, change ONLY the exact tokens \
specified. Do NOT adjust surrounding text (articles, grammar, punctuation).
- Use `replace_all=True` when renaming a variable, function, or string \
across the entire file."""

_GLOB_DESCRIPTION = """\
Find files matching a glob pattern using ripgrep (rg) when available, with a \
Python fallback. Use this to discover files before reading or editing them.

With rg, hidden and ignored paths are excluded unless explicitly named: by a \
literal path, or by a pattern that starts inside them \
(`node_modules/react/*.json`). A pattern naming a hidden file \
(`**/.eslintrc*`) finds hidden files that are not ignored. Results are \
listed newest first.

Common patterns:
- `"*.py"` — Python files in current directory only
- `"**/*.py"` — Python files recursively in all subdirectories
- `"src/**/*.ts"` — TypeScript files under src/
- `"**/test_*.py"` — All test files recursively
- `"**/*.{js,ts,tsx}"` — Multiple extensions

You can call glob multiple times in a single response to search for \
different patterns in parallel."""

_GREP_DESCRIPTION = """\
Search for a regex pattern across files using ripgrep (rg) when available, \
with a Python fallback. Prefer this tool for ordinary content searches. Use \
`execute` for rg options this tool does not expose; bundled rg is available \
on shell PATH when installed.

Supports full regex syntax, look-around and backreferences included (e.g., \
`"log.*Error"`, `"function\\s+\\w+"`).

Output modes:
- `"files_with_matches"` (default) — returns only file paths that match
- `"content"` — returns matching lines with file path and line numbers
- `"count"` — returns the number of matches"""


def _file_extension(path: str) -> str:
    """The lowercase extension of the path as given, without the dot."""
    return path.rsplit(".", 1)[-1].lower() if "." in path else ""


async def ls(
    ctx: RunContext[HarnessDeps],
    path: str = ".",
) -> str:
    """List files and directories at the given path.

    Args:
        path: Directory path to list. Defaults to current directory.
    """
    entries = await asyncio.to_thread(ctx.deps.backend.files.ls_info, path)
    if not entries:
        return f"Directory '{path}' is empty or does not exist"
    lines = [f"Contents of {path}:"]
    for entry in entries:
        if entry["is_dir"]:
            lines.append(f"  {entry['name']}/")
        else:
            size = entry.get("size")
            size_str = f" ({size} bytes)" if size is not None else ""
            lines.append(f"  {entry['name']}{size_str}")
    return "\n".join(lines)


async def read_file(
    ctx: RunContext[HarnessDeps],
    path: str,
    offset: int = 0,
    limit: int = DEFAULT_READ_LIMIT,
) -> Any:
    """Read file content with line numbers.

    Args:
        path: Absolute or relative path to the file to read.
        offset: Line number to start reading from (0-indexed).
        limit: Maximum number of lines to read. Defaults to 2000.
    """
    files = ctx.deps.backend.files
    extension = _file_extension(path)
    # Images and PDFs come back as BinaryContent; the console's media guard
    # blocks them for a model that cannot take them.
    if extension in IMAGE_MEDIA_TYPES:
        return await asyncio.to_thread(
            files.read_media, path, kind="Image", media_type=IMAGE_MEDIA_TYPES[extension]
        )
    if extension in DOCUMENT_MEDIA_TYPES:
        return await asyncio.to_thread(
            files.read_media, path, kind="Document", media_type=DOCUMENT_MEDIA_TYPES[extension]
        )
    return await asyncio.to_thread(files.read, path, offset, limit)


async def _mutate[T](fn: Callable[..., T], *args: Any) -> T:
    """Run a file mutation in a worker thread and wait for it even if cancelled.

    A thread cannot be stopped once it starts writing, and the per-path
    mutation lock is released when the tool call returns. Returning on
    cancellation would let the next edit of the same file run while this one
    is still writing, and one of the two changes would be lost.
    """
    future = asyncio.ensure_future(asyncio.to_thread(fn, *args))
    cancelled = False
    while not future.done():
        try:
            await asyncio.shield(future)
        except asyncio.CancelledError:
            cancelled = True
    if cancelled:
        raise asyncio.CancelledError
    return future.result()


async def write_file(
    ctx: RunContext[HarnessDeps],
    path: str,
    content: str,
) -> str:
    """Write content to a file.

    Args:
        path: Path to the file to write.
        content: Complete content to write to the file.
    """
    result = await _mutate(ctx.deps.backend.files.write, path, content)
    if result.error:
        return f"Error: {result.error}"
    return f"Wrote {len(content.splitlines())} lines to {result.path}"


async def edit_file(
    ctx: RunContext[HarnessDeps],
    path: str,
    old_string: str,
    new_string: str,
    replace_all: bool = False,
) -> str:
    """Edit a file by performing exact string replacement.

    Args:
        path: Path to the file to edit.
        old_string: Exact string to find and replace. Must match file content exactly \
including whitespace and indentation.
        new_string: Replacement string. Must be different from old_string.
        replace_all: If True, replace all occurrences. If False (default), \
the old_string must appear exactly once in the file.
    """
    result = await _mutate(ctx.deps.backend.files.edit, path, old_string, new_string, replace_all)
    if result.error:
        return f"Error: {result.error}"
    return f"Edited {result.path}: replaced {result.occurrences} occurrence(s)"


async def glob(
    ctx: RunContext[HarnessDeps],
    pattern: str,
    path: str = ".",
) -> str:
    """Find files matching a glob pattern.

    Args:
        pattern: Glob pattern to match.
        path: Base directory to search from. Defaults to current directory.
    """
    try:
        entries = await asyncio.to_thread(ctx.deps.backend.files.glob_info, pattern, path)
    except ValueError as exc:
        return f"Error: Invalid glob pattern '{pattern}': {exc}"
    except TimeoutError as exc:
        return f"Error: {exc}"
    if not entries:
        return f"No files matching '{pattern}' in {path}"
    lines = [f"Found {len(entries)} file(s) matching '{pattern}':"]
    lines.extend(f"  {entry['path']}" for entry in entries[:100])
    if len(entries) > 100:
        lines.append(f"  ... and {len(entries) - 100} more")
    return "\n".join(lines)


async def grep(
    ctx: RunContext[HarnessDeps],
    pattern: str,
    path: str | None = None,
    glob_pattern: str | None = None,
    output_mode: Literal["content", "files_with_matches", "count"] = "files_with_matches",
    ignore_hidden: bool = True,
) -> str:
    """Search for a regex pattern across files.

    Args:
        pattern: Regex pattern to search for.
        path: File or directory to search in. If None, searches current directory.
        glob_pattern: Filter files by pattern (e.g., `"*.py"`, `"*.{js,ts}"`).
        output_mode: Output format — `"content"`, `"files_with_matches"`, or `"count"`.
        ignore_hidden: Whether to skip hidden files/directories and files .gitignore
            excludes (node_modules, build output). `.git` is always skipped.
    """
    result = await asyncio.to_thread(
        ctx.deps.backend.files.grep_raw, pattern, path, glob_pattern, ignore_hidden
    )
    if isinstance(result, str):
        return result  # an error message
    if not result:
        return f"No matches for '{pattern}'"
    matches: list[GrepMatch] = result
    if output_mode == "count":
        return f"Found {len(matches)} match(es) for '{pattern}'"
    if output_mode == "files_with_matches":
        files = sorted({match["path"] for match in matches})
        lines = [f"Files containing '{pattern}':", *(f"  {file}" for file in files[:50])]
        if len(files) > 50:
            lines.append(f"  ... and {len(files) - 50} more files")
        return "\n".join(lines)
    lines = [f"Matches for '{pattern}':"]
    lines.extend(f"  {m['path']}:{m['line_number']}: {m['line'][:100]}" for m in matches[:50])
    if len(matches) > 50:
        lines.append(f"  ... and {len(matches) - 50} more matches")
    return "\n".join(lines)


_DESCRIPTIONS = {
    "ls": _LS_DESCRIPTION,
    "read": _READ_FILE_DESCRIPTION,
    "write": _WRITE_FILE_DESCRIPTION,
    "edit": _EDIT_FILE_DESCRIPTION,
    "glob": _GLOB_DESCRIPTION,
    "grep": _GREP_DESCRIPTION,
}


def file_toolset(*, require_write_approval: bool) -> FunctionToolset[HarnessDeps]:
    """The dedicated filesystem operations advertised to the model."""
    toolset: FunctionToolset[HarnessDeps] = FunctionToolset(max_retries=1)
    for name, function in (
        ("ls", ls),
        ("read", read_file),
        ("write", write_file),
        ("edit", edit_file),
        ("glob", glob),
        ("grep", grep),
    ):
        toolset.add_function(
            function,
            name=name,
            description=_DESCRIPTIONS[name],
            requires_approval=require_write_approval and name in MUTATING_FILE_TOOLS,
        )
    return toolset
