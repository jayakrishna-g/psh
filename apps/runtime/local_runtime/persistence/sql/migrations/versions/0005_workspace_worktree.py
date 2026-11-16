"""Persist Runtime-owned managed-worktree creation metadata.

Revision ID: 0005
Revises: 0004
"""

import sqlalchemy as sa
from alembic import op

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("workspace")}
    if "worktree" not in columns:
        op.add_column("workspace", sa.Column("worktree", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("workspace", "worktree")
