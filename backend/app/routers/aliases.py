"""字段别名管理（P3.2，web 会话鉴权）。

- GET  /api/v1/field-aliases         当前用户 user 范围列表 + 平台种子（只读展示）
- POST /api/v1/field-aliases         新增 user 范围别名（field_key 必须在目录 → 422；
                                      同 field_key+alias 重复 → 409）
- DELETE /api/v1/field-aliases/{id}  仅自己的 user 范围可删（platform/global 一律 404）
"""
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.catalog import load_catalog
from app.db import get_db
from app.models import FieldAlias, User
from app.routers.auth import get_current_user

router = APIRouter(prefix="/field-aliases", tags=["field-aliases"])


class AliasCreate(BaseModel):
    field_key: str = Field(min_length=1, max_length=96)
    alias: str = Field(min_length=1, max_length=128)


def _alias_out(a: FieldAlias) -> dict:
    return {
        "id": a.id,
        "field_key": a.field_key,
        "alias": a.alias,
        "scope": a.scope,
        "platform": a.platform,
        "created_at": a.created_at.isoformat() if a.created_at else None,
    }


@router.get("")
def list_aliases(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    mine = db.execute(
        select(FieldAlias)
        .where(FieldAlias.scope == "user", FieldAlias.owner_user_id == user.id)
        .order_by(FieldAlias.created_at, FieldAlias.id)
    ).scalars().all()
    platform = db.execute(
        select(FieldAlias)
        .where(FieldAlias.scope == "platform")
        .order_by(FieldAlias.platform, FieldAlias.field_key, FieldAlias.id)
    ).scalars().all()
    return {"user_aliases": [_alias_out(a) for a in mine], "platform_aliases": [_alias_out(a) for a in platform]}


@router.post("", status_code=201)
def create_alias(
    body: AliasCreate, user: User = Depends(get_current_user), db: Session = Depends(get_db)
) -> dict:
    alias = body.alias.strip()
    if not alias:
        raise HTTPException(status_code=422, detail="alias 不能为空白")
    field_key = body.field_key.strip()
    catalog = load_catalog()
    known = {f.get("key") for s in catalog.get("sections") or [] for f in (s.get("fields") or [])}
    if field_key not in known:
        raise HTTPException(status_code=422, detail=f"field_key 不在字段目录: {field_key}")

    dup = db.execute(
        select(FieldAlias).where(
            FieldAlias.scope == "user",
            FieldAlias.owner_user_id == user.id,
            FieldAlias.field_key == field_key,
            FieldAlias.alias == alias,
        )
    ).scalar_one_or_none()
    if dup is not None:
        raise HTTPException(status_code=409, detail="该别名已存在")

    row = FieldAlias(field_key=field_key, alias=alias, scope="user", owner_user_id=user.id)
    db.add(row)
    db.commit()
    return _alias_out(row)


@router.delete("/{alias_id}", status_code=204)
def delete_alias(
    alias_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)
) -> None:
    row = db.get(FieldAlias, alias_id)
    # 不区分不存在/越权/只读范围，避免探测他人资源；platform 种子为全局只读
    if row is None or row.scope != "user" or row.owner_user_id != user.id:
        raise HTTPException(status_code=404, detail="别名不存在")
    db.delete(row)
    db.commit()
