"""The runtime's own Python spawns must run the interpreter isolated.

PyApp launches the image with ``-I``, but ``_launch_runtime`` (the re-exec'd
worker) and ``_spawn_detached_windows`` start ``sys.executable`` themselves. The
image is a full-isolation distribution copy, not a venv, so without a flag the
user site-packages is on ``sys.path`` and a stale user-installed package (e.g. an
old ``anthropic``) shadows the bundle's pinned version.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from local_runtime.cli import discovery, launching, serving
from local_runtime.settings import RuntimeSettings

PACKAGED_ARGV = [sys.executable, "-I", "-u", "-X", "utf8", "-m", "local_runtime"]
SOURCE_ARGV = [sys.executable, "-P", "-s", "-m", "local_runtime"]


def _make_settings(tmp_path: Path, *, scope_user_id: str = "test-user") -> RuntimeSettings:
    return RuntimeSettings(
        api_gateway_url="http://mock-gateway:8000",
        supabase_url="http://mock-auth:5003",
        default_user_id="test-user",
        default_user_email=None,
        default_cwd=tmp_path,
        db_path=tmp_path / "test.db",
        lock_path=tmp_path / "runtime.lock",
        scope_user_id=scope_user_id,
    )


def test_packaged_reexec_runs_isolated_like_pyapp(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PYAPP", "/Applications/Cairnly.app/runtime")
    assert launching._runtime_command_args(current_interpreter=True) == PACKAGED_ARGV


def test_source_reexec_keeps_pythonpath_but_drops_user_site(monkeypatch: pytest.MonkeyPatch) -> None:
    """``-I`` would imply ``-E`` and lose the PYTHONPATH a source checkout needs."""
    monkeypatch.delenv("PYAPP", raising=False)
    assert launching._runtime_command_args(current_interpreter=True) == SOURCE_ARGV


def test_command_fallback_is_isolated_too(monkeypatch: pytest.MonkeyPatch) -> None:
    """The detached Windows spawn resolves via the non-current branch; when no
    runtime command is found it falls back to the interpreter, which must carry
    the same flags."""
    monkeypatch.setenv("PYAPP", "1")
    monkeypatch.delenv("CAIRNLY_RUNTIME_COMMAND_PATH", raising=False)
    monkeypatch.delenv("CAIRNLY_RUNTIME_COMMAND", raising=False)
    monkeypatch.setattr(sys, "argv", ["/nonexistent/__main__.py"])
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    assert launching._runtime_command_args() == PACKAGED_ARGV


def test_launch_runtime_spawns_the_isolated_argv(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    settings = _make_settings(tmp_path)
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("PYAPP", "1")
    captured: dict[str, object] = {}

    class FakePopen:
        def __init__(self, cmd: list[str], **kwargs: object) -> None:
            captured["cmd"] = cmd
            captured["env"] = kwargs["env"]
            self.pid = 5150

    monkeypatch.setattr(subprocess, "Popen", FakePopen)

    launching._launch_runtime(settings, reload=False)

    assert captured["cmd"][: len(PACKAGED_ARGV)] == PACKAGED_ARGV
    assert captured["env"]["PYTHONNOUSERSITE"] == "1"


def test_spawn_detached_windows_child_disables_user_site(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("PYAPP", "1")
    settings = _make_settings(tmp_path, scope_user_id="scoped-user")
    captured: dict[str, object] = {}

    class FakePopen:
        def __init__(self, cmd: list[str], **kwargs: object) -> None:
            captured["env"] = kwargs["env"]
            self.pid = 4321
            settings.lock_path.write_text(
                json.dumps({"pid": 4321, "port": 5599, "version": "9.9.9", "token": "tok-abc"}),
                encoding="utf-8",
            )

    monkeypatch.setattr(subprocess, "Popen", FakePopen)
    monkeypatch.setattr(launching, "_runtime_command_args", lambda: ["cairnly-local-runtime"])

    serving._spawn_detached_windows(settings, port=None, require_auth=True)

    assert captured["env"]["PYTHONNOUSERSITE"] == "1"
    assert captured["env"]["PYTHONUTF8"] == "1"


def test_isolation_check_is_silent_for_a_source_checkout(monkeypatch: pytest.MonkeyPatch) -> None:
    """A venv run is not the packaged image; warning there would be noise."""
    monkeypatch.delenv("PYAPP", raising=False)
    warnings: list[str] = []
    monkeypatch.setattr(launching.logger, "warning", lambda msg, **_kw: warnings.append(msg))
    launching._log_interpreter_isolation()
    assert warnings == []


def test_isolation_check_warns_for_an_unisolated_packaged_interpreter(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PYAPP", "1")
    warnings: list[str] = []
    monkeypatch.setattr(launching.logger, "warning", lambda msg, **_kw: warnings.append(msg))
    # The test interpreter is not running with -I.
    launching._log_interpreter_isolation()
    assert warnings == ["Runtime interpreter is NOT isolated from user Python state"]


SHADOW_COPY = "/home/u/.local/lib/python3.12/site-packages/local_runtime/main.py"


def _capture_logs(monkeypatch: pytest.MonkeyPatch) -> dict[str, list[tuple[str, dict]]]:
    seen: dict[str, list[tuple[str, dict]]] = {"error": [], "warning": []}
    for level in seen:
        monkeypatch.setattr(launching.logger, level, lambda msg, _lvl=level, **kw: seen[_lvl].append((msg, kw)))
    return seen


def test_import_failure_report_names_the_shadowing_copy(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PYAPP", "1")
    logs = _capture_logs(monkeypatch)
    exc = ImportError("cannot import name 'create_runtime_app'", name="local_runtime.main", path=SHADOW_COPY)

    launching._report_runtime_import_failure(exc)

    assert [msg for msg, _ in logs["error"]] == ["Runtime import failed"]
    assert SHADOW_COPY in logs["error"][0][1]["explanation"]
    assert "isolated" in logs["error"][0][1]["isolation"]
    assert any(SHADOW_COPY in note for note in exc.__notes__)


def test_import_failure_report_is_silent_in_a_source_checkout(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PYAPP", raising=False)
    logs = _capture_logs(monkeypatch)
    exc = ImportError("boom", name="local_runtime.main", path=SHADOW_COPY)

    launching._report_runtime_import_failure(exc)

    assert logs == {"error": [], "warning": []}
    assert not getattr(exc, "__notes__", None)


def test_import_failure_report_never_masks_the_original_error(monkeypatch: pytest.MonkeyPatch) -> None:
    """A diagnostic that blows up must not replace the ImportError being reported."""
    from local_runtime import env_isolation

    monkeypatch.setenv("PYAPP", "1")
    logs = _capture_logs(monkeypatch)

    def broken(_exc):
        raise RuntimeError("diagnostic bug")

    monkeypatch.setattr(env_isolation, "describe_import_failure", broken)
    exc = ImportError("boom", name="local_runtime.main", path=SHADOW_COPY)

    launching._report_runtime_import_failure(exc)  # must not raise

    assert [msg for msg, _ in logs["warning"]] == ["Runtime import diagnostics failed"]
    assert not getattr(exc, "__notes__", None)


def test_serve_reports_and_reraises_a_shadowed_import(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Wiring: the packaged serve() path attaches the note and still re-raises."""
    import sys
    import types
    from types import SimpleNamespace

    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("PYAPP", "1")
    settings = _make_settings(tmp_path)
    monkeypatch.setattr(serving, "_acquire_runtime_start_lock", lambda _s: SimpleNamespace(release=lambda: None))
    monkeypatch.setattr(discovery, "_runtime_status", lambda _s: {})
    monkeypatch.setattr(launching, "_log_interpreter_isolation", lambda: None)
    shadowed = types.ModuleType("local_runtime.main")
    shadowed.__file__ = SHADOW_COPY  # a copy without create_runtime_app
    monkeypatch.setitem(sys.modules, "local_runtime.main", shadowed)
    logs = _capture_logs(monkeypatch)

    with pytest.raises(ImportError) as raised:
        serving.serve(settings)

    assert any(SHADOW_COPY in note for note in raised.value.__notes__)
    assert [msg for msg, _ in logs["error"]] == ["Runtime import failed"]
    assert not settings.lock_path.exists(), "the published lock must still be removed"
