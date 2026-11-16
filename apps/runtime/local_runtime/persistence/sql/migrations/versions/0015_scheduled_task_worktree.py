"""Let a scheduled task run in a worktree of its own.

A run creates a chat in the task's workspace and the agent works in that
folder, so a task that writes files edits what the person is working on. With
`worktree_enabled`, the first run that needs a checkout makes one — a managed
worktree of the task's workspace, registered as a workspace of its own — and
every run after reuses it. One per task rather than one per run on purpose: a
later run can then read what an earlier one did, which is most of what makes
a recurring task useful.

`worktree_workspace_id` records the row that checkout registered, so the task
can name where its runs land without scanning every workspace. It is
deliberately not a foreign key: Settings → Storage removes a worktree on its
own, and a task whose checkout was cleaned up must keep its schedule and make
a new one — not disappear with the folder.

Originally 0010, then 0011, then 0013, now 0015. Each renumbering is the same
event: this revision sat on a branch while master landed one at the id it
held, and two revisions can neither share an id nor both descend from the same
parent without Alembic reporting multiple heads. 0010 is master's workspace
alias; 0013 is the Bots A2A state and 0014 the merge that joined it to the
chat mode, all of which reached master first, so this one chains after that
merge. Renumber this revision rather than master's if it happens again; see
0008 for what that costs.

What makes it worth checking after every merge of master: the files never
conflict, because they have different names, and a duplicate id is only a
``UserWarning`` -- "Revision 0013 is present more than once". So the symptom
is not a failed upgrade but a database stamped at a head with these columns
never added, surfacing much later as ``no such column: worktree_enabled``.
"""

import sqlalchemy as sa
from alembic import op

revision = "0015"
down_revision = "0014"
branch_labels = None
depends_on = None

#: Column name -> the DDL that adds it. A development database may already
#: carry some of these from create_all, so each is added only when missing.
_COLUMNS = (
    # Runs get a checkout of their own instead of the workspace folder.
    (
        "worktree_enabled",
        lambda: sa.Column(
            "worktree_enabled", sa.Boolean(), nullable=False, server_default=sa.false()
        ),
    ),
    # The branch a run's worktree checks out; null names one after the task.
    ("worktree_branch", lambda: sa.Column("worktree_branch", sa.String(), nullable=True)),
    # What that branch is created from; null is the repository's HEAD.
    ("worktree_base_ref", lambda: sa.Column("worktree_base_ref", sa.String(), nullable=True)),
    # The workspace row the checkout registered, once it has one.
    ("worktree_workspace_id", lambda: sa.Column("worktree_workspace_id", sa.String(), nullable=True)),
)


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if "scheduled_task" not in inspector.get_table_names():
        return
    present = {column["name"] for column in inspector.get_columns("scheduled_task")}
    for name, column in _COLUMNS:
        if name not in present:
            op.add_column("scheduled_task", column())
    indexes = {index["name"] for index in inspector.get_indexes("scheduled_task")}
    if "idx_scheduled_task_worktree_workspace" not in indexes:
        op.create_index(
            "idx_scheduled_task_worktree_workspace",
            "scheduled_task",
            ["worktree_workspace_id"],
        )


def downgrade() -> None:
    op.drop_index("idx_scheduled_task_worktree_workspace", table_name="scheduled_task")
    for name, _ in reversed(_COLUMNS):
        op.drop_column("scheduled_task", name)
