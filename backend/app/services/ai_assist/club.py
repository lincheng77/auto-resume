"""Authenticated, read-only review of one explicitly previewed organization name."""
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import ResumeProfile, ResumeRecord
from app.services.campus_clubs import club_fields, club_review

from . import service
from .deepseek import ClubReply, DeepSeekMatcher, ProviderError


class ClubRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    expected_revision: int = Field(ge=1)
    confirmed_name: str = Field(min_length=2, max_length=48)
    consent: bool


def suggest_club(db: Session, uid: str, profile_id: str, record_id: str,
                 body: ClubRequest, matcher: DeepSeekMatcher) -> ClubReply:
    if not body.consent:
        raise HTTPException(422, "请先确认发送范围。")

    def check_snapshot() -> str:
        row = db.execute(
            select(ResumeRecord.content_json, ResumeProfile.revision)
            .join(ResumeProfile, ResumeProfile.id == ResumeRecord.profile_id)
            .where(ResumeProfile.user_id == uid, ResumeProfile.id == profile_id,
                   ResumeRecord.section == "campus", ResumeRecord.id == record_id)
        ).one_or_none()
        if row is None:
            raise HTTPException(404, "找不到该校园经历。")
        data, revision = row
        name = club_fields(data or {})[0]
        if revision != body.expected_revision or name != body.confirmed_name:
            raise HTTPException(409, "档案已变更，请重新核对。")
        if not club_review(data or {})["ai_available"]:
            raise HTTPException(422, "该记录仅支持手动标记。")
        return name

    name = check_snapshot()
    db.rollback()  # Release the read transaction while waiting for the provider.
    try:
        result = service.gate.call(
            (uid, "club_suggestion", profile_id, record_id, body.expected_revision),
            lambda: matcher.suggest_club(name),
        )
    except ProviderError:
        raise HTTPException(503, "暂时无法提供 AI 建议，请手动标记。") from None
    check_snapshot()
    return result
