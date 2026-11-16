"""Separate durable queue for model-request steering."""

import sqlalchemy as sa
from alembic import op

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "steering_queue" in inspector.get_table_names():
        # Dev/legacy create_all databases may already contain this table.
        # Adopt a compatible schema, preserving pending and delivered rows.
        expected = {"id", "chat_id", "sequence", "payload", "state", "created_at"}
        columns = {column["name"] for column in inspector.get_columns("steering_queue")}
        if expected - columns:
            raise RuntimeError(
                "Existing steering_queue table is missing columns: "
                + ", ".join(sorted(expected - columns))
            )
        if inspector.get_pk_constraint("steering_queue").get("constrained_columns") != ["id"]:
            raise RuntimeError("Existing steering_queue table has an incompatible primary key")
        if not any(
            fk.get("constrained_columns") == ["chat_id"]
            and fk.get("referred_table") == "chat"
            and fk.get("referred_columns") == ["id"]
            and fk.get("options", {}).get("ondelete", "").upper() == "CASCADE"
            for fk in inspector.get_foreign_keys("steering_queue")
        ):
            raise RuntimeError("Existing steering_queue table has an incompatible chat foreign key")
        if "idx_steering_queue_chat_sequence" not in {
            index["name"] for index in inspector.get_indexes("steering_queue")
        }:
            op.create_index(
                "idx_steering_queue_chat_sequence", "steering_queue", ["chat_id", "sequence"]
            )
        return
    op.create_table(
        "steering_queue",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column(
            "chat_id", sa.String(), sa.ForeignKey("chat.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("sequence", sa.Integer(), nullable=False),
        sa.Column("payload", sa.JSON(), nullable=False),
        sa.Column("state", sa.String(), nullable=False),
        sa.Column("created_at", sa.String(), nullable=False),
    )
    op.create_index("idx_steering_queue_chat_sequence", "steering_queue", ["chat_id", "sequence"])


def downgrade() -> None:
    op.drop_table("steering_queue")
