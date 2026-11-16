"""Finding the native binaries the runtime ships as wheel scripts (shfmt, rg).

Layouts are built in ``tmp_path`` and the interpreter path is pointed at them,
so the Windows layouts are checked on every host.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.harness import bundled_bin
from local_runtime.harness.bundled_bin import bundled_script, script_names


def test_script_names_probe_the_platform_binary() -> None:
    """Pins the mapping itself: dropping ``.exe`` hides every binary on Windows."""
    assert script_names("rg", "nt") == ("rg.exe", "rg")
    assert script_names("rg", "posix") == ("rg",)


@pytest.mark.parametrize(
    ("interpreter", "script", "names"),
    [
        # A POSIX venv, and the packaged runtime on macOS/Linux.
        ("venv/bin/python3", "venv/bin/rg", ("rg",)),
        # A Windows venv: the interpreter is in Scripts/ itself.
        ("venv/Scripts/python.exe", "venv/Scripts/rg.exe", ("rg.exe", "rg")),
        # The packaged runtime on Windows: Scripts/ is below python.exe.
        ("image/python.exe", "image/Scripts/rg.exe", ("rg.exe", "rg")),
    ],
)
def test_bundled_script_finds_each_install_layout(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    interpreter: str,
    script: str,
    names: tuple[str, ...],
) -> None:
    (tmp_path / script).parent.mkdir(parents=True, exist_ok=True)
    (tmp_path / script).write_bytes(b"")
    monkeypatch.setattr(bundled_bin.sys, "executable", str(tmp_path / interpreter))

    assert bundled_script(names) == tmp_path / script


def test_bundled_script_prefers_the_interpreter_dir_and_the_first_name(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    for name in ("rg", "rg.exe", "Scripts/rg.exe"):
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_bytes(b"")
    monkeypatch.setattr(bundled_bin.sys, "executable", str(tmp_path / "python.exe"))

    assert bundled_script(("rg.exe", "rg")) == tmp_path / "rg.exe"


def test_bundled_script_ignores_directories_and_reports_none(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    (tmp_path / "rg").mkdir()
    monkeypatch.setattr(bundled_bin.sys, "executable", str(tmp_path / "python3"))

    assert bundled_script(("rg",)) is None
