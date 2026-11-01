import hashlib
from datetime import timedelta

from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db
from app.models import AuthSession, User
from app.security import new_session_token, utcnow, verify_password

router = APIRouter(prefix="/auth", tags=["auth"])

COOKIE_NAME = "ar_sid"


class LoginIn(BaseModel):
    username: str
    password: str


def _issue_session(db: Session, user: User, response: Response) -> None:
    settings = get_settings()
    token, token_hash = new_session_token()
    db.add(AuthSession(
        user_id=user.id,
        kind="web",
        token_hash=token_hash,
        expires_at=utcnow() + timedelta(hours=settings.session_ttl_hours),
    ))
    db.commit()
    response.set_cookie(
        COOKIE_NAME,
        token,
        httponly=True,
        samesite="lax",
        max_age=settings.session_ttl_hours * 3600,
    )


def get_current_user(
    ar_sid: str | None = Cookie(default=None),
    db: Session = Depends(get_db),
) -> User:
    if not ar_sid:
        raise HTTPException(status_code=401, detail="未登录")
    token_hash = hashlib.sha256(ar_sid.encode()).hexdigest()
    session = db.execute(
        select(AuthSession).where(AuthSession.token_hash == token_hash)
    ).scalar_one_or_none()
    if (
        session is None
        or session.kind != "web"
        or session.revoked_at is not None
        or session.expires_at < utcnow()
    ):
        raise HTTPException(status_code=401, detail="会话无效或已过期")
    user = db.get(User, session.user_id)
    if user is None or user.status != "active":
        raise HTTPException(status_code=401, detail="账号不可用")
    return user


@router.post("/login")
def login(body: LoginIn, request: Request, response: Response, db: Session = Depends(get_db)) -> dict:
    _check_origin(request)
    user = db.execute(select(User).where(User.username == body.username)).scalar_one_or_none()
    if user is None or not verify_password(body.password, user.password_hash):
        raise HTTPException(status_code=401, detail="用户名或密码错误")
    if user.status != "active":
        raise HTTPException(status_code=403, detail="账号已被禁用")
    _issue_session(db, user, response)
    return {"id": user.id, "username": user.username}


@router.get("/me")
def me(user: User = Depends(get_current_user)) -> dict:
    return {"id": user.id, "username": user.username}


@router.post("/logout")
def logout(
    request: Request,
    response: Response,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    _check_origin(request)
    ar_sid = request.cookies.get(COOKIE_NAME)
    if ar_sid:
        token_hash = hashlib.sha256(ar_sid.encode()).hexdigest()
        session = db.execute(
            select(AuthSession).where(AuthSession.token_hash == token_hash)
        ).scalar_one_or_none()
        if session:
            session.revoked_at = utcnow()
            db.commit()
    response.delete_cookie(COOKIE_NAME)
    return {"ok": True}


def _check_origin(request: Request) -> None:
    """轻量 CSRF 防护：浏览器会带 Origin，校验其主机与 Host 一致；无 Origin 的非浏览器客户端放行。"""
    origin = request.headers.get("origin")
    if not origin:
        return
    try:
        from urllib.parse import urlparse

        origin_host = (urlparse(origin).netloc.split("@")[-1] or "").split(":")[0]
        host = (request.headers.get("host", "")).split(":")[0]
        if origin_host and host and origin_host != host:
            raise HTTPException(status_code=403, detail="跨站请求被拒绝")
    except ValueError:
        raise HTTPException(status_code=403, detail="Origin 非法")
