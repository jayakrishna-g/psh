"""atomic_replace -- Windows-safe retry wrapper around os.replace.

The retry/cleanup branches never fire on Linux CI in normal operation, so
these tests monkeypatch os.replace to simulate the transient Windows
PermissionError (WinError 5/32) raised when an AV scanner / indexer holds a
handle during the rename.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from local_runtime.persistence.files import atomic as atomic_mod
from local_runtime.persistence.files.atomic import (
    atomic_replace,
    unlink_with_retry,
)


def _write(path: Path, text: str) -> Path:
    path.write_text(text, encoding="utf-8")
    return path


def test_success_first_attempt(tmp_path: Path) -> None:
    src = _write(tmp_path / "src.tmp", "hello")
    dst = tmp_path / "dst.json"
    atomic_replace(src, dst)
    assert dst.read_text(encoding="utf-8") == "hello"
    assert not src.exists()  # renamed away


def test_retries_then_succeeds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    src = _write(tmp_path / "src.tmp", "payload")
    dst = tmp_path / "dst.json"

    real_replace = os.replace
    calls = {"n": 0}

    def flaky(a: object, b: object) -> None:
        calls["n"] += 1
        if calls["n"] < 3:
            raise PermissionError(5, "Access is denied")
        real_replace(a, b)

    monkeypatch.setattr(atomic_mod.os, "replace", flaky)
    # Keep the test fast: no real sleeping between attempts.
    monkeypatch.setattr(atomic_mod.time, "sleep", lambda _s: None)

    atomic_replace(src, dst)
    assert calls["n"] == 3
    assert dst.read_text(encoding="utf-8") == "payload"


def test_persistent_permission_error_reraises_and_preserves_src(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src = _write(tmp_path / "src.tmp", "keepme")
    dst = tmp_path / "dst.json"

    def always_denied(_a: object, _b: object) -> None:
        raise PermissionError(32, "The process cannot access the file")

    monkeypatch.setattr(atomic_mod.os, "replace", always_denied)
    monkeypatch.setattr(atomic_mod.time, "sleep", lambda _s: None)

    with pytest.raises(PermissionError):
        atomic_replace(src, dst, attempts=3)

    # The helper must NOT delete the caller's temp file (fixed-name callers may
    # share it); a failed replace leaves src in place, dst untouched.
    assert src.exists()
    assert src.read_text(encoding="utf-8") == "keepme"
    assert not dst.exists()


def test_non_permission_oserror_propagates_without_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src = tmp_path / "src.tmp"  # intentionally not created
    dst = tmp_path / "dst.json"

    calls = {"n": 0}

    def missing_src(_a: object, _b: object) -> None:
        calls["n"] += 1
        raise FileNotFoundError(2, "No such file")

    monkeypatch.setattr(atomic_mod.os, "replace", missing_src)
    monkeypatch.setattr(atomic_mod.time, "sleep", lambda _s: None)

    with pytest.raises(FileNotFoundError):
        atomic_replace(src, dst, attempts=5)
    assert calls["n"] == 1  # no retry for non-PermissionError


def test_unlink_retries_transient_windows_permission_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = _write(tmp_path / "stale.tmp", "payload")
    real_unlink = os.unlink
    calls = 0

    def flaky(target: object) -> None:
        nonlocal calls
        calls += 1
        if calls < 3:
            raise PermissionError(5, "Access is denied")
        real_unlink(target)

    monkeypatch.setattr(atomic_mod.os, "unlink", flaky)
    monkeypatch.setattr(atomic_mod.time, "sleep", lambda _delay: None)

    unlink_with_retry(path, missing_ok=True)

    assert calls == 3
    assert not path.exists()


def test_unlink_missing_ok_does_not_retry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls = 0

    def missing(_target: object) -> None:
        nonlocal calls
        calls += 1
        raise FileNotFoundError(2, "No such file")

    monkeypatch.setattr(atomic_mod.os, "unlink", missing)

    unlink_with_retry(tmp_path / "missing.tmp", missing_ok=True)

    assert calls == 1
