"""字段别名服务（P3.2）：DB 别名的种子装载与 resolver 用"生效别名"合并。

别名三个来源（合并去重后供 matching.match_field 的 extra_aliases 使用）：
1. 目录内置 aliases（field-catalog 每字段的 aliases 列表，始终生效）；
2. 库中 field_aliases：
   - scope='global'：全局生效；
   - scope='platform'：仅当请求 adapter.id 与 platform 精确匹配时生效（防跨平台串扰）；
   - scope='user'：仅属主用户生效。

平台种子来源 docs/adapter-zhaopin-campus.md §5（智联校园实测页面文案 → 目录 key）。
纯逻辑（合并去重 / platform 生效判定 / 种子幂等判定）抽为本模块的纯函数，便于离线单测。
"""
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from app.catalog import load_catalog
from app.models import FieldAlias

# 平台别名所属平台 ID（与 fill 请求 adapter.id 对齐）
PLATFORM = "zhaopin-campus"

# 平台种子别名（docs/adapter-zhaopin-campus.md §5）：[(field_key, alias)]
PLATFORM_SEEDS: list[tuple[str, str]] = [
    ("education.degree_cert_date", "最高学历证明落款时间"),
    ("education.degree_cert_date", "学历证明时间"),
    ("education.is_national_unified_admission", "最高学历是否统招"),
    ("basics.fertility_status", "生育状况"),
]


# ---------- 纯函数（离线单测覆盖） ----------


def platform_aliases_enabled(adapter_id: str | None, platform: str = PLATFORM) -> bool:
    """platform 范围别名是否生效：仅当请求声明了该平台的适配器（adapter.id 精确匹配）。

    generic / 其他平台 / 缺省一律不生效，防止 zhaopin 平台别名串扰到其他站点。
    """
    return bool(adapter_id) and adapter_id == platform


def merge_alias_maps(*maps: dict[str, list[str]] | None) -> dict[str, list[str]]:
    """按传入顺序合并多个 key→aliases 映射：同 key 拼接并去重（保序，先到先得）。"""
    out: dict[str, list[str]] = {}
    for m in maps:
        for key, aliases in (m or {}).items():
            if not key:
                continue
            bucket = out.setdefault(key, [])
            seen = set(bucket)
            for a in aliases or []:
                text = (a or "").strip()
                if text and text not in seen:
                    seen.add(text)
                    bucket.append(text)
    return out


def missing_seeds(existing: set[tuple[str, str]]) -> list[tuple[str, str]]:
    """种子幂等判定：返回 PLATFORM_SEEDS 中尚未存在的 (field_key, alias)。"""
    return [seed for seed in PLATFORM_SEEDS if seed not in existing]


# ---------- DB 依赖函数 ----------


def catalog_aliases() -> dict[str, list[str]]:
    """目录内置 aliases：key → aliases（去重保序）。始终是合并的基底。"""
    out: dict[str, list[str]] = {}
    for section in load_catalog().get("sections") or []:
        for field in section.get("fields") or []:
            key = field.get("key")
            if not key:
                continue
            aliases = [a.strip() for a in (field.get("aliases") or []) if a and a.strip()]
            aliases = list(dict.fromkeys(aliases))
            if aliases:
                out[key] = aliases
    return out


def ensure_platform_seeds(db: Session) -> int:
    """幂等插入平台种子别名（存在即跳过），返回新插入条数。app startup 调用。"""
    existing = set(
        db.execute(
            select(FieldAlias.field_key, FieldAlias.alias).where(FieldAlias.scope == "platform")
        ).all()
    )
    seeds = missing_seeds(existing)
    for field_key, alias in seeds:
        db.add(FieldAlias(field_key=field_key, alias=alias, scope="platform", platform=PLATFORM))
    if seeds:
        db.commit()
    return len(seeds)


def effective_aliases(db: Session, user_id: str, adapter_id: str | None = None) -> dict[str, list[str]]:
    """resolver 用的生效别名：目录内置 + global + platform(adapter 命中时) + 该用户的 user 范围。

    adapter_id 不命中 PLATFORM 时完全不加载 platform 范围行（查询层过滤，防串扰）。
    """
    conds = [FieldAlias.scope == "global"]
    if user_id:
        conds.append(and_(FieldAlias.scope == "user", FieldAlias.owner_user_id == user_id))
    if platform_aliases_enabled(adapter_id):
        conds.append(and_(FieldAlias.scope == "platform", FieldAlias.platform == PLATFORM))
    rows = db.execute(select(FieldAlias).where(or_(*conds))).scalars().all()

    db_map: dict[str, list[str]] = {}
    for row in rows:
        if row.alias and row.alias.strip():
            db_map.setdefault(row.field_key, []).append(row.alias)
    return merge_alias_maps(catalog_aliases(), db_map)
