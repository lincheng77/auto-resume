"""POST /fill/resolve、POST /fill/report（docs/form-protocol.md）。

鉴权：Bearer 扩展令牌（auth_sessions(kind='ext')），依赖 get_current_ext_user。
上行只允许字段元信息；下行只有目标字段值及解释（协议 §5 隐私边界）。
"""
import json
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import FillSession, ResumeRecord, User
from app.schemas.fill import (
    FillReportRequest,
    FillReportResponse,
    FillResolveRequest,
    PlanCheck,
    SaveFieldRequest,
)
from app.services.auth_ext import get_current_ext_user
from app.services.fill_plans import check_plan
from app.services.resolver.pipeline import MAX_BODY_BYTES, PROFILE_JSON_SECTIONS, resolve_pipeline

router = APIRouter(prefix="/fill", tags=["fill"])


@router.post("/resolve")
def resolve(
    request: Request,
    body: FillResolveRequest,
    user: User = Depends(get_current_ext_user),
    db: Session = Depends(get_db),
):
    # 协议 §1/§4：请求体 ≤ 256 KB，超出 413
    content_length = request.headers.get("content-length")
    if content_length and content_length.isdigit() and int(content_length) > MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail="请求体超过 256KB 限制")
    return resolve_pipeline(db, user, body.profile_id, body)


@router.post("/check")
def check(body: PlanCheck, user: User = Depends(get_current_ext_user), db: Session = Depends(get_db)) -> dict:
    check_plan(db, user.id, body)
    return {"ok": True}


@router.post("/save-field")
def save_field(body: SaveFieldRequest, user: User = Depends(get_current_ext_user),
               db: Session = Depends(get_db)) -> dict:
    """Authorise each addition against the original missing field and its binding."""
    profile, session, snapshot, plan = check_plan(db, user.id, body, lock=True)
    item = next((i for i in plan.results if i.field_id == body.field_id), None)
    if (not item or item.status != "missing" or not item.prompt_to_profile
            or item.missing_field_key != body.field_key):
        raise HTTPException(422, "该字段不允许在当前方案中补录")
    if body.value is None or (isinstance(body.value, str) and not body.value.strip()):
        raise HTTPException(422, "value 不能为空")

    section = body.field_key.split(".", 1)[0]
    if section in PROFILE_JSON_SECTIONS:
        if body.record_id is not None:
            raise HTTPException(422, "个人信息与求职意向不能指定经历记录")
        target = profile
        column = "basics_json" if section == "basics" else "intention_json"
    else:
        expected = snapshot.get("save_bindings", {}).get(body.field_id)
        if not expected or expected != body.record_id:
            raise HTTPException(409, "请重新确认补录所属记录")
        target = db.scalar(select(ResumeRecord).where(
            ResumeRecord.id == expected, ResumeRecord.profile_id == profile.id,
            ResumeRecord.section == section).with_for_update())
        if target is None:
            raise HTTPException(404, "记录不存在")
        column = "content_json"
    updated = dict(getattr(target, column) or {})
    existing = updated.get(body.field_key)
    if existing is not None and existing != [] and not (isinstance(existing, str) and not existing.strip()):
        if existing == body.value and type(existing) is type(body.value):
            return {"ok": True, "revision": profile.revision}
        raise HTTPException(409, "该字段已有内容，请重新解析")
    updated[body.field_key] = body.value
    setattr(target, column, updated)
    profile.revision += 1
    snapshot["execution_revision"] = profile.revision
    session.summary_json = json.dumps(snapshot, ensure_ascii=False)
    db.commit()
    return {"ok": True, "revision": profile.revision}


@router.post("/report")
def report(
    body: FillReportRequest,
    user: User = Depends(get_current_ext_user),
    db: Session = Depends(get_db),
) -> FillReportResponse:
    """执行摘要上报。至少一次送达、可重复：按 session 幂等合并（同 field_id 覆盖）。"""
    if body.schema_version != 1:
        raise HTTPException(status_code=422, detail={"message": "schema_version 不支持", "supported": [1]})
    session = db.scalar(select(FillSession).where(
        FillSession.id == body.session_id, FillSession.user_id == user.id).with_for_update())
    if session is None:
        # 不区分 404/403，避免探测他人会话
        raise HTTPException(status_code=404, detail="填写会话不存在")

    try:
        summary = json.loads(session.summary_json or "{}")
    except ValueError:
        summary = {}
    if not isinstance(summary, dict):
        summary = {}

    if "form_revision" in summary and body.form_revision != summary["form_revision"]:
        raise HTTPException(409, "报告与表单版本不一致")
    report_block = summary.get("report") if isinstance(summary.get("report"), dict) else {}
    merged: dict[str, dict] = {
        item["field_id"]: item for item in (report_block.get("items") or []) if isinstance(item, dict)
    }
    for item in body.items:
        # Driver messages can contain actual field values. Keep only status and machine codes.
        merged[item.field_id] = item.model_dump(exclude={"reason"})

    stats = {"filled": 0, "skipped": 0, "failed": 0, "stale": 0}
    for item in merged.values():
        status = item.get("status")
        if status in stats:
            stats[status] += 1

    summary["report"] = {
        "items": list(merged.values()),
        "user_added": [u.model_dump(exclude={"value"}) for u in body.user_added],
        "form_revision": body.form_revision,
        "reported_at": datetime.now().isoformat(timespec="seconds"),
        "stats": stats,
    }

    session.summary_json = json.dumps(summary, ensure_ascii=False)
    db.commit()
    return FillReportResponse(ok=True, session_id=session.id, stats=stats)
