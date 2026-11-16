"""End-to-end proof that the re-exec argv keeps the user site off ``sys.path``.

The production bug: the runtime re-exec'd ``sys.executable`` without PyApp's
``-I``. The image is a full-isolation distribution copy, not a venv, so the user
site-packages shadowed a bundled package (``anthropic``) and the daemon died at
import.

The test interpreter is a venv (user site already off), so these tests run the
venv's *base* interpreter — a standalone CPython, the same shape as the PyApp
copy — with a sandboxed home whose user site holds a stub ``pip``. ``pip`` is the
one third-party package a standalone CPython ships in its own site-packages, so it
plays the role of the bundled dependency.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest
from local_runtime.cli import launching

BASE_PYTHON = getattr(sys, "_base_executable", sys.executable)
PROBE = "import pip, site; print(site.ENABLE_USER_SITE); print(pip.__file__)"


def _sandbox_env(home: Path) -> dict[str, str]:
    """Host env pointed at a throwaway home, with no isolation help from env."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON") and k != "VIRTUAL_ENV"}
    env["HOME"] = str(home)
    env["APPDATA"] = str(home / "AppData" / "Roaming")
    return env


def _run(argv_flags: list[str], env: dict[str, str]) -> tuple[str, str]:
    out = subprocess.run(
        [BASE_PYTHON, *argv_flags, "-c", PROBE],
        env=env, capture_output=True, text=True, check=True, timeout=60,
    ).stdout.splitlines()
    return out[0], out[1]


@pytest.fixture
def shadowing_user_site(tmp_path: Path) -> tuple[dict[str, str], Path]:
    env = _sandbox_env(tmp_path)
    user_site = Path(subprocess.run(
        [BASE_PYTHON, "-c", "import site; print(site.getusersitepackages())"],
        env=env, capture_output=True, text=True, check=True, timeout=60,
    ).stdout.strip())
    stub = user_site / "pip" / "__init__.py"
    stub.parent.mkdir(parents=True)
    stub.write_text("# stale user-site copy\n", encoding="utf-8")
    return env, stub


def test_unflagged_interpreter_is_shadowed_by_the_user_site(shadowing_user_site) -> None:
    """Control: the pre-fix argv (``python -m``) loads the user-site copy, so the
    fixture really reproduces the bug."""
    env, stub = shadowing_user_site
    user_site_enabled, pip_file = _run([], env)
    assert user_site_enabled == "True"
    assert Path(pip_file) == stub


@pytest.mark.parametrize("packaged", [True, False], ids=["packaged", "source"])
def test_reexec_argv_ignores_the_user_site(shadowing_user_site, monkeypatch, packaged: bool) -> None:
    env, stub = shadowing_user_site
    if packaged:
        monkeypatch.setenv("PYAPP", "1")
    else:
        monkeypatch.delenv("PYAPP", raising=False)
    argv = launching._runtime_interpreter_argv()
    assert argv[-2:] == ["-m", "local_runtime"]

    user_site_enabled, pip_file = _run(argv[1:-2], env)

    assert user_site_enabled == "False"
    assert Path(pip_file) != stub
