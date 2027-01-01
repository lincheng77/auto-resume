"""Operator-only provisioning for a private deployment. No public registration route."""
import argparse
import getpass
import sys

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db import SessionLocal
from app.models import User
from app.security import hash_password


def create_user(db: Session, username: str, password: str) -> None:
    username = username.strip()
    if not 1 <= len(username) <= 64 or not username.isprintable():
        raise ValueError("请输入 1 至 64 个可显示字符作为用户名")
    if len(password) < 12 or not password.strip():
        raise ValueError("密码至少需要 12 个字符，且不能全为空白")
    db.add(User(username=username, password_hash=hash_password(password)))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise ValueError("创建失败，请检查用户名是否已存在") from None


def main() -> None:
    parser = argparse.ArgumentParser(description="为资料中心新建独立账号")
    parser.add_argument("username")
    args = parser.parse_args()
    if not sys.stdin.isatty():
        parser.error("请使用交互终端。密码不接受命令行传参或管道输入")
    password = getpass.getpass("输入密码：")
    if password != getpass.getpass("再次输入："):
        parser.error("两次输入不一致")
    try:
        with SessionLocal() as db:
            create_user(db, args.username, password)
    except ValueError as exc:
        parser.error(str(exc))
    print("账号已创建，请本人登录并创建档案")


if __name__ == "__main__":
    main()
