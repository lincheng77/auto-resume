"""启动时确保管理员账号存在（幂等）。首版无公开注册。"""
from sqlalchemy import select

from app.config import get_settings
from app.db import SessionLocal
from app.models import User
from app.security import hash_password


def ensure_admin() -> None:
    settings = get_settings()
    if not settings.admin_initial_password:
        return
    with SessionLocal() as db:
        existing = db.execute(select(User).where(User.username == settings.admin_username)).scalar_one_or_none()
        if existing:
            return
        db.add(User(
            username=settings.admin_username,
            password_hash=hash_password(settings.admin_initial_password),
        ))
        db.commit()
