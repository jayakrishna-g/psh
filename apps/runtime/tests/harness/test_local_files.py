"""The Runtime's own file tools: line endings, staleness, encodings, limits, paths.

Everything goes through the console toolset the model uses, so result text is
checked exactly where the model sees it. Files are written as bytes so each
test means the same on macOS, Linux and Windows.
"""

from __future__ import annotations

import asyncio
import fnmatch
import io
import os
import re
import subprocess
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness import bundled_bin, local_files
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.harness.local_files import MAX_READ_OUTPUT, expand_braces
from pydantic_ai import Agent, BinaryContent
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RunUsage


def _console(backend: SandboxedLocalBackend, **capability: Any):
    toolset = HarnessConsoleCapability(mode="dangerous-edit", **capability).get_toolset()
    ctx = RunContext(deps=HarnessDeps(backend=backend), model=TestModel(), usage=RunUsage())

    async def call(name: str, **args: Any) -> Any:
        tools = await toolset.get_tools(ctx)
        tool = tools[name]
        return await toolset.call_tool(name, tool.args_validator.validate_python(args), ctx, tool)

    return call


@pytest.fixture
def call(tmp_path: Path):
    return _console(build_backend(tmp_path))


# ── Line endings ─────────────────────────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("original", "old", "new", "expected"),
    [
        # CRLF stays CRLF, in the replaced text too.
        (b"one\r\ntwo\r\nthree\r\n", "two", "TWO", b"one\r\nTWO\r\nthree\r\n"),
        (b"one\r\ntwo\r\nthree\r\n", "one\ntwo", "1\n2\n2b", b"1\r\n2\r\n2b\r\nthree\r\n"),
        # A lone CR (classic Mac) stays a lone CR.
        (b"one\rtwo\rthree", "two", "2\nb", b"one\r2\rb\rthree"),
        # LF stays LF even when the model sends CRLF.
        (b"one\ntwo\n", "two", "2\r\nb", b"one\n2\nb\n"),
        # Mixed endings: only the replaced text changes; the rest keeps its bytes.
        (b"a\r\nb\nc\rd\n", "b\nc", "B\nC", b"a\r\nB\nC\rd\n"),
        (b"a\r\nb\r\nc\nd\r\n", "c", "C", b"a\r\nb\r\nC\nd\r\n"),
    ],
)
async def test_edit_preserves_each_files_line_endings(
    tmp_path: Path, call, original: bytes, old: str, new: str, expected: bytes
) -> None:
    (tmp_path / "f.txt").write_bytes(original)
    await call("read", path="f.txt")

    result = await call("edit", path="f.txt", old_string=old, new_string=new)

    assert result == f"Edited {(tmp_path / 'f.txt').resolve()}: replaced 1 occurrence(s)"
    assert (tmp_path / "f.txt").read_bytes() == expected


@pytest.mark.asyncio
async def test_replace_all_keeps_crlf_and_counts_occurrences(tmp_path: Path, call) -> None:
    (tmp_path / "f.txt").write_bytes(b"x = 1\r\nx = 1\r\ny\r\n")

    result = await call("edit", path="f.txt", old_string="x = 1\n", new_string="x = 2\n",
                        replace_all=True)

    assert result.endswith("replaced 2 occurrence(s)")
    assert (tmp_path / "f.txt").read_bytes() == b"x = 2\r\nx = 2\r\ny\r\n"


@pytest.mark.asyncio
async def test_read_shows_every_line_ending_as_a_line_break(tmp_path: Path, call) -> None:
    (tmp_path / "f.txt").write_bytes(b"a\r\nb\nc\rd")

    assert await call("read", path="f.txt") == "     1\ta\n     2\tb\n     3\tc\n     4\td"


@pytest.mark.asyncio
async def test_write_keeps_an_existing_crlf_file_crlf_and_writes_new_files_verbatim(
    tmp_path: Path, call
) -> None:
    (tmp_path / "crlf.txt").write_bytes(b"old\r\nfile\r\n")

    assert (await call("write", path="crlf.txt", content="new\ncontent\n")).startswith(
        "Wrote 2 lines to "
    )
    await call("write", path="new.txt", content="lf\nonly\n")
    await call("write", path="explicit.txt", content="crlf\r\nkept\r\n")

    assert (tmp_path / "crlf.txt").read_bytes() == b"new\r\ncontent\r\n"
    assert (tmp_path / "new.txt").read_bytes() == b"lf\nonly\n"
    assert (tmp_path / "explicit.txt").read_bytes() == b"crlf\r\nkept\r\n"
    # What was written is what the agent knows: editing right away is not stale.
    assert (await call("edit", path="crlf.txt", old_string="new", new_string="NEW")).startswith(
        "Edited"
    )
    assert (tmp_path / "crlf.txt").read_bytes() == b"NEW\r\ncontent\r\n"


@pytest.mark.asyncio
async def test_a_write_only_file_takes_a_multiline_write(tmp_path: Path, call) -> None:
    """Its line endings cannot be read, so the given ones are written."""
    if os.name == "nt" or os.geteuid() == 0:
        pytest.skip("needs POSIX permissions that bind this user")
    target = tmp_path / "out.log"
    target.write_bytes(b"old\r\n")
    target.chmod(0o200)

    result = await call("write", path="out.log", content="new\nlines\n")

    target.chmod(0o600)
    assert result.startswith("Wrote 2 lines to "), result
    assert target.read_bytes() == b"new\nlines\n"


@pytest.mark.asyncio
async def test_write_finds_the_line_ending_after_a_long_first_line(tmp_path: Path, call) -> None:
    target = tmp_path / "wide.csv"
    target.write_bytes(b"x" * 70_000 + b"\r\nnext\r\n")

    await call("write", path="wide.csv", content="new\ncontent\n")

    assert target.read_bytes() == b"new\r\ncontent\r\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("replace_all", [False, True])
async def test_edit_refuses_an_empty_old_string(tmp_path: Path, call, replace_all: bool) -> None:
    """"" occurs between every character; replace_all would splice it everywhere."""
    target = tmp_path / "a.md"
    target.write_bytes(b"# header\nbody\n")

    result = await call(
        "edit", path="a.md", old_string="", new_string="X", replace_all=replace_all
    )

    assert result == (
        "Error: old_string is empty. Quote the text to replace, or use write "
        "to replace the whole file."
    )
    assert target.read_bytes() == b"# header\nbody\n"


def _within(seconds: float, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """``fn``'s result, failing (not hanging) the test if it blocks."""
    box: list[Any] = []
    worker = threading.Thread(target=lambda: box.append(fn(*args, **kwargs)), daemon=True)
    worker.start()
    worker.join(seconds)
    assert box, f"{fn.__name__} still blocked after {seconds}s"
    return box[0]


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="named pipes are POSIX")
def test_a_named_pipe_is_refused_instead_of_blocking(tmp_path: Path) -> None:
    """Opening a FIFO waits for a writer that never comes, pinning a thread."""
    os.mkfifo(tmp_path / "pipe")
    files = build_backend(tmp_path).files

    assert _within(5, files.read, "pipe") == "Error: 'pipe' is not a regular file"
    assert _within(5, files.edit, "pipe", "a", "b").error == "'pipe' is not a regular file"
    assert _within(5, files.write, "pipe", "x\n").error == "'pipe' is not a regular file"
    assert _within(5, files.read_bytes, "pipe") == b""
    media = _within(5, files.read_media, "pipe", kind="Image", media_type="image/png")
    assert media == "Error: Image file 'pipe' not found or empty"


# ── Staleness by real path ───────────────────────────────────────────────


@pytest.mark.asyncio
async def test_staleness_follows_the_file_not_the_spelling(tmp_path: Path, call) -> None:
    target = tmp_path / "pkg" / "mod.py"
    target.parent.mkdir()
    target.write_bytes(b"value = 1\n")
    await call("read", path="pkg/mod.py")
    target.write_bytes(b"value = 1\nformatted = True\n")  # e.g. a formatter via `execute`

    for spelling in (str(target), "./pkg/../pkg/mod.py"):
        stale = await call("edit", path=spelling, old_string="value = 1", new_string="value = 2")
        assert stale == (
            f"Error: '{spelling}' changed since you last read it. Read it again before "
            "editing so your change applies to the current contents."
        )
    assert target.read_bytes() == b"value = 1\nformatted = True\n"

    # One read under any spelling re-arms every spelling.
    await call("read", path=str(target))
    assert (await call("edit", path="pkg/mod.py", old_string="value = 1",
                       new_string="value = 2")).startswith("Edited")


@pytest.mark.asyncio
async def test_staleness_covers_a_symlinked_spelling(tmp_path: Path, call) -> None:
    target = tmp_path / "real.txt"
    target.write_bytes(b"alpha\n")
    try:
        (tmp_path / "alias.txt").symlink_to(target)
    except OSError:
        pytest.skip("symlinks unavailable on this host")
    await call("read", path="alias.txt")
    target.write_bytes(b"alpha\nbeta\n")

    stale = await call("edit", path="real.txt", old_string="alpha", new_string="a")

    assert "changed since you last read it" in stale


@pytest.mark.asyncio
@pytest.mark.parametrize(("read_as", "edit_as"), [("Notes.md", "notes.md"), ("σ.md", "ς.md")])
async def test_staleness_covers_a_case_spelling(
    case_insensitive_tmp: Path, call, read_as: str, edit_as: str
) -> None:
    """On a case-insensitive volume, `notes.md` is the `Notes.md` the agent read."""
    target = case_insensitive_tmp / read_as
    target.write_bytes(b"alpha\n")
    if not (case_insensitive_tmp / edit_as).exists():
        pytest.skip(f"this filesystem keeps {read_as!r} and {edit_as!r} apart")
    await call("read", path=read_as)
    target.write_bytes(b"alpha\nbeta\n")

    stale = await call("edit", path=edit_as, old_string="alpha", new_string="a")

    assert stale.startswith(f"Error: '{edit_as}' changed since you last read it.")
    assert target.read_bytes() == b"alpha\nbeta\n"


@pytest.mark.asyncio
async def test_staleness_survives_a_case_only_rename(case_insensitive_tmp: Path, call) -> None:
    """`Notes.py` renamed to `notes.py` is still the file the agent read."""
    (case_insensitive_tmp / "Notes.py").write_bytes(b"alpha\n")
    await call("read", path="Notes.py")
    renamed = (case_insensitive_tmp / "Notes.py").rename(case_insensitive_tmp / "notes.py")
    renamed.write_bytes(b"alpha\nbeta\n")

    stale = await call("edit", path="Notes.py", old_string="alpha", new_string="a")

    assert stale.startswith("Error: 'Notes.py' changed since you last read it.")
    assert renamed.read_bytes() == b"alpha\nbeta\n"


@pytest.mark.asyncio
async def test_parallel_edits_through_two_spellings_both_land(tmp_path: Path, call) -> None:
    target = tmp_path / "mod.py"
    target.write_bytes(b"".join(f"line_{i} = {i}\n".encode() for i in range(500)))
    await call("read", path="mod.py")

    results = await asyncio.gather(
        call("edit", path="mod.py", old_string="line_1 = 1\n", new_string="line_1 = 'a'\n"),
        call("edit", path=str(target), old_string="line_400 = 400\n",
             new_string="line_400 = 'b'\n"),
    )

    assert all(result.startswith("Edited") for result in results), results
    assert b"line_1 = 'a'\n" in target.read_bytes()
    assert b"line_400 = 'b'\n" in target.read_bytes()


# ── Encodings ────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_edit_refuses_a_non_utf8_file_and_leaves_it_untouched(tmp_path: Path, call) -> None:
    (tmp_path / "latin1.txt").write_bytes(b"caf\xe9\nsecond\n")

    # read_file still shows it, with a replacement character.
    assert await call("read", path="latin1.txt") == "     1\tcaf�\n     2\tsecond"
    result = await call("edit", path="latin1.txt", old_string="second", new_string="2")

    assert result.startswith("Error: 'latin1.txt' is not UTF-8 text")
    assert "left it unchanged" in result
    assert (tmp_path / "latin1.txt").read_bytes() == b"caf\xe9\nsecond\n"


@pytest.mark.asyncio
async def test_edit_keeps_a_byte_order_mark(tmp_path: Path, call) -> None:
    (tmp_path / "bom.txt").write_bytes(b"\xef\xbb\xbfhello\r\n")

    await call("edit", path="bom.txt", old_string="hello", new_string="hi")

    assert (tmp_path / "bom.txt").read_bytes() == b"\xef\xbb\xbfhi\r\n"


# ── Read limits ──────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_read_pages_and_caps_like_before(tmp_path: Path, call) -> None:
    (tmp_path / "long.txt").write_bytes(b"".join(f"line {i}\n".encode() for i in range(2500)))
    (tmp_path / "wide.txt").write_bytes((b"w" * 100_000 + b"\n") * 3)
    (tmp_path / "empty.txt").write_bytes(b"")

    default = await call("read", path="long.txt")
    assert default.startswith("     1\tline 0\n")
    assert default.endswith("  2000\tline 1999\n\n... (500 more lines)")
    assert await call("read", path="long.txt", offset=2498, limit=5) == (
        "  2499\tline 2498\n  2500\tline 2499"
    )
    assert await call("read", path="long.txt", offset=2500) == (
        "Error: Offset 2500 exceeds file length (2500 lines)"
    )
    assert await call("read", path="empty.txt") == (
        "Error: Offset 0 exceeds file length (0 lines)"
    )

    truncated = await call("read", path="wide.txt")
    assert len(truncated) < MAX_READ_OUTPUT + 200
    assert truncated.endswith(
        "\n\n... (truncated at 200,000 chars — pass a smaller `limit`/`offset` or use `grep` "
        "to read the rest)"
    )
    assert await call("read", path="wide.txt", limit=3) == (
        "Error: The requested range is too large to return (300,023 chars, limit 200,000). "
        "Read a smaller slice with a lower `limit`, or use `grep` to locate the part you need."
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("args", "error"),
    [
        ({"offset": -2}, "Error: offset must be 0 or more (got -2)"),
        ({"limit": 0}, "Error: limit must be 1 or more (got 0)"),
        ({"offset": 1, "limit": -3}, "Error: limit must be 1 or more (got -3)"),
    ],
)
async def test_read_refuses_a_negative_offset_or_limit(
    tmp_path: Path, call, args: dict[str, int], error: str
) -> None:
    """Python's negative slicing would number lines -1, 0, … or return only the tail."""
    (tmp_path / "f.txt").write_bytes(b"a\nb\nc\n")

    assert await call("read", path="f.txt", **args) == error


@pytest.mark.asyncio
async def test_reading_and_editing_open_the_file_once_in_one_thread_hop(
    tmp_path: Path, call, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = (tmp_path / "f.txt").resolve()
    target.write_bytes(b"alpha\nbeta\n")
    reads: list[str] = []
    hops: list[str] = []
    original_open = os.open
    original_to_thread = asyncio.to_thread

    def counting_open(path, flags, *args, **kwargs):
        if Path(path) == target and not flags & (os.O_WRONLY | os.O_RDWR):
            reads.append(str(path))
        return original_open(path, flags, *args, **kwargs)

    async def to_thread(func, /, *args, **kwargs):
        hops.append(getattr(func, "__name__", repr(func)))
        return await original_to_thread(func, *args, **kwargs)

    monkeypatch.setattr(os, "open", counting_open)
    monkeypatch.setattr(asyncio, "to_thread", to_thread)

    await call("read", path="f.txt")
    assert (len(reads), hops) == (1, ["read"])
    reads.clear()
    hops.clear()
    await call("edit", path="f.txt", old_string="beta", new_string="BETA")
    assert (len(reads), hops) == (1, ["edit"])


# ── Paths ────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_absolute_glob_patterns(tmp_path: Path, call) -> None:
    (tmp_path / "pkg" / "deep").mkdir(parents=True)
    for name in ("pkg/a.py", "pkg/deep/b.py", "pkg/c.ts", "pkg/d.md"):
        (tmp_path / name).write_bytes(b"x\n")
    root = tmp_path.resolve()

    assert set((await call("glob", pattern=str(root / "pkg" / "**" / "*.py"))).splitlines()[1:]) == {
        f"  {root / 'pkg' / 'a.py'}",
        f"  {root / 'pkg' / 'deep' / 'b.py'}",
    }
    # No glob characters: a direct lookup of that file.
    literal = str(root / "pkg" / "d.md")
    assert await call("glob", pattern=literal) == f"Found 1 file(s) matching '{literal}':\n  {literal}"
    # Braces expand, as the glob description promises.
    braces = await call("glob", pattern="pkg/*.{py,ts}")
    assert braces.startswith("Found 2 file(s)")
    # pathlib's own message varies by Python version.
    assert (await call("glob", pattern="")).startswith("Error: Invalid glob pattern '': ")


@pytest.mark.asyncio
async def test_absolute_globs_stay_inside_the_sandbox(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    outside = tmp_path / "outside"
    workspace.mkdir()
    outside.mkdir()
    (outside / "secret.py").write_bytes(b"TODO secret\n")
    call = _console(build_backend(workspace))
    pattern = str(outside.resolve() / "*.py")

    assert await call("glob", pattern=pattern) == f"No files matching '{pattern}' in ."
    assert await call("glob", pattern=str(outside.resolve() / "secret.py")) == (
        f"No files matching '{outside.resolve() / 'secret.py'}' in ."
    )
    assert (await call("grep", pattern="TODO", glob_pattern=pattern)).startswith("Access denied")


def test_brace_expansion() -> None:
    assert expand_braces("**/*.{js,ts,tsx}") == ["**/*.js", "**/*.ts", "**/*.tsx"]
    assert expand_braces("{src,lib}/*.{py,pyi}") == [
        "src/*.py", "src/*.pyi", "lib/*.py", "lib/*.pyi",
    ]
    assert expand_braces("a{b,{c,d}}e") == ["abe", "ace", "ade"]
    assert expand_braces("{literal}/x") == ["{literal}/x"]
    assert expand_braces("open{a,b") == ["open{a,b"]


@pytest.mark.asyncio
async def test_paths_that_cannot_be_resolved_are_refused(call) -> None:
    result = await call("read", path="bad\0name.txt")

    assert result.startswith("Error: Access denied: 'bad\0name.txt' cannot be resolved")


# ── Images and PDFs ──────────────────────────────────────────────────────


def _png(width: int, height: int) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (width, height), (10, 200, 30)).save(buf, format="PNG")
    return buf.getvalue()


@pytest.mark.asyncio
async def test_large_images_are_downscaled_to_1568_px(tmp_path: Path) -> None:
    pytest.importorskip("PIL")
    from PIL import Image

    (tmp_path / "shot.png").write_bytes(_png(3000, 2000))
    call = _console(build_backend(tmp_path), image_support=True)

    result = await call("read", path="shot.png")

    assert isinstance(result, BinaryContent) and result.media_type == "image/png"
    with Image.open(io.BytesIO(result.data)) as image:
        assert image.size == (1568, 1045)


@pytest.mark.asyncio
async def test_media_reads_and_their_errors(tmp_path: Path) -> None:
    (tmp_path / "doc.pdf").write_bytes(b"%PDF-1.7\nbody\n")
    (tmp_path / "pic.JPG").write_bytes(b"\xff\xd8\xffjpeg")
    (tmp_path / "empty.png").write_bytes(b"")
    backend = build_backend(tmp_path)
    call = _console(backend, image_support=True, document_support=True)

    pdf = await call("read", path="doc.pdf")
    assert isinstance(pdf, BinaryContent) and pdf.data == b"%PDF-1.7\nbody\n"
    assert pdf.media_type == "application/pdf"
    jpeg = await call("read", path="pic.JPG")
    assert isinstance(jpeg, BinaryContent) and jpeg.media_type == "image/jpeg"
    assert await call("read", path="empty.png") == (
        "Error: Image file 'empty.png' not found or empty"
    )
    assert await call("read", path="missing.pdf") == (
        "Error: Document file 'missing.pdf' not found or empty"
    )
    too_large = backend.files.read_media(
        "doc.pdf", kind="Document", media_type="application/pdf", max_bytes=4
    )
    assert too_large == "Error: Document 'doc.pdf' too large (0.0MB, max 0.0MB)"


def test_a_refused_media_read_says_why_as_a_text_read_does(tmp_path: Path) -> None:
    outside = tmp_path / "outside" / "shot.png"
    outside.parent.mkdir()
    outside.write_bytes(b"\x89PNG\r\n")
    (tmp_path / "workspace").mkdir()
    files = build_backend(tmp_path / "workspace").files

    refused = files.read_media(str(outside), kind="Image", media_type="image/png")

    assert refused == files.read(str(outside))
    assert refused.startswith("Error: Access denied")


# ── glob ─────────────────────────────────────────────────────────────────


def _write_files(root: Path, *names: str) -> None:
    for name in names:
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(b"x\n")


def _git_init(root: Path) -> None:
    try:
        subprocess.run(["git", "init", "-q", str(root)], check=True)
    except FileNotFoundError:
        pytest.skip("git is not installed")


def _listed(result: str) -> list[str]:
    return [line.strip() for line in result.splitlines()[1:]]


@pytest.mark.asyncio
async def test_glob_depth_and_newest_first(tmp_path: Path, call, search_engine: str) -> None:
    """``*.py`` stays in the search directory on both engines; ``**/`` goes deep."""
    for name, mtime in (("top.py", 300), ("src/a.py", 200), ("src/deep/b.py", 100)):
        _write_files(tmp_path, name)
        os.utime(tmp_path / name, (mtime, mtime))
    root = tmp_path.resolve()
    top, a, b = (str(root / name) for name in ("top.py", "src/a.py", "src/deep/b.py"))

    assert _listed(await call("glob", pattern="*.py")) == [top]
    assert _listed(await call("glob", pattern="**/*.py")) == [top, a, b]
    assert _listed(await call("glob", pattern="src/*.py")) == [a]
    assert _listed(await call("glob", pattern="*.py", path="src")) == [a]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("pattern", "matching", "enumerated"),
    [
        ("*.md", ["top.md"], ["top.md"]),
        ("one/*.md", ["one/a.md"], ["one/a.md"]),
        (
            "*/*.md", ["one/a.md", "two/b.md"],
            ["top.md", "one/a.md", "two/b.md"],
        ),
        (
            "{*.md,*/*.md}", ["top.md", "one/a.md", "two/b.md"],
            ["top.md", "one/a.md", "two/b.md"],
        ),
        (
            "*/deep/*.md", ["one/deep/c.md"],
            ["top.md", "one/a.md", "two/b.md", "one/deep/c.md", "one/deep/note.txt"],
        ),
        (
            "{*.md,**/*.txt}", ["top.md", "one/deep/note.txt"],
            [
                "top.md", "one/a.md", "two/b.md", "one/deep/c.md",
                "one/deep/note.txt", "one/deep/further/d.md",
            ],
        ),
    ],
)
async def test_glob_only_enumerates_the_depth_its_patterns_need(
    tmp_path: Path, call, monkeypatch: pytest.MonkeyPatch,
    pattern: str, matching: list[str], enumerated: list[str],
) -> None:
    if local_files.ripgrep_path() is None:
        pytest.skip("ripgrep is not installed")
    _write_files(
        tmp_path, "top.md", "one/a.md", "two/b.md", "one/deep/c.md",
        "one/deep/note.txt", "one/deep/further/d.md",
    )
    root = tmp_path.resolve()
    listed_by_rg: set[str] = set()
    run = subprocess.run

    def record_listing(cmd, **kwargs):
        completed = run(cmd, **kwargs)
        if "--files" in cmd:
            directory = Path(kwargs["cwd"])
            listed_by_rg.update(
                (directory / os.fsdecode(name)).relative_to(root).as_posix()
                for name in completed.stdout.split(b"\0") if name
            )
        return completed

    monkeypatch.setattr(local_files.subprocess, "run", record_listing)

    result = await call("glob", pattern=pattern)

    assert sorted(_listed(result)) == sorted(str(root / name) for name in matching)
    # Observe real rg output before Python filters it: correct final matches
    # alone cannot catch a needless recursive walk for a shallow pattern.
    assert listed_by_rg == set(enumerated)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("pattern", "matching"),
    [
        ("{src,tests}/*.py", ["src/one.py", "tests/two.py"]),
        ("{src/one.py,tests/two.py}", ["src/one.py", "tests/two.py"]),
        ("{src,src}/*.py", ["src/one.py"]),
        ("{src,{tests,missing}}/*.py", ["src/one.py", "tests/two.py"]),
        (
            "{src,tests}/*.{py,ts}",
            ["src/one.py", "src/one.ts", "tests/two.py", "tests/two.ts"],
        ),
        ("literal{brace}/one.py", ["literal{brace}/one.py"]),
    ],
)
async def test_absolute_brace_globs_expand_before_resolving_the_search_roots(
    tmp_path: Path, call, search_engine: str, pattern: str, matching: list[str]
) -> None:
    _write_files(
        tmp_path, "src/one.py", "src/one.ts", "tests/two.py", "tests/two.ts",
        "literal{brace}/one.py",
    )
    root = tmp_path.resolve()

    result = await call("glob", pattern=str(root / pattern), path="missing")

    assert sorted(_listed(result)) == sorted(str(root / name) for name in matching)


@pytest.mark.asyncio
async def test_absolute_brace_glob_lists_each_ignored_search_root_once(
    tmp_path: Path, call, monkeypatch: pytest.MonkeyPatch
) -> None:
    if local_files.ripgrep_path() is None:
        pytest.skip("ripgrep is not installed")
    _git_init(tmp_path)
    (tmp_path / ".gitignore").write_bytes(b"src/\ntests/\n")
    names = ("src/one.py", "src/one.ts", "tests/two.py", "tests/two.ts")
    _write_files(tmp_path, *names)
    root = tmp_path.resolve()
    listed_by_rg: list[bytes] = []
    run = subprocess.run

    def record_listing(cmd, **kwargs):
        completed = run(cmd, **kwargs)
        if "--files" in cmd:
            listed_by_rg.extend(name for name in completed.stdout.split(b"\0") if name)
        return completed

    monkeypatch.setattr(local_files.subprocess, "run", record_listing)

    result = await call("glob", pattern=str(root / "{src,tests}" / "*.{py,ts}"))

    assert sorted(_listed(result)) == sorted(str(root / name) for name in names)
    assert len(listed_by_rg) == 4


@pytest.mark.asyncio
async def test_absolute_brace_glob_sorts_and_deduplicates_across_roots(
    tmp_path: Path, call, search_engine: str
) -> None:
    _write_files(tmp_path, "src/one.py", "tests/two.py")
    root = tmp_path.resolve()
    os.utime(root / "src/one.py", (100, 100))
    os.utime(root / "tests/two.py", (200, 200))

    result = await call("glob", pattern=str(root / "{src,tests,src}" / "*.py"))

    assert _listed(result) == [str(root / "tests/two.py"), str(root / "src/one.py")]


@pytest.mark.asyncio
async def test_absolute_brace_glob_checks_each_expanded_paths_permissions(
    tmp_path: Path, search_engine: str
) -> None:
    _write_files(tmp_path, "workspace/one.py", "outside/secret.py")
    root = tmp_path.resolve()
    call = _console(SandboxedLocalBackend(root_dir=root / "workspace"))

    result = await call("glob", pattern=str(root / "{workspace,outside}" / "*.py"))

    assert _listed(result) == [str(root / "workspace/one.py")]


@pytest.mark.asyncio
async def test_glob_leaves_out_ignored_and_hidden_files_unless_named(tmp_path: Path, call) -> None:
    if local_files.ripgrep_path() is None:
        pytest.skip("ripgrep is not installed")
    _git_init(tmp_path)
    (tmp_path / ".gitignore").write_bytes(b"node_modules\ndist/\n*.log\n")
    _write_files(
        tmp_path,
        "README.md",
        "src/app.js",
        "src/debug.log",
        "node_modules/react/index.js",
        "node_modules/react/package.json",
        "dist/out.js",
        ".github/workflows/ci.yml",
        ".env",
        ".git/.probe",
    )
    root = tmp_path.resolve()

    assert _listed(await call("glob", pattern="**/*.js")) == [str(root / "src" / "app.js")]
    assert _listed(await call("glob", pattern="*")) == [str(root / "README.md")]
    assert await call("glob", pattern="**/*.log") == "No files matching '**/*.log' in ."
    # `**/*` matches directory names too; they must not pull node_modules or .git in.
    assert sorted(_listed(await call("glob", pattern="**/*"))) == [
        str(root / name) for name in ("README.md", "src/app.js")
    ]
    # Starting inside an ignored or hidden directory, or naming a hidden file:
    assert _listed(await call("glob", pattern="node_modules/react/*.json")) == [
        str(root / "node_modules" / "react" / "package.json")
    ]
    assert _listed(await call("glob", pattern="*.js", path="node_modules/react")) == [
        str(root / "node_modules" / "react" / "index.js")
    ]
    assert _listed(await call("glob", pattern=".github/workflows/*.yml")) == [
        str(root / ".github" / "workflows" / "ci.yml")
    ]
    assert _listed(await call("glob", pattern="**/.env*")) == [str(root / ".env")]
    # Naming a hidden file still never lists .git.
    assert await call("glob", pattern="**/.probe") == "No files matching '**/.probe' in ."
    # A literal path is looked up as given, ignored or not.
    assert _listed(await call("glob", pattern="dist/out.js")) == [str(root / "dist" / "out.js")]
    assert _listed(await call("glob", pattern="src/debug.log")) == [str(root / "src" / "debug.log")]


@pytest.mark.asyncio
async def test_glob_without_ripgrep_lists_every_match(
    tmp_path: Path, call, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(local_files, "ripgrep_path", lambda: None)
    _git_init(tmp_path)
    (tmp_path / ".gitignore").write_bytes(b"node_modules\n")
    _write_files(tmp_path, "src/app.js", "node_modules/react/index.js")

    assert sorted(_listed(await call("glob", pattern="**/*.js"))) == [
        str(tmp_path.resolve() / name) for name in ("node_modules/react/index.js", "src/app.js")
    ]


@pytest.mark.asyncio
async def test_glob_falls_back_to_pathlib_when_ripgrep_cannot_start(
    tmp_path: Path, call, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(local_files, "ripgrep_path", lambda: str(tmp_path / "gone" / "rg"))
    _write_files(tmp_path, "a.py")

    assert _listed(await call("glob", pattern="*.py")) == [str(tmp_path.resolve() / "a.py")]


@pytest.mark.asyncio
async def test_glob_reports_a_ripgrep_timeout(
    tmp_path: Path, call, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(local_files, "ripgrep_path", lambda: "rg")

    def _timeout(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd, kwargs.get("timeout"))

    monkeypatch.setattr(local_files.subprocess, "run", _timeout)

    assert await call("glob", pattern="**/*.py") == "Error: Search timed out"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "pattern",
    ["*/", "**/*.py/", "src/", "{*.py/,src/}", "ROOT/*.py/", "ROOT/a.py/", "ROOT/{a.py/,src/}"],
)
async def test_a_trailing_slash_glob_lists_no_files(
    tmp_path: Path, call, search_engine: str, pattern: str
) -> None:
    """A trailing `/` means directories only, and glob lists files."""
    _write_files(tmp_path, "a.py", "src/b.py")
    pattern = pattern.replace("ROOT", str(tmp_path.resolve()))

    assert await call("glob", pattern=pattern) == f"No files matching '{pattern}' in ."


@pytest.mark.asyncio
async def test_only_the_trailing_slash_alternative_lists_nothing(
    tmp_path: Path, call, search_engine: str
) -> None:
    _write_files(tmp_path, "a.py", "src/b.py")

    result = await call("glob", pattern="{*.py/,src/*.py}")

    assert _listed(result) == [str(tmp_path.resolve() / "src" / "b.py")]


@pytest.mark.asyncio
@pytest.mark.parametrize("pattern", ["src/**", "**"])
async def test_a_trailing_double_star_lists_every_file_below(
    tmp_path: Path, call, search_engine: str, pattern: str
) -> None:
    """As with rg, and with pathlib from Python 3.13; 3.12 listed directories only."""
    _write_files(tmp_path, "src/x.py", "src/a/y.py")

    listed = sorted(_listed(await call("glob", pattern=pattern)))

    assert listed == sorted(str(tmp_path.resolve() / name) for name in ("src/x.py", "src/a/y.py"))


@pytest.mark.asyncio
async def test_a_pattern_without_double_star_matches_at_its_own_depth_only(
    tmp_path: Path, call, search_engine: str
) -> None:
    """rg's walk stops at the pattern's depth (``--max-depth``); nothing deeper is lost."""
    _write_files(tmp_path, "top.py", "a/one.py", "a/b/two.py", "a/b/c/three.py")
    root = tmp_path.resolve()

    assert _listed(await call("glob", pattern="*/*.py")) == [str(root / "a" / "one.py")]
    assert _listed(await call("glob", pattern="a/*/*/*.py")) == [
        str(root / "a" / "b" / "c" / "three.py")
    ]
    assert _listed(await call("glob", pattern="*/*/*.py")) == [str(root / "a" / "b" / "two.py")]


@pytest.mark.asyncio
async def test_glob_patterns_that_go_up_use_pathlib(tmp_path: Path, call, search_engine: str) -> None:
    _write_files(tmp_path, "sub/keep.txt", "other/a.py")

    result = await call("glob", pattern="../other/*.py", path="sub")

    assert result.startswith("Found 1 file(s)")
    assert Path(_listed(result)[0]).resolve() == (tmp_path / "other" / "a.py").resolve()


@pytest.mark.asyncio
@pytest.mark.parametrize("pattern", ["[z-a].py", "[!z-a].py"])
async def test_glob_invalid_character_ranges_keep_fnmatch_semantics(
    tmp_path: Path, call, search_engine: str, pattern: str
) -> None:
    _write_files(tmp_path, "a.py", "z.py")

    result = await call("glob", pattern=pattern)

    if pattern == "[z-a].py":
        assert result == "No files matching '[z-a].py' in ."
    else:
        assert sorted(_listed(result)) == [str(tmp_path.resolve() / name) for name in ("a.py", "z.py")]


@pytest.mark.asyncio
async def test_glob_invalid_character_range_does_not_abort_the_agent(tmp_path: Path) -> None:
    _write_files(tmp_path, "a.py")
    toolset = HarnessConsoleCapability(mode="dangerous-edit", include_background=False).get_toolset()

    def respond(messages, _info):
        if any(isinstance(part, ToolReturnPart) for message in messages for part in message.parts):
            return ModelResponse(parts=[TextPart("Search finished")])
        return ModelResponse(parts=[ToolCallPart("glob", {"pattern": "[z-a].py"})])

    agent = Agent(FunctionModel(respond), deps_type=HarnessDeps, toolsets=[toolset])

    result = await agent.run("Find Python files", deps=HarnessDeps(backend=build_backend(tmp_path)))

    assert result.output == "Search finished"


@pytest.mark.parametrize(
    "pattern",
    [
        "*.py", "?.ts", ".*", "[!a]*", "[]]", "[!]]", "[^x]*", "a[b", "[",
        "f-[0-9].txt", "a\\b", "[z-a]", "[!z-a]", "[a--c]", "[a&&b]",
    ],
)
def test_glob_components_read_as_fnmatch_does(pattern: str) -> None:
    regex = re.compile(local_files._glob_component_regex(pattern) + r"\Z")
    for name in ("a.py", "b.ts", ".env", "x]", "!x", "^x", "a[b", "[", "f-1.txt", "a\\b", "a/b"):
        assert bool(regex.match(name)) == fnmatch.fnmatchcase(name, pattern), (pattern, name)


@pytest.mark.parametrize(
    ("pattern", "matching", "other"),
    [
        ("*.py", ["a.py"], ["x/a.py"]),
        ("**/*.py", ["a.py", "x/a.py", "x/y/a.py"], ["a.ts"]),
        ("src/*.py", ["src/a.py"], ["src/x/a.py", "a.py"]),
        ("x/**/y/*.md", ["x/y/a.md", "x/1/2/y/b.md"], ["x/y/z/a.md"]),
        ("a/**", ["a/x", "a/x/y"], ["b/x"]),
        ("**", ["a", "x/y/z"], []),
    ],
)
def test_glob_paths_read_as_pathlib_does(
    pattern: str, matching: list[str], other: list[str]
) -> None:
    regex = local_files._glob_regex([pattern])
    assert [path for path in matching if not regex.match(path)] == []
    assert [path for path in other if regex.match(path)] == []


# ── grep ─────────────────────────────────────────────────────────────────


@pytest.fixture(params=["ripgrep", "python"])
def search_engine(request, monkeypatch: pytest.MonkeyPatch) -> str:
    if request.param == "ripgrep":
        if local_files.ripgrep_path() is None:
            pytest.skip("ripgrep is not installed")
    else:
        monkeypatch.setattr(local_files, "ripgrep_path", lambda: None)
    return request.param


@pytest.mark.asyncio
async def test_grep_patterns_that_look_like_flags_and_crlf_lines(
    tmp_path: Path, call, search_engine: str
) -> None:
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "a.txt").write_bytes(b"--flag here\r\nnext\r\n")

    files = await call("grep", pattern="--flag")
    content = await call("grep", pattern="here", output_mode="content")

    assert files == f"Files containing '--flag':\n  {(tmp_path / 'sub' / 'a.txt').resolve()}"
    assert content.endswith("a.txt:1: --flag here")


@pytest.mark.skipif(os.name == "nt", reason="Windows file names cannot contain a colon")
@pytest.mark.asyncio
async def test_grep_keeps_a_colon_in_a_file_name(tmp_path: Path, call, search_engine: str) -> None:
    """Why rg runs with ``--null``: ``name:line:text`` cannot be split at a colon."""
    (tmp_path / "notes:2026.txt").write_bytes(b"one\nTODO: ship 3:30\n")

    content = await call("grep", pattern="TODO", output_mode="content")

    path = (tmp_path / "notes:2026.txt").resolve()
    assert content.splitlines()[1:] == [f"  {path}:2: TODO: ship 3:30"]


@pytest.mark.asyncio
async def test_grep_reports_an_invalid_regex(call, search_engine: str) -> None:
    result = await call("grep", pattern="(")

    assert result.startswith("Error: ")
    assert "regex" in result


@pytest.mark.asyncio
async def test_grep_file_filters_match_at_any_depth(tmp_path: Path, call, search_engine: str) -> None:
    (tmp_path / "src" / "deep").mkdir(parents=True)
    (tmp_path / "src" / "deep" / "a.py").write_bytes(b"TODO\n")
    (tmp_path / "src" / "b.ts").write_bytes(b"TODO\n")
    (tmp_path / "c.md").write_bytes(b"TODO\n")

    result = await call("grep", pattern="TODO", glob_pattern="*.{py,ts}")

    root = tmp_path.resolve()
    assert result.splitlines()[1:] == sorted(
        f"  {path}" for path in (root / "src" / "b.ts", root / "src" / "deep" / "a.py")
    )


@pytest.mark.asyncio
async def test_grep_double_star_file_filters_match_at_any_depth(
    tmp_path: Path, call, search_engine: str
) -> None:
    (tmp_path / "src" / "deep").mkdir(parents=True)
    (tmp_path / "top.py").write_bytes(b"TODO\n")
    (tmp_path / "src" / "deep" / "a.py").write_bytes(b"TODO\n")
    (tmp_path / "src" / "b.ts").write_bytes(b"TODO\n")

    result = await call("grep", pattern="TODO", glob_pattern="**/*.py")

    root = tmp_path.resolve()
    assert result.splitlines()[1:] == sorted(
        f"  {path}" for path in (root / "src" / "deep" / "a.py", root / "top.py")
    )


@pytest.mark.asyncio
async def test_python_grep_prunes_skipped_directories_during_the_walk(
    tmp_path: Path, call, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``node_modules`` and ``.venv`` are never listed, not listed and then filtered."""
    monkeypatch.setattr(local_files, "ripgrep_path", lambda: None)
    for directory in ("node_modules/pkg", ".venv/lib", "src"):
        (tmp_path / directory).mkdir(parents=True)
        (tmp_path / directory / "f.txt").write_bytes(b"needle\n")
    walked: list[str] = []
    real_walk = os.walk

    def _spy(top, *args, **kwargs):
        for entry in real_walk(top, *args, **kwargs):
            walked.append(Path(entry[0]).name)
            yield entry

    monkeypatch.setattr(local_files.os, "walk", _spy)

    pruned = await call("grep", pattern="needle")
    pruned_walk, walked[:] = list(walked), []
    everything = await call("grep", pattern="needle", ignore_hidden=False)

    root = tmp_path.resolve()
    assert pruned == f"Files containing 'needle':\n  {root / 'src' / 'f.txt'}"
    assert sorted(pruned_walk) == sorted([tmp_path.name, "src"])
    assert everything.splitlines()[1:] == sorted(
        f"  {root / directory / 'f.txt'}" for directory in ("node_modules/pkg", ".venv/lib", "src")
    )


@pytest.mark.asyncio
async def test_python_grep_searches_a_workspace_under_a_hidden_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(local_files, "ripgrep_path", lambda: None)
    workspace = tmp_path / ".cairnly" / "handoff-projects" / "app"
    (workspace / ".git").mkdir(parents=True)
    (workspace / "main.py").write_bytes(b"TODO ship\n")
    (workspace / ".git" / "HEAD").write_bytes(b"TODO not this\n")
    call = _console(build_backend(workspace))

    result = await call("grep", pattern="TODO")

    assert result == f"Files containing 'TODO':\n  {workspace.resolve() / 'main.py'}"


@pytest.mark.asyncio
async def test_ripgrep_ignores_the_users_ripgrep_config(
    tmp_path: Path, call, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A user's ripgreprc must not change what grep returns, or break its parsing."""
    if local_files.ripgrep_path() is None:
        pytest.skip("ripgrep is not installed")
    config = tmp_path / "ripgreprc"
    config.write_bytes(b"--max-count=1\n--json\n")
    monkeypatch.setenv("RIPGREP_CONFIG_PATH", str(config))
    (tmp_path / "a.txt").write_bytes(b"hit one\nhit two\n")

    result = await call("grep", pattern="hit", output_mode="content")

    path = (tmp_path / "a.txt").resolve()
    assert result.splitlines()[1:] == [f"  {path}:1: hit one", f"  {path}:2: hit two"]


# ── grep: both engines agree ─────────────────────────────────────────────


def _hits(tmp_path: Path, pattern: str, **kwargs: Any) -> list[tuple[str, int, str]]:
    result = build_backend(tmp_path).files.grep_raw(pattern, **kwargs)
    assert not isinstance(result, str), result
    return sorted((Path(m["path"]).name, m["line_number"], m["line"]) for m in result)


@pytest.mark.skipif(os.name == "nt", reason="Windows file names cannot contain a newline")
def test_grep_keeps_a_newline_in_a_file_name(tmp_path: Path, search_engine: str) -> None:
    (tmp_path / "line\nbreak.txt").write_bytes(b"needle here\n")

    assert _hits(tmp_path, "needle") == [("line\nbreak.txt", 1, "needle here")]


def test_grep_skips_binary_files_unless_named(tmp_path: Path, search_engine: str) -> None:
    (tmp_path / "blob.bin").write_bytes(b"\x00needle\x00")
    (tmp_path / "text.txt").write_bytes(b"needle\n")

    assert _hits(tmp_path, "needle") == [("text.txt", 1, "needle")]
    assert _hits(tmp_path, "needle", path="blob.bin") == [("blob.bin", 1, "\x00needle\x00")]


def test_grep_numbers_lines_as_read_does(tmp_path: Path, search_engine: str) -> None:
    """A lone CR (classic Mac) is a line break to ``read``, so to grep too."""
    (tmp_path / "mac.txt").write_bytes(b"hit a\rmiss\rhit b\r")
    (tmp_path / "dos.txt").write_bytes(b"hit c\r\nmiss\r\nhit d\r\n")

    assert _hits(tmp_path, "hit") == [
        ("dos.txt", 1, "hit c"),
        ("dos.txt", 3, "hit d"),
        ("mac.txt", 1, "hit a"),
        ("mac.txt", 3, "hit b"),
    ]
    assert build_backend(tmp_path).files.read("mac.txt").splitlines()[2].endswith("hit b")


def test_grep_without_ignore_hidden_searches_ignored_and_hidden_files_but_not_git(
    tmp_path: Path, search_engine: str
) -> None:
    # rg reads .ignore outside a git repository too; the Python fallback skips
    # node_modules by name.
    (tmp_path / ".ignore").write_bytes(b"node_modules/\n")
    for name in ("src/a.py", "node_modules/m.js", ".hidden.txt", ".git/config"):
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_bytes(b"needle\n")

    assert _hits(tmp_path, "needle") == [("a.py", 1, "needle")]
    assert _hits(tmp_path, "needle", ignore_hidden=False) == [
        (".hidden.txt", 1, "needle"),
        ("a.py", 1, "needle"),
        ("m.js", 1, "needle"),
    ]


@pytest.mark.parametrize(
    ("pattern", "line"),
    [(r"(?<=foo )bar", "foo bar"), (r"(abc)\1", "abcabc"), (r"\p{L}+ bar", "foo bar")],
    ids=["look-behind", "backreference", "unicode-class"],
)
def test_grep_takes_the_same_regex_syntax_on_both_engines(
    tmp_path: Path, search_engine: str, pattern: str, line: str
) -> None:
    (tmp_path / "r.txt").write_bytes(b"foo bar\nabcabc\n")

    assert [hit[2] for hit in _hits(tmp_path, pattern)] == [line]


# ── ripgrep resolution ───────────────────────────────────────────────────
# The cairnly-ripgrep wheel installs ``rg`` (``rg.exe`` on Windows) next to the
# interpreter, which is often not on PATH: a runtime started as
# ``.venv/bin/python``, a packaged build, an SSH host. Without it grep falls
# back to the Python walk, which takes tens of seconds on a real checkout.


@pytest.fixture
def fresh_ripgrep_path():
    local_files.ripgrep_path.cache_clear()
    yield local_files.ripgrep_path
    local_files.ripgrep_path.cache_clear()


def _packaged_windows_layout(monkeypatch: pytest.MonkeyPatch, image: Path) -> Path:
    """The PyApp image on Windows: ``python.exe`` at the root, scripts in ``Scripts/``."""
    (image / "Scripts").mkdir(parents=True)
    (image / "python.exe").write_bytes(b"")
    bundled = image / "Scripts" / "rg.exe"
    bundled.write_bytes(b"")
    monkeypatch.setattr(bundled_bin.sys, "executable", str(image / "python.exe"))
    monkeypatch.setattr(local_files, "script_names", lambda name, _os_name: (f"{name}.exe", name))
    return bundled


def test_ripgrep_path_finds_the_packaged_windows_binary(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fresh_ripgrep_path
) -> None:
    bundled = _packaged_windows_layout(monkeypatch, tmp_path / "image")
    monkeypatch.setattr(local_files.shutil, "which", lambda _name: None)

    assert fresh_ripgrep_path() == str(bundled)


def test_ripgrep_path_prefers_path_over_the_bundled_binary(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fresh_ripgrep_path
) -> None:
    _packaged_windows_layout(monkeypatch, tmp_path / "image")
    on_path = str(tmp_path / "system" / "rg")
    monkeypatch.setattr(local_files.shutil, "which", lambda _name: on_path)

    assert fresh_ripgrep_path() == on_path


def test_ripgrep_path_probes_the_host_platform(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fresh_ripgrep_path
) -> None:
    """Asks for the host's names; a fixed ``"posix"`` would miss ``rg.exe`` on Windows."""
    seen: list[tuple[str, str]] = []

    def _spy(name: str, os_name: str) -> tuple[str, ...]:
        seen.append((name, os_name))
        return (name,)

    monkeypatch.setattr(local_files, "script_names", _spy)
    monkeypatch.setattr(local_files.shutil, "which", lambda _name: None)
    monkeypatch.setattr(bundled_bin.sys, "executable", str(tmp_path / "python"))

    fresh_ripgrep_path()

    assert seen == [("rg", os.name)]


@pytest.mark.asyncio
async def test_grep_falls_back_to_python_without_any_ripgrep(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, call, fresh_ripgrep_path
) -> None:
    monkeypatch.setattr(local_files.shutil, "which", lambda _name: None)
    monkeypatch.setattr(bundled_bin.sys, "executable", str(tmp_path / "no-venv" / "python"))
    (tmp_path / "a.txt").write_bytes(b"needle\n")

    assert fresh_ripgrep_path() is None
    assert await call("grep", pattern="needle") == (
        f"Files containing 'needle':\n  {(tmp_path / 'a.txt').resolve()}"
    )


@pytest.mark.asyncio
async def test_grep_falls_back_to_python_when_ripgrep_cannot_start(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, call
) -> None:
    """The resolved rg is cached; one removed since (antivirus) must not break grep."""
    monkeypatch.setattr(local_files, "ripgrep_path", lambda: str(tmp_path / "gone" / "rg"))
    (tmp_path / "a.txt").write_bytes(b"needle\n")

    assert await call("grep", pattern="needle") == (
        f"Files containing 'needle':\n  {(tmp_path / 'a.txt').resolve()}"
    )


def test_ripgrep_path_is_resolved_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fresh_ripgrep_path
) -> None:
    lookups: list[str] = []
    monkeypatch.setattr(
        local_files.shutil, "which", lambda name: lookups.append(name) or "/usr/bin/rg"
    )

    assert fresh_ripgrep_path() == fresh_ripgrep_path() == "/usr/bin/rg"
    assert lookups == ["rg"]


def test_the_runtime_environment_ships_ripgrep() -> None:
    """The cairnly-ripgrep wheel is installed with the runtime, next to its interpreter."""
    bundled = bundled_bin.bundled_script(bundled_bin.script_names("rg", os.name))

    assert bundled is not None, "cairnly-ripgrep is not installed; run `uv sync`"
    version = subprocess.run([str(bundled), "--version"], capture_output=True, check=True)
    assert version.stdout.startswith(b"ripgrep ")


@pytest.mark.skipif(os.name == "nt", reason="POSIX permission bits")
@pytest.mark.asyncio
async def test_unreadable_file_errors_are_reported(tmp_path: Path, call) -> None:
    target = tmp_path / "locked.txt"
    target.write_bytes(b"secret\n")
    target.chmod(0)
    try:
        if os.access(target, os.R_OK):
            pytest.skip("running with privileges that ignore permission bits")
        assert await call("read", path="locked.txt") == (
            "Error: Permission denied for 'locked.txt'"
        )
        assert await call("edit", path="locked.txt", old_string="secret", new_string="x") == (
            "Error: Permission denied for 'locked.txt'"
        )
    finally:
        target.chmod(0o644)
