import hashlib
import uuid
from datetime import datetime, timezone

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError

_pw = PasswordHasher()


def hash_password(plain: str) -> str:
    return _pw.hash(plain)


def verify_password(plain: str, hashed: str) -> bool:
    try:
        return _pw.verify(hashed, plain)
    except VerificationError:
        return False


def new_id() -> str:
    return uuid.uuid4().hex


def new_session_token() -> tuple[str, str]:
    """返回 (原始令牌, sha256摘要)。只落库摘要。"""
    token = uuid.uuid4().hex + uuid.uuid4().hex
    return token, hashlib.sha256(token.encode()).hexdigest()


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)
