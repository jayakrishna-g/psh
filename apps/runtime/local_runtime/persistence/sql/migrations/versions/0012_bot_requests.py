"""Persist bot request delivery receipts.

Revision ID: 0012_bot_requests
Revises: 0011

Master shipped 0012 for scheduled-task chat modes after this branch's beta.
Keep the bot branch distinct; 0014 merges both paths and repairs beta stamps.
"""

import sqlalchemy as sa
from alembic import op

revision = "0012_bot_requests"
down_revision = "0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if "bot_request" not in inspector.get_table_names():
        op.create_table(
            "bot_request",
            sa.Column("account_id", sa.String(), primary_key=True),
            sa.Column("request_id", sa.String(), primary_key=True),
            sa.Column("bot_id", sa.String(), nullable=False),
            sa.Column("revision", sa.String(), nullable=False),
            sa.Column("prompt", sa.String(), nullable=False),
            sa.Column("message_id", sa.String(), nullable=True),
            sa.Column("created_at", sa.Integer(), nullable=False),
        )
    else:
        columns = {column["name"] for column in inspector.get_columns("bot_request")}
        primary = inspector.get_pk_constraint("bot_request")["constrained_columns"]
        if not {
            "account_id",
            "request_id",
            "bot_id",
            "revision",
            "prompt",
            "message_id",
            "created_at",
        } <= columns or primary != ["account_id", "request_id"]:
            raise RuntimeError("Existing bot request table has an incompatible schema")


def downgrade() -> None:
    op.drop_table("bot_request")
