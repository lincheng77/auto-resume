"""POST /fill/resolve、POST /fill/report（docs/form-protocol.md）。

鉴权：Bearer 扩展令牌（auth_sessions(kind='ext')），依赖 get_current_ext_user。
上行只允许字段元信息；下行只有目标字段值及解释（协议 §5 隐私边界）。
"""
import json
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.catalog import load_catalog
from app.db import get_db
from app.models import FillSession, ResumeProfile, ResumeRecord, User
from app.schemas.fill import (
    FillReportRequest,
    FillReportResponse,
    FillResolveRequest,
    SaveFieldRequest,
)
from app.services.auth_ext import get_current_ext_user
from app.services.resolver.deriving import default_record_for_section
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


@router.post("/save-field")
def save_field(
    body: SaveFieldRequest,
    user: User = Depends(get_current_ext_user),
    db: Session = Depends(get_db),
) -> dict:
    """missing 现场补录「存到资料」（P2.3）。

    - 字段 key 必须存在于字段目录（否则 422，目录外字段不给写）；
    - profile/record 归属校验：越权一律 404，不区分"不存在/无权"以防探测；
    - basics/intention 写 profile JSON，记录区段写 record.content_json（record_id 缺省时
      取该区段确定性默认记录，与 resolver 取值口径一致）；
    - 键 = 完整 field_key（编辑器 SchemaForm 存储约定）；写后 bump profile.revision
      （record 变更也 bump，便于面板/编辑器乐观锁感知）。
    """
    catalog_by_key = {
        f.get("key"): f for s in load_catalog().get("sections") or [] for f in (s.get("fields") or [])
    }
    if body.field_key not in catalog_by_key:
        raise HTTPException(status_code=422, detail=f"字段 key 不在字段目录中：{body.field_key}")
    if body.value is None or (isinstance(body.value, str) and not body.value.strip()):
        raise HTTPException(status_code=422, detail="value 不能为空")

    profile = db.get(ResumeProfile, body.profile_id)
    if profile is None or profile.user_id != user.id:
        raise HTTPException(status_code=404, detail="档案不存在")

    section, _name = body.field_key.split(".", 1)
    if section in PROFILE_JSON_SECTIONS:
        source = profile.basics_json if section == "basics" else profile.intention_json
        # JSON 列整体替换以触发 SQLAlchemy 变更检测
        updated = dict(source or {})
        updated[body.field_key] = body.value
        if section == "basics":
            profile.basics_json = updated
        else:
            profile.intention_json = updated
    else:
        record: ResumeRecord | None = None
        if body.record_id:
            record = db.get(ResumeRecord, body.record_id)
            if record is None or record.profile_id != profile.id:
                raise HTTPException(status_code=404, detail="记录不存在")
        else:
            records = list(
                db.execute(
                    select(ResumeRecord).where(ResumeRecord.profile_id == profile.id)
                ).scalars().all()
            )
            record = default_record_for_section(section, records)
            if record is None:
                raise HTTPException(status_code=422, detail=f"该分区还没有记录，无法保存：{section}")
        updated = dict(record.content_json or {})
        updated[body.field_key] = body.value
        record.content_json = updated

    profile.revision += 1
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
