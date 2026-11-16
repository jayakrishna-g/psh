"""Remember where folded workspace IDs went.

Revision ID: 0010
Revises: 0009
"""

import sqlalchemy as sa
from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if "workspace_alias" not in inspector.get_table_names():
        op.create_table(
            "workspace_alias",
            sa.Column("source_id", sa.String(), primary_key=True),
            sa.Column("target_id", sa.String(), nullable=False),
            sa.Column("created_at", sa.String(), nullable=False),
        )
    indexes = {index["name"] for index in sa.inspect(op.get_bind()).get_indexes("workspace_alias")}
    if "ix_workspace_alias_target_id" not in indexes:
        op.create_index("ix_workspace_alias_target_id", "workspace_alias", ["target_id"])


def downgrade() -> None:
    op.drop_index("ix_workspace_alias_target_id", table_name="workspace_alias")
    op.drop_table("workspace_alias")
