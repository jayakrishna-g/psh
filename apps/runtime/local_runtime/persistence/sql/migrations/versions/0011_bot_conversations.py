"""Persist account-scoped chat completions bot conversations.

Revision ID: 0011
Revises: 0010
"""

import sqlalchemy as sa
from alembic import op

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if "bot_turn" not in inspector.get_table_names():
        op.create_table(
            "bot_turn",
            sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
            sa.Column("account_id", sa.String(), nullable=False),
            sa.Column("bot_id", sa.String(), nullable=False),
            sa.Column("binding_id", sa.String(), nullable=False),
            sa.Column("request_id", sa.String(), nullable=False),
            sa.Column("user_text", sa.String(), nullable=False),
            sa.Column("assistant_text", sa.String(), nullable=False),
            sa.Column("status", sa.String(), nullable=False),
            sa.Column("error_code", sa.String(), nullable=True),
            sa.Column("owner_id", sa.String(), nullable=False),
            sa.Column("version", sa.Integer(), nullable=False),
            sa.Column("created_at", sa.Integer(), nullable=False),
            sa.Column("updated_at", sa.Integer(), nullable=False),
            sa.UniqueConstraint(
                "account_id", "bot_id", "binding_id", "request_id", name="uq_bot_turn_request"
            ),
            sqlite_autoincrement=True,
        )
    else:
        columns = {column["name"] for column in inspector.get_columns("bot_turn")}
        required = {
            "id",
            "account_id",
            "bot_id",
            "binding_id",
            "request_id",
            "user_text",
            "assistant_text",
            "status",
            "error_code",
            "owner_id",
            "version",
            "created_at",
            "updated_at",
        }
        if not required <= columns or inspector.get_pk_constraint("bot_turn")[
            "constrained_columns"
        ] != ["id"]:
            raise RuntimeError("Existing bot conversation table has an incompatible schema")
    indexes = {index["name"] for index in sa.inspect(op.get_bind()).get_indexes("bot_turn")}
    if "idx_bot_turn_history" not in indexes:
        op.create_index(
            "idx_bot_turn_history", "bot_turn", ["account_id", "bot_id", "binding_id", "id"]
        )
    if "idx_bot_turn_status" not in indexes:
        op.create_index("idx_bot_turn_status", "bot_turn", ["status", "owner_id"])


def downgrade() -> None:
    op.drop_table("bot_turn")
