"""Initial schema with collapsed pre-Alembic migration history.

Single migration aligning the schema with the live ORM:
``workspace``, ``chat``, ``chat_segment``, ``auth_token``, plus the
function-based ``workspace_root_key`` unique index that the ORM can't
express directly.

History note: prior alembic revisions (b63181f8cf2f, a1c2f9e4d3b0,
b2d7e45a1f09, c8a4e2f1d930) were never actually applied to any user's
DB because prod-mode startup historically used ``Base.metadata.create_all``
instead of ``alembic upgrade head``. We collapsed them into this single
revision. ``migrate_db`` now validates and adopts compatible untracked
``create_all`` databases without deleting their data.

Revision ID: 0001
Revises:
Create Date: 2026-04-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import sqlite

revision: str = '0001'
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        'auth_token',
        sa.Column('id', sa.String(), nullable=False),
        sa.Column('provider', sa.String(), nullable=False),
        sa.Column('data', sqlite.JSON(), nullable=False),
        sa.Column('created_at', sa.String(), nullable=False),
        sa.Column('updated_at', sa.String(), nullable=False),
        sa.PrimaryKeyConstraint('id'),
    )

    op.create_table(
        'runtime_metadata',
        sa.Column('key', sa.String(), nullable=False),
        sa.Column('value', sa.String(), nullable=False),
        sa.Column('updated_at', sa.String(), nullable=False),
        sa.PrimaryKeyConstraint('key'),
    )

    op.create_table(
        'workspace',
        sa.Column('id', sa.String(), nullable=False),
        sa.Column('workspace_root', sa.String(), nullable=False),
        sa.Column('workspace_key', sa.String(), nullable=True),
        sa.Column('cwd', sa.String(), nullable=True),
        sa.Column('client_context', sqlite.JSON(), nullable=False),
        sa.Column('mcp_config_path', sa.String(), nullable=True),
        sa.Column('created_at', sa.String(), nullable=False),
        sa.Column('updated_at', sa.String(), nullable=False),
        sa.Column('last_accessed_at', sa.String(), nullable=False),
        sa.PrimaryKeyConstraint('id'),
    )

    # Function-based unique index — alembic autogenerate can't express
    # COALESCE in batch ops, so we use raw SQL. IF NOT EXISTS keeps this
    # compatible with legacy `create_all`-shaped databases adopted by
    # ``migrate_db``.
    op.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS workspace_root_key "
        "ON workspace(workspace_root, COALESCE(workspace_key, ''))"
    )

    op.create_table(
        'chat',
        sa.Column('id', sa.String(), nullable=False),
        sa.Column('user_id', sa.String(), nullable=False),
        sa.Column('workspace_id', sa.String(), nullable=True),
        sa.Column('title', sa.String(), nullable=True),
        sa.Column('status', sa.String(), nullable=False),
        sa.Column('is_pinned', sa.Integer(), nullable=False),
        sa.Column('metadata', sqlite.JSON(), nullable=False),
        sa.Column('extra', sqlite.JSON(), nullable=False),
        sa.Column('created_at', sa.String(), nullable=False),
        sa.Column('updated_at', sa.String(), nullable=False),
        sa.ForeignKeyConstraint(['workspace_id'], ['workspace.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
    )
    with op.batch_alter_table('chat', schema=None) as batch_op:
        batch_op.create_index('idx_chat_user_updated', ['user_id', 'updated_at'], unique=False)
        batch_op.create_index('idx_chat_workspace', ['workspace_id', 'updated_at'], unique=False)

    op.create_table(
        'chat_segment',
        sa.Column('chat_id', sa.String(), nullable=False),
        sa.Column('seq', sa.Integer(), nullable=False),
        sa.Column('path', sa.String(), nullable=False),
        sa.Column('first_line_kind', sa.String(), nullable=False),
        sa.Column('created_at', sa.String(), nullable=False),
        sa.ForeignKeyConstraint(['chat_id'], ['chat.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('chat_id', 'seq'),
    )


def downgrade() -> None:
    op.drop_table('chat_segment')
    with op.batch_alter_table('chat', schema=None) as batch_op:
        batch_op.drop_index('idx_chat_workspace')
        batch_op.drop_index('idx_chat_user_updated')
    op.drop_table('chat')
    op.execute("DROP INDEX IF EXISTS workspace_root_key")
    op.drop_table('workspace')
    op.drop_table('runtime_metadata')
    op.drop_table('auth_token')
