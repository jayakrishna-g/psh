"""Add the durable per-chat prompt queue.

Revision ID: 0003
Revises: 0002
Create Date: 2026-07-31
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import sqlite

revision: str = "0003"
down_revision: str | Sequence[str] | None = "0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_EXPECTED_COLUMNS = {
    "id",
    "chat_id",
    "sequence",
    "payload",
    "state",
    "claimed_at",
    "stream_id",
    "created_at",
}
_QUEUE_ORDER_COLUMNS = ("chat_id", "sequence")


def _validate_existing_prompt_queue(bind: sa.Connection) -> None:
    inspector = sa.inspect(bind)
    columns = {column["name"] for column in inspector.get_columns("prompt_queue")}
    missing_columns = sorted(_EXPECTED_COLUMNS - columns)
    if missing_columns:
        missing = ", ".join(missing_columns)
        raise RuntimeError(
            f"Existing prompt_queue table is incompatible; missing columns: {missing}"
        )

    primary_key = inspector.get_pk_constraint("prompt_queue")
    if tuple(primary_key.get("constrained_columns") or ()) != ("id",):
        raise RuntimeError("Existing prompt_queue table has an incompatible primary key")

    has_chat_foreign_key = any(
        tuple(foreign_key.get("constrained_columns") or ()) == ("chat_id",)
        and foreign_key.get("referred_table") == "chat"
        and tuple(foreign_key.get("referred_columns") or ()) == ("id",)
        for foreign_key in inspector.get_foreign_keys("prompt_queue")
    )
    if not has_chat_foreign_key:
        raise RuntimeError("Existing prompt_queue table is missing its chat foreign key")


def _ensure_queue_indexes(bind: sa.Connection) -> None:
    inspector = sa.inspect(bind)
    unique_column_sets: set[tuple[str | None, ...]] = {
        tuple(constraint.get("column_names") or ())
        for constraint in inspector.get_unique_constraints("prompt_queue")
    }
    unique_column_sets.update(
        tuple(index.get("column_names") or ())
        for index in inspector.get_indexes("prompt_queue")
        if index.get("unique") is True
    )
    if _QUEUE_ORDER_COLUMNS not in unique_column_sets:
        op.create_index(
            "uq_prompt_queue_chat_sequence",
            "prompt_queue",
            list(_QUEUE_ORDER_COLUMNS),
            unique=True,
        )

    index_names = {
        index.get("name") for index in sa.inspect(bind).get_indexes("prompt_queue")
    }
    if "idx_prompt_queue_chat_sequence" not in index_names:
        op.create_index(
            "idx_prompt_queue_chat_sequence",
            "prompt_queue",
            list(_QUEUE_ORDER_COLUMNS),
            unique=False,
        )


def upgrade() -> None:
    bind = op.get_bind()
    if "prompt_queue" in sa.inspect(bind).get_table_names():
        # Some pre-release runtimes created the live ORM table while the DB
        # remained stamped at 0002. Adopt that compatible table so upgrading
        # does not delete chat history or fail every packaged startup.
        _validate_existing_prompt_queue(bind)
    else:
        op.create_table(
            "prompt_queue",
            sa.Column("id", sa.String(), nullable=False),
            sa.Column("chat_id", sa.String(), nullable=False),
            sa.Column("sequence", sa.Integer(), nullable=False),
            sa.Column("payload", sqlite.JSON(), nullable=False),
            sa.Column("state", sa.String(), nullable=False, server_default="queued"),
            sa.Column("claimed_at", sa.String(), nullable=True),
            sa.Column("stream_id", sa.String(), nullable=True),
            sa.Column("created_at", sa.String(), nullable=False),
            sa.ForeignKeyConstraint(["chat_id"], ["chat.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("chat_id", "sequence", name="uq_prompt_queue_chat_sequence"),
        )

    _ensure_queue_indexes(bind)


def downgrade() -> None:
    op.drop_index("idx_prompt_queue_chat_sequence", table_name="prompt_queue")
    op.drop_table("prompt_queue")
