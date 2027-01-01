"""Bearer-only projections used by the extension. Web editor payloads stay on the web API."""
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db
from app.services.school_names import ALIASES, PRIMARY
from app.models import ResumeProfile, ResumeRecord, User
from app.services.auth_ext import get_current_ext_user

router = APIRouter(prefix="/fill/profiles", tags=["fill"])

# Only identity, date and disambiguation fields needed by the record picker.
SUMMARY_FIELDS = {
    "education": ("school_name", "education_level"),
    "work": ("company_name",),
    "internship": ("company_name",),
    "project": ("project_name",),
    "campus": ("organization_name",),
    "social_practice": ("organization_name",),
    "skills": ("skill_name", "proficiency"),
    "language": ("exam_type", "language"),
    "certificates": ("certificate_name",),
    "family": ("relation", "member_name"),
    "awards": ("award_name",),
    "patents": ("patent_name",),
    "papers": ("paper_title",),
    "training": ("course_name",),
}


@router.get("")
def profiles(user: User = Depends(get_current_ext_user), db: Session = Depends(get_db)) -> list[dict]:
    rows = db.execute(select(ResumeProfile.id, ResumeProfile.name, ResumeProfile.is_default)
                      .where(ResumeProfile.user_id == user.id)
                      .order_by(ResumeProfile.created_at, ResumeProfile.id))
    return [dict(row) for row in rows.mappings()]


@router.get("/{profile_id}/records")
def records(profile_id: str, user: User = Depends(get_current_ext_user),
            db: Session = Depends(get_db)) -> list[dict]:
    if db.scalar(select(ResumeProfile.id).where(
            ResumeProfile.id == profile_id, ResumeProfile.user_id == user.id)) is None:
        raise HTTPException(404, "档案不存在")
    rows = db.scalars(select(ResumeRecord).where(ResumeRecord.profile_id == profile_id)
                      .order_by(ResumeRecord.section, ResumeRecord.sort_order, ResumeRecord.id))
    result = []
    for row in rows:
        fields = SUMMARY_FIELDS.get(row.section, ()) + ("start_date", "end_date")
        keys = [f"{row.section}.{field}" for field in fields]
        content = {k: row.content_json[k] for k in keys if isinstance(row.content_json.get(k), str)}
        aliases = row.content_json.get(ALIASES)
        if row.section == "education" and content.get(PRIMARY) and isinstance(aliases, list):
            content[ALIASES] = [v for v in aliases if isinstance(v, str)][:10]
        result.append(dict(id=row.id, section=row.section, sort_order=row.sort_order, content=content))
    return result
