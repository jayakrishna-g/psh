"""Tests run against a throwaway home folder, never the developer's own."""

from __future__ import annotations

import os
import pwd
from pathlib import Path

from local_runtime import settings


def _account_home() -> Path:
    return Path(pwd.getpwuid(os.getuid()).pw_dir)


def test_a_test_never_sees_the_accounts_own_home() -> None:
    assert Path.home() != _account_home()
    assert Path("~/.psh").expanduser().parent == Path.home()


def test_runtime_data_resolves_inside_the_tests_home() -> None:
    assert settings.data_dir().is_relative_to(Path.home())
    assert settings.psh_home().is_relative_to(Path.home())


def test_each_test_gets_a_fresh_home(tmp_path: Path) -> None:
    # Written by one test, a file in the home must not reach the next.
    marker = Path.home() / ".psh" / "permissions.json"
    assert not marker.exists()
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text("{}")


def test_and_the_next_one_starts_empty() -> None:
    assert not (Path.home() / ".psh" / "permissions.json").exists()
