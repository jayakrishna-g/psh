"""Runtime log files, uvicorn log config, and redacted failure diagnostics."""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

from local_runtime.runtime.log_files import (
    MAX_LOG_BYTES,
    QuietProbeAccessFilter,
    current_log_files,
    start_new_log_files,
    write_start_line,
)
from local_runtime.settings import RuntimeSettings
from local_runtime.version import get_runtime_version

REMOTE_RUNTIME_DIAGNOSTIC_TAIL_BYTES = 32 * 1024
_REMOTE_RUNTIME_DIAGNOSTIC_LOG_NAMES = ("runtime.log", "server.log", "access.log")


def _runtime_log_file(settings: RuntimeSettings, name: str) -> Path:
    return settings.runtime_log_path.parent / name


def _redact_runtime_diagnostic(content: str) -> str:
    """Remove credentials before remote diagnostics leave the SSH host."""
    secret_key = (
        r"(?:api[_-]?key|access[_-]?token|session[_-]?token|transport[_-]?token|"
        r"token|secret|password)"
    )
    redacted = re.sub(
        (
            r"(?i)([\"']?(?:authorization|cookie|set-cookie)[\"']?\s*[:=]\s*)"
            r"(?:\"[^\"\r\n]*\"|'[^'\r\n]*'|(?:bearer|basic)\s+[^\s,;}]+|[^\s,;}]+)"
        ),
        r"\1[redacted]",
        content,
    )
    redacted = re.sub(
        r"(?i)\bbearer\s+[a-z0-9._~+/=-]{8,}",
        "Bearer [redacted]",
        redacted,
    )
    redacted = re.sub(
        rf"(?i)([\"']?{secret_key}[\"']?\s*[:=]\s*)([\"'])([^\r\n]*?)\2",
        lambda match: f"{match.group(1)}{match.group(2)}[redacted]{match.group(2)}",
        redacted,
    )
    redacted = re.sub(
        rf"(?i)([\"']?{secret_key}[\"']?\s*[:=]\s*)[^\s,;}}]+",
        r"\1[redacted]",
        redacted,
    )
    redacted = re.sub(
        r"(?i)([?&](?:api[_-]?key|access[_-]?token|session[_-]?token|token)=)[^&\s]+",
        r"\1[redacted]",
        redacted,
    )
    return re.sub(
        r"\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b",
        "[redacted jwt]",
        redacted,
    )


def _runtime_failure_diagnostics(
    settings: RuntimeSettings,
) -> list[dict[str, Any]]:
    diagnostics: list[dict[str, Any]] = []
    for name in _REMOTE_RUNTIME_DIAGNOSTIC_LOG_NAMES:
        log_path = _runtime_log_file(settings, name)
        try:
            if log_path.is_symlink() or not log_path.is_file():
                continue
            size_bytes = log_path.stat().st_size
            with log_path.open("rb") as log_file:
                truncated = size_bytes > REMOTE_RUNTIME_DIAGNOSTIC_TAIL_BYTES
                if truncated:
                    log_file.seek(-REMOTE_RUNTIME_DIAGNOSTIC_TAIL_BYTES, os.SEEK_END)
                content = log_file.read(REMOTE_RUNTIME_DIAGNOSTIC_TAIL_BYTES)
        except OSError:
            continue
        if truncated:
            first_line_end = content.find(b"\n")
            content = content[first_line_end + 1 :] if first_line_end >= 0 else b""
        rendered = _redact_runtime_diagnostic(content.decode("utf-8", errors="replace"))
        if not rendered.strip():
            continue
        diagnostics.append({
            "source": name,
            "content": rendered,
            "truncated": truncated,
            "size_bytes": size_bytes,
        })
    return diagnostics


def _prepare_runtime_log_files(settings: RuntimeSettings) -> None:
    """Begin this start's log files: the previous start's move aside as
    ``<name>.<started>.log`` and runtime.log opens with a start line.

    Call once per start, from the process that opens runtime.log for the
    daemon's output; a launcher that does so passes ``LOGS_PREPARED_ENV`` to
    the ``serve`` it starts.
    """
    own_logs = (
        settings.runtime_log_path,
        _runtime_log_file(settings, "server.log"),
        _runtime_log_file(settings, "access.log"),
    )
    settings.runtime_log_path.parent.mkdir(parents=True, exist_ok=True)
    # Feature logs (log_files.feature_log) start fresh with the runtime's own.
    feature_logs = [
        path for path in current_log_files(settings.runtime_log_path.parent) if path not in own_logs
    ]
    start_new_log_files([*own_logs, *feature_logs])
    write_start_line(
        settings.runtime_log_path,
        version=get_runtime_version(),
        scope=settings.scope_user_id or "default",
        launcher_pid=os.getpid(),
    )


def _uvicorn_log_config(settings: RuntimeSettings) -> dict[str, Any]:
    """Route uvicorn logs to plain ASCII files owned by this runtime instance."""
    server_log_path = _runtime_log_file(settings, "server.log")
    access_log_path = _runtime_log_file(settings, "access.log")
    return {
        "version": 1,
        "disable_existing_loggers": False,
        "formatters": {
            "plain": {
                "format": "%(asctime)s %(levelname)s [%(name)s] %(message)s",
                "datefmt": "%Y-%m-%dT%H:%M:%S%z",
            },
        },
        "filters": {
            "quiet_probes": {"()": QuietProbeAccessFilter},
        },
        "handlers": {
            "server_file": {
                "class": "local_runtime.runtime.log_files.StartArchiveFileHandler",
                "filename": str(server_log_path),
                "maxBytes": MAX_LOG_BYTES,
                "encoding": "utf-8",
                "formatter": "plain",
            },
            "access_file": {
                "class": "local_runtime.runtime.log_files.StartArchiveFileHandler",
                "filename": str(access_log_path),
                "maxBytes": MAX_LOG_BYTES,
                "encoding": "utf-8",
                "formatter": "plain",
                "filters": ["quiet_probes"],
            },
        },
        "loggers": {
            "uvicorn": {"handlers": ["server_file"], "level": "INFO", "propagate": False},
            "uvicorn.error": {"handlers": ["server_file"], "level": "INFO", "propagate": False},
            "uvicorn.access": {"handlers": ["access_file"], "level": "INFO", "propagate": False},
        },
    }
