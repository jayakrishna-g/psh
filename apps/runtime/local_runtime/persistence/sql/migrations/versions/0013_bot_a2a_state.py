"""Preserve remote A2A task/context identities across reconnects.

Revision ID: 0013
Revises: 0012_bot_requests
"""

import sqlalchemy as sa
from alembic import op

revision = "0013"
down_revision = "0012_bot_requests"
branch_labels = None
depends_on = None


def upgrade() -> None:
    columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("bot_turn")}
    if "protocol_state" not in columns:
        op.add_column("bot_turn", sa.Column("protocol_state", sa.String(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("bot_turn") as batch:
        batch.drop_column("protocol_state")
