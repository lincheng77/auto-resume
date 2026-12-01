from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Index, Integer, String, Text, text
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base
from app.security import new_id


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    username: Mapped[str] = mapped_column(String(64), unique=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    status: Mapped[str] = mapped_column(String(16), default="active", server_default=text("'active'"))
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=text("CURRENT_TIMESTAMP"))


class AuthSession(Base):
    __tablename__ = "auth_sessions"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(8))  # web | ext
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=text("CURRENT_TIMESTAMP"))


class ExtensionAuthorization(Base):
    """扩展授权（state + PKCE + 一次性短时授权码）。只存摘要，用后即焚。"""

    __tablename__ = "extension_authorizations"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    # start 匿名创建（未登录也可发起）；approve 时绑定当前会话用户
    user_id: Mapped[str | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    state_hash: Mapped[str] = mapped_column(String(64))
    code_challenge: Mapped[str] = mapped_column(String(64))  # S256：BASE64URL(SHA256(verifier))
    code_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)  # 批准后写入
    expires_at: Mapped[datetime] = mapped_column(DateTime)
    used_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=text("CURRENT_TIMESTAMP"))


class ResumeProfile(Base):
    __tablename__ = "resume_profiles"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(128))
    basics_json: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    intention_json: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    catalog_version: Mapped[str] = mapped_column(String(16), default="1.0.0")
    revision: Mapped[int] = mapped_column(Integer, default=1)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=text("CURRENT_TIMESTAMP"))
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, server_default=text("CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP")
    )


# 与 docs/field-catalog-v1.json 的 sections[].id 一致
SECTION_IDS = {
    "education", "work", "internship", "project", "campus", "social_practice",
    "skills", "certificates", "language", "family", "awards", "patents", "papers", "training",
}


class ResumeRecord(Base):
    __tablename__ = "resume_records"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    profile_id: Mapped[str] = mapped_column(ForeignKey("resume_profiles.id", ondelete="CASCADE"), index=True)
    section: Mapped[str] = mapped_column(String(32))
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    content_json: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=text("CURRENT_TIMESTAMP"))
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, server_default=text("CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP")
    )


class FieldAlias(Base):
    """字段别名（P3.2）：scope=global 全局｜platform 平台（配合 platform 列）｜user 属主私有。"""

    __tablename__ = "field_aliases"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    field_key: Mapped[str] = mapped_column(String(96))  # 完整字段 key（须在字段目录内）
    alias: Mapped[str] = mapped_column(String(128))
    scope: Mapped[str] = mapped_column(String(8))  # global | platform | user
    platform: Mapped[str | None] = mapped_column(String(32), nullable=True)  # scope=platform 时的平台 ID
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=True
    )  # scope=user 时的属主
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=text("CURRENT_TIMESTAMP"))

    __table_args__ = (Index("ix_field_aliases_field_key_scope", "field_key", "scope"),)


class FillSession(Base):
    """P2 起使用；表先建好，避免后续迁移缺列。"""

    __tablename__ = "fill_sessions"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    profile_id: Mapped[str] = mapped_column(ForeignKey("resume_profiles.id", ondelete="CASCADE"))
    profile_revision: Mapped[int] = mapped_column(Integer)
    host_hint: Mapped[str] = mapped_column(String(128), default="")
    adapter_id: Mapped[str] = mapped_column(String(32), default="generic")
    adapter_version: Mapped[str] = mapped_column(String(16), default="0")
    summary_json: Mapped[dict | None] = mapped_column(Text, nullable=True)
    request_id: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=text("CURRENT_TIMESTAMP"))
