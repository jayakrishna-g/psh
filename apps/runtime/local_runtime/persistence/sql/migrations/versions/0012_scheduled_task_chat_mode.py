"""Where a scheduled run works: a new chat, this task's chat, or a branch.

Until now every run created a fresh chat, so the chat a run left behind was
the whole record of what it did and nothing carried over to the next fire.
That is right for a summary — each one should start clean — and wrong for a
task that is meant to keep working on the same thing ("keep the migration
notes up to date", "follow this review until it merges"), where the second
run needs to see what the first one did.

`chat_mode` makes the choice explicit. The column is NOT NULL with a default
of "new", so every task created before the choice existed reads as the
behaviour it actually had.

Originally 0010; renumbered to 0012 so this revision and the worktree one can
coexist in a combined branch — two revisions cannot share an id, and Alembic
reports it as multiple heads. See 0008 for what that costs.

Revision ID: 0012
Revises: 0010
Create Date: 2026-10-26
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0012"
down_revision = "0010"
branch_labels = None
depends_on = None


def _has_column(table: str, column: str) -> bool:
    inspector = sa.inspect(op.get_bind())
    if table not in inspector.get_table_names():
        return False
    return any(col["name"] == column for col in inspector.get_columns(table))


def upgrade() -> None:
    # A dev database built by create_all already carries the column.
    if _has_column("scheduled_task", "chat_mode"):
        return
    op.add_column(
        "scheduled_task",
        sa.Column("chat_mode", sa.String(), nullable=False, server_default="new"),
    )


def downgrade() -> None:
    op.drop_column("scheduled_task", "chat_mode")
