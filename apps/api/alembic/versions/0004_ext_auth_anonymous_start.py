"""extension_authorizations.user_id 可空：start 匿名创建，approve 时绑定用户

未登录也能从扩展发起连接（start 不再要求 web 会话）；
管理站授权页负责先登录再批准。安全不变：approve/token 仍校验
会话与 PKCE，user_id 在批准时绑定。

Revision ID: 0004
Revises: 0003
Create Date: 2026-11-30
"""
from alembic import op
import sqlalchemy as sa

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.alter_column(
        "extension_authorizations",
        "user_id",
        existing_type=sa.String(32),
        nullable=True,
    )


def downgrade() -> None:
    op.alter_column(
        "extension_authorizations",
        "user_id",
        existing_type=sa.String(32),
        nullable=False,
    )
