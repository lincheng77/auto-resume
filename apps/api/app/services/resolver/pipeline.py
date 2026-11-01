"""resolve 流水线：按 docs/form-protocol.md §2 组装响应并落 fill_session。

每字段：匹配（matching）→ 取值（含派生 deriving）→ 转换（converting）→ status/value/source/reason。

P2.2 的 group_bindings 恒为空（P2.3 做组↔记录绑定）；记录区段字段在无绑定时取
确定性默认记录（education 取毕业且层次最高者，其余取 sort_order 第一条）。
跨区段歧义用组内上下文消解：重复组内其他成员唯一命中的区段，作为同组歧义字段的首选区段。
"""
import json
from datetime import timedelta
from collections import Counter

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.catalog import load_catalog
from app.models import FillSession, ResumeProfile, ResumeRecord, User
from app.schemas.fill import (
    CandidateItem,
    FillResolveRequest,
    FillResolveResponse,
    ResolveField,
    ResolveResultItem,
    SourceInfo,
    ValueOut,
)
from app.security import utcnow
from app.services.resolver import converting, deriving, matching
from app.services.resolver.deriving import derive as derive_value

SESSION_TTL_SECONDS = 15 * 60  # 方案有效期
MAX_FIELDS = 300
MAX_GROUPS = 50
MAX_OPTIONS = 200
MAX_BODY_BYTES = 256 * 1024

# 非 record 区段（profile JSON 直存）：key 前缀 → profile 上的 JSON 列
PROFILE_JSON_SECTIONS = {"basics", "intention"}


def _value_out(catalog_type: str, value) -> ValueOut:
    if isinstance(value, bool):
        return ValueOut(type="boolean", value=value)
    if isinstance(value, (int, float)):
        return ValueOut(type="number", value=value)
    if isinstance(value, list):
        return ValueOut(type="multi", value=value)
    if catalog_type == "date":
        return ValueOut(type="date", value=str(value))
    if catalog_type == "region":
        return ValueOut(type="region", value=str(value))
    if catalog_type == "multi_enum":
        return ValueOut(type="multi", value=str(value))
    return ValueOut(type="string", value=str(value))


def _load_profile(db: Session, user: User, profile_id: str) -> ResumeProfile:
    profile = db.get(ResumeProfile, profile_id)
    if profile is None or profile.user_id != user.id:
        # 协议 §4：403 无权访问该 profile
        raise HTTPException(status_code=403, detail="无权访问该档案")
    return profile


def _check_limits(req: FillResolveRequest) -> None:
    if req.schema_version != 1:
        raise HTTPException(status_code=422, detail={"message": "schema_version 不支持", "supported": [1]})
    if len(req.fields) > MAX_FIELDS or len(req.groups) > MAX_GROUPS:
        raise HTTPException(status_code=413, detail="字段或分组数量超限")
    if any(len(f.control.options) > MAX_OPTIONS for f in req.fields):
        raise HTTPException(status_code=422, detail="单字段选项数量超限（≤200）")


def _default_record(section: str, records: list[ResumeRecord]) -> ResumeRecord | None:
    return deriving.default_record_for_section(section, records)


def _raw_value(profile: ResumeProfile, record: ResumeRecord | None, section: str, name: str):
    # 存储约定：basics_json/intention_json/content_json 的键均为完整字段 key（如 "basics.full_name"），
    # 与管理端 SchemaForm(field.key 作 v-model 键) 及字段目录一致。
    full_key = f"{section}.{name}"
    if section in PROFILE_JSON_SECTIONS:
        source = profile.basics_json if section == "basics" else profile.intention_json
        return (source or {}).get(full_key)
    return (record.content_json if record else {}).get(full_key)


def _lookup_for_key(profile: ResumeProfile, records: list[ResumeRecord], key: str):
    """候选展示用：按 key 取原始值（basics/intention 直取，记录区段取默认记录）。"""
    section, name = key.split(".", 1)
    if section in PROFILE_JSON_SECTIONS:
        return _raw_value(profile, None, section, name), None
    record = _default_record(section, records)
    return _raw_value(profile, record, section, name), record


def _group_section_votes(fields: list[ResolveField], matches: dict[str, tuple]) -> dict[str, str]:
    """组内区段投票：同组内唯一命中的记录区段 key，作为该组的上下文区段。"""
    votes: dict[str, Counter] = {}
    for field in fields:
        if not field.group_id:
            continue
        key, method, _conf = matches.get(field.field_id, (None, "", ""))
        if key is None or method == "ambiguous":
            continue
        section = key.split(".", 1)[0]
        if section in PROFILE_JSON_SECTIONS:
            continue
        votes.setdefault(field.group_id, Counter())[section] += 1
    return {gid: counter.most_common(1)[0][0] for gid, counter in votes.items() if counter}


def _build_result(
    field: ResolveField,
    catalog: dict,
    catalog_by_key: dict[str, dict],
    profile: ResumeProfile,
    records: list[ResumeRecord],
    group_votes: dict[str, str],
) -> ResolveResultItem:
    # 1. 控件支持矩阵：超出即 unsupported，转人工
    supported, reason = matching.is_supported_control(field.control)
    if not supported:
        return ResolveResultItem(field_id=field.field_id, status="unsupported", reason=reason)

    label = field.label or "(未命名)"
    key, method, confidence = matching.match_field(field, catalog)

    # 2. 跨区段歧义 → 组内上下文消解（如教育组内「开始日期」→ education.start_date）
    context_reason = ""
    if method == "ambiguous" and field.group_id and field.group_id in group_votes:
        voted_section = group_votes[field.group_id]
        in_section = [k for k in matching.collect_candidates(field, catalog) if k.split(".", 1)[0] == voted_section]
        if len(in_section) == 1:
            key, method, confidence = in_section[0], "alias", "medium"
            context_reason = f"组内上下文消解：同组其他字段命中 {voted_section} 区段"

    if method == "ambiguous":
        candidates: list[CandidateItem] = []
        for cand_key in matching.collect_candidates(field, catalog):
            cand_field = catalog_by_key.get(cand_key, {})
            raw, _rec = _lookup_for_key(profile, records, cand_key)
            ok = False
            value_or_reason = None
            if raw is not None:
                ok, value_or_reason = converting.convert_value(cand_key, cand_field, field.control, raw)
            candidates.append(
                CandidateItem(
                    field_key=cand_key,
                    value=_value_out(cand_field.get("type") or "string", value_or_reason) if ok else None,
                )
            )
        return ResolveResultItem(
            field_id=field.field_id,
            status="ambiguous",
            candidates=candidates or None,
            reason=f"标签「{label}」匹配到多个字段，需用户选择",
        )

    if key is None:
        return ResolveResultItem(
            field_id=field.field_id,
            status="missing",
            reason=f"标签「{label}」未匹配到资料字段",
        )

    catalog_field = catalog_by_key[key]
    section, name = key.split(".", 1)
    catalog_type = catalog_field.get("type") or "string"

    # 3. 取值：P2.2 无组绑定（响应的 group_bindings 恒为空，P2.3 实现"组↔记录"绑定），
    #    记录区段字段取确定性默认记录（education=毕业且层次最高，其余=sort_order 第一条）
    record: ResumeRecord | None = None
    if section not in PROFILE_JSON_SECTIONS:
        record = _default_record(section, records)

    raw = _raw_value(profile, record, section, name)

    # 4. 派生优先（有已实现处理器且有依据才派生，否则回落原始值）
    derivation = catalog_field.get("derivation")
    derived_reason = ""
    if derivation:
        derive_records = [record] if key.endswith(".date_range") else records
        derived = derive_value(key, profile, derive_records)
        if derived is not None:
            raw = derived
            derived_reason = f"由 {derivation} 派生"

    if raw is None or (isinstance(raw, str) and not raw.strip()) or raw == []:
        return ResolveResultItem(
            field_id=field.field_id,
            status="missing",
            reason=f"资料中无 [{catalog_field.get('label') or name}] 的值",
            missing_field_key=key,
            prompt_to_profile=True,
        )

    # 5. 转换
    ok, value_or_reason = converting.convert_value(key, catalog_field, field.control, raw)
    if not ok:
        return ResolveResultItem(
            field_id=field.field_id,
            status="missing",
            reason=value_or_reason,
            missing_field_key=key,
        )

    reason_text = derived_reason or context_reason or (
        f"命中目录字段 {key}" if method == "exact_key" else f"标签「{label}」命中 {key}"
    )
    return ResolveResultItem(
        field_id=field.field_id,
        status="resolved",
        value=_value_out(catalog_type, value_or_reason),
        source=SourceInfo(
            field_key=key,
            record_id=record.id if record else None,
            match_method=method,  # P2.2 只有 exact_key/alias（semantic 未实现）
            reason=reason_text,
        ),
        confidence=confidence,
        requires_confirmation=(confidence == "low"),
    )


def resolve_pipeline(db: Session, user: User, profile_id: str, req: FillResolveRequest) -> FillResolveResponse:
    _check_limits(req)
    profile = _load_profile(db, user, profile_id)

    # 幂等：request_id 相同的重试返回同一结果，不产生重复 fill_session
    existing = db.execute(
        select(FillSession).where(FillSession.request_id == req.request_id)
    ).scalar_one_or_none()
    if existing is not None and existing.user_id == user.id:
        try:
            return FillResolveResponse.model_validate(json.loads(existing.summary_json or "{}"))
        except (ValueError, TypeError):
            pass  # 摘要损坏则重新计算

    catalog = load_catalog()
    catalog_by_key = {
        f.get("key"): f for s in catalog.get("sections") or [] for f in (s.get("fields") or [])
    }
    records = list(
        db.execute(
            select(ResumeRecord)
            .where(ResumeRecord.profile_id == profile.id)
            .order_by(ResumeRecord.section, ResumeRecord.sort_order)
        ).scalars().all()
    )

    # 两遍：先匹配并统计组内区段投票，再逐字段取值/转换
    matches = {f.field_id: matching.match_field(f, catalog) for f in req.fields}
    group_votes = _group_section_votes(req.fields, matches)
    results = [
        _build_result(field, catalog, catalog_by_key, profile, records, group_votes)
        for field in req.fields
    ]

    truncated = sum(1 for f in req.fields if f.control.options_truncated)
    warnings = [f"{truncated} 个字段选项列表被截断"] if truncated else []

    now = utcnow()
    response = FillResolveResponse(
        request_id=req.request_id,
        profile_revision=profile.revision,
        session_id="",  # 落库后回填
        expires_at=now + timedelta(seconds=SESSION_TTL_SECONDS),
        results=results,
        group_bindings=[],  # P2.2 为空；P2.3 做"组↔记录"绑定建议
        warnings=warnings,
    )

    session = FillSession(
        user_id=user.id,
        profile_id=profile.id,
        profile_revision=profile.revision,
        host_hint=(req.page.host_hint or "")[:128],
        adapter_id=(req.adapter.id or "generic")[:32],
        adapter_version=(req.adapter.version or "0")[:16],
        summary_json=json.dumps(response.model_dump(mode="json"), ensure_ascii=False),
        request_id=req.request_id,
    )
    db.add(session)
    try:
        db.commit()
    except Exception:
        db.rollback()
        # 并发下同 request_id：回读已存在会话
        existing = db.execute(
            select(FillSession).where(FillSession.request_id == req.request_id)
        ).scalar_one_or_none()
        if existing is None:
            raise
        return FillResolveResponse.model_validate(json.loads(existing.summary_json or "{}"))

    response.session_id = session.id
    # 回填 session_id 后同步摘要（幂等重放需一致）
    session.summary_json = json.dumps(response.model_dump(mode="json"), ensure_ascii=False)
    db.commit()
    return response
