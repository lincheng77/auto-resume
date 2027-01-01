import json
from collections import Counter
from datetime import date
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.catalog import load_catalog
from app.config import get_settings
from app.db import get_db
from app.services.ai_assist.club import ClubRequest, suggest_club
from app.services.campus_clubs import club_review
from app.services.ai_assist.deepseek import ClubReply, DeepSeekMatcher
from app.services.school_names import ALIASES, normalize_school_names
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


class RecordWrite(BaseModel):
    expected_revision: int = Field(ge=1)


class RecordOrder(RecordWrite):
    section: str
    record_ids: list[str] = Field(min_length=2)


class RecordCreate(RecordWrite):
    section: str
    content: dict
    sort_order: int = 0


class RecordUpdate(RecordWrite):
    content: dict | None = None
    sort_order: int | None = None


def _own_profile(db: Session, user: User, profile_id: str, *, write: bool = False) -> ResumeProfile:
    query = select(ResumeProfile).where(ResumeProfile.id == profile_id, ResumeProfile.user_id == user.id)
    if write:
        query = query.with_for_update().execution_options(populate_existing=True)
    profile = db.scalar(query)
    if profile is None:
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


def _check_revision(profile: ResumeProfile, expected: int) -> None:
    if profile.revision != expected:
        raise HTTPException(409, detail={"message": "档案已变化，请刷新后重试", "current_revision": profile.revision})


@router.patch("/{profile_id}")
def update_profile(
    profile_id: str,
    body: ProfileUpdate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    profile = _own_profile(db, user, profile_id, write=True)
    _check_revision(profile, body.expected_revision)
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
    profile = _own_profile(db, user, profile_id, write=True)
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
    rows = db.execute(stmt.order_by(ResumeRecord.section, ResumeRecord.sort_order, ResumeRecord.id)).scalars().all()
    return [_record_view(r, updated_at=r.updated_at.isoformat() if r.updated_at else None) for r in rows]


def _record_view(record: ResumeRecord, **extra) -> dict:
    if record.section == "campus":
        extra["club_review"] = club_review(record.content_json or {})
    return {"id": record.id, "section": record.section, "sort_order": record.sort_order,
            "content": record.content_json, **extra}


@router.post("/{profile_id}/records/{record_id}/club-suggestion", response_model=ClubReply)
def club_suggestion(profile_id: str, record_id: str, body: ClubRequest,
                    user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    settings = get_settings()
    matcher = DeepSeekMatcher(
        settings.deepseek_api_key.get_secret_value(), settings.deepseek_model, settings.deepseek_timeout,
    )
    return suggest_club(db, user.id, profile_id, record_id, body, matcher)


def _record_content(section: str, content: dict) -> dict:
    try:
        return normalize_school_names(section, content)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/{profile_id}/records", status_code=201)
def create_record(
    profile_id: str,
    body: RecordCreate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    profile = _own_profile(db, user, profile_id, write=True)
    _check_revision(profile, body.expected_revision)
    if body.section not in SECTION_IDS:
        raise HTTPException(status_code=422, detail=f"非法分区: {body.section}")
    record = ResumeRecord(profile_id=profile.id, section=body.section, content_json=_record_content(body.section, body.content),
                          sort_order=body.sort_order)
    db.add(record)
    profile.revision += 1
    db.commit()
    return _record_view(record, revision=profile.revision)


@router.post("/{profile_id}/records/reorder")
def reorder_records(profile_id: str, body: RecordOrder,
                    user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """Replace the complete order of one section in one transaction."""
    profile = _own_profile(db, user, profile_id, write=True)
    _check_revision(profile, body.expected_revision)
    rows = db.scalars(select(ResumeRecord).where(
        ResumeRecord.profile_id == profile.id, ResumeRecord.section == body.section).with_for_update())
    index = {r.id: r for r in rows}
    if len(body.record_ids) != len(index) or set(body.record_ids) != set(index):
        raise HTTPException(409, "记录列表已变化，请刷新后重试")
    for position, rid in enumerate(body.record_ids):
        index[rid].sort_order = position
    profile.revision += 1
    db.commit()
    return {"revision": profile.revision}


def _own_record(db: Session, user: User, profile_id: str, record_id: str) -> tuple[ResumeProfile, ResumeRecord]:
    profile = _own_profile(db, user, profile_id, write=True)
    record = db.scalar(select(ResumeRecord).where(
        ResumeRecord.id == record_id, ResumeRecord.profile_id == profile.id).with_for_update())
    if record is None:
        raise HTTPException(status_code=404, detail="记录不存在")
    return profile, record


@router.patch("/{profile_id}/records/{record_id}")
def update_record(
    profile_id: str,
    record_id: str,
    body: RecordUpdate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    profile, record = _own_record(db, user, profile_id, record_id)
    _check_revision(profile, body.expected_revision)
    if body.content is not None:
        record.content_json = _record_content(record.section, body.content)
    if body.sort_order is not None:
        record.sort_order = body.sort_order
    profile.revision += 1
    db.commit()
    return _record_view(record, revision=profile.revision)


@router.delete("/{profile_id}/records/{record_id}", status_code=204)
def delete_record(
    profile_id: str,
    record_id: str,
    expected_revision: int,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> None:
    profile, record = _own_record(db, user, profile_id, record_id)
    _check_revision(profile, expected_revision)
    db.delete(record)
    profile.revision += 1
    db.commit()


# ---------- P3.1 档案 JSON 导入/导出 + 缺失清单 + 示例档案 ----------
#
# 数据格式（导入=导出，round-trip 一致）：键一律为完整 field_key（与编辑器/Resolver
# 存储约定一致，见 resolver.pipeline._raw_value 注释）；records 数组顺序即 sort_order。

EXPORT_FORMAT = "auto-resume-profile"
EXPORT_FORMAT_VERSION = 1

# 显式空值语义（field-catalog conventions.value_semantics）：这三类字符串任何类型均放行
NULL_SENTINELS = {"unknown", "not_applicable", "explicit_no"}

SAMPLE_PROFILE_PATH = Path(__file__).resolve().parent.parent / "data" / "sample-profile.json"


class ProfileImportBody(BaseModel):
    data: dict
    mode: str  # create_new | merge
    target_profile_id: str | None = None
    dry_run: bool = False


def _catalog_by_key(catalog: dict) -> dict[str, dict]:
    return {f.get("key"): f for s in catalog.get("sections") or [] for f in (s.get("fields") or [])}


def _type_issue(key: str, field: dict, value) -> str | None:
    """类型粗校验：只拦 integer/number 的非数字与 boolean 的非布尔（其余类型从宽，不做枚举/格式校验）。"""
    t = field.get("type")
    if t in ("integer", "number"):
        if isinstance(value, bool):  # bool 是 int 子类，先排除
            return f"{key}: 期望 {t}，得到布尔值"
        if isinstance(value, (int, float)):
            return None
        if isinstance(value, str):
            try:
                float(value.strip())
                return None
            except ValueError:
                return f"{key}: 期望 {t}，得到非数字字符串「{value}」"
        return f"{key}: 期望 {t}，得到 {type(value).__name__}"
    if t == "boolean" and not isinstance(value, bool):
        return f"{key}: 期望 boolean，得到 {type(value).__name__}"
    return None


def _clean_payload(payload, section: str, catalog_by_key: dict[str, dict],
                   unknown_keys: list[str], type_issues: list[str]) -> dict:
    """校验并清洗一个分区载荷（basics/intention 或记录 content）。

    键必须在目录且分区前缀匹配（否则进 unknown_keys，忽略不写）；
    类型粗校验不过的键进 type_issues 并跳过；空串视同未填，不写入。
    """
    cleaned: dict = {}
    if not isinstance(payload, dict):
        return cleaned
    for key, value in payload.items():
        if key == ALIASES and section == "education":
            cleaned[key] = value
            continue
        field = catalog_by_key.get(key) if isinstance(key, str) else None
        if field is None or not key.startswith(f"{section}."):
            unknown_keys.append(key if isinstance(key, str) else repr(key))
            continue
        if isinstance(value, str) and not value.strip():
            continue  # 空串视同未填（编辑器清空文本框即产生 null，空串属异常残留）
        issue = _type_issue(key, field, value)
        if issue:
            type_issues.append(issue)
            continue
        cleaned[key] = value
    try:
        return normalize_school_names(section, cleaned)
    except ValueError as exc:
        type_issues.append(f"{ALIASES}: {exc}")
        cleaned.pop(ALIASES, None)
        return cleaned


def _validate_import(data: dict) -> dict:
    """校验导入载荷：返回清洗后的 basics/intention/records 与报告信息。不写库。"""
    if data.get("format") != EXPORT_FORMAT:
        raise HTTPException(status_code=422, detail=f"data.format 须为 {EXPORT_FORMAT}")
    if data.get("format_version") not in (None, EXPORT_FORMAT_VERSION):
        raise HTTPException(status_code=422, detail=f"data.format_version 须为 {EXPORT_FORMAT_VERSION}")

    catalog = load_catalog()
    live_version = str(catalog.get("catalog_version") or "")
    catalog_by_key = _catalog_by_key(catalog)
    unknown_keys: list[str] = []
    type_issues: list[str] = []

    basics = _clean_payload(data.get("basics"), "basics", catalog_by_key, unknown_keys, type_issues)
    intention = _clean_payload(data.get("intention"), "intention", catalog_by_key, unknown_keys, type_issues)

    records_in = data.get("records") or []
    if not isinstance(records_in, list):
        raise HTTPException(status_code=422, detail="data.records 须为数组")
    valid_records: list[dict] = []
    for i, rec in enumerate(records_in):
        if not isinstance(rec, dict):
            unknown_keys.append(f"records[{i}]: 非对象")
            continue
        section = rec.get("section")
        if section not in SECTION_IDS:
            unknown_keys.append(f"records[{i}].section={section!r}")
            continue
        # records 数组顺序即 sort_order：写入时按分区内出现顺序重排，保证导出顺序一致
        content = _clean_payload(rec.get("content"), section, catalog_by_key, unknown_keys, type_issues)
        valid_records.append({"section": section, "content": content})

    given_version = str(data.get("catalog_version") or "")
    return {
        "basics": basics,
        "intention": intention,
        "records": valid_records,
        "unknown_keys": unknown_keys,
        "type_issues": type_issues,
        "name": str(data.get("name") or "").strip()[:128],
        "catalog_version": (given_version or live_version)[:16],
        "catalog_version_mismatch": given_version != live_version,
    }


def _name_keys_map(catalog: dict) -> dict[str, str]:
    """merge 记录匹配用的名称字段：education 固定 school_name，其余区段取目录内首个 *_name 键。

    没有 *_name 键的区段（papers/language）按 _match_record 的二级口径顺序配对。
    """
    out: dict[str, str] = {}
    for s in catalog.get("sections") or []:
        sid = s.get("id") or ""
        if not sid or sid in ("basics", "intention"):
            continue
        if sid == "education":
            out[sid] = "education.school_name"
            continue
        for f in s.get("fields") or []:
            key = f.get("key") or ""
            if key.endswith("_name"):
                out[sid] = key
                break
    return out


def _match_record(section: str, content: dict, existing: list[ResumeRecord],
                  name_keys: dict[str, str], used_ids: set[str]) -> ResumeRecord | None:
    """按 (section, 名称字段值) 精确匹配已有记录；每条已有记录一次导入至多被配对一次。

    两级口径（任务书"名称字段值匹配"之外的歧义缺口，按最小合理实现）：
    - 导入记录有名称值 → 与同区段名称值精确相等的记录匹配（同名多条取 sort_order 最小者）；
    - 导入记录无名称值（含空记录、papers/language 等无名称字段的区段）→ 与同区段
      同样无名称值的记录按 sort_order 顺序配对——否则导出再合并会把空记录/无名称
      区段记录每次都新增一份（违反 merge 幂等与"记录未翻倍"验收口径）。
    """
    name_key = name_keys.get(section)
    name_value = content.get(name_key) if name_key else None
    has_name = isinstance(name_value, str) and bool(name_value.strip())
    for rec in existing:  # 已按 section, sort_order 排序
        if rec.section != section or rec.id in used_ids:
            continue
        val = (rec.content_json or {}).get(name_key) if name_key else None
        if has_name:
            if isinstance(val, str) and val.strip() == name_value.strip():
                return rec
        elif not (isinstance(val, str) and val.strip()):
            return rec
    return None


def _import_report(checked: dict, will_create: int, will_update: int) -> dict:
    return {
        "unknown_keys": checked["unknown_keys"],
        "type_issues": checked["type_issues"],
        "will_create_records": will_create,
        "will_update_records": will_update,
        "catalog_version_mismatch": checked["catalog_version_mismatch"],
    }


def _apply_create_new(db: Session, user: User, checked: dict, name: str) -> tuple[ResumeProfile, int]:
    count = len(db.execute(select(ResumeProfile.id).where(ResumeProfile.user_id == user.id)).all())
    profile = ResumeProfile(
        user_id=user.id,
        name=name,
        basics_json=checked["basics"],
        intention_json=checked["intention"],
        catalog_version=checked["catalog_version"],
        is_default=count == 0,
    )
    db.add(profile)
    db.flush()  # 取 profile.id
    counters: dict[str, int] = {}
    for rec in checked["records"]:
        idx = counters.get(rec["section"], 0)
        counters[rec["section"]] = idx + 1
        db.add(ResumeRecord(profile_id=profile.id, section=rec["section"],
                            content_json=rec["content"], sort_order=idx))
    db.commit()
    return profile, len(checked["records"])


def _apply_merge(db: Session, target: ResumeProfile, checked: dict, name_keys: dict[str, str]) -> tuple[int, int]:
    """basics/intention 键级覆盖（仅非 null 值覆盖）；记录按名称匹配则 content 键级合并，否则新增。"""
    if checked["basics"]:
        merged = dict(target.basics_json or {})
        for k, v in checked["basics"].items():
            if v is not None:
                merged[k] = v
        target.basics_json = merged  # 整体重赋值触发 JSON 列变更检测
    if checked["intention"]:
        merged = dict(target.intention_json or {})
        for k, v in checked["intention"].items():
            if v is not None:
                merged[k] = v
        target.intention_json = merged

    existing = list(
        db.execute(
            select(ResumeRecord)
            .where(ResumeRecord.profile_id == target.id)
            .order_by(ResumeRecord.section, ResumeRecord.sort_order)
        ).scalars().all()
    )
    next_sort: dict[str, int] = {}
    for rec in existing:
        next_sort[rec.section] = max(next_sort.get(rec.section, 0), rec.sort_order + 1)

    created = updated = 0
    used: set[str] = set()
    for rec in checked["records"]:
        matched = _match_record(rec["section"], rec["content"], existing, name_keys, used)
        if matched is not None:
            used.add(matched.id)
            content = dict(matched.content_json or {})
            for k, v in rec["content"].items():
                if v is not None:
                    content[k] = v
            matched.content_json = content
            updated += 1
        else:
            idx = next_sort.get(rec["section"], 0)
            next_sort[rec["section"]] = idx + 1
            db.add(ResumeRecord(profile_id=target.id, section=rec["section"],
                                content_json=rec["content"], sort_order=idx))
            created += 1

    target.revision += 1  # 每次导入 bump 一次 revision
    db.commit()
    return created, updated


@router.get("/{profile_id}/export")
def export_profile(profile_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """导出档案为可再导入的 JSON（含全部记录，按 section+sort_order 排序；目录版本取档案记录值）。"""
    profile = _own_profile(db, user, profile_id)
    records = db.execute(
        select(ResumeRecord)
        .where(ResumeRecord.profile_id == profile.id)
        .order_by(ResumeRecord.section, ResumeRecord.sort_order)
    ).scalars().all()
    return {
        "format": EXPORT_FORMAT,
        "format_version": EXPORT_FORMAT_VERSION,
        "catalog_version": profile.catalog_version,
        "name": profile.name,
        "basics": dict(profile.basics_json or {}),
        "intention": dict(profile.intention_json or {}),
        "records": [
            {"section": r.section, "sort_order": r.sort_order, "content": dict(r.content_json or {})}
            for r in records
        ],
    }


@router.post("/import")
def import_profile(body: ProfileImportBody, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """导入档案 JSON。dry_run=true 只校验返回报告不写库；create_new 建新档案，merge 键级合并进目标档案。"""
    if body.mode not in ("create_new", "merge"):
        raise HTTPException(status_code=422, detail="mode 须为 create_new 或 merge")
    if body.mode == "merge" and not body.target_profile_id:
        raise HTTPException(status_code=422, detail="merge 模式必须提供 target_profile_id")

    checked = _validate_import(body.data)
    name_keys: dict[str, str] = {}
    target: ResumeProfile | None = None

    if body.mode == "create_new":
        will_create, will_update = len(checked["records"]), 0
    else:
        target = _own_profile(db, user, body.target_profile_id or "", write=not body.dry_run)
        name_keys = _name_keys_map(load_catalog())
        existing = list(
            db.execute(
                select(ResumeRecord).where(ResumeRecord.profile_id == target.id)
                .order_by(ResumeRecord.section, ResumeRecord.sort_order)
            ).scalars().all()
        )
        will_update = 0
        used: set[str] = set()
        for r in checked["records"]:
            m = _match_record(r["section"], r["content"], existing, name_keys, used)
            if m is not None:
                used.add(m.id)
                will_update += 1
        will_create = len(checked["records"]) - will_update

    if body.dry_run:
        return _import_report(checked, will_create, will_update)

    if body.mode == "create_new":
        name = checked["name"] or f"导入档案 {date.today().strftime('%Y%m%d')}"
        profile, created = _apply_create_new(db, user, checked, name)
        out = _profile_out(profile)
        out.update({
            "mode": "create_new", "created_records": created, "updated_records": 0,
            "skipped_unknown_keys": checked["unknown_keys"], "skipped_type_issues": checked["type_issues"],
        })
        return out

    created, updated = _apply_merge(db, target, checked, name_keys)  # type: ignore[arg-type]
    out = _profile_out(target)  # type: ignore[arg-type]
    out.update({
        "mode": "merge", "created_records": created, "updated_records": updated,
        "skipped_unknown_keys": checked["unknown_keys"], "skipped_type_issues": checked["type_issues"],
    })
    return out


@router.get("/{profile_id}/missing")
def missing_report(profile_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """缺失清单：目录中 required_for_completion 字段且当前无值（unknown），按分区分组。

    仅返回该用户档案所缺字段的键和标签。重复分区无记录时列出必填字段。
    可选项不催填，报告中不包含字段值。
    """
    profile = _own_profile(db, user, profile_id)
    catalog = load_catalog()
    section_rows = db.execute(
        select(ResumeRecord.section).where(ResumeRecord.profile_id == profile.id)
    ).scalars().all()
    record_counts = Counter(section_rows)
    basics = profile.basics_json or {}
    intention = profile.intention_json or {}

    sections_out = []
    for s in catalog.get("sections") or []:
        sid = s.get("id") or ""
        src = basics if sid == "basics" else intention if sid == "intention" else None
        missing = []
        for f in s.get("fields") or []:
            if not f.get("required_for_completion"):
                continue
            if src is not None:
                no_value = _is_no_value(src.get(f["key"]))
            else:
                # 重复分区：仅当该区段 0 条记录时催填必填字段（有记录不催填）
                no_value = record_counts.get(sid, 0) == 0
            if no_value:
                missing.append({"key": f["key"], "label": f.get("label") or f["key"]})
        sections_out.append({"id": sid, "name": s.get("name") or sid, "missing": missing})
    return {"sections": sections_out}


def _is_no_value(v) -> bool:
    """无值口径：缺键/None/空串/空数组/显式 unknown 视为缺失；false、not_applicable、explicit_no 为显式值。"""
    if v is None:
        return True
    if isinstance(v, str):
        s = v.strip()
        return s == "" or s == "unknown"
    if isinstance(v, list):
        return len(v) == 0
    return False


@router.post("/from-sample", status_code=201)
def create_from_sample(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """用合成示例数据创建新档案（sample-profile.json 全部为合成数据，不含真实个人信息）。"""
    if not SAMPLE_PROFILE_PATH.exists():
        raise HTTPException(status_code=500, detail=f"示例档案文件缺失: {SAMPLE_PROFILE_PATH.name}")
    data = json.loads(SAMPLE_PROFILE_PATH.read_text(encoding="utf-8"))
    checked = _validate_import(data)
    profile, created = _apply_create_new(db, user, checked, "示例档案·合成数据")
    out = _profile_out(profile)
    out["records_created"] = created
    return out
