"""Add Daily Brief settings and generated artifacts.

Revision ID: 0004
Revises: 0003
Create Date: 2026-08-30
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import sqlite

revision: str = "0004"
down_revision: str | Sequence[str] | None = "0003"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _validate_existing_table(
    bind: sa.Connection,
    table: str,
    expected_columns: set[str],
    expected_primary_key: tuple[str, ...],
) -> None:
    inspector = sa.inspect(bind)
    columns = {column["name"] for column in inspector.get_columns(table)}
    missing = sorted(expected_columns - columns)
    if missing:
        raise RuntimeError(
            f"Existing {table} table is incompatible; missing columns: "
            + ", ".join(missing)
        )
    primary_key = inspector.get_pk_constraint(table)
    if tuple(primary_key.get("constrained_columns") or ()) != expected_primary_key:
        raise RuntimeError(f"Existing {table} table has an incompatible primary key")


def upgrade() -> None:
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())

    if "daily_brief_settings" in tables:
        _validate_existing_table(
            bind,
            "daily_brief_settings",
            {"user_id", "config", "created_at", "updated_at"},
            ("user_id",),
        )
    else:
        op.create_table(
            "daily_brief_settings",
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("config", sqlite.JSON(), nullable=False),
            sa.Column("created_at", sa.String(), nullable=False),
            sa.Column("updated_at", sa.String(), nullable=False),
            sa.PrimaryKeyConstraint("user_id"),
        )

    if "daily_brief_artifact" in tables:
        _validate_existing_table(
            bind,
            "daily_brief_artifact",
            {
                "user_id",
                "brief_date",
                "locale",
                "payload",
                "input_digest",
                "llm_id",
                "generated_at",
                "created_at",
                "updated_at",
            },
            ("user_id", "brief_date", "locale"),
        )
    else:
        op.create_table(
            "daily_brief_artifact",
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("brief_date", sa.String(), nullable=False),
            sa.Column("locale", sa.String(), nullable=False),
            sa.Column("payload", sqlite.JSON(), nullable=False),
            sa.Column("input_digest", sa.String(), nullable=False),
            sa.Column("llm_id", sa.String(), nullable=False),
            sa.Column("generated_at", sa.String(), nullable=False),
            sa.Column("created_at", sa.String(), nullable=False),
            sa.Column("updated_at", sa.String(), nullable=False),
            sa.PrimaryKeyConstraint("user_id", "brief_date", "locale"),
        )

    index_names = {
        index.get("name")
        for index in sa.inspect(bind).get_indexes("daily_brief_artifact")
    }
    if "idx_daily_brief_artifact_user_date" not in index_names:
        op.create_index(
            "idx_daily_brief_artifact_user_date",
            "daily_brief_artifact",
            ["user_id", "brief_date"],
            unique=False,
        )


def downgrade() -> None:
    op.drop_index(
        "idx_daily_brief_artifact_user_date",
        table_name="daily_brief_artifact",
    )
    op.drop_table("daily_brief_artifact")
    op.drop_table("daily_brief_settings")
