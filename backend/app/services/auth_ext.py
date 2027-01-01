"""扩展授权：state + PKCE(S256) + 一次性短时授权码（docs/form-protocol.md §8）。

时序：扩展后台生成 state+verifier → POST /auth/ext/start（匿名，无需会话）
→ 扩展通过普通标签页打开管理站 /extension-auth → 未登录先登录（页内回跳）
→ 用户批准（web 会话，此时把 user_id 绑定到授权行）→ 一次性授权码（60s）
→ 扩展用 code+verifier 换扩展令牌（公开端点）。
服务端只存摘要（state_hash/code_hash），令牌落 auth_sessions(kind='ext')。
匿名 start 只创建无属主请求行，不产生任何凭证；批准必须持有效 web 会话。
"""
import base64
import hashlib
import hmac
import secrets
from datetime import timedelta

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import AuthSession, ExtensionAuthorization, User
from app.routers.auth import get_current_user
from app.security import new_session_token, utcnow

router = APIRouter(prefix="/auth/ext", tags=["auth-ext"])

AUTH_TTL_SECONDS = 15 * 60  # start 后需在该窗口内完成批准
CODE_TTL_SECONDS = 60  # 授权码一次性、短时（≤60s）
EXT_TOKEN_TTL_HOURS = 30 * 24  # 扩展令牌有效期，可撤销（auth_sessions.revoked_at）


def _sha256(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _pkce_challenge(code_verifier: str) -> str:
    """RFC 7636 S256：BASE64URL(SHA256(ASCII(verifier)))，无填充。"""
    digest = hashlib.sha256(code_verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


class ExtStartIn(BaseModel):
    state: str = Field(min_length=8, max_length=128)
    code_challenge: str = Field(min_length=43, max_length=128)


class ExtApproveIn(BaseModel):
    expected_user_id: str = Field(min_length=1, max_length=32)
    state: str = Field(min_length=8, max_length=128)
    authorization_id: str = Field(min_length=1, max_length=32)


class ExtTokenIn(BaseModel):
    authorization_id: str = Field(min_length=1, max_length=32)
    code: str = Field(min_length=1, max_length=128)
    code_verifier: str = Field(min_length=43, max_length=128, pattern=r"^[A-Za-z0-9._~-]+$")


def _approvable_authorization(db: Session, user: User, authorization_id: str) -> ExtensionAuthorization:
    """批准目标行：匿名行（无属主）由当前用户认领；已属主行只允许属主本人。"""
    row = db.get(ExtensionAuthorization, authorization_id, with_for_update=True)
    if row is None or (row.user_id is not None and row.user_id != user.id):
        raise HTTPException(status_code=404, detail="授权请求不存在")
    return row


@router.post("/start")
def ext_start(body: ExtStartIn, db: Session = Depends(get_db)) -> dict:
    """匿名创建授权请求行：未登录也可发起，批准时才绑定用户。

    顺带清理早已过期的无属主行，避免匿名端点被用来堆积垃圾数据。
    """
    db.execute(delete(ExtensionAuthorization).where(
        ExtensionAuthorization.user_id.is_(None),
        ExtensionAuthorization.expires_at < utcnow(),
    ))
    row = ExtensionAuthorization(
        user_id=None,
        state_hash=_sha256(body.state),
        code_challenge=body.code_challenge,
        expires_at=utcnow() + timedelta(seconds=AUTH_TTL_SECONDS),
    )
    db.add(row)
    db.commit()
    return {"authorization_id": row.id}


@router.get("/pending")
def ext_pending(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> list[dict]:
    rows = db.execute(
        select(ExtensionAuthorization)
        .where(
            ExtensionAuthorization.user_id == user.id,
            ExtensionAuthorization.used_at.is_(None),
            ExtensionAuthorization.code_hash.is_(None),  # 尚未批准
            ExtensionAuthorization.expires_at > utcnow(),
        )
        .order_by(ExtensionAuthorization.created_at)
    ).scalars().all()
    return [
        {"authorization_id": r.id, "created_at": r.created_at.isoformat() if r.created_at else None}
        for r in rows
    ]


@router.post("/approve")
def ext_approve(
    body: ExtApproveIn,
    user: User = Depends(get_current_user),  # web 会话：用户在管理站确认
    db: Session = Depends(get_db),
) -> dict:
    if user.id != body.expected_user_id:
        raise HTTPException(409, "登录账号已切换，请刷新并重新确认授权账号")
    row = _approvable_authorization(db, user, body.authorization_id)
    if not hmac.compare_digest(row.state_hash, _sha256(body.state)):
        raise HTTPException(400, "授权请求不一致，请从扩展重新连接")
    if row.used_at is not None or row.code_hash is not None:
        raise HTTPException(status_code=409, detail="授权请求已批准过")
    if row.expires_at is not None and row.expires_at < utcnow():
        raise HTTPException(status_code=400, detail="授权请求已过期，请从扩展重新发起")
    row.user_id = user.id  # 批准时把匿名请求绑定到当前用户
    code = secrets.token_urlsafe(32)  # 一次性授权码，只在响应中出现一次
    row.code_hash = _sha256(code)
    row.expires_at = utcnow() + timedelta(seconds=CODE_TTL_SECONDS)
    db.commit()
    return {"code": code}


@router.post("/token")
def ext_token(body: ExtTokenIn, db: Session = Depends(get_db)) -> dict:
    """公开端点：code + code_verifier 换扩展令牌。长期令牌绝不出现在 URL。"""
    row = db.get(ExtensionAuthorization, body.authorization_id, with_for_update=True)
    if row is None:
        raise HTTPException(status_code=404, detail="授权请求不存在")
    if row.used_at is not None:
        raise HTTPException(status_code=409, detail="授权码已使用")
    if row.code_hash is None or row.expires_at is None:
        raise HTTPException(status_code=400, detail="授权请求尚未批准")
    if row.expires_at < utcnow():
        raise HTTPException(status_code=400, detail="授权码已过期，请重新发起连接")
    if not hmac.compare_digest(row.code_hash, _sha256(body.code)):
        raise HTTPException(status_code=400, detail="授权码无效")
    if not hmac.compare_digest(row.code_challenge, _pkce_challenge(body.code_verifier)):
        raise HTTPException(status_code=400, detail="code_verifier 校验失败")

    user = db.get(User, row.user_id)
    if user is None or user.status != "active":
        raise HTTPException(status_code=401, detail="账号不可用")

    row.used_at = utcnow()  # 用后即焚
    token, token_hash = new_session_token()
    db.add(AuthSession(
        user_id=user.id,
        kind="ext",
        token_hash=token_hash,
        expires_at=utcnow() + timedelta(hours=EXT_TOKEN_TTL_HOURS),
    ))
    db.commit()
    return {"token": token, "expires_in": EXT_TOKEN_TTL_HOURS * 3600, "user_id": user.id}


# ---------------------------------------------------------------------------
# 扩展令牌鉴权依赖（fill 等扩展端点使用）
# ---------------------------------------------------------------------------

def get_current_ext_user(
    authorization: str = Header(default=""),
    db: Session = Depends(get_db),
) -> User:
    """Bearer 扩展令牌鉴权。复用 auth.py 的会话语义，kind 限定为 ext。"""
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="缺少扩展令牌")
    token = authorization[len("Bearer "):].strip()
    if not token:
        raise HTTPException(status_code=401, detail="缺少扩展令牌")
    token_hash = _sha256(token)
    session = db.execute(
        select(AuthSession).where(AuthSession.token_hash == token_hash)
    ).scalar_one_or_none()
    if (
        session is None
        or session.kind != "ext"
        or session.revoked_at is not None
        or session.expires_at < utcnow()
    ):
        raise HTTPException(status_code=401, detail="扩展令牌无效或已过期")
    user = db.get(User, session.user_id)
    if user is None or user.status != "active":
        raise HTTPException(status_code=401, detail="账号不可用")
    return user
