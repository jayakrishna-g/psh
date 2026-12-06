"""Settle who owns the local data, once per data directory.

The owner id lives in ``profile.json``. A new install gets a random one, so it
never depends on the OS account name or on a Cairnly Cloud sign-in.

Older runtimes owned chats as the Cairnly Cloud user id, or as the OS user name when
signed out. Space Assistant chat ids, private memory folders and SSH data
folders are derived from that id, so an existing install keeps it: the owner
with the most chats (a cloud id first, because only those have SSH data) becomes
the profile id, and the other owners' chats move to it.
"""

from __future__ import annotations

import os
import sqlite3
import uuid
from contextlib import closing
from pathlib import Path

import structlog

from local_runtime.manager.context import MANAGER_CHAT_PREFIX
from local_runtime.profile.local import profile_path, read_stored_profile, write_stored_profile
from local_runtime.settings import RuntimeSettings

logger = structlog.get_logger(__name__)

_OWNED_TABLES = ("daily_brief_settings", "daily_brief_artifact")


def resolve_local_owner(settings: RuntimeSettings, *, cloud_user_id: str | None = None) -> str:
    """Load or choose the owner id and set it on ``settings``.

    ``cloud_user_id`` is the signed-in account. With no local chats to go by, an
    older install's remote data may still be stored under it.

    Call it after the schema is migrated and before anything reads chats, while
    holding the data directory lock. An id the caller chose (``CLI_USER_ID``, or
    a scoped SSH runtime) is left alone.
    """
    if settings.scope_user_id is not None or "default_user_id" in settings.model_fields_set:
        return settings.default_user_id

    path = profile_path(settings)
    stored = read_stored_profile(path)
    owner = stored.get("id")
    if not (isinstance(owner, str) and owner.strip()):
        owner = (
            _adopt_existing_owner(settings.db_path, os_user=settings.default_user_id)
            or cloud_user_id
            or uuid.uuid4().hex
        )
        # Last: if moving chats fails, the next start tries again.
        write_stored_profile(path, {**stored, "id": owner})
    settings.default_user_id = owner
    return owner


def _adopt_existing_owner(db_path: Path, *, os_user: str) -> str | None:
    with closing(sqlite3.connect(db_path, timeout=30)) as conn:
        # Space Assistant chat ids are derived from their owner, so they cannot move.
        rows = conn.execute(
            "SELECT user_id, SUM(substr(id, 1, ?) != ?) AS chats, MAX(updated_at) FROM chat GROUP BY user_id",
            (len(MANAGER_CHAT_PREFIX), MANAGER_CHAT_PREFIX),
        ).fetchall()
        if not rows:
            return None
        owner = str(max(rows, key=lambda row: (row[0] != os_user, row[1], row[2]))[0])
        if len(rows) == 1:
            return owner

        _back_up(conn, db_path.with_name(db_path.name + ".before-local-owner"))
        with conn:
            moved = conn.execute(
                "UPDATE chat SET user_id = ? WHERE user_id != ? AND substr(id, 1, ?) != ?",
                (owner, owner, len(MANAGER_CHAT_PREFIX), MANAGER_CHAT_PREFIX),
            ).rowcount
            for table in _OWNED_TABLES:
                # Where both owners have a row, the adopted owner's wins.
                conn.execute(f"UPDATE OR IGNORE {table} SET user_id = ? WHERE user_id != ?", (owner, owner))
        logger.info("Moved chats to the local owner", chats=moved, owners=len(rows))
        return owner


def _back_up(conn: sqlite3.Connection, target: Path) -> None:
    if target.exists():
        return
    partial = target.with_name(target.name + ".tmp")
    partial.unlink(missing_ok=True)
    with closing(sqlite3.connect(partial)) as copy:
        conn.backup(copy)
    os.replace(partial, target)
