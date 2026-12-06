"""Building the runtime child's command line and environment, and launching it."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import structlog

from local_runtime.cli import lock_records, runtime_logs
from local_runtime.runtime.log_files import LOGS_PREPARED_ENV
from local_runtime.settings import VARIANT, RuntimeSettings

# Keep the pre-split logger name.
logger = structlog.get_logger("local_runtime.cli")


def _log_interpreter_isolation() -> None:
    """Warn when the packaged runtime is running outside isolated mode.

    PyApp launches the image with ``-I`` and every Python spawn the runtime makes
    goes through ``_runtime_interpreter_argv``, so a packaged interpreter without
    ``-I`` means a spawn site regressed. Source checkouts run from a venv and are
    not checked.
    """
    if not _is_packaged_runtime():
        return
    from local_runtime import env_isolation

    report = env_isolation.isolation_report()
    if report["isolated"]:
        logger.debug("Interpreter isolation verified", **report)
        return
    logger.warning(
        "Runtime interpreter is NOT isolated from user Python state",
        **report,
        hint="A package under the user site-packages directory can shadow a "
             "bundled dependency and prevent the runtime from starting.",
    )


def _report_runtime_import_failure(exc: ImportError) -> None:
    """Log a packaged runtime's startup ImportError and name a shadowing copy.

    A bundled dependency shadowed by a copy outside the image otherwise surfaces
    only as a bare "runtime_start_failed". The caller re-raises ``exc``; this
    never raises itself, so a failing diagnostic cannot replace the real error.
    """
    if not _is_packaged_runtime():
        return
    try:
        from local_runtime import env_isolation

        explanation = env_isolation.describe_import_failure(exc)
        logger.error(
            "Runtime import failed",
            error=str(exc),
            isolation=env_isolation.isolation_report(),
            explanation=explanation,
        )
        if explanation is not None:
            exc.add_note(explanation)
    except Exception as diagnostic_error:  # diagnostics must not mask exc
        logger.warning("Runtime import diagnostics failed", error=repr(diagnostic_error))


def _is_packaged_runtime() -> bool:
    """Whether this interpreter is the shipped PyApp image.

    The launcher injects ``PYAPP`` (see ``build-runtime-pyapp.mjs``), and the same
    marker is already the packaged/legacy discriminator elsewhere in this module.
    A source checkout instead runs from ``uv`` with an explicit ``PYTHONPATH`` and
    must keep it.
    """
    from local_runtime import env_isolation

    return env_isolation.is_packaged_runtime()


def _runtime_interpreter_argv() -> list[str]:
    """Argv that runs ``local_runtime`` on this interpreter, isolated.

    PyApp starts the image with ``-I`` (``PYAPP__PYTHON_ISOLATION_FLAG``), but a
    spawn that invokes ``sys.executable`` directly bypasses that. The image is a
    full-isolation distribution copy, not a venv, so without the flag the user
    site-packages (``%APPDATA%\\Python\\...``, ``~/.local/...``) lands on
    ``sys.path`` and a stale user-installed package shadows the bundled one.

    The packaged image therefore gets the same ``-I``. ``-I`` implies ``-E``, so
    ``-u`` and ``-X utf8`` stand in for ``PYTHONUNBUFFERED`` and ``PYTHONUTF8``.
    A source checkout needs ``PYTHONPATH`` to locate ``local_runtime`` and the
    SDK, so it gets ``-s`` (no user site) and ``-P`` (no cwd entry) instead.
    """
    if _is_packaged_runtime():
        return [sys.executable, "-I", "-u", "-X", "utf8", "-m", "local_runtime"]
    return [sys.executable, "-P", "-s", "-m", "local_runtime"]


def _runtime_child_env(settings: RuntimeSettings) -> dict[str, str]:
    """Environment for a Python child of the runtime.

    Isolation itself comes from ``_runtime_interpreter_argv``. ``PYTHONNOUSERSITE``
    additionally keeps the user site off any Python the child starts in turn.
    """
    child_env = {**os.environ, "PYTHONNOUSERSITE": "1", "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
    if settings.scope_user_id:
        child_env["SCOPE_USER_ID"] = settings.scope_user_id
    return child_env


def _launch_runtime(settings: RuntimeSettings, *, reload: bool) -> subprocess.Popen:
    """Launch the serving worker without inheriting the CLI's output pipes."""
    runtime_logs._prepare_runtime_log_files(settings)
    command = [*_runtime_command_args(current_interpreter=True), "serve", "--require-auth"]
    if settings.scope_user_id:
        command += ["--user-id", settings.scope_user_id]
    if reload:
        command.append("--reload")
    child_env = _runtime_child_env(settings)
    # This launcher began the start's log files; the serve child must not again.
    child_env[LOGS_PREPARED_ENV] = "1"
    with settings.runtime_log_path.open("ab") as output:
        child = subprocess.Popen(
            command,
            stdin=subprocess.DEVNULL,
            stdout=output,
            stderr=output,
            env=child_env,
            close_fds=True,
            start_new_session=sys.platform != "win32",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0,
        )
    # Preserve the launch identity even before serve imports and publishes its
    # port. A foreground deadline must not make a second ensure launch a duplicate.
    lock_records._write_lock(settings.lock_path.with_suffix(".launch.json"), child.pid, 0,
                reload=reload, scope_user_id=settings.scope_user_id, db_path=settings.db_path)
    return child


def _runtime_command_args(*, current_interpreter: bool = False) -> list[str]:
    if current_interpreter:
        # A source or packaged CLI must launch its own installed code, even if
        # PATH contains another channel or version of the runtime command.
        return _runtime_interpreter_argv()

    explicit_path = os.environ.get("CAIRNLY_RUNTIME_COMMAND_PATH")
    if explicit_path:
        path = Path(explicit_path).expanduser()
        if path.exists() and os.access(path, os.X_OK):
            return [str(path)]

    if sys.argv:
        current = Path(sys.argv[0]).expanduser()
        if current.exists() and os.access(current, os.X_OK) and current.name.startswith("cairnly-local-runtime"):
            return [str(current)]

    command_names = [
        os.environ.get("CAIRNLY_RUNTIME_COMMAND"),
        VARIANT.get("runtimeCommand", "cairnly-local-runtime"),
        "cairnly-local-runtime",
    ]
    for command_name in command_names:
        if not command_name:
            continue
        resolved = shutil.which(command_name)
        if resolved:
            return [resolved]

    return _runtime_interpreter_argv()
