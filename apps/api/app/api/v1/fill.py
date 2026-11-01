"""POST /fill/resolve、POST /fill/report（docs/form-protocol.md）。

鉴权：Bearer 扩展令牌（auth_sessions(kind='ext')），依赖 get_current_ext_user。
上行只允许字段元信息；下行只有目标字段值及解释（协议 §5 隐私边界）。
"""
import json
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import FillSession, User
from app.schemas.fill import FillReportRequest, FillReportResponse, FillResolveRequest
from app.services.auth_ext import get_current_ext_user
from app.services.resolver.pipeline import MAX_BODY_BYTES, resolve_pipeline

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


@router.post("/report")
def report(
    body: FillReportRequest,
    user: User = Depends(get_current_ext_user),
    db: Session = Depends(get_db),
) -> FillReportResponse:
    """执行摘要上报。至少一次送达、可重复：按 session 幂等合并（同 field_id 覆盖）。"""
    if body.schema_version != 1:
        raise HTTPException(status_code=422, detail={"message": "schema_version 不支持", "supported": [1]})
    session = db.get(FillSession, body.session_id)
    if session is None or session.user_id != user.id:
        # 不区分 404/403，避免探测他人会话
        raise HTTPException(status_code=404, detail="填写会话不存在")

    try:
        summary = json.loads(session.summary_json or "{}")
    except ValueError:
        summary = {}
    if not isinstance(summary, dict):
        summary = {}

    report_block = summary.get("report") if isinstance(summary.get("report"), dict) else {}
    merged: dict[str, dict] = {
        item["field_id"]: item for item in (report_block.get("items") or []) if isinstance(item, dict)
    }
    for item in body.items:
        merged[item.field_id] = item.model_dump()

    stats = {"filled": 0, "skipped": 0, "failed": 0, "stale": 0}
    for item in merged.values():
        status = item.get("status")
        if status in stats:
            stats[status] += 1

    summary["report"] = {
        "items": list(merged.values()),
        "user_added": [u.model_dump() for u in body.user_added],
        "form_revision": body.form_revision,
        "reported_at": datetime.now().isoformat(timespec="seconds"),
        "stats": stats,
    }

    session.summary_json = json.dumps(summary, ensure_ascii=False)
    db.commit()
    return FillReportResponse(ok=True, session_id=session.id, stats=stats)
