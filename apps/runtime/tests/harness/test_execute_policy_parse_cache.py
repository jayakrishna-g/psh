"""The shfmt parse cache behind the execute permission check.

Every uncached parse spawns ``shfmt`` (about 30 ms on Windows) synchronously
on the runtime's event loop. One ``PermissionEvaluator.evaluate("execute")``
used to parse the same command four times, costing about 110 ms per shell
command.
"""

from __future__ import annotations

import subprocess
import sys
import uuid
from pathlib import Path

import pytest
from local_runtime.harness import execute_policy
from local_runtime.harness.permissions import PermissionEvaluator


@pytest.fixture
def shfmt_spawns(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Record the command text of every ``shfmt`` subprocess."""
    spawned: list[str] = []
    real_run = subprocess.run

    def counting_run(*args, **kwargs):
        argv = args[0] if args else kwargs.get("args")
        if argv and "shfmt" in Path(str(argv[0])).name.lower():
            spawned.append(kwargs.get("input", ""))
        return real_run(*args, **kwargs)

    monkeypatch.setattr(subprocess, "run", counting_run)
    return spawned


def test_evaluate_parses_each_distinct_command_once(
    tmp_path: Path, shfmt_spawns: list[str]
) -> None:
    evaluator = PermissionEvaluator(rules=[], workspace_root=str(tmp_path))
    evaluator.evaluate("execute", {"command": "ls"})  # builds operator tables
    # Unique text so a cache entry from another test cannot hide a spawn.
    command = f"git log -n 1 --grep {uuid.uuid4().hex}"
    shfmt_spawns.clear()

    first = evaluator.evaluate("execute", {"command": command})
    assert shfmt_spawns == [command]

    second = evaluator.evaluate("execute", {"command": command})
    assert shfmt_spawns == [command]  # served from the cache
    assert second == first


def test_cached_ast_is_not_shared_between_callers() -> None:
    module = execute_policy._load_safecmd_bashxtract()
    command = f"echo {uuid.uuid4().hex}"
    first = module.parse_bash(command)
    first["Stmts"].clear()

    second = module.parse_bash(command)
    assert second["Stmts"], "a caller's mutation leaked into the cache"


def test_parse_errors_are_not_cached(shfmt_spawns: list[str]) -> None:
    module = execute_policy._load_safecmd_bashxtract()
    broken = f"echo ( {uuid.uuid4().hex}"
    for _ in range(2):
        with pytest.raises(ValueError):
            module.parse_bash(broken, shfmt=execute_policy._locate_shfmt())
    assert shfmt_spawns == [broken, broken]


@pytest.mark.parametrize(
    ("os_name", "interpreter", "binary"),
    [
        ("posix", "venv/bin/python", "venv/bin/shfmt"),  # POSIX venv
        ("nt", "venv/Scripts/python.exe", "venv/Scripts/shfmt.exe"),  # Windows venv
        ("nt", "pyapp/python.exe", "pyapp/Scripts/shfmt.exe"),  # packaged runtime
    ],
)
def test_bundled_shfmt_is_found_for_each_install_layout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    os_name: str,
    interpreter: str,
    binary: str,
) -> None:
    (tmp_path / binary).parent.mkdir(parents=True, exist_ok=True)
    (tmp_path / binary).write_bytes(b"")
    # Probe as the layout's platform, whatever the host runner is.
    names = execute_policy._shfmt_bin_names(os_name)
    monkeypatch.setattr(execute_policy, "_shfmt_bin_names", lambda _os_name: names)
    monkeypatch.setattr(sys, "executable", str(tmp_path / interpreter))

    assert execute_policy._bundled_shfmt() == tmp_path / binary


def test_bundled_shfmt_is_none_when_absent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "executable", str(tmp_path / "python.exe"))
    assert execute_policy._bundled_shfmt() is None
