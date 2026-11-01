from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import SECTION_IDS, ResumeProfile, ResumeRecord
from app.routers.auth import get_current_user
from app.models import User

router = APIRouter(prefix="/profiles", tags=["profiles"])


class ProfileCreate(BaseModel):
    name: str = Field(min_length=1, max_length=128)


class ProfileUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    basics_json: dict | None = None
    intention_json: dict | None = None
    expected_revision: int


class RecordCreate(BaseModel):
    section: str
    content: dict
    sort_order: int = 0


class RecordUpdate(BaseModel):
    content: dict | None = None
    sort_order: int | None = None


def _own_profile(db: Session, user: User, profile_id: str) -> ResumeProfile:
    profile = db.get(ResumeProfile, profile_id)
    if profile is None or profile.user_id != user.id:
        # 不区分 404/403，避免探测他人资源
        raise HTTPException(status_code=404, detail="档案不存在")
    return profile


def _profile_out(p: ResumeProfile) -> dict:
    return {
        "id": p.id,
        "name": p.name,
        "basics_json": p.basics_json or {},
        "intention_json": p.intention_json or {},
        "catalog_version": p.catalog_version,
        "revision": p.revision,
        "is_default": p.is_default,
        "updated_at": p.updated_at.isoformat() if p.updated_at else None,
    }


@router.get("")
def list_profiles(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> list[dict]:
    rows = db.execute(
        select(ResumeProfile).where(ResumeProfile.user_id == user.id).order_by(ResumeProfile.created_at)
    ).scalars().all()
    return [_profile_out(p) for p in rows]


@router.post("", status_code=201)
def create_profile(body: ProfileCreate, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    count = len(db.execute(select(ResumeProfile.id).where(ResumeProfile.user_id == user.id)).all())
    profile = ResumeProfile(user_id=user.id, name=body.name, is_default=count == 0)
    db.add(profile)
    db.commit()
    return _profile_out(profile)


@router.get("/{profile_id}")
def get_profile(profile_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    return _profile_out(_own_profile(db, user, profile_id))


@router.patch("/{profile_id}")
def update_profile(
    profile_id: str,
    body: ProfileUpdate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    profile = _own_profile(db, user, profile_id)
    if body.expected_revision != profile.revision:
        raise HTTPException(
            status_code=409,
            detail={"message": "档案已被其他会话修改", "current_revision": profile.revision},
        )
    if body.name is not None:
        profile.name = body.name
    if body.basics_json is not None:
        profile.basics_json = body.basics_json
    if body.intention_json is not None:
        profile.intention_json = body.intention_json
    profile.revision += 1
    db.commit()
    return _profile_out(profile)


@router.delete("/{profile_id}", status_code=204)
def delete_profile(profile_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> None:
    profile = _own_profile(db, user, profile_id)
    db.delete(profile)
    db.commit()


# ---------- 重复经历记录 ----------

@router.get("/{profile_id}/records")
def list_records(
    profile_id: str,
    section: str | None = None,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[dict]:
    profile = _own_profile(db, user, profile_id)
    stmt = select(ResumeRecord).where(ResumeRecord.profile_id == profile.id)
    if section:
        stmt = stmt.where(ResumeRecord.section == section)
    rows = db.execute(stmt.order_by(ResumeRecord.section, ResumeRecord.sort_order)).scalars().all()
    return [
        {"id": r.id, "section": r.section, "sort_order": r.sort_order, "content": r.content_json,
         "updated_at": r.updated_at.isoformat() if r.updated_at else None}
        for r in rows
    ]


@router.post("/{profile_id}/records", status_code=201)
def create_record(
    profile_id: str,
    body: RecordCreate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    profile = _own_profile(db, user, profile_id)
    if body.section not in SECTION_IDS:
        raise HTTPException(status_code=422, detail=f"非法分区: {body.section}")
    record = ResumeRecord(profile_id=profile.id, section=body.section, content_json=body.content, sort_order=body.sort_order)
    db.add(record)
    db.commit()
    return {"id": record.id, "section": record.section, "sort_order": record.sort_order, "content": record.content_json}


def _own_record(db: Session, user: User, profile_id: str, record_id: str) -> ResumeRecord:
    profile = _own_profile(db, user, profile_id)
    record = db.get(ResumeRecord, record_id)
    if record is None or record.profile_id != profile.id:
        raise HTTPException(status_code=404, detail="记录不存在")
    return record


@router.patch("/{profile_id}/records/{record_id}")
def update_record(
    profile_id: str,
    record_id: str,
    body: RecordUpdate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    record = _own_record(db, user, profile_id, record_id)
    if body.content is not None:
        record.content_json = body.content
    if body.sort_order is not None:
        record.sort_order = body.sort_order
    db.commit()
    return {"id": record.id, "section": record.section, "sort_order": record.sort_order, "content": record.content_json}


@router.delete("/{profile_id}/records/{record_id}", status_code=204)
def delete_record(
    profile_id: str,
    record_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> None:
    record = _own_record(db, user, profile_id, record_id)
    db.delete(record)
    db.commit()
