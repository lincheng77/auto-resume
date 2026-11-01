"""field_aliases: 字段别名表（P3.2）

scope: global 全局 | platform 平台（配合 platform 列）| user 属主私有；
索引 (field_key, scope) 支撑 resolver 按字段 key 批量取别名。

Revision ID: 0003
Revises: 0002
Create Date: 2026-11-01
"""
from alembic import op
import sqlalchemy as sa

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "field_aliases",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("field_key", sa.String(96), nullable=False),
        sa.Column("alias", sa.String(128), nullable=False),
        sa.Column("scope", sa.String(8), nullable=False),
        sa.Column("platform", sa.String(32), nullable=True),
        sa.Column("owner_user_id", sa.String(32), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
    )
    op.create_index("ix_field_aliases_field_key_scope", "field_aliases", ["field_key", "scope"])


def downgrade() -> None:
    op.drop_index("ix_field_aliases_field_key_scope", table_name="field_aliases")
    op.drop_table("field_aliases")
