"""Runtime daemon CLI — Typer commands and daemon lifecycle.

Each concern lives in its own module, and every cross-module call goes through
the owning module (``probes._fetch_health(...)``), so a name has exactly one
lookup site: patch it on the module that defines it.
"""

from __future__ import annotations

# Importing remote_commands registers its commands on ``app``.
from local_runtime.cli import remote_commands
from local_runtime.cli.commands import app, main

# Skill scripts outside this package (copies of find-skills made before the
# split) import the lock reader from ``local_runtime.cli``.
from local_runtime.cli.lock_records import _read_lock

__all__ = ["_read_lock", "app", "main", "remote_commands"]
