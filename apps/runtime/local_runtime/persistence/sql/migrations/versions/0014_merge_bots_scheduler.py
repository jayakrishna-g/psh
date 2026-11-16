"""Merge Bots beta history with master's scheduled-task chat modes.

Revision ID: 0014
Revises: 0013, 0012

Published Bots betas reached 0013, so retain that revision's identity. The
request-receipt migration now has a distinct id to avoid master's 0012.
Betas stamped at their earlier 0012 already have receipts but lack chat_mode;
Alembic regards master's 0012 as applied, so repair that column here too.
"""

import sqlalchemy as sa
from alembic import op

revision = "0014"
down_revision = ("0013", "0012")
branch_labels = None
depends_on = None


def upgrade() -> None:
    columns = {
        column["name"]
        for column in sa.inspect(op.get_bind()).get_columns("scheduled_task")
    }
    if "chat_mode" not in columns:
        op.add_column(
            "scheduled_task",
            sa.Column("chat_mode", sa.String(), nullable=False, server_default="new"),
        )


def downgrade() -> None:
    # The column belongs to master's 0012; leave it for that revision to undo.
    pass
