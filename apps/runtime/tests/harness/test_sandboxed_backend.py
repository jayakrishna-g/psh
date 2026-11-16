"""Absolute glob patterns in the native file tools."""

from __future__ import annotations

from pathlib import Path

from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.file_paths import split_absolute_pattern as _split_absolute_pattern


def test_split_returns_none_for_relative_pattern() -> None:
    assert _split_absolute_pattern("**/*.py") is None
    assert _split_absolute_pattern("src/*.ts") is None


def test_split_separates_base_and_tail_for_absolute_pattern() -> None:
    base, tail = _split_absolute_pattern("/Users/x/repo/**/*.py")
    assert base == "/Users/x/repo"
    assert tail == "**/*.py"


def test_split_handles_pattern_with_no_glob_chars() -> None:
    base, tail = _split_absolute_pattern("/Users/x/repo/README.md")
    assert base == "/Users/x/repo/README.md"
    assert tail == ""


def test_split_handles_root_level_pattern() -> None:
    base, tail = _split_absolute_pattern("/**/foo.py")
    assert base == "/"
    assert tail == "**/foo.py"


def _names(matches: list[dict]) -> set[str]:
    return {Path(m["path"]).name for m in matches}


def test_glob_info_accepts_absolute_pattern(tmp_path: Path) -> None:
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "a.py").write_text("x")
    (tmp_path / "pkg" / "b.txt").write_text("y")

    backend = SandboxedLocalBackend(
        root_dir=str(tmp_path),
        allowed_directories=[str(tmp_path)],
    )
    # Absolute pattern that used to raise NotImplementedError.
    matches = backend.files.glob_info(f"{tmp_path}/pkg/**/*.py")
    assert _names(matches) == {"a.py"}


def test_glob_info_still_accepts_relative_pattern(tmp_path: Path) -> None:
    (tmp_path / "c.py").write_text("z")
    backend = SandboxedLocalBackend(
        root_dir=str(tmp_path),
        allowed_directories=[str(tmp_path)],
    )
    matches = backend.files.glob_info("*.py")
    assert any(Path(m["path"]).name == "c.py" for m in matches)


def test_grep_accepts_absolute_glob(tmp_path: Path) -> None:
    (tmp_path / "x.py").write_text("hello\nTODO: fix\n")
    (tmp_path / "y.txt").write_text("TODO: skip\n")

    backend = SandboxedLocalBackend(
        root_dir=str(tmp_path),
        allowed_directories=[str(tmp_path)],
    )
    matches = backend.files.grep_raw("TODO", glob=f"{tmp_path}/*.py")
    # Python fallback returns list[dict]; ripgrep returns the same shape.
    assert isinstance(matches, list)
    assert len(matches) == 1
    assert matches[0]["path"].endswith("x.py")
