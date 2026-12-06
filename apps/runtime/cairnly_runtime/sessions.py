"""Helpers for SDK sessions stored in a runtime data directory."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from local_runtime.persistence.chat.history_codec import load_for_ui

from cairnly_runtime.types import CairnlySessionInfo, CairnlySessionMessage


def list_sessions(
    *,
    data_dir: str | Path,
    limit: int | None = None,
) -> list[CairnlySessionInfo]:
    """List persisted SDK sessions from ``data_dir`` newest-first."""

    db_path = _db_path(data_dir)
    if not db_path.exists():
        return []
    sql = """
        SELECT
            c.id,
            c.user_id,
            c.workspace_id,
            c.title,
            c.status,
            c.is_pinned,
            c.metadata,
            c.extra,
            c.created_at,
            c.updated_at,
            w.workspace_root,
            w.cwd
        FROM chat c
        LEFT JOIN workspace w ON w.id = c.workspace_id
        WHERE COALESCE(c.status, 'active') != 'archived'
        ORDER BY c.updated_at DESC, c.created_at DESC
    """
    params: list[Any] = []
    if limit is not None:
        sql += " LIMIT ?"
        params.append(max(0, int(limit)))
    with _connect(db_path) as conn:
        rows = conn.execute(sql, params).fetchall()
    return [_session_info_from_row(row) for row in rows]


def get_session_info(
    session_id: str,
    *,
    data_dir: str | Path,
) -> CairnlySessionInfo | None:
    """Return one persisted SDK session summary, or ``None`` when missing."""

    db_path = _db_path(data_dir)
    if not db_path.exists():
        return None
    with _connect(db_path) as conn:
        row = conn.execute(
            """
            SELECT
                c.id,
                c.user_id,
                c.workspace_id,
                c.title,
                c.status,
                c.is_pinned,
                c.metadata,
                c.extra,
                c.created_at,
                c.updated_at,
                w.workspace_root,
                w.cwd
            FROM chat c
            LEFT JOIN workspace w ON w.id = c.workspace_id
            WHERE c.id = ?
            """,
            (session_id,),
        ).fetchone()
    return _session_info_from_row(row) if row is not None else None


def get_session_messages(
    session_id: str,
    *,
    data_dir: str | Path,
) -> list[CairnlySessionMessage]:
    """Load UI-shaped messages for one persisted SDK session."""

    root = Path(data_dir).expanduser().resolve()
    db_path = root / "cairnly.db"
    if not db_path.exists():
        return []
    with _connect(db_path) as conn:
        chat = conn.execute(
            "SELECT id, workspace_id FROM chat WHERE id = ?",
            (session_id,),
        ).fetchone()
        if chat is None or not chat["workspace_id"]:
            return []
        segments = conn.execute(
            """
            SELECT seq, path, is_active
            FROM chat_segment
            WHERE chat_id = ?
            ORDER BY seq ASC
            """,
            (session_id,),
        ).fetchall()

    lines: list[dict[str, Any]] = []
    for segment in segments:
        path = root / "workspaces" / chat["workspace_id"] / "chats" / session_id / segment["path"]
        if not path.exists():
            continue
        with path.open("r", encoding="utf-8") as handle:
            for raw in handle:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    line = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if isinstance(line, dict):
                    line.setdefault("_segment_seq", segment["seq"])
                    line.setdefault("_segment_is_active", bool(segment["is_active"]))
                    lines.append(line)

    return [
        CairnlySessionMessage(
            session_id=session_id,
            message_id=str(record.get("message_id") or ""),
            role=str(record.get("role") or ""),
            content=str(record.get("content") or ""),
            created_at=(
                record.get("created_at")
                if isinstance(record.get("created_at"), str)
                else None
            ),
            updated_at=(
                record.get("updated_at")
                if isinstance(record.get("updated_at"), str)
                else None
            ),
            metadata=(
                dict(metadata)
                if isinstance(metadata := record.get("metadata"), dict)
                else {}
            ),
            raw=dict(record),
        )
        for record in load_for_ui(lines, chat_id=session_id)
    ]


def rename_session(
    session_id: str,
    title: str,
    *,
    data_dir: str | Path,
) -> None:
    """Set a human-friendly title for one persisted SDK session."""

    title = title.strip()
    if not title:
        raise ValueError("Session title must not be empty.")
    db_path = _existing_db_path(data_dir)
    with _connect(db_path) as conn:
        result = conn.execute(
            "UPDATE chat SET title = ?, updated_at = ? WHERE id = ?",
            (title, _now_iso(), session_id),
        )
        if result.rowcount == 0:
            raise FileNotFoundError(f"Session not found: {session_id}")
        conn.commit()


def tag_session(
    session_id: str,
    tag: str | None,
    *,
    data_dir: str | Path,
) -> None:
    """Set or clear a simple user tag on one persisted SDK session."""

    normalized = tag.strip() if tag is not None else None
    if tag is not None and not normalized:
        raise ValueError("Session tag must not be empty.")
    db_path = _existing_db_path(data_dir)
    with _connect(db_path) as conn:
        row = conn.execute(
            "SELECT metadata FROM chat WHERE id = ?",
            (session_id,),
        ).fetchone()
        if row is None:
            raise FileNotFoundError(f"Session not found: {session_id}")
        metadata = _json_dict(row["metadata"])
        if normalized is None:
            metadata.pop("tag", None)
        else:
            metadata["tag"] = normalized
        conn.execute(
            "UPDATE chat SET metadata = ?, updated_at = ? WHERE id = ?",
            (json.dumps(metadata, sort_keys=True), _now_iso(), session_id),
        )
        conn.commit()


def _connect(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    return conn


def _db_path(data_dir: str | Path) -> Path:
    return Path(data_dir).expanduser().resolve() / "cairnly.db"


def _existing_db_path(data_dir: str | Path) -> Path:
    db_path = _db_path(data_dir)
    if not db_path.exists():
        raise FileNotFoundError(f"Runtime SDK database not found: {db_path}")
    return db_path


def _now_iso() -> str:
    return datetime.now(tz=UTC).isoformat()


def _json_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except json.JSONDecodeError:
            return {}
        return dict(parsed) if isinstance(parsed, dict) else {}
    return {}


def _session_info_from_row(row: sqlite3.Row) -> CairnlySessionInfo:
    raw = dict(row)
    metadata = _json_dict(row["metadata"])
    session_id = str(row["id"])
    return CairnlySessionInfo(
        session_id=session_id,
        chat_id=session_id,
        user_id=row["user_id"] if isinstance(row["user_id"], str) else None,
        workspace_id=(
            row["workspace_id"] if isinstance(row["workspace_id"], str) else None
        ),
        workspace_root=(
            row["workspace_root"] if isinstance(row["workspace_root"], str) else None
        ),
        cwd=row["cwd"] if isinstance(row["cwd"], str) else None,
        title=row["title"] if isinstance(row["title"], str) else None,
        tag=metadata.get("tag") if isinstance(metadata.get("tag"), str) else None,
        status=row["status"] if isinstance(row["status"], str) else None,
        is_pinned=bool(row["is_pinned"]),
        created_at=row["created_at"] if isinstance(row["created_at"], str) else None,
        updated_at=row["updated_at"] if isinstance(row["updated_at"], str) else None,
        metadata=metadata,
        raw=raw,
    )
