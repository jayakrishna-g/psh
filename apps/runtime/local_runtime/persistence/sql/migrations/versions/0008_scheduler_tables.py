"""Add the scheduler tables: scheduled_task + scheduled_task_run.

Tasks are scoped to a workspace (FK ON DELETE CASCADE, matching how
prompt_queue rows follow their chat); each run executes as a new chat, so run
rows stay thin — identity, timing, outcome, and a bounded event log.

This is the whole scheduler schema in one revision. It was built up over
0004–0008 while the feature was in development; those were collapsed before
the feature shipped, when no database outside development had gone past 0003.

Both halves are idempotent: tables are created only when absent, and columns
are added only when missing. A development database that already has an
early version of these tables is brought up to the final shape rather than
being recreated, so its tasks survive.

Revision ID: 0008
Revises: 0007
Create Date: 2026-08-25


Renumbered four times, for the same reason each time: master landed a revision
at the id this one held while the feature was on a branch, and two revisions
cannot share an id. First 0004 (daily brief), then 0005 (workspace worktree),
then 0006 (steering queue), then 0007 (background tasks).

The second collision was not caught until it reached a beta. Master's 0005
guards its own column add, so a database already stamped 0005 by *this*
migration upgraded silently and stayed stamped -- no error at migration time,
just `no such column: workspace.worktree` on every workspace read afterwards.
Nothing in the merge surfaces it either: each side adds its own new file, so
git reports no conflict and the duplicate id only shows up by reading the
chain. Check it on every master merge.
Renumber this file rather than master's whenever it happens again: a shipped
revision id is part of every database that ran it, and this one only reaches
databases that opt into the feature branch.
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import sqlite

revision: str = "0008"
down_revision: str | Sequence[str] | None = "0007"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

#: Columns added after the table's first shape, for databases that already
#: have it. Keep in sync with the create_table calls below.
_TASK_ADDED_COLUMNS = (
    # Per-task model override; null inherits the workspace's last-used model.
    ("llm_id", lambda: sa.Column("llm_id", sa.String(), nullable=True)),
    # Name the client shows for the workspace — the runtime knows only paths.
    ("workspace_label", lambda: sa.Column("workspace_label", sa.String(), nullable=True)),
    # Desktop notifications, opt-out independently of hosted delivery.
    (
        "notify_desktop",
        lambda: sa.Column(
            "notify_desktop", sa.Boolean(), nullable=False, server_default=sa.true()
        ),
    ),
    # Harness mode for the run's chat; null inherits the workspace's last.
    ("permission_mode", lambda: sa.Column("permission_mode", sa.String(), nullable=True)),
    # Auto mode: with permission_mode "edit", a review model approves each
    # action instead of a person -- the only posture that both acts and
    # finishes while nobody is watching.
    (
        "auto_mode",
        lambda: sa.Column(
            "auto_mode", sa.Boolean(), nullable=False, server_default=sa.false()
        ),
    ),
)

_RUN_ADDED_COLUMNS = (
    # Bounded per-run event log: {"at", "kind", "message"} entries explaining
    # what happened inside the run.
    ("detail", lambda: sa.Column("detail", sqlite.JSON(), nullable=True)),
)


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing = inspector.get_table_names()

    if "scheduled_task" not in existing:
        op.create_table(
            "scheduled_task",
            sa.Column("id", sa.String(), nullable=False),
            sa.Column("workspace_id", sa.String(), nullable=False),
            sa.Column("title", sa.String(), nullable=False),
            sa.Column("prompt", sa.String(), nullable=False),
            sa.Column("schedule_type", sa.String(), nullable=False),
            sa.Column("interval_seconds", sa.Integer(), nullable=True),
            sa.Column("cron_expression", sa.String(), nullable=True),
            sa.Column("execute_at", sa.String(), nullable=True),
            sa.Column("timezone", sa.String(), nullable=True),
            sa.Column("llm_id", sa.String(), nullable=True),
            sa.Column("permission_mode", sa.String(), nullable=True),
            sa.Column(
                "auto_mode", sa.Boolean(), nullable=False, server_default=sa.false()
            ),
            sa.Column("workspace_label", sa.String(), nullable=True),
            sa.Column("delivery", sa.String(), nullable=False, server_default="notify"),
            sa.Column(
                "notify_desktop", sa.Boolean(), nullable=False, server_default=sa.true()
            ),
            sa.Column("status", sa.String(), nullable=False, server_default="active"),
            sa.Column("execution_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("last_run_at", sa.String(), nullable=True),
            sa.Column("last_chat_id", sa.String(), nullable=True),
            sa.Column("next_run_at", sa.String(), nullable=True),
            sa.Column("consecutive_failures", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("last_error", sa.String(), nullable=True),
            sa.Column("last_error_at", sa.String(), nullable=True),
            sa.Column("created_at", sa.String(), nullable=False),
            sa.Column("updated_at", sa.String(), nullable=False),
            sa.ForeignKeyConstraint(["workspace_id"], ["workspace.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("idx_scheduled_task_workspace", "scheduled_task", ["workspace_id"])
        op.create_index("idx_scheduled_task_status", "scheduled_task", ["status"])
    else:
        present = {c["name"] for c in inspector.get_columns("scheduled_task")}
        for name, column in _TASK_ADDED_COLUMNS:
            if name not in present:
                op.add_column("scheduled_task", column())

    if "scheduled_task_run" not in existing:
        op.create_table(
            "scheduled_task_run",
            sa.Column("id", sa.String(), nullable=False),
            sa.Column("task_id", sa.String(), nullable=False),
            sa.Column("chat_id", sa.String(), nullable=True),
            sa.Column("started_at", sa.String(), nullable=False),
            sa.Column("finished_at", sa.String(), nullable=True),
            sa.Column("outcome", sa.String(), nullable=False, server_default="running"),
            sa.Column("error", sa.String(), nullable=True),
            sa.Column("detail", sqlite.JSON(), nullable=True),
            sa.ForeignKeyConstraint(["task_id"], ["scheduled_task.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index(
            "idx_scheduled_task_run_task", "scheduled_task_run", ["task_id", "started_at"]
        )
    else:
        present = {c["name"] for c in inspector.get_columns("scheduled_task_run")}
        for name, column in _RUN_ADDED_COLUMNS:
            if name not in present:
                op.add_column("scheduled_task_run", column())


def downgrade() -> None:
    op.drop_index("idx_scheduled_task_run_task", table_name="scheduled_task_run")
    op.drop_table("scheduled_task_run")
    op.drop_index("idx_scheduled_task_status", table_name="scheduled_task")
    op.drop_index("idx_scheduled_task_workspace", table_name="scheduled_task")
    op.drop_table("scheduled_task")
