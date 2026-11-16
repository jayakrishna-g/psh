"""Add per-segment context metadata.

Revision ID: 0002
Revises: 0001
Create Date: 2026-05-07
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import sqlite

revision: str = "0002"
down_revision: str | Sequence[str] | None = "0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("chat_segment", schema=None) as batch_op:
        batch_op.add_column(sa.Column("context_info", sqlite.JSON(), nullable=True))
        batch_op.add_column(sa.Column("is_active", sa.Integer(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("chat_segment", schema=None) as batch_op:
        batch_op.drop_column("is_active")
        batch_op.drop_column("context_info")
