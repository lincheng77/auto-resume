"""Recheck ownership and freshness at the write boundary, including in-plan additions."""
import json

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import FillSession, ResumeProfile
from app.schemas.fill import FillResolveResponse, PlanCheck
from app.security import utcnow


def check_plan(db: Session, uid: str, body: PlanCheck, *, lock: bool = False):
    query = (select(ResumeProfile, FillSession)
             .join(FillSession, FillSession.profile_id == ResumeProfile.id)
             .where(ResumeProfile.user_id == uid, FillSession.user_id == uid,
                    ResumeProfile.id == body.profile_id, FillSession.id == body.session_id))
    if lock:
        query = query.with_for_update()
    row = db.execute(query.execution_options(populate_existing=True)).one_or_none()
    if not row:
        raise HTTPException(404, "填写方案不可用，请重新解析")
    profile, session = row
    try:
        snapshot = json.loads(session.summary_json or "{}")
        plan = FillResolveResponse.model_validate(snapshot)
    except (ValueError, TypeError):
        raise HTTPException(409, "填写方案无效，请重新解析") from None
    # Only additions made under this same plan may advance its execution revision.
    if (plan.session_id != body.session_id or plan.expires_at <= utcnow()
            or plan.profile_revision != session.profile_revision
            or snapshot.get("execution_revision", plan.profile_revision) != profile.revision
            or snapshot.get("form_revision") != body.form_revision):
        raise HTTPException(409, "档案或表单已变化，或方案已过期，请重新解析")
    return profile, session, snapshot, plan
