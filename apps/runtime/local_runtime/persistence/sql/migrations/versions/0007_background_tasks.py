"""Records of background work, so a restarted Runtime can tell what it lost."""

import sqlalchemy as sa
from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if "background_task" in sa.inspect(op.get_bind()).get_table_names():
        # Dev create_all databases may already contain this table.
        return
    op.create_table(
        "background_task",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column(
            "chat_id", sa.String(), sa.ForeignKey("chat.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("task_id", sa.String(), nullable=False),
        sa.Column("kind", sa.String(), nullable=False),
        sa.Column("tool_call_id", sa.String(), nullable=True),
        sa.Column("label", sa.String(), nullable=False),
        sa.Column("pid", sa.Integer(), nullable=True),
        sa.Column("start_marker", sa.String(), nullable=True),
        sa.Column("boot_id", sa.String(), nullable=False),
        sa.Column("state", sa.String(), nullable=False),
        sa.Column("reason", sa.String(), nullable=True),
        sa.Column("exit_code", sa.Integer(), nullable=True),
        sa.Column("monitored", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("notified", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("still_running", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("started_at", sa.Float(), nullable=False),
        sa.Column("ended_at", sa.Float(), nullable=True),
    )
    op.create_index("idx_background_task_chat", "background_task", ["chat_id"])
    op.create_index("idx_background_task_state", "background_task", ["state", "boot_id"])


def downgrade() -> None:
    op.drop_table("background_task")
