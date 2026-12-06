"""Runtime isolation self-check and shadowed-dependency diagnostics."""

from __future__ import annotations

import ntpath
import os
import sys

import pytest
from local_runtime import env_isolation


def _cannot_import(name: str, path: str | None) -> ImportError:
    return ImportError(f"cannot import name 'X' from '{name}'", name=name, path=path)


def test_isolation_report_reflects_the_running_interpreter() -> None:
    report = env_isolation.isolation_report()
    assert set(report) == {"isolated", "no_user_site", "user_site_enabled", "user_site"}
    assert report["isolated"] is False  # pytest does not run with -I


def test_import_from_outside_the_prefix_is_explained() -> None:
    user_copy = "/home/u/.local/lib/python3.12/site-packages/anthropic/__init__.py"
    explanation = env_isolation.describe_import_failure(
        _cannot_import("anthropic", user_copy), prefixes=("/app/pyapp",)
    )
    assert explanation is not None
    assert "'anthropic'" in explanation
    assert user_copy in explanation


def test_shadowing_is_found_behind_a_reraised_import_error() -> None:
    """pydantic_ai turns the real error into "Please install the `anthropic`
    package"; the shadowing copy is only visible on ``__cause__``."""
    user_copy = "/home/u/.local/lib/python3.12/site-packages/anthropic/__init__.py"
    try:
        try:
            raise _cannot_import("anthropic", user_copy)
        except ImportError as original:
            raise ImportError("Please install the `anthropic` package") from original
    except ImportError as reraised:
        explanation = env_isolation.describe_import_failure(reraised, prefixes=("/app/pyapp",))
    assert explanation is not None and user_copy in explanation


def test_import_from_inside_the_bundle_is_not_blamed_on_shadowing() -> None:
    bundled = "/app/pyapp/lib/python3.12/site-packages/anthropic/__init__.py"
    assert env_isolation.describe_import_failure(
        _cannot_import("anthropic", bundled), prefixes=("/app/pyapp",)
    ) is None


def test_missing_module_is_not_blamed_on_shadowing() -> None:
    exc = ModuleNotFoundError("No module named 'cairnly_nonexistent_mod'", name="cairnly_nonexistent_mod")
    assert env_isolation.describe_import_failure(exc, prefixes=("/app/pyapp",)) is None


def test_non_import_errors_are_ignored() -> None:
    assert env_isolation.describe_import_failure(RuntimeError("boom"), prefixes=("/app",)) is None


def test_windows_user_site_copy_is_explained(monkeypatch: pytest.MonkeyPatch) -> None:
    """The production incident: the image lives under LocalAppData, the stray
    copy under Roaming. Classification must not depend on the POSIX layout."""
    monkeypatch.setattr(env_isolation, "_path", ntpath)
    prefix = r"C:\Users\u\AppData\Local\cairnly\pyapp\python"
    stray = r"C:\Users\u\AppData\Roaming\Python\Python312\site-packages\anthropic\__init__.py"
    explanation = env_isolation.describe_import_failure(_cannot_import("anthropic", stray), prefixes=(prefix,))
    assert explanation is not None and stray in explanation


def test_windows_bundle_copy_is_case_insensitive(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(env_isolation, "_path", ntpath)
    prefix = r"C:\Users\u\AppData\Local\cairnly\pyapp\python"
    bundled = r"c:\users\u\appdata\local\cairnly\pyapp\python\Lib\site-packages\anthropic\__init__.py"
    assert env_isolation.describe_import_failure(_cannot_import("anthropic", bundled), prefixes=(prefix,)) is None


def test_windows_other_drive_is_outside_the_prefix(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(env_isolation, "_path", ntpath)
    stray = r"D:\py\site-packages\anthropic\__init__.py"
    assert env_isolation.describe_import_failure(
        _cannot_import("anthropic", stray), prefixes=(r"C:\cairnly\python",)
    ) is not None


def test_user_path_drops_the_runtime_bin_dir_when_packaged(monkeypatch: pytest.MonkeyPatch) -> None:
    """PyApp prepends the image's bin dir; the user's own entries keep their order."""
    monkeypatch.setenv("PYAPP", "1")
    path = "/app/pyapp/bin:/Users/u/.pyenv/shims:/opt/homebrew/bin:/app/pyapp/bin/:/usr/bin"
    assert env_isolation.user_path(path, bin_dirs=("/app/pyapp/bin",)) == (
        "/Users/u/.pyenv/shims:/opt/homebrew/bin:/usr/bin"
    )


def test_user_path_defaults_to_the_running_interpreter_dir(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PYAPP", "1")
    bin_dir = os.path.dirname(sys.executable)
    assert bin_dir not in env_isolation.user_path(f"{bin_dir}{os.pathsep}/usr/bin").split(os.pathsep)


def test_user_path_is_untouched_in_a_source_checkout(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PYAPP", raising=False)
    path = "/repo/.venv/bin:/usr/bin"
    assert env_isolation.user_path(path, bin_dirs=("/repo/.venv/bin",)) == path


def test_user_path_drops_python_dir_and_scripts_on_windows(monkeypatch: pytest.MonkeyPatch) -> None:
    """Windows full isolation prepends both ``<python_dir>`` and ``<python_dir>\\Scripts``."""
    monkeypatch.setattr(env_isolation, "_path", ntpath)
    monkeypatch.setenv("PYAPP", "1")
    py = r"C:\Users\u\AppData\Local\pyapp\data\cairnly-local-runtime\1\26.917.4"
    path = rf"{py};{py}\Scripts;C:\Windows\system32;C:\Python312"
    assert env_isolation.user_path(path, bin_dirs=(py, py + r"\Scripts")) == r"C:\Windows\system32;C:\Python312"
    lowered = path.replace(r"C:\Users", r"c:\users")
    assert env_isolation.user_path(lowered, bin_dirs=(py, py + r"\Scripts")) == r"C:\Windows\system32;C:\Python312"


def test_find_spec_errors_do_not_escape_the_diagnostic(monkeypatch: pytest.MonkeyPatch) -> None:
    """find_spec imports parent packages; their errors must not out-raise the
    ImportError being explained."""
    def exploding_find_spec(_name):
        raise RuntimeError("parent package __init__ failed")

    monkeypatch.setattr(env_isolation.importlib.util, "find_spec", exploding_find_spec)
    exc = ModuleNotFoundError("No module named 'pkg.mod'", name="pkg.mod")
    assert env_isolation.describe_import_failure(exc, prefixes=("/app/pyapp",)) is None
