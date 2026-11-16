"""Where a task came from, so a chat can tell you it already has one.

`last_chat_id` is the chat the most recent *run* created, which answers a
different question. Nothing recorded the chat a task was scheduled *from*, so
the composer's details card had no way to say "this chat already has a task"
without matching on a title, and titles are editable.

Deliberately not a foreign key to `chat`. A task outlives the conversation
that started it -- deleting the chat should leave the schedule running, not
cascade it away, and not block the delete either.
"""

import sqlalchemy as sa
from alembic import op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None


def _has_column(table: str, column: str) -> bool:
    inspector = sa.inspect(op.get_bind())
    if table not in inspector.get_table_names():
        return False
    return any(col["name"] == column for col in inspector.get_columns(table))


def upgrade() -> None:
    # A dev database built by create_all already carries the column.
    if _has_column("scheduled_task", "source_chat_id"):
        return
    op.add_column("scheduled_task", sa.Column("source_chat_id", sa.String(), nullable=True))
    op.create_index(
        "idx_scheduled_task_source_chat", "scheduled_task", ["source_chat_id"]
    )


def downgrade() -> None:
    op.drop_index("idx_scheduled_task_source_chat", table_name="scheduled_task")
    op.drop_column("scheduled_task", "source_chat_id")
