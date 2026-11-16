"""Tell whether a database is already at the Alembic head without Alembic.

Nearly every runtime start finds its database current, and importing Alembic
just to confirm that costs ~0.1 s of CPU. The head is read from the migration
scripts' literal ``revision``/``down_revision`` values instead. Anything this
cannot read with certainty answers "not at head", and the caller runs the full
Alembic path (``upgrade.migrate_db``), which stays the authority.
"""

from __future__ import annotations

import ast
import sqlite3
from contextlib import closing
from functools import cache
from pathlib import Path

_VERSIONS_DIR = Path(__file__).with_name("migrations") / "versions"
_UNREADABLE = object()


def _module_literals(script: Path, names: set[str]) -> dict[str, object]:
    """Module-level ``name = <literal>`` values; non-literals read as unreadable."""
    values: dict[str, object] = {}
    for node in ast.parse(script.read_text(encoding="utf-8")).body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target, value = node.targets[0], node.value
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            target, value = node.target, node.value
        else:
            continue
        if isinstance(target, ast.Name) and target.id in names:
            try:
                values[target.id] = ast.literal_eval(value)
            except (ValueError, TypeError, SyntaxError):
                values[target.id] = _UNREADABLE
    return values


@cache
def script_head_revision(versions_dir: Path = _VERSIONS_DIR) -> str | None:
    """The single head of the migration scripts, or None when unsure."""
    revisions: set[str] = set()
    parents: set[str] = set()
    try:
        scripts = sorted(versions_dir.glob("*.py"))
        for script in scripts:
            values = _module_literals(
                script, {"revision", "down_revision", "branch_labels", "depends_on"}
            )
            revision = values.get("revision")
            down = values.get("down_revision", _UNREADABLE)
            # Branch labels and dependencies change how Alembic finds heads.
            if (
                not isinstance(revision, str)
                or revision in revisions
                or values.get("branch_labels") is not None
                or values.get("depends_on") is not None
            ):
                return None
            if isinstance(down, str):
                parents.add(down)
            elif isinstance(down, tuple) and all(isinstance(item, str) for item in down):
                parents.update(down)
            elif down is not None:
                return None
            revisions.add(revision)
    except (OSError, SyntaxError, UnicodeDecodeError):
        return None
    heads = revisions - parents
    return heads.pop() if len(heads) == 1 else None


def database_at_head(db_path: Path) -> bool:
    """True only when ``db_path`` certainly records the scripts' head."""
    head = script_head_revision()
    if head is None or not db_path.exists():
        return False
    try:
        with closing(sqlite3.connect(db_path)) as conn:
            tracked = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'alembic_version'"
            ).fetchone()
            rows = conn.execute("SELECT version_num FROM alembic_version").fetchall() if tracked else []
    except sqlite3.Error:
        return False
    return rows == [(head,)]
