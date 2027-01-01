"""resolve 流水线：按 docs/form-protocol.md §3 组装响应并落 fill_session。

每字段：匹配（matching）→ 取值（含派生 deriving）→ 转换（converting）→ status/value/source/reason。

P2.3 起支持组↔记录绑定（docs/pipeline-spec.md §3）：
- 消费 req.groups[].bound_record_id：组内记录区段字段整组从绑定记录取值（禁止跨记录拼接）；
  指定记录不可用时拒绝本次解析。未指定记录时才适用默认取值规则。
- group_bindings 建议恒为空数组（T18c-②，2026-11-08）：组↔记录绑定建议改由插件面板
  本地完成（页面身份值 × 记录标签的归一化包含匹配，frontend/extension/src/panel/
  identityBinding.ts，随首轮 resolve 以 bindings 回传）。协议 §5 隐私边界不上传页面
  已有值，后端对未绑定组无法识别"这段是哪条记录"，其建议只能来自组内已 resolved 值
  （未绑定时即确定性默认记录）——恒命中默认记录自身（自我印证），多组场景还会把同一
  默认记录重复绑给每个新组，故后端不再对未绑定组出建议；未绑定组的取值仍走默认记录。
跨区段歧义用组内上下文消解（FIX-B 下沉到匹配层，T18b-① 升级为强约束）：先按两遍结构
第一遍无 scope 匹配并统计组内区段投票，第二遍对组内字段以 section_scope 重判——scope
取值优先级：req.groups[].section_candidates 唯一 > 组内票选区段 > None；match_field
先剔除区段外命中再分层择优，返回内部标记 section_scope（本模块映射为协议枚举 alias
并写消解原因）或 section_scope_reject（映射为 missing，reason 注明「区段外命中已拒」），
scope=None 的字段行为与原来完全一致。
T8（2026-11-03）：match_field 的页面选项命中返回内部标记 page_option（panel 系控件
options 文本并入匹配层所致），本模块映射为协议枚举 alias 并在 reason 注明「页面选项」
来源；映射预演（资料值 vs 页面选项归一化精确相等）由 converting 对 enum/dict_ref 的
既有选项匹配承担，不等即 missing，不做模糊猜测。
T14/T17（2026-11-08，前缀槽位家族）：match_field 的 SLOT_TABLE 命中返回内部标记
match_method="slot"、field_key 以「基字段 key:slot:槽 id」带出（教育两槽 edu_first/
edu_highest/edu_high_school、家庭角色槽 f_父亲/f_母亲/f_配偶/f_子女）。本模块拆出基字段 key、映射
协议枚举 alias，值从槽记录选取（_slot_record：edu_first=最早的非高中教育记录 /
edu_highest=层次最高 / edu_high_school=唯一高中 / f_角色=family.relation 精确等于该角色），槽字段不再走组绑定/
默认记录（值只来自槽记录，source.record_id=槽记录 id）。槽值特例：family.employer
组合「单位 职务」；family.birth_date（剩余词「年龄」）派生周岁整数
（deriving.derive_age_from_birthdate），跳过 date 类型转换直出 number。槽记录不存在
→ missing，reason 注明「无该角色记录」等，如实不编造；其余槽值按基字段类型走既有
convert_value（converting 不动）。
T19（2026-11-10，申请级闸门字段）：work.has_experience（是否有实习/工作经历，智联
CC120896810 实测 panel_select 是/否）不在任何记录 content_json 里，不走记录取值路径；
值由 derive 按资料派生（work/internship 任一区段有记录→是，均无→否），目录无
derivation 处理器属性（派生域=跨区段记录存在性），故按 key 接通派生分支，False 亦是
答案，转换走既有布尔链路（converting 不动）。
T20（2026-11-10，跨区段键映射）：组绑定记录 section 与命中 key 前缀不一致时按显式
映射表 _SIBLING_KEYS 换前缀再取（work↔internship 一对兄弟区段，唯一不同名对
work_description↔internship_description，其余同名直接换前缀）。背景：面板空表单消除法
把工作向 label 的新表单绑到 internship 记录（frontend/extension/src/panel/
identityBinding.ts suggestRemainingBinding），记录里只有 internship.* 键。仅组绑定记录
走此分支（默认记录/槽位路径不变），记录无目标 key → 维持 missing 如实不编造；
匹配层不动（字段仍命中 work.* key），映射只发生在取值侧。
T24（2026-11-11，申请级闸门字段批次二）：basics.is_chinese_nationality（国籍是否为
中国，智联 CC424774210 实测 panel_select 是/否）与 education.has_overseas_study_experience
（是否有海外学习经历）同 T19 口径——不在任何记录 content_json 里的申请级汇总题，
值由 derive 按资料派生（basics.nationality 含「中国」→是；任一教育记录海外标记为真
→是，全部缺失或假→否），按 key 接通派生分支（登记表 _GATE_DERIVE_REASONS），False
亦是答案，转换走既有布尔链路（converting 不动）。同批目录别名：degree_cert_date +=
「预计取得毕业证、学位证时间」等（真站 label 带括注说明，归一化剥离后走别名兜底）、
home_address +=「通信地址」（真站写法，CC120896810 曾命中、CC424774210 missing 的
缺口补正）。
T28（2026-11-11，经历卡闸门字段+证明人跨区段映射）：智联 CC424774210 站实习卡申请题
「是否有证明人」（panel_select 是/否）→ 目录新字段 work.has_referee，同 T19/T24 口径按
key 接通派生分支（登记表 _GATE_DERIVE_REASONS），但派生域是**单条经历记录**而非全区段：
绑定记录（无绑定回退默认记录 work→internship）的证明人姓名非空→是、为空→否、无记录→
missing（deriving.derive_has_referee）。选「是」后站点展开的证明人明细字段经 _SIBLING_KEYS
跨区段取值（referee_name/referee_phone/referee_position 三键双向映射），_CROSS_SECTION_ALLOW
随行放行（allow 集 = 同方向 _SIBLING_KEYS 值集不变式）；目录同批 1.3.11：别名
证明人姓名/职务/联系电话补正。
"""
import hashlib
import json
from datetime import date, timedelta
from uuid import uuid4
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
    GroupBinding,
    ResolveField,
    ResolveResultItem,
    SourceInfo,
    ValueOut,
)
from app.security import utcnow
from app.services.aliases import effective_aliases
from app.services.ai_assist.policy import build_plan
from app.services.ai_assist.shortening import attach_plans
from app.services.resolver import converting, deriving, matching
from app.services.resolver.deriving import derive as derive_value
from app.services.resolver.deriving import derive_age_from_birthdate

SESSION_TTL_SECONDS = 15 * 60  # 方案有效期
MAX_FIELDS = 300
MAX_GROUPS = 50
MAX_OPTIONS = 200
MAX_BODY_BYTES = 256 * 1024

# 非 record 区段（profile JSON 直存）：key 前缀 → profile 上的 JSON 列
PROFILE_JSON_SECTIONS = {"basics", "intention"}

# T20（2026-11-10，跨区段键映射）：组绑定记录 section 与命中 key 前缀不一致时的显式
# 兄弟区段重映射表，(from_prefix, to_prefix) → {from_key: to_key}。背景：智联
# 「实习/工作经历」分区 SECTION_MAP=[internship, work]（spec §7 分区别名批次），面板
# 消除法把新开空表单绑到 internship 记录，而该表单字段 label 是工作向（工作单位/入职
# 时间…）命中 work.*——从 internship 记录 content_json 取 work.company_name 必然取空。
# 映射只覆盖 work↔internship 一对兄弟区段：唯一不同名对 work_description↔
# internship_description，其余同名对（company_name/department/position/start_date/
# end_date/employment_type/industry/company_nature/company_size）直接换前缀。
# 不泛化、不自动推导（显式可审计）；仅当「组有绑定记录且 record.section != key 前缀」
# 时查表，查得到且记录有目标 key 才用（reason 注明「跨区段键映射」），查不到维持现状
# （missing，不编造）。映射只发生在取值侧，matching.py 不动（字段仍命中 work.* key）。
_SIBLING_KEYS: dict[tuple[str, str], dict[str, str]] = {
    ("work", "internship"): {
        "work.company_name": "internship.company_name",
        "work.department": "internship.department",
        "work.position": "internship.position",
        "work.start_date": "internship.start_date",
        "work.end_date": "internship.end_date",
        "work.employment_type": "internship.employment_type",
        "work.industry": "internship.industry",
        "work.company_nature": "internship.company_nature",
        "work.company_size": "internship.company_size",
        "work.work_description": "internship.internship_description",
        "work.work_region": "internship.internship_region",
        # T28（2026-11-11 智联 CC424774210）：实习卡闸门题答「是」后展开的证明人明细
        # 三键——工作向 label（证明人姓名/联系电话/职务）命中 work.*，绑定 internship
        # 记录时换前缀取值（同名对直接换前缀）。
        "work.referee_name": "internship.referee_name",
        "work.referee_phone": "internship.referee_phone",
        "work.referee_position": "internship.referee_position",
    },
    ("internship", "work"): {
        "internship.company_name": "work.company_name",
        "internship.department": "work.department",
        "internship.position": "work.position",
        "internship.start_date": "work.start_date",
        "internship.end_date": "work.end_date",
        "internship.employment_type": "work.employment_type",
        "internship.industry": "work.industry",
        "internship.company_nature": "work.company_nature",
        "internship.company_size": "work.company_size",
        "internship.internship_description": "work.work_description",
        "internship.internship_region": "work.work_region",
        # T28：反向对称（internship.* 命中绑 work 记录）
        "internship.referee_name": "work.referee_name",
        "internship.referee_phone": "work.referee_phone",
        "internship.referee_position": "work.referee_position",
    },
}

# T21（2026-11-10，跨区段匹配白名单）：站点分区与档案数据归属错位时的显式放行表，
# 组 scope → 允许跨区段存活的候选 key 集合（作为 cross_allow 传给
# matching.match_field，_scoped_tiers 在区段判定之前放行）。背景：智联「技能/爱好」
# 分区 SECTION_MAP=[skills]，分区表单只有「个人爱好」textarea（T18b-① 强约束下
# basics 前缀命中会被 skills 组 scope 全拒 → missing），而档案数据在
# basics.hobbies（profile JSON 区段，取值链路既有支持）。T21 显式白名单：站点分区
# skills 里的爱好字段取 basics.hobbies 数据；新增站点/字段须显式登记，不泛化、
# 不自动推导（与 _SIBLING_KEYS 同风格，显式可审计）；scope 不在表内 → get 返回
# None，行为与 T21 之前完全一致。
_CROSS_SECTION_ALLOW: dict[str, frozenset[str]] = {
    "skills": frozenset({"basics.hobbies"}),
    # T27c（2026-11-11 中国航空集团站实习/工作分区实测）：站点把实习与工作的表单字段
    # 做成同一套工作向 label（工作单位/入职时间/工作类型/职务/工作描述+「请选择您实习
    # 单位的离职时间」变体），组票选落 work；实习卡绑定 internship 记录后值经
    # _SIBLING_KEYS 映射——但匹配层会先把 internship.* 候选当区段外拒掉。故兄弟区段
    # 对整体放行（scope=work 放行 internship.*，反向对称）。显式登记，不泛化。
    "work": frozenset({
        "internship.company_name", "internship.company_size", "internship.department",
        "internship.position", "internship.start_date", "internship.end_date",
        "internship.employment_type", "internship.industry", "internship.internship_region",
        "internship.internship_description", "internship.company_nature",
        # T28（2026-11-11 智联 CC424774210）：证明人明细三键随 _SIBLING_KEYS 映射放行
        # （allow 集 = 同方向 _SIBLING_KEYS 值集不变式，resolver_scope_unit F-e 锁定）
        "internship.referee_name", "internship.referee_phone", "internship.referee_position",
    }),
    "internship": frozenset({
        "work.company_name", "work.company_size", "work.department", "work.position",
        "work.start_date", "work.end_date", "work.employment_type", "work.industry",
        "work.work_region", "work.work_description", "work.company_nature",
        # T28：反向对称三键
        "work.referee_name", "work.referee_phone", "work.referee_position",
    }),
    # T38（2026-11-30 智联银联模板个人信息页）：个人信息表单 scope=basics 时放行
    # education.degree_cert_date——「预计取得毕业证、学位证时间」是既验收的个人信息投影
    # 字段（decision.ts projectionKeys 同键），不放行会被区段外剔除退成 missing。
    # 显式登记单键，不整体放行 education.*（「毕业时间」仍应消解到 basics.graduation_date）。
    "basics": frozenset({"education.degree_cert_date"}),
}

# T19/T24（2026-11-10/11，申请级闸门字段）：与 work.has_experience（T19）同款——派生域
# 是跨区段记录存在性 / profile JSON 而非单字段处理器，目录无 derivation 属性，故按
# key 接通派生分支（False 亦是派生答案，is not None 判定使其通过，随后走既有布尔
# 转换 True/False→是/否）。表值 = 派生来源文案（写入 source.reason）。新增闸门题须
# 显式登记，不泛化、不自动推导（与 _SIBLING_KEYS / _CROSS_SECTION_ALLOW 同风格）。
_GATE_DERIVE_REASONS: dict[str, str] = {
    "work.has_experience": "由资料派生：work/internship 任一区段有记录 → 是，均无记录 → 否",
    "basics.is_chinese_nationality": "由资料派生：basics.nationality 含「中国」 → 是，否则 → 否",
    "education.has_overseas_study_experience": "由资料派生：任一教育记录标记海外留学 → 是，全部缺失或假 → 否",
    # T28（2026-11-11 智联 CC424774210）：经历卡闸门题，派生域是单条经历记录（非全区段），
    # 在 _build_result 派生分支单独取绑定/默认记录后调 deriving.derive_has_referee
    "work.has_referee": "由资料派生：绑定（或默认）经历记录的证明人姓名非空 → 是，为空 → 否",
}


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
    if (len({f.field_id for f in req.fields}) != len(req.fields)
            or len({g.group_id for g in req.groups}) != len(req.groups)):
        raise HTTPException(422, "同一表单内的字段编号和分组编号必须各自唯一")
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


def _lookup_for_key(
    profile: ResumeProfile, records: list[ResumeRecord], key: str, bound_record: ResumeRecord | None,
) -> tuple[object, ResumeRecord | None, str]:
    """候选预览与选定字段共用取值。已绑定的记录即使缺值也不能借用另一条记录。"""
    section, name = key.split(".", 1)
    if key == "basics.club_activities_summary":
        # 汇总必须重新核对社团归属，不能回退到历史导入的个人信息文本。
        return None, None, ""
    if section in PROFILE_JSON_SECTIONS:
        return _raw_value(profile, None, section, name), None, ""
    if key in ("work.has_experience", "education.has_overseas_study_experience"):
        # 申请级问题由资料汇总得出，不指向某一张卡。
        return None, None, ""

    record = bound_record if bound_record is not None else _default_record(section, records)
    raw = _raw_value(profile, record, section, name)
    if bound_record is not None and section != bound_record.section:
        # 同一张卡上的跨区段字段只按已登记的兄弟键读取。
        mapped_key = _SIBLING_KEYS.get((section, bound_record.section), {}).get(key)
        if mapped_key:
            mapped = (bound_record.content_json or {}).get(mapped_key)
            if mapped is not None and mapped != [] and (not isinstance(mapped, str) or mapped.strip()):
                return mapped, record, f"跨区段键映射 {key}→{mapped_key}"
    return raw, record, ""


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


def _group_match_scopes(req: FillResolveRequest, group_votes: dict[str, str]) -> dict[str, str | None]:
    """组内字段匹配用的上下文区段 scope（FIX-B，传给 matching.match_field 的 section_scope）。

    取值优先级：req.groups[].section_candidates 唯一 > _group_section_votes 票选 > None。
    fields 引用了未在 groups 声明的 group_id 时退回票选（与 P2.3 的 votes 消解口径一致）。
    scope 只参与「歧义候选按区段过滤」，命中与否仍由匹配层判定，不影响唯一命中的字段。
    """
    scopes: dict[str, str | None] = {}
    for group in req.groups:
        cands = [s.strip() for s in group.section_candidates if s and s.strip()]
        scopes[group.group_id] = cands[0] if len(cands) == 1 else group_votes.get(group.group_id)
    for f in req.fields:
        if f.group_id and f.group_id not in scopes:
            scopes[f.group_id] = group_votes.get(f.group_id)
    return scopes


def _effective_bound_records(profile: ResumeProfile, records: list[ResumeRecord], req: FillResolveRequest) -> dict[str, ResumeRecord]:
    """消费 req.groups[].bound_record_id（docs/pipeline-spec.md §3）。

    显式绑定不可用时终止解析，不能改用另一条记录。
    """
    by_id = {r.id: r for r in records}
    bound: dict[str, ResumeRecord] = {}
    for group in req.groups:
        if not group.bound_record_id:
            continue
        record = by_id.get(group.bound_record_id)
        if record is None or record.profile_id != profile.id:
            raise HTTPException(409, "绑定记录不可用，请重新选择记录。")
        bound[group.group_id] = record
    return bound


def _parse_iso_date(value: str) -> date | None:
    s = str(value or "").strip()
    if not s:
        return None
    try:
        return date.fromisoformat(s[:10])
    except ValueError:
        return None


# ---------------------------------------------------------------------------
# T14/T17 前缀槽位（matching.SLOT_TABLE 命中后的值侧）：槽 → 槽记录 → 槽值
# ---------------------------------------------------------------------------

# 槽 id → 人读名（reason 用）
_SLOT_NAMES = {
    "edu_first": "第一学历",
    "edu_highest": "最高学历",
    "edu_high_school": "高中",
    "f_父亲": "父亲",
    "f_母亲": "母亲",
    "f_配偶": "配偶",
    "f_子女": "子女",
}

# 家庭角色槽 → family.relation 可接受的精确值（任务书：精确等于；子/女与目录枚举的
# 儿子/女儿同归「子女」槽，均不作模糊外溢）
_SLOT_ROLE_RELATIONS = {
    "f_父亲": ("父亲",),
    "f_母亲": ("母亲",),
    "f_配偶": ("配偶",),
    "f_子女": ("子女", "子", "女", "儿子", "女儿"),
}

# 槽位学历排序的同义折叠（排序表本体复用 deriving._LEVEL_ORDER，目录枚举值为准：
# 博士研究生>硕士研究生>本科>大专>中专/中技>高中）
_SLOT_LEVEL_FOLDS = {"大学本科": "本科", "中技": "中专"}


def _slot_record(slot_id: str, records: list[ResumeRecord]) -> ResumeRecord | None:
    """槽位 → 槽记录（确定性）；无匹配记录返回 None（调用方如实 missing，不编造）。

    edu_first：education 记录中 start_date 最早且层次非「高中」（缺层次无法排除的留在
    候选内；候选为空回退全部教育记录，就取 start_date 最早）；
    edu_highest：education.education_level 层次最高（同层次取 sort_order 第一条）；
    f_角色：family.relation 精确等于该角色（多条取 sort_order 第一条）。
    """
    section = "family" if slot_id.startswith("f_") else "education"
    pool = [r for r in records if r.section == section]
    if not pool:
        return None

    def _level(r: ResumeRecord) -> int:
        level = (r.content_json or {}).get("education.education_level") or ""
        return deriving._LEVEL_ORDER.get(_SLOT_LEVEL_FOLDS.get(level, level), 0)

    def _sort(r: ResumeRecord) -> int:
        return r.sort_order or 0

    if slot_id == "edu_high_school":
        # 高中字段常与当前学历共用一组。只认明确且唯一的高中，不按时间、校名或排序猜测。
        schools = [
            r for r in pool
            if (r.content_json or {}).get("education.education_level") in ("高中", "普通高中", "高级中学")
        ]
        return schools[0] if len(schools) == 1 else None
    if slot_id == "edu_first":
        candidates = [
            r for r in pool if (r.content_json or {}).get("education.education_level") != "高中"
        ] or pool  # 全为「高中」回退：无法按层次区分时就取 start_date 最早
        return min(
            candidates,
            key=lambda r: (
                _parse_iso_date(str((r.content_json or {}).get("education.start_date") or "")) or date.max,
                _sort(r),
            ),
        )
    if slot_id == "edu_highest":
        return max(pool, key=lambda r: (_level(r), -_sort(r)))
    relations = _SLOT_ROLE_RELATIONS.get(slot_id, ())
    for r in sorted(pool, key=_sort):
        if (r.content_json or {}).get("family.relation") in relations:
            return r
    return None


def _slot_raw(slot_id: str, base_key: str, record: ResumeRecord):
    """槽记录上的取值：常规基字段直读；两个任务书特例如下。返回 None → 调用方按 missing。

    - 工作单位及职务（基字段 family.employer）：值 = "单位 职务"；一方缺用一方，都缺 → None。
    - 年龄（基字段 family.birth_date，仅剩余词「年龄」会落到该基字段）：值 = birth_date
      到今天的周岁整数（deriving.derive_age_from_birthdate）；出生日期缺失/无法解析 → None。
    """
    content = record.content_json or {}
    if base_key == "family.employer":
        employer = str(content.get("family.employer") or "").strip()
        position = str(content.get("family.position") or "").strip()
        if employer and position:
            return f"{employer} {position}"
        return employer or position or None
    if base_key == "family.birth_date":
        return derive_age_from_birthdate(content.get("family.birth_date"))
    return content.get(base_key)


def _build_result(
    field: ResolveField,
    catalog: dict,
    catalog_by_key: dict[str, dict],
    profile: ResumeProfile,
    records: list[ResumeRecord],
    group_scopes: dict[str, str | None],
    bound: dict[str, ResumeRecord],
    extra_aliases: dict[str, list[str]] | None = None,
    page_scope: str | None = None,
    *, numbered_awards: bool = False,
) -> ResolveResultItem:
    # 1. 控件支持矩阵：超出即 unsupported，转人工
    supported, reason = matching.is_supported_control(field.control)
    if not supported:
        return ResolveResultItem(field_id=field.field_id, status="unsupported", reason=reason)

    label = field.label or "(未命名)"
    # 2. 匹配（FIX-B）：组内字段带上下文区段 scope 重判，组上下文消解在匹配层完成；
    #    T21：跨区段放行白名单按 scope 查显式登记表（查不到=None，行为不变）；
    #    T38：非组字段回退请求级 section_scope（插件大项识别的页面区段证据）
    scope = group_scopes.get(field.group_id) if field.group_id else page_scope
    cross_allow = _CROSS_SECTION_ALLOW.get(scope)
    key, method, confidence = matching.match_field(
        field, catalog, extra_aliases, section_scope=scope, cross_allow=cross_allow,
    )

    # match_field 的组上下文消解命中以内部标记 section_scope 返回 → 映射回协议枚举 alias
    # （组路径文案与 FIX-B 以来保持一致；T38 页面级 scope 用「表单」措辞）
    context_reason = ""
    if method == "section_scope":
        context_reason = (
            f"表单上下文消解：按表单区段 {scope} 唯一命中" if page_scope and not field.group_id
            else f"组内上下文消解：按组上下文区段 {scope} 唯一命中"
        )
        method = "alias"
    # T18b-①：强约束拒绝——区段外命中已被匹配层全部剔除（内部标记 → missing，如实注明）
    if method == "section_scope_reject":
        scope_label = "表单区段" if (page_scope and not field.group_id) else "组区段"
        return ResolveResultItem(
            field_id=field.field_id,
            status="missing",
            reason=f"区段外命中已拒（{scope_label}={scope}）：标签「{label}」的匹配候选均不在该区段内",
        )
    # T8：页面选项命中（panel 系控件 options 文本作为额外别名候选）同为内部标记
    # → 映射回协议枚举 alias，reason 注明「页面选项」来源（docs/pipeline-spec.md §3）
    if method == "page_option":
        context_reason = "页面选项命中：控件枚举选项文本与目录字段匹配（归一化后精确相等）"
        method = "alias"
    # T14/T17：槽位命中（内部标记随 field_key 以「基字段 key:slot:槽 id」带出）→ 拆出
    # 基字段 key、映射回协议枚举 alias，reason 注明槽位来源；值随后从槽记录选取
    slot_id = ""
    if method == "slot":
        key, slot_id = key.split(":slot:", 1)
        context_reason = (
            f"槽位匹配：标签「{label}」按槽「{_SLOT_NAMES.get(slot_id, slot_id)}」取 {key}"
        )
        method = "alias"

    bound_record = bound.get(field.group_id) if field.group_id else None
    if method == "ambiguous":
        candidates: list[CandidateItem] = []
        for cand_key in matching.collect_candidates(
            field, catalog, extra_aliases, section_scope=scope, cross_allow=cross_allow,
        ):
            cand_field = catalog_by_key.get(cand_key, {})
            raw, _, _ = _lookup_for_key(profile, records, cand_key, bound_record)
            ok = False
            value_or_reason = None
            if raw is not None:
                ok, value_or_reason = converting.convert_value(cand_key, cand_field, field.control, raw, label=label)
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

    # 3. 固定槽位有自己的身份规则。其余字段与候选预览使用同一来源。
    if slot_id:
        record = _slot_record(slot_id, records)
        if record is None:
            miss_note = "无该角色记录" if slot_id.startswith("f_") else "无教育记录"
            if slot_id == "edu_high_school":
                miss_note = "缺少高中记录或有多条高中记录，请核对档案"
            return ResolveResultItem(
                field_id=field.field_id,
                status="missing",
                reason=f"标签「{label}」命中槽位 {key}，但资料中{miss_note}，无法按槽取值",
                missing_field_key=key,
                prompt_to_profile=False,
            )
        raw = _slot_raw(slot_id, key, record)
        sibling_reason = ""
    else:
        raw, record, sibling_reason = _lookup_for_key(profile, records, key, bound_record)

    # A field name can be certain even when the proposed answer needs confirmation.
    review = ""
    if slot_id in _SLOT_ROLE_RELATIONS:
        matches = [r for r in records if r.section == "family"
                   and (r.content_json or {}).get("family.relation") in _SLOT_ROLE_RELATIONS[slot_id]]
        if len(matches) > 1:
            return ResolveResultItem(field_id=field.field_id, status="ambiguous",
                                     reason="同一家庭关系有多条记录，请核对具体成员")
    # 4. 可手填的布尔答案只在缺值时推断。其余派生项沿用各自的优先级。
    derivation = catalog_field.get("derivation")
    derived_reason = ""
    club_counts = None
    if key in deriving.FALLBACK_REASONS:
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            raw = derive_value(key, profile, records)
            if raw is not None:
                derived_reason = deriving.FALLBACK_REASONS[key]
    elif key == "work.has_referee":
        # T28（2026-11-11 智联 CC424774210 实测「是否有证明人」）：经历卡闸门题，派生域
        # 是**单条经历记录**而非全区段——优先取组绑定记录，无绑定回退默认记录（work→
        # internship）；无任何经历记录 → derived=None 走既有 missing 路径（不编造）。
        rec = bound_record
        if rec is None:
            rec = _default_record("work", records) or _default_record("internship", records)
        derived = deriving.derive_has_referee(rec)
        if derived is not None:
            raw = derived
            derived_reason = _GATE_DERIVE_REASONS[key]
    elif key in _GATE_DERIVE_REASONS:
        # T19/T24（2026-11-10/11 智联实测）：申请级闸门题由资料派生（来源文案登记在
        # _GATE_DERIVE_REASONS）。派生域是跨区段记录存在性/profile JSON 而非单字段
        # 处理器，目录无 derivation 属性，故按 key 接通；False 亦是派生答案（is not
        # None 判定使其通过），随后走既有布尔转换（True→「是」/False→「否」）。
        derived = derive_value(key, profile, records)
        if derived is not None:
            raw = derived
            derived_reason = _GATE_DERIVE_REASONS[key]
    elif derivation:
        single = key.endswith(".date_range") or key in {
            "family.age", "language.exam_result", "certificates.named_note", "education.has_makeup_exam",
        }
        derive_records = ([record] if record else []) if single else records
        if key == "basics.club_activities_summary":
            derived, club_counts = deriving.club_summary(derive_records)
        elif key == "basics.awards_summary" and numbered_awards:
            derived = deriving.numbered_awards(derive_records)
        else:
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
            missing_cause="no_value",
            club_counts=club_counts,
            # 高中固定槽和本组绑定记录可能不同，禁止将补录写到当前大学记录。
            prompt_to_profile=not slot_id and not derivation and (
                section in PROFILE_JSON_SECTIONS
                or (bound_record is not None and bound_record.section == section)
            ),
        )

    if key in {"basics.awards_summary", "certificates.named_note"} and field.control.max_length and len(str(raw)) > field.control.max_length:
        return ResolveResultItem(field_id=field.field_id, status="missing", missing_field_key=key,
                                 missing_cause="too_long", reason="汇总内容超过网页长度限制，请手动精简", prompt_to_profile=False)

    # 5. 转换（T14/T17 年龄槽除外：raw 已是周岁整数，基字段 date 类型转换不适用，
    #    直出 number；其余槽值按基字段类型走既有 convert_value，converting 不动）
    if slot_id and key == "family.birth_date":
        ok, value_or_reason = True, raw
    else:
        ok, value_or_reason = converting.convert_value(key, catalog_field, field.control, raw, label=label)
    if not ok:
        return ResolveResultItem(
            field_id=field.field_id,
            status="missing",
            reason=value_or_reason,
            missing_field_key=key,
            missing_cause="incompatible",
        )

    if key in _GATE_DERIVE_REASONS and derived_reason and raw is False:
        review = "没有找到肯定证据，请本人确认是否选择“否”"
    elif key == "education.has_makeup_exam" and derived_reason:
        review = "挂科数不能确定补考情况，请本人确认"
    elif key == "basics.health_status" and str(value_or_reason) != str(raw):
        review = "网页健康评级与档案表达不同，请本人确认"
    # T38：消解上下文与派生来源同时存在时拼接展示（只留派生文案会丢失「为何选中该区段」）
    reason_text = (
        f"{context_reason}；{derived_reason}" if context_reason and derived_reason
        else derived_reason or sibling_reason or context_reason or (
            f"命中目录字段 {key}" if method == "exact_key" else f"标签「{label}」命中 {key}"
        )
    )
    return ResolveResultItem(
        field_id=field.field_id,
        status="resolved",
        club_counts=club_counts,
        value=_value_out(catalog_type, value_or_reason),
        source=SourceInfo(
            field_key=key,
            record_id=record.id if record else None,
            record_slot="edu_high_school" if slot_id == "edu_high_school" else None,
            match_method=method,  # P2.2 只有 exact_key/alias（semantic 未实现）
            reason=reason_text,
        ),
        confidence=confidence,
        requires_confirmation=bool(review) or confidence == "low",
        review_reason=review or None,
    )


def _fingerprint(req: FillResolveRequest) -> str:
    canonical = json.dumps(req.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


def _snapshot(response: FillResolveResponse, req: FillResolveRequest, bound: dict) -> str:
    # Extra execution metadata stays server-side, outside the public response.
    data = response.model_dump(mode="json")
    data["request_fingerprint"] = _fingerprint(req)
    data["form_revision"] = req.page.form_revision
    data["save_bindings"] = {
        f.field_id: bound[f.group_id].id
        for f in req.fields if f.group_id in bound
    }
    return json.dumps(data, ensure_ascii=False)


def _replay(session: FillSession, user_id: str, request: FillResolveRequest, revision: int) -> FillResolveResponse:
    # Both the normal and concurrent retry paths have the same ownership boundary.
    if (session.user_id != user_id or session.profile_id != request.profile_id
            or session.adapter_id != (request.adapter.id or "generic")[:32]):
        raise HTTPException(409, "请求编号冲突，请重新解析。")
    try:
        data = json.loads(session.summary_json or "{}")
        reply = FillResolveResponse.model_validate(data)
    except (ValueError, TypeError):
        raise HTTPException(409, "历史匹配方案不可用，请重新解析。") from None
    if (data.get("request_fingerprint") != _fingerprint(request)
            or reply.expires_at <= utcnow() or reply.profile_revision != revision):
        raise HTTPException(409, "请求内容或档案已变化，或方案已过期，请重新解析。")
    if reply.session_id != session.id:
        raise HTTPException(409, "历史匹配方案不完整，请重新解析。")
    return reply


def resolve_pipeline(db: Session, user: User, profile_id: str, req: FillResolveRequest) -> FillResolveResponse:
    _check_limits(req)
    profile = _load_profile(db, user, profile_id)

    # 幂等：request_id 相同的重试返回同一结果，不产生重复 fill_session
    existing = db.execute(
        select(FillSession).where(FillSession.request_id == req.request_id)
    ).scalar_one_or_none()
    if existing is not None:
        return _replay(existing, user.id, req, profile.revision)

    catalog = load_catalog()

    # P3.2 生效别名：目录内置 + global + platform（仅 adapter.id 命中该平台时加载，防串扰）
    # + 当前用户的 user 范围；合并去重后作为 extra_aliases 传入匹配
    extra_aliases = effective_aliases(db, user.id, req.adapter.id or "generic")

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

    # 两遍：第一遍无 scope 匹配并统计组内区段投票（投票不被 scope 消解结果污染），
    # 第二遍（_build_result）对组内字段按 FIX-B 的 scope 优先级重判歧义字段
    matches = {f.field_id: matching.match_field(f, catalog, extra_aliases) for f in req.fields}
    group_votes = _group_section_votes(req.fields, matches)
    group_scopes = _group_match_scopes(req, group_votes)
    bound = _effective_bound_records(profile, records, req)
    results = [
        _build_result(
            field, catalog, catalog_by_key, profile, records, group_scopes, bound, extra_aliases,
            page_scope=req.section_scope, numbered_awards=req.adapter.id == "51job-campus",
        )
        for field in req.fields
    ]
    attach_plans(req, results, records)
    # T18c-②（2026-11-08）：后端不再对未绑定组出绑定建议——协议 §5 不上传页面已有值，
    # 后端建议只能命中确定性默认记录（自我印证），多组场景还会把同一默认记录绑给每个新组。
    # 组↔记录绑定由插件面板本地完成（页面身份匹配），随 req.groups[].bound_record_id 回传。
    # GroupBinding schema 类型保留（协议不变，前端兼容），值恒为空数组。
    group_bindings: list[GroupBinding] = []

    truncated = sum(1 for f in req.fields if f.control.options_truncated)
    warnings = [f"{truncated} 个字段选项列表被截断"] if truncated else []

    now = utcnow()
    response = FillResolveResponse(
        request_id=req.request_id,
        profile_revision=profile.revision,
        session_id=uuid4().hex,  # 会话与完整摘要一次提交，避免并发读到空 ID
        expires_at=now + timedelta(seconds=SESSION_TTL_SECONDS),
        results=results,
        group_bindings=group_bindings,
        warnings=warnings,
        assist=build_plan(req, results, catalog_by_key, bound),
    )

    session = FillSession(
        id=response.session_id,
        user_id=user.id,
        profile_id=profile.id,
        profile_revision=profile.revision,
        host_hint=(req.page.host_hint or "")[:128],
        adapter_id=(req.adapter.id or "generic")[:32],
        adapter_version=(req.adapter.version or "0")[:16],
        summary_json=_snapshot(response, req, bound),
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
        return _replay(existing, user.id, req, profile.revision)
    return response
