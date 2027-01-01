"""FIX-B + T18b-①/T18c-② 离线单测（无 DB 依赖）：组内上下文区段强约束（section_scope）。

FIX-B 四场景（T18b-① 升级为强约束后的语义）：
① 组 section_candidates=[education] 时「开始时间」→ education.start_date resolved；
② 无组上下文时仍 ambiguous；
③ votes 生效路径（组内先有学校字段命中 education，再看开始时间）；
④ scope 区段在候选中无命中 → 区段外命中全部剔除 → 无命中（missing 路径，
   reason 注明「区段外命中已拒」——强约束语义，不再回退 ambiguous）。

另覆盖：section_candidates 优先级高于票选 / 未声明 group 退回票选（与原 P2.3 行为对齐）/
真实字段目录（backend/data/field-catalog.json）上的动机场景回归。
Part E（T18b-①+T18c-②，2026-11-08）：
a. scope=family、label「职位」：label 层唯一命中 work.position 被剔除 → 别名层
   family.position 胜出（section_scope/medium；端到端映射 alias、取值来自 family 记录）；
b. scope=education、label「年级排名」教育区内无候选 → section_scope_reject → missing
   且 reason 含「区段外命中已拒（组区段=education）」；
c. 无 scope 时「职位」仍命中 work.position（回归保护）；
d. pipeline 端到端（打桩 DB）：两个未绑定 education 组的 resolve 请求 → 响应
   group_bindings == []（T18c-② 删除 _suggest_group_bindings 后恒空）。

运行：`uv run --directory backend python scripts_offline/resolver_scope_unit.py`（本地无 pydantic/fastapi/
sqlalchemy/argon2 时逐项打桩——纯函数与 _build_result 不触 ORM 不建引擎；装有依赖的
环境则用真实 pydantic 模型与 fastapi，行为一致）。输出逐项 PASS，结尾 ALL PASS。
"""
import copy
import sys
import types
from pathlib import Path

API_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(API_ROOT))


def _stub(name: str, **attrs) -> types.ModuleType:
    mod = types.ModuleType(name)
    for k, v in attrs.items():
        setattr(mod, k, v)
    sys.modules[name] = mod
    return mod


# ---------- 依赖打桩（同 aliases_unit.py 口径，按需扩展） ----------
_stub(
    "app.models",
    FillSession=type("FillSession", (), {}),
    ResumeProfile=type("ResumeProfile", (), {}),
    ResumeRecord=type("ResumeRecord", (), {}),
    User=type("User", (), {}),
    FieldAlias=type("FieldAlias", (), {}),
)
try:
    import sqlalchemy  # noqa: F401
except ModuleNotFoundError:
    _stub("sqlalchemy", and_=object(), or_=object(), select=object())
    _stub("sqlalchemy.orm", Session=type("Session", (), {}))

try:
    from fastapi import HTTPException  # noqa: F401
except ModuleNotFoundError:

    class _HTTPException(Exception):
        def __init__(self, status_code=None, detail=None):
            super().__init__(detail)
            self.status_code = status_code
            self.detail = detail

    _stub("fastapi", HTTPException=_HTTPException)

try:
    import argon2  # noqa: F401  # app.security 依赖
except ModuleNotFoundError:
    import datetime as _dt

    _stub("app.security", utcnow=lambda: _dt.datetime.now(_dt.timezone.utc).replace(tzinfo=None))

try:
    import pydantic  # noqa: F401
except ModuleNotFoundError:

    def _fake_schemas() -> types.ModuleType:
        class _M:
            def __init__(self, **kw):
                for k, v in kw.items():
                    setattr(self, k, v)

            def model_dump(self, mode="json", **_kw):
                """Part E 端到端（resolve_pipeline 落库摘要）所需的最小 model_dump。"""

                def conv(v):
                    if isinstance(v, _M):
                        return {k: conv(x) for k, x in vars(v).items()}
                    if isinstance(v, (list, tuple)):
                        return [conv(x) for x in v]
                    if isinstance(v, dict):
                        return {k: conv(x) for k, x in v.items()}
                    if isinstance(v, (str, int, float, bool)) or v is None:
                        return v
                    return str(v)  # datetime 等

                return conv(self)

        mod = types.ModuleType("app.schemas.fill")
        for n in (
            "OptionItem", "ControlMeta", "CurrentValue", "ResolveField", "ResolveGroup",
            "ValueOut", "SourceInfo", "CandidateItem", "ResolveResultItem", "GroupBinding",
            "FillResolveRequest", "FillResolveResponse",
        ):
            setattr(mod, n, type(n, (_M,), {}))
        return mod

    _stub("app.schemas")
    sys.modules["app.schemas.fill"] = _fake_schemas()

from app.catalog import load_catalog  # noqa: E402
from app.schemas.fill import ControlMeta, CurrentValue, OptionItem, ResolveField  # noqa: E402
from app.services.resolver import matching  # noqa: E402
from app.services.resolver import pipeline  # noqa: E402
from app.services.resolver import deriving  # noqa: E402
from app.services.resolver.deriving import derive  # noqa: E402

results: list[tuple[str, bool, str]] = []


def check(name: str, actual, expect) -> None:
    ok = actual == expect
    results.append((name, ok, "" if ok else f"expect={expect!r} actual={actual!r}"))


# ---------- 测试数据 ----------
# 迷你目录：复刻真实目录里「开始时间」的形态——education/work/internship/project 的
# start_date 以 aliases=["开始时间"] 命中（真实目录另有 campus，同层同理）。
MC_MAIN = {
    "sections": [
        {
            "id": "education",
            "fields": [
                {"key": "education.school_name", "label": "学校名称", "aliases": ["学校", "院校"]},
                {"key": "education.start_date", "label": "入学时间", "type": "date", "aliases": ["开始时间"]},
                {"key": "education.end_date", "label": "毕业时间", "type": "date"},
            ],
        },
        {
            "id": "work",
            "fields": [
                {"key": "work.company_name", "label": "公司名称", "aliases": ["公司"]},
                {"key": "work.start_date", "label": "入职时间", "type": "date", "aliases": ["开始时间"]},
            ],
        },
        {
            "id": "internship",
            "fields": [
                {"key": "internship.start_date", "label": "实习开始时间", "type": "date", "aliases": ["开始时间"]},
            ],
        },
        {
            "id": "project",
            "fields": [
                {"key": "project.start_date", "label": "项目开始时间", "type": "date", "aliases": ["开始时间"]},
            ],
        },
    ]
}

# ④ 用：work 的 start_date 无「开始时间」alias → scope=work 过滤后为空
MC_NO_WORK_ALIAS = copy.deepcopy(MC_MAIN)
for _f in MC_NO_WORK_ALIAS["sections"][1]["fields"]:
    if _f["key"] == "work.start_date":
        _f["aliases"] = []

# 「过滤后仍多」用：education 区段内两个字段同 alias
MC_MULTI_IN_SCOPE = copy.deepcopy(MC_MAIN)
MC_MULTI_IN_SCOPE["sections"][0]["fields"].append(
    {"key": "education.train_start_date", "label": "培训开始", "type": "date", "aliases": ["开始时间"]}
)

# C4-④（T27c 后）用：project 的 start_date 无「开始时间」alias → scope=project 且
# project 未登记兄弟对（_CROSS_SECTION_ALLOW 无 project 项）→ 候选并集中无 project
# 命中 → 区段外全拒语义仍在（T18b-① 防串数据本体不受 T27c 影响）
MC_NO_PROJECT_ALIAS = copy.deepcopy(MC_MAIN)
for _f in MC_NO_PROJECT_ALIAS["sections"][3]["fields"]:
    if _f["key"] == "project.start_date":
        _f["aliases"] = []


def _by_key(cat: dict) -> dict[str, dict]:
    return {f["key"]: f for s in cat["sections"] for f in s["fields"]}


def make_field(field_id: str, label: str, group_id: str | None = None, control_type: str = "date"):
    return ResolveField(
        field_id=field_id,
        group_id=group_id,
        label=label,
        key_candidates=[],
        control=ControlMeta(type=control_type, required=False, options=[], options_truncated=False),
        current_value=CurrentValue(state="empty"),
    )


PROFILE = types.SimpleNamespace(id="p1", user_id="u1", revision=7, basics_json={}, intention_json={})
EDU_REC = types.SimpleNamespace(
    id="rec-edu-1", profile_id="p1", section="education", sort_order=0,
    content_json={
        "education.school_name": "清华大学",
        "education.start_date": "2020-09-01",
        "education.end_date": "2024-06-30",
        "education.education_status": "毕业",
        "education.education_level": "本科",
    },
)
WORK_REC = types.SimpleNamespace(
    id="rec-work-1", profile_id="p1", section="work", sort_order=0,
    content_json={"work.company_name": "华为", "work.start_date": "2024-07-01", "work.end_date": ""},
)
RECORDS = [EDU_REC, WORK_REC]


def _build(field, catalog, scopes: dict):
    return pipeline._build_result(
        field, catalog, _by_key(catalog), PROFILE, RECORDS, scopes, {}, None
    )


# ===========================================================================
# Part A. matching.match_field 的 section_scope（单元）
# ===========================================================================

# A1 ② 向后兼容：无 scope 时「开始时间」仍 ambiguous（多区段 alias）
check("A1 无 scope：开始时间 ambiguous",
      matching.match_field(make_field("f1", "开始时间"), MC_MAIN),
      (None, "ambiguous", ""))

# A2 ① 匹配层：scope=education 过滤并集后唯一 → 内部标记 section_scope/medium
check("A2 scope=education：命中 education.start_date（section_scope/medium）",
      matching.match_field(make_field("f1", "开始时间"), MC_MAIN, None, "education"),
      ("education.start_date", "section_scope", "medium"))

# A3 T18b-① 强约束：区段外唯一命中不再「无干扰」——剔除后区内无候选 → 拒绝（missing 路径）
check("A3 强约束：scope=work 时「学校名称」区段外唯一命中被拒",
      matching.match_field(make_field("f1", "学校名称"), MC_MAIN, None, "work"),
      (None, "section_scope_reject", ""))

# A4 ④ 匹配层：scope 区段在候选并集中无命中 → 区段外全剔除 → 拒绝（不再回退 ambiguous）
check("A4 强约束：scope=work 无区内候选 → section_scope_reject",
      matching.match_field(make_field("f1", "开始时间"), MC_NO_WORK_ALIAS, None, "work"),
      (None, "section_scope_reject", ""))

# A5 ④' scope 过滤后仍多（同区段两个候选）→ 维持原判定 ambiguous
check("A5 scope 过滤后仍多：维持 ambiguous",
      matching.match_field(make_field("f1", "开始时间"), MC_MULTI_IN_SCOPE, None, "education"),
      (None, "ambiguous", ""))

# A6 scope 区段不存在于候选 → 区段外全拒（T18b-① 强约束）
check("A6 scope 区段不在候选内：section_scope_reject",
      matching.match_field(make_field("f1", "开始时间"), MC_MAIN, None, "basics"),
      (None, "section_scope_reject", ""))

# A7 collect_candidates 口径不变（首中同层全部候选，供 ambiguous 候选展示）
check("A7 collect_candidates 向后兼容（首层候选）",
      matching.collect_candidates(make_field("f1", "开始时间"), MC_MAIN),
      ["education.start_date", "work.start_date", "internship.start_date", "project.start_date"])

# ===========================================================================
# Part B. pipeline._group_section_votes（单元）
# ===========================================================================

f_school = make_field("f-school", "学校名称", "g1")
f_start = make_field("f-start", "开始时间", "g1")
pass1 = {
    "f-school": matching.match_field(f_school, MC_MAIN),
    "f-start": matching.match_field(f_start, MC_MAIN),
}

# B1 ③ 前置：唯一命中的记录区段成员投票；ambiguous 成员不投票
check("B1 票选：唯一命中成员计票，ambiguous 不计",
      pipeline._group_section_votes([f_school, f_start], pass1),
      {"g1": "education"})

# B2 多成员同区段取 most_common；profile 区段（basics）不参与
f_basics = make_field("f-basics", "某基础项", "g2")
f_work1 = make_field("f-work1", "公司名称", "g2")
f_work2 = make_field("f-work2", "入职时间", "g2")
matches2 = {
    "f-basics": ("basics.first_name", "alias", "high"),  # profile 区段 → 忽略
    "f-work1": matching.match_field(f_work1, MC_MAIN),
    "f-work2": matching.match_field(f_work2, MC_MAIN),
    "f-basics-amb": (None, "ambiguous", ""),
}
check("B2 票选：profile 区段忽略，两票 work 胜出",
      pipeline._group_section_votes([f_basics, f_work1, f_work2], matches2),
      {"g2": "work"})

# B3 无可投票成员 → 空
check("B3 票选：全 ambiguous 组无票",
      pipeline._group_section_votes([f_start], {"f-start": (None, "ambiguous", "")}),
      {})

# ===========================================================================
# Part C. pipeline 组装（_group_match_scopes + _build_result）
# ===========================================================================

# C1 ① 端到端：组 section_candidates=[education] → 开始时间 resolved
class _G:
    def __init__(self, group_id, section_candidates):
        self.group_id = group_id
        self.section_candidates = section_candidates


g_edu = _G("g1", ["education"])
scopes1 = pipeline._group_match_scopes(
    types.SimpleNamespace(section_scope=None, groups=[g_edu], fields=[f_start]), {"g1": "work"}  # 票选 work 也应被压过
)
item1 = _build(f_start, MC_MAIN, scopes1)
check("C1 ① status resolved", (item1.status, item1.source.field_key), ("resolved", "education.start_date"))
check("C1 ① match_method 映射为协议枚举 alias、confidence=medium",
      (item1.source.match_method, item1.confidence), ("alias", "medium"))
check("C1 ① 消解原因写入", "组内上下文消解" in (item1.source.reason or ""), True)
check("C1 ① 值取自默认教育记录（date）",
      (item1.value.type, item1.value.value, item1.source.record_id),
      ("date", "2020-09-01", "rec-edu-1"))

# C2 ② 端到端：无组上下文 → ambiguous 且候选可见
item2 = _build(make_field("f2", "开始时间"), MC_MAIN, {})
check("C2 ② 无组上下文仍 ambiguous（候选 4 个）",
      (item2.status, [c.field_key for c in item2.candidates]),
      ("ambiguous", ["education.start_date", "work.start_date", "internship.start_date", "project.start_date"]))
check("C2 ② 原因提示用户选择", "需用户选择" in (item2.reason or ""), True)

# C3 ③ 端到端 votes 路径：组未给 section_candidates，先学校命中 → 票选 education
req3 = types.SimpleNamespace(section_scope=None, groups=[_G("g1", [])], fields=[f_school, f_start])
matches3 = {f.field_id: matching.match_field(f, MC_MAIN) for f in req3.fields}
votes3 = pipeline._group_section_votes(req3.fields, matches3)
scopes3 = pipeline._group_match_scopes(req3, votes3)
r_school = _build(f_school, MC_MAIN, scopes3)
r_start = _build(f_start, MC_MAIN, scopes3)
check("C3 ③ 学校字段照常 resolved（不受 scope 干扰）",
      (r_school.status, r_school.source.field_key, r_school.source.match_method, r_school.confidence),
      ("resolved", "education.school_name", "alias", "high"))
check("C3 ③ 开始时间经票选消解 resolved",
      (r_start.status, r_start.source.field_key, r_start.confidence),
      ("resolved", "education.start_date", "medium"))
check("C3 ③ scopes 来源为票选", scopes3, {"g1": "education"})

# C4 ④ 端到端：scope=project（未登记兄弟对）且候选并集中无 project → 区段外命中
# 已拒 → missing（如实注明）。T27c 后 work/internship 互为登记兄弟对（命中放行/让位），
# 「区段外全拒」防护语义改锁在未登记区段对上（T18b-① 防串数据本体不受 T27c 影响）
scopes4 = pipeline._group_match_scopes(
    types.SimpleNamespace(section_scope=None, groups=[_G("g1", ["project"])], fields=[f_start]), {}
)
item4 = _build(f_start, MC_NO_PROJECT_ALIAS, scopes4)
check("C4 ④ 区段外全拒 → missing（无 missing_field_key，不误导补录）",
      (item4.status, getattr(item4, "missing_field_key", None)), ("missing", None))
check("C4 ④ reason 注明区段与拒绝语义", "区段外命中已拒（组区段=project）" in (item4.reason or ""), True)

# C4 ⑤ T27c-r1（2026-11-11）：scope=work 且 work 无命中（MC_NO_WORK_ALIAS）→ 唯一
# internship 兄弟命中**放行存活**（scope 侧无竞争者）→ 不再整体无键拒绝；夹具无
# internship 记录 → missing 但 missing_field_key 指向 internship.start_date（如实可补录）
item4b = _build(f_start, MC_NO_WORK_ALIAS, {"g1": "work"})
check("C4 ⑤ T27c-r1 兄弟命中放行：missing_field_key=internship.start_date（不再无键拒绝）",
      (item4b.status, getattr(item4b, "missing_field_key", None)),
      ("missing", "internship.start_date"))

# C4 ⑥ T27c-r1 两分支（带 internship 记录）：
# ⑥-a 同层让位：「开始时间」在 MC_MAIN 命中 work.start_date(alias) + internship.
#     start_date(cross 同层) → 兄弟命中让位 → scope 侧唯一 → work.start_date
# ⑥-b 放行存活：work 无命中（MC_NO_WORK_ALIAS）→ internship.start_date 存活 →
#     默认记录取 internship 记录值
_INTERN_REC = types.SimpleNamespace(
    id="rec-intern-1", profile_id="p1", section="internship", sort_order=0,
    content_json={"internship.company_name": "示例蓝屿数据服务有限公司",
                  "internship.start_date": "2020-07-01"},
)
item4c = pipeline._build_result(
    f_start, MC_MAIN, _by_key(MC_MAIN), PROFILE, RECORDS + [_INTERN_REC],
    {"g1": "work"}, {}, None,
)
check("C4 ⑥-a 同层让位：cross 同层撞 scope 命中 → 让位 → work.start_date resolved",
      (item4c.status, item4c.source.field_key, item4c.source.record_id),
      ("resolved", "work.start_date", "rec-work-1"))
item4d = pipeline._build_result(
    f_start, MC_NO_WORK_ALIAS, _by_key(MC_NO_WORK_ALIAS), PROFILE,
    RECORDS + [_INTERN_REC], {"g1": "work"}, {}, None,
)
check("C4 ⑥-b 放行存活：scope 无命中 → internship.start_date resolved（值取 internship 记录）",
      (item4d.status, item4d.source.field_key, item4d.source.record_id),
      ("resolved", "internship.start_date", "rec-intern-1"))

# C5 优先级：section_candidates 唯一 > 票选（票选 education，组声明 work）
req5 = types.SimpleNamespace(section_scope=None, groups=[_G("g1", ["work"])], fields=[f_school, f_start])
votes5 = pipeline._group_section_votes(req5.fields, {f.field_id: matching.match_field(f, MC_MAIN) for f in req5.fields})
scopes5 = pipeline._group_match_scopes(req5, votes5)
item5 = _build(f_start, MC_MAIN, scopes5)
check("C5 section_candidates 唯一优先于票选 → work.start_date",
      (scopes5["g1"], item5.status, item5.source.field_key),
      ("work", "resolved", "work.start_date"))

# C6 未声明的 group_id 退回票选（与 P2.3 votes 消解口径一致）
req6 = types.SimpleNamespace(section_scope=None, groups=[], fields=[f_school, f_start])
votes6 = pipeline._group_section_votes(req6.fields, {f.field_id: matching.match_field(f, MC_MAIN) for f in req6.fields})
scopes6 = pipeline._group_match_scopes(req6, votes6)
item6 = _build(f_start, MC_MAIN, scopes6)
check("C6 未声明 group 退回票选 → education.start_date",
      (scopes6["g1"], item6.status, item6.source.field_key),
      ("education", "resolved", "education.start_date"))

# C7 section_candidates 多值且无票选 → scope None → ambiguous
scopes7 = pipeline._group_match_scopes(
    types.SimpleNamespace(section_scope=None, groups=[_G("g1", ["education", "work"])], fields=[f_start]), {}
)
item7 = _build(f_start, MC_MAIN, scopes7)
check("C7 section_candidates 非唯一且无票选 → ambiguous",
      (scopes7["g1"], item7.status), (None, "ambiguous"))

# C8 无组字段行为不变（reason 仍为普通命中文案）
item8 = _build(make_field("f8", "学校名称"), MC_MAIN, {})
check("C8 无组唯一命中行为不变",
      (item8.status, item8.source.field_key, item8.source.match_method, item8.confidence),
      ("resolved", "education.school_name", "alias", "high"))
check("C8 普通文案不含消解字样", "组内上下文消解" in (item8.source.reason or ""), False)

# ===========================================================================
# Part D. 真实字段目录回归（backend/data/field-catalog.json）
# ===========================================================================
REAL = load_catalog()

# D1 动机场景：真实目录「开始时间」候选横跨 label 层（social_practice/training）与
# aliases 层（education/work/internship/project/campus），并集过滤后 education 唯一
check("D1 真实目录 scope=education：开始时间 → education.start_date",
      matching.match_field(make_field("f1", "开始时间"), REAL, None, "education"),
      ("education.start_date", "section_scope", "medium"))

# D2 真实目录无 scope 仍 ambiguous（独立字段场景不变）
check("D2 真实目录无 scope：ambiguous",
      matching.match_field(make_field("f1", "开始时间"), REAL),
      (None, "ambiguous", ""))

# D3/D4 label 层候选同样可被 scope 命中（并集含 social_practice/training）
check("D3 真实目录 scope=social_practice",
      matching.match_field(make_field("f1", "开始时间"), REAL, None, "social_practice"),
      ("social_practice.start_date", "section_scope", "medium"))
check("D4 真实目录 scope=training",
      matching.match_field(make_field("f1", "开始时间"), REAL, None, "training"),
      ("training.start_date", "section_scope", "medium"))

# D5 scope 区段无候选 → 区段外全拒（T18b-① 强约束）
check("D5 真实目录 scope=basics：section_scope_reject",
      matching.match_field(make_field("f1", "开始时间"), REAL, None, "basics"),
      (None, "section_scope_reject", ""))

# D6 真实目录端到端 votes 路径（学校字段先命中教育区段）
f_rschool = make_field("fr-school", "学校名称", "g1")
f_rstart = make_field("fr-start", "开始时间", "g1")
req_d = types.SimpleNamespace(section_scope=None, groups=[_G("g1", [])], fields=[f_rschool, f_rstart])
votes_d = pipeline._group_section_votes(req_d.fields, {f.field_id: matching.match_field(f, REAL) for f in req_d.fields})
scopes_d = pipeline._group_match_scopes(req_d, votes_d)
item_d = _build(f_rstart, REAL, scopes_d)
check("D6 真实目录 votes 路径端到端 resolved",
      (votes_d, item_d.status, item_d.source.field_key, item_d.confidence),
      ({"g1": "education"}, "resolved", "education.start_date", "medium"))

# ===========================================================================
# Part E. T18b-① 跨层串值强约束 + T18c-② 未绑定组建议恒空（2026-11-08）
# ===========================================================================

# E 批用迷你目录：复刻真实目录的「职位」形态——work.position label=「职位」（label 精确
# 层唯一命中），family.position 只在别名层（层级不同）；「年级排名」仅 work 区段有候选。
MC_POS = {
    "sections": [
        {
            "id": "work",
            "fields": [
                {"key": "work.position", "label": "职位", "aliases": ["职务", "岗位"]},
                {"key": "work.grade_rank", "label": "年级排名"},
            ],
        },
        {
            "id": "family",
            "fields": [
                {"key": "family.position", "label": "成员职务", "aliases": ["职位"]},
            ],
        },
    ]
}

# E-a 匹配层：scope=family 时 label 层的 work.position 被剔除 → 别名层 family.position 胜出
check("E-a scope=family：「职位」跨层命中 family.position（section_scope/medium）",
      matching.match_field(make_field("e-a", "职位", control_type="text"), MC_POS, None, "family"),
      ("family.position", "section_scope", "medium"))

# E-b 匹配层：scope=education、教育区内无「年级排名」候选 → 区段外全拒
check("E-b scope=education：「年级排名」无区内候选 → section_scope_reject",
      matching.match_field(make_field("e-b", "年级排名", control_type="text"), MC_POS, None, "education"),
      (None, "section_scope_reject", ""))

# E-c 无 scope 回归保护：「职位」仍命中 work.position（alias/high，行为不变）
check("E-c 无 scope：「职位」仍命中 work.position",
      matching.match_field(make_field("e-c", "职位", control_type="text"), MC_POS),
      ("work.position", "alias", "high"))

# E-a' 端到端：家族组「职位」取值来自 family 记录（不再串用 work 记录的值）
_WORK_POS_REC = types.SimpleNamespace(
    id="rec-work-pos", profile_id="p1", section="work", sort_order=0,
    content_json={"work.position": "Java全栈开发工程师"},
)
_FAMILY_POS_REC = types.SimpleNamespace(
    id="rec-family-pos", profile_id="p1", section="family", sort_order=0,
    content_json={"family.position": "工程师"},
)
_pos_item = pipeline._build_result(
    make_field("e-a2", "职位", group_id="g1", control_type="text"),
    MC_POS, _by_key(MC_POS), PROFILE, [_WORK_POS_REC, _FAMILY_POS_REC],
    {"g1": "family"}, {}, None,
)
check("E-a' 端到端 resolved family.position",
      (_pos_item.status, _pos_item.source.field_key), ("resolved", "family.position"))
check("E-a' match_method 映射协议枚举 alias、中置信",
      (_pos_item.source.match_method, _pos_item.confidence), ("alias", "medium"))
check("E-a' 值取自 family 记录（不串 work 值）",
      (_pos_item.source.record_id, _pos_item.value.value), ("rec-family-pos", "工程师"))
check("E-a' 消解原因写入", "组内上下文消解" in (_pos_item.source.reason or ""), True)

# E-b' 端到端：missing 且 reason 注明「区段外命中已拒（组区段=education）」
_rej_item = pipeline._build_result(
    make_field("e-b2", "年级排名", group_id="g1", control_type="text"),
    MC_POS, _by_key(MC_POS), PROFILE, [_WORK_POS_REC, _FAMILY_POS_REC],
    {"g1": "education"}, {}, None,
)
check("E-b' 端到端 missing（无 missing_field_key）",
      (_rej_item.status, getattr(_rej_item, "missing_field_key", None)), ("missing", None))
check("E-b' reason 含「区段外命中已拒（组区段=education）」",
      "区段外命中已拒（组区段=education）" in (_rej_item.reason or ""), True)

# E-d pipeline 端到端（T18c-②）：两个未绑定 education 组的 resolve 请求 → group_bindings == []
# 打桩 DB/目录/别名（真实 resolve_pipeline 逻辑，不触 ORM 不建引擎）。
class _FakeSelect:
    """sqlalchemy.select 链式桩：where/order_by 原样返回自身。"""

    def where(self, *_a, **_k):
        return self

    def order_by(self, *_a, **_k):
        return self


class _FakeResult:
    def __init__(self, rows):
        self._rows = rows

    def scalar_one_or_none(self):
        return None  # 无同 request_id 的历史会话

    def scalars(self):
        return types.SimpleNamespace(all=lambda: list(self._rows))


class _FakeDB:
    def __init__(self, profile, rows):
        self._profile = profile
        self._rows = rows

    def get(self, model, pk):
        return self._profile  # ResumeProfile 主键读取

    def execute(self, _q):
        return _FakeResult(self._rows)

    def add(self, _obj):
        return None

    def commit(self):
        return None


class _FakeFillSession:
    """FillSession ORM 桩：kwargs 直存并带固定 id（resolve_pipeline 落库后回填 session_id）。

    类属性 request_id 供 `FillSession.request_id == req.request_id`（where 实参求值）读取。
    """

    request_id = ""

    def __init__(self, **kw):
        self.id = "sess-t18c"
        for k, v in kw.items():
            setattr(self, k, v)


class _FakeResumeRecord:
    """ResumeRecord ORM 桩：类属性供 where/order_by 实参求值读取。"""

    profile_id = ""
    section = ""
    sort_order = 0


_orig_load_catalog = pipeline.load_catalog
_orig_aliases = pipeline.effective_aliases
_orig_select = pipeline.select
_orig_session = pipeline.FillSession
_orig_record = pipeline.ResumeRecord
pipeline.load_catalog = lambda: MC_MAIN
pipeline.effective_aliases = lambda *_a, **_k: {}
pipeline.select = lambda *_a, **_k: _FakeSelect()
pipeline.FillSession = _FakeFillSession
pipeline.ResumeRecord = _FakeResumeRecord
try:
    from app.schemas.fill import FillResolveRequest
    _req_edu = FillResolveRequest(
        schema_version=1,
        request_id="req-t18c-20261108",
        profile_id="p1",
        section_scope=None,
        adapter=dict(id="generic", version="1"),
        page=dict(host_hint="xiaoyuan.zhaopin.com", document_id="doc-1", form_revision="rev-1",
                  application_context=None),
        groups=[
            dict(group_id="g1", section_candidates=["education"], index=1,
                 bound_record_id=None, label_hint=None),
            dict(group_id="g2", section_candidates=["education"], index=2,
                 bound_record_id=None, label_hint=None),
        ],
        fields=[
            make_field("e-d-g1-school", "学校名称", "g1"),
            make_field("e-d-g1-start", "入学时间", "g1"),
            make_field("e-d-g2-school", "学校名称", "g2"),
            make_field("e-d-g2-end", "毕业时间", "g2"),
        ],
    )
    _res_edu = pipeline.resolve_pipeline(
        _FakeDB(PROFILE, RECORDS), types.SimpleNamespace(id="u1"), "p1", _req_edu
    )
    check("E-d 响应 group_bindings == []（后端不再对未绑定组出建议）", _res_edu.group_bindings, [])
    check("E-d 未绑定组字段照常按默认记录 resolved（4/4）",
          [r.status for r in _res_edu.results], ["resolved", "resolved", "resolved", "resolved"])
    check("E-d 建议 helper 已删除（防回归）", hasattr(pipeline, "_suggest_group_bindings"), False)
finally:
    pipeline.load_catalog = _orig_load_catalog
    pipeline.effective_aliases = _orig_aliases
    pipeline.select = _orig_select
    pipeline.FillSession = _FakeFillSession
    pipeline.ResumeRecord = _orig_record

# ===========================================================================
# Part F. T21 跨区段放行白名单（2026-11-10 智联 CC120896810「技能/爱好」分区实测）：
# 站点分区标 skills，而「个人爱好」的档案数据在 basics.hobbies（profile JSON 区段）
# ——目录 1.3.6 加别名（个人爱好/爱好）+ match_field 的 cross_allow 显式放行
# （pipeline._CROSS_SECTION_ALLOW 按组 scope 传入，登记制不泛化）。
# ===========================================================================

# F-a 匹配层：scope=skills + cross_allow={'basics.hobbies'} → 别名层唯一命中（alias/high）
check("F-a scope=skills+cross_allow：「个人爱好」命中 basics.hobbies",
      matching.match_field(make_field("f21-a", "个人爱好", control_type="textarea"),
                           REAL, None, "skills", cross_allow=frozenset({"basics.hobbies"})),
      ("basics.hobbies", "alias", "high"))

# F-b 回归证明：scope=skills 无 cross_allow → 强约束拒绝（白名单只来自 pipeline
#     显式传参，目录别名本身不弱化 T18b-① 强约束）
check("F-b T24b：scope=skills 无 cross_allow，basics 候选豁免记录区段约束 → basics.hobbies 命中"
      "（原 section_scope_reject 语义被 T24b 豁免取代——混合表单 basics 候选不再被拒）",
      matching.match_field(make_field("f21-b", "个人爱好", control_type="textarea"),
                           REAL, None, "skills"),
      ("basics.hobbies", "alias", "high"))

# F-c 无 scope：别名层单候选（目录 1.3.6 新别名生效；与 cross_allow 无关）
check("F-c 无 scope：「个人爱好」→ basics.hobbies（alias/high）",
      matching.match_field(make_field("f21-c", "个人爱好", control_type="textarea"), REAL),
      ("basics.hobbies", "alias", "high"))
check("F-c' 无 scope：短变体「爱好」→ basics.hobbies（alias/high）",
      matching.match_field(make_field("f21-c2", "爱好", control_type="textarea"), REAL),
      ("basics.hobbies", "alias", "high"))

# F-d 端到端：scope=skills 组 + pipeline 常量生效 → resolved、值=basics_json 爱好字符串
#     （_build_result 的匹配调用点按 scope 读 _CROSS_SECTION_ALLOW；basics 属
#     PROFILE_JSON_SECTIONS，取值链路直读 basics_json，无需额外打桩）
_PROFILE_HOBBY = types.SimpleNamespace(
    id="p1", user_id="u1", revision=7,
    basics_json={"basics.hobbies": "羽毛球、乒乓球、游泳、跑步、健身"},
    intention_json={},
)
_hobby_item = pipeline._build_result(
    make_field("f21-d", "个人爱好", group_id="g-skills", control_type="textarea"),
    REAL, _by_key(REAL), _PROFILE_HOBBY, RECORDS, {"g-skills": "skills"}, {}, None,
)
check("F-d 端到端 scope=skills 组 resolved",
      (_hobby_item.status, _hobby_item.source.field_key), ("resolved", "basics.hobbies"))
check("F-d 值=basics_json 的爱好字符串",
      (_hobby_item.value.type, _hobby_item.value.value),
      ("string", "羽毛球、乒乓球、游泳、跑步、健身"))
check("F-d match_method=alias/high（首中层未被剔除影响，原生命中）",
      (_hobby_item.source.match_method, _hobby_item.confidence), ("alias", "high"))

# F-e 常量单元：规模锁定（显式登记制——skills↔basics.hobbies 一例 + T27c
# work↔internship 兄弟区段对，其键集必须与 _SIBLING_KEYS 镜像一致，防误泛化；
# T27c-r1 同层让位规则在 matching._scoped_tiers，常量本身体现「登记镜像键」口径）
_SIB = pipeline._SIBLING_KEYS
check("F-e _CROSS_SECTION_ALLOW 规模锁定：skills 一例 + work↔internship 兄弟镜像",
      dict(pipeline._CROSS_SECTION_ALLOW),
      {"skills": frozenset({"basics.hobbies"}),
       "work": frozenset(_SIB[("work", "internship")].values()),
       "internship": frozenset(_SIB[("internship", "work")].values()),
       # T38（2026-11-30）：个人信息页 scope=basics 放行 degree_cert_date 投影单键
       "basics": frozenset({"education.degree_cert_date"})})

# ===========================================================================
# Part G. 目录 1.3.12（2026-11-11 中国航空集团智联项目表单实测）：项目区段职务/简述
# 别名补齐 + scope 保护。真站项目表单 label=项目名称/项目开始时间/项目结束时间/
# 职务/项目简述；前三者已有映射，而「职务」此前只在 work/campus/social_practice
# 有别名（project 区段内无候选 → section_scope_reject），「项目简述」完全无候选
# （missing）。修复：project.project_role 增别名「职务」（1.3.12）、
# project.project_description 增别名「项目简述」。防串护栏：目录别名本身不弱化
# T18b-① 强约束——「职务」在各记录区段 scope 内各归各（project 组内绝不串用
# work 记录的职位值）；「项目简述」与项目职责/项目成果语义分离（职责/成果不混淆）。
# ===========================================================================

# G-a 匹配层：scope=project 时「职务」→ project.project_role（section_scope/medium，
#     胜者因剔除改变——无 scope 时该别名横跨 work/project/campus/social_practice）
check("G-a 1.3.12 scope=project：「职务」命中 project.project_role",
      matching.match_field(make_field("g12-a", "职务", control_type="text"),
                           REAL, None, "project"),
      ("project.project_role", "section_scope", "medium"))

# G-b scope 保护（防污染工作区段）：scope=work 时「职务」仍命中 work.position，
#     1.3.12 新增的 project.project_role 别名在区段过滤后被剔除，不改变既有判定
check("G-b scope 保护：scope=work 时「职务」仍命中 work.position（不被 project 别名污染）",
      matching.match_field(make_field("g12-b", "职务", control_type="text"),
                           REAL, None, "work"),
      ("work.position", "section_scope", "medium"))

# G-b' 兄弟记录区段同理（campus/social_practice 各归各）
check("G-b' scope 保护：scope=campus / social_practice 时「职务」各归各",
      (matching.match_field(make_field("g12-b2", "职务", control_type="text"),
                            REAL, None, "campus"),
       matching.match_field(make_field("g12-b3", "职务", control_type="text"),
                            REAL, None, "social_practice")),
      (("campus.position", "section_scope", "medium"),
       ("social_practice.practice_role", "section_scope", "medium")))

# G-c 无 scope 回归保护：「职务」跨区段歧义维持 ambiguous（四个候选，目录序）
check("G-c 无 scope：「职务」ambiguous（候选含 project.project_role 且横跨四区段）",
      matching.collect_candidates(make_field("g12-c", "职务", control_type="text"), REAL),
      ["work.position", "project.project_role", "campus.position",
       "social_practice.practice_role"])
check("G-c' 无 scope：「职务」判定仍为 ambiguous",
      matching.match_field(make_field("g12-c2", "职务", control_type="text"), REAL),
      (None, "ambiguous", ""))

# G-d 匹配层：「项目简述」→ project.project_description（alias/high；无 scope 亦唯一）
check("G-d 1.3.12 scope=project：「项目简述」命中 project.project_description",
      matching.match_field(make_field("g12-d", "项目简述", control_type="textarea"),
                           REAL, None, "project"),
      ("project.project_description", "alias", "high"))
check("G-d' 无 scope：「项目简述」唯一命中（alias/high）",
      matching.match_field(make_field("g12-d2", "项目简述", control_type="textarea"), REAL),
      ("project.project_description", "alias", "high"))

# G-e 语义分离（职责/成果不混淆）：「项目职责」→ responsibilities、「项目成果」→
#     achievements，与「项目简述」→ project_description 互不串；scope=work 时
#     「项目简述」区段外全拒（project 别名不外溢）
check("G-e 语义分离：「项目职责」→ project.responsibilities",
      matching.match_field(make_field("g12-e1", "项目职责", control_type="textarea"),
                           REAL, None, "project"),
      ("project.responsibilities", "alias", "high"))
check("G-e' 语义分离：「项目成果」→ project.achievements",
      matching.match_field(make_field("g12-e2", "项目成果", control_type="textarea"),
                           REAL, None, "project"),
      ("project.achievements", "alias", "high"))
check("G-e'' scope 保护：scope=work 时「项目简述」→ section_scope_reject",
      matching.match_field(make_field("g12-e3", "项目简述", control_type="textarea"),
                           REAL, None, "work"),
      (None, "section_scope_reject", ""))

# G-f 目录别名清单锁定（版本纪律）：两条新别名的宿主与全文唯一性——「职务」恰为
#     四个记录区段 position/role 字段共享，「项目简述」仅属 project.project_description
def _alias_keys(cat, alias):
    return [f["key"] for s in cat["sections"] for f in s["fields"] if alias in (f.get("aliases") or [])]

check("G-f 别名「职务」宿主锁定（恰四区段，含 1.3.12 project.project_role）",
      _alias_keys(REAL, "职务"),
      ["work.position", "project.project_role", "campus.position",
       "social_practice.practice_role"])
check("G-f' 别名「项目简述」宿主唯一（project.project_description）",
      _alias_keys(REAL, "项目简述"),
      ["project.project_description"])
check("G-f'' 目录版本（1.3.12 批引入，当前 1.3.31）", load_catalog()["catalog_version"], "1.3.31")

# G-g 端到端：project 组「职务」取值来自 project 记录的角色值，绝不串用 work 记录
#     的职位值（scope 强约束的价值所在——同名别名跨区段取值隔离）
_PROJECT_REC = types.SimpleNamespace(
    id="rec-proj-1", profile_id="p1", section="project", sort_order=0,
    content_json={"project.project_name": "统一支付平台",
                  "project.start_date": "2023-03-01",
                  "project.end_date": "2024-05-31",
                  "project.project_role": "前端负责人",
                  "project.project_description": "负责支付前端重构"},
)
_WORK_POS_REC2 = types.SimpleNamespace(
    id="rec-work-2", profile_id="p1", section="work", sort_order=0,
    content_json={"work.position": "Java全栈开发工程师"},
)
_proj_item = pipeline._build_result(
    make_field("g12-g", "职务", group_id="g-proj", control_type="text"),
    REAL, _by_key(REAL), PROFILE, [_PROJECT_REC, _WORK_POS_REC2],
    {"g-proj": "project"}, {}, None,
)
check("G-g 端到端 scope=project：「职务」resolved project.project_role",
      (_proj_item.status, _proj_item.source.field_key),
      ("resolved", "project.project_role"))
check("G-g' 值取自 project 记录（不串 work 职位值）",
      (_proj_item.source.record_id, _proj_item.value.value),
      ("rec-proj-1", "前端负责人"))
check("G-g'' match_method 映射协议枚举 alias（section_scope 内部标记）",
      (_proj_item.source.match_method, _proj_item.confidence), ("alias", "medium"))

# G-h 真站五 label 全景回归（中国航空集团智联项目表单）：前三原有映射不回归 +
#     两条新映射生效（scope=project 组上下文）
_real_labels = [
    ("项目名称", "project.project_name"),
    ("项目开始时间", "project.start_date"),
    ("项目结束时间", "project.end_date"),
    ("职务", "project.project_role"),
    ("项目简述", "project.project_description"),
]
for _i, (_lbl, _key) in enumerate(_real_labels):
    _it = pipeline._build_result(
        make_field(f"g12-h{_i}", _lbl, group_id="g-proj",
                   control_type="textarea" if _key == "project.project_description" else "text"),
        REAL, _by_key(REAL), PROFILE, [_PROJECT_REC], {"g-proj": "project"}, {}, None,
    )
    check(f"G-h 真站 label「{_lbl}」→ {_key} resolved",
          (_it.status, _it.source.field_key), ("resolved", _key))

# ===========================================================================
# Part H. 目录 1.3.13（2026-11-11 语言能力分区嵌套表单实测）：语言区段别名补齐
# + scope 隔离。真站语言表单 label=语种/获得证书/等级/分数：语种本就命中
# language.language（label 精确），「获得证书」「等级/分数」全目录无候选（missing）。
# 修复：language.exam_type 增别名「获得证书」（语言证书即考试类型：CET-4/CET-6/…
# 枚举本就是证书名）；language.total_score 增别名「等级/分数」（混合 label 按
# T33 契约映射分数侧——档案取值为数值成绩时填 total_score，等级语义（合格/优秀）
# 无对应目录字段，不得硬映射，真站若出现等级单选由填写侧值转换兜底/要求确认）。
# 隔离护栏：certificates 区段的 证书等级/成绩/资格证书 与语言区段互不串
# （scope=certificates 时两条新别名均被强约束拒绝）。
# 注意：本批测试一律用合成值（TOEFL/110 等），不得放入真实个人资料。
# ===========================================================================

# H-a 匹配层：scope=language 时「获得证书」→ language.exam_type（alias/high，
#     区内唯一；证书名证据与考试类型证据同源）
check("H-a 1.3.13 scope=language：「获得证书」命中 language.exam_type",
      matching.match_field(make_field("h13-a", "获得证书", control_type="text"),
                           REAL, None, "language"),
      ("language.exam_type", "alias", "high"))

# H-b 无 scope 回归保护：「获得证书」全目录唯一命中（不涉跨区段歧义）
check("H-b 无 scope：「获得证书」唯一命中 language.exam_type",
      matching.match_field(make_field("h13-b", "获得证书", control_type="text"), REAL),
      ("language.exam_type", "alias", "high"))

# H-c scope 隔离（防污染证书区段）：scope=certificates 时「获得证书」区段内无候选
#     （certificates.certificate_name 别名是「资格证书」，label 是「证书名称」）→ 强约束拒绝
check("H-c scope 隔离：scope=certificates 时「获得证书」→ section_scope_reject",
      matching.match_field(make_field("h13-c", "获得证书", control_type="text"),
                           REAL, None, "certificates"),
      (None, "section_scope_reject", ""))

# H-d 匹配层：「等级/分数」→ language.total_score（alias/high；scope=language 与
#     无 scope 同层唯一，混合 label 不引入歧义）
check("H-d 1.3.13 scope=language：「等级/分数」命中 language.total_score",
      matching.match_field(make_field("h13-d", "等级/分数", control_type="number"),
                           REAL, None, "language"),
      ("language.total_score", "alias", "high"))
check("H-d' 无 scope：「等级/分数」唯一命中（alias/high）",
      matching.match_field(make_field("h13-d2", "等级/分数", control_type="number"), REAL),
      ("language.total_score", "alias", "high"))

# H-e scope 隔离（防污染证书区段）：scope=certificates 时「等级/分数」区段内无候选
#     （certificates.score label=成绩、certificates.level label=证书等级，均非全等）→ 拒绝
check("H-e scope 隔离：scope=certificates 时「等级/分数」→ section_scope_reject",
      matching.match_field(make_field("h13-e", "等级/分数", control_type="number"),
                           REAL, None, "certificates"),
      (None, "section_scope_reject", ""))

# H-f 目录别名清单锁定（版本纪律）：两条新别名宿主唯一，且语言区段其余字段别名
#     不受影响（version + language 批别名快照）
check("H-f 别名「获得证书」宿主唯一（language.exam_type）",
      _alias_keys(REAL, "获得证书"), ["language.exam_type"])
check("H-f' 别名「等级/分数」宿主唯一（language.total_score）",
      _alias_keys(REAL, "等级/分数"), ["language.total_score"])
check("H-f'' language 区段别名快照（防漂移）",
      {f["key"]: f.get("aliases")
       for s in REAL["sections"] if s["id"] == "language" for f in s["fields"]},
      {"language.language": None,
       "language.exam_type": ["获得证书"],
       "language.total_score": ["等级/分数"],
       "language.score_detail": ["听说读写分数"],
       "language.obtain_date": ["考试时间"],
       "language.certificate_no": None,
       "language.remark": None,
       "language.exam_result": None})

# H-g 端到端：language 组三个真站 label 全 resolved，值取自 language 记录
#     （合成值 TOEFL/110，非真实资料）；等级/分数 的值类型为 number（total_score）
_LANG_REC = types.SimpleNamespace(
    id="rec-lang-1", profile_id="p1", section="language", sort_order=0,
    content_json={"language.language": "英语",
                  "language.exam_type": "TOEFL",
                  "language.obtain_date": "2024-03-15",
                  "language.total_score": 110},
)
_lang_labels = [
    ("语种", "language.language", "英语"),
    ("获得证书", "language.exam_type", "TOEFL"),
    # number 字段经 converting 归一为待填字符串（_number_to_str），ValueOut.type 恒 string
    ("等级/分数", "language.total_score", "110"),
]
for _i, (_lbl, _key, _val) in enumerate(_lang_labels):
    _it = pipeline._build_result(
        make_field(f"h13-g{_i}", _lbl, group_id="g-lang", control_type="text"),
        REAL, _by_key(REAL), PROFILE, [_LANG_REC], {"g-lang": "language"}, {}, None,
    )
    check(f"H-g 端到端 scope=language：「{_lbl}」→ {_key} resolved",
          (_it.status, _it.source.field_key), ("resolved", _key))
    check(f"H-g' 「{_lbl}」值类型/取值（合成值）",
          (_it.value.type, _it.value.value), ("string", _val))

# H-h 语义分离回归：语言单项分数（score_detail）与总分不混淆——label「听说读写分数」
#     照旧命中 score_detail；「总分」label 命中 total_score（原有隐式 label 不回归）
check("H-h 语义分离：「听说读写分数」→ language.score_detail",
      matching.match_field(make_field("h13-h", "听说读写分数", control_type="text"),
                           REAL, None, "language"),
      ("language.score_detail", "alias", "high"))
check("H-h' label「总分」→ language.total_score",
      matching.match_field(make_field("h13-h2", "总分", control_type="number"),
                           REAL, None, "language"),
      ("language.total_score", "alias", "high"))

# ===========================================================================
# Part I. 目录 1.3.14（2026-11-11 家庭首闸门真站实测）：family 区段「请选择主要
# 家庭成员」别名补齐 + scope 拒绝回归。真站家庭分区首闸门为 panel_select、
# label=「请选择主要家庭成员」，此前全目录无候选（missing）；修复：family.relation
# （label 与本人关系，enum 父亲/母亲/…，aliases 原有「关系」）增精确别名
# 「请选择主要家庭成员」。端到端覆盖合成父亲/母亲两条绑定记录（bound map 消费
# _effective_bound_records 口径）：默认记录取首条、绑定记录按 group_id 取值，
# 证明关系值随绑定记录走（父亲组填父亲、母亲组填母亲，不串记录）。全部合成值。
# ===========================================================================

# I-a 匹配层：scope=family（panel_select 闸门）→ family.relation（alias/high）
check("I-a 1.3.14 scope=family：「请选择主要家庭成员」命中 family.relation",
      matching.match_field(make_field("i14-a", "请选择主要家庭成员", control_type="panel_select"),
                           REAL, None, "family"),
      ("family.relation", "alias", "high"))

# I-a' 无 scope 回归保护：全目录唯一命中（不涉跨区段歧义）
check("I-a' 无 scope：「请选择主要家庭成员」唯一命中 family.relation",
      matching.match_field(make_field("i14-a2", "请选择主要家庭成员", control_type="panel_select"), REAL),
      ("family.relation", "alias", "high"))

# I-b scope 拒绝回归（family 别名不外溢）：scope=work / scope=education 区段内无候选
check("I-b scope 拒绝：scope=work 时「请选择主要家庭成员」→ section_scope_reject",
      matching.match_field(make_field("i14-b", "请选择主要家庭成员", control_type="panel_select"),
                           REAL, None, "work"),
      (None, "section_scope_reject", ""))
check("I-b' scope 拒绝：scope=education → section_scope_reject",
      matching.match_field(make_field("i14-b2", "请选择主要家庭成员", control_type="panel_select"),
                           REAL, None, "education"),
      (None, "section_scope_reject", ""))

# I-c 原有命中路径不回归：label「与本人关系」与别名「关系」照旧命中 family.relation
check("I-c label「与本人关系」→ family.relation（不回归）",
      matching.match_field(make_field("i14-c", "与本人关系", control_type="panel_select"),
                           REAL, None, "family"),
      ("family.relation", "alias", "high"))
check("I-c' 原别名「关系」→ family.relation（不回归）",
      matching.match_field(make_field("i14-c2", "关系", control_type="panel_select"),
                           REAL, None, "family"),
      ("family.relation", "alias", "high"))

# I-d 目录别名清单锁定（版本纪律）：新别名宿主唯一 + family.relation 别名快照
check("I-d 别名「请选择主要家庭成员」宿主唯一（family.relation）",
      _alias_keys(REAL, "请选择主要家庭成员"), ["family.relation"])
check("I-d' family.relation 别名快照（防漂移）",
      [f.get("aliases") for s in REAL["sections"] if s["id"] == "family"
       for f in s["fields"] if f["key"] == "family.relation"],
      [["关系", "请选择主要家庭成员"]])

# I-e 端到端（合成父亲/母亲绑定记录）：panel_select 闸门字段随绑定记录取值
_FATHER_REC = types.SimpleNamespace(
    id="rec-fam-1", profile_id="p1", section="family", sort_order=0,
    content_json={"family.relation": "父亲", "family.member_name": "张远山",
                  "family.birth_date": "1962-04-11"},
)
_MOTHER_REC = types.SimpleNamespace(
    id="rec-fam-2", profile_id="p1", section="family", sort_order=1,
    content_json={"family.relation": "母亲", "family.member_name": "张远海",
                  "family.birth_date": "1965-09-23"},
)
# ① 默认记录路径（无绑定）：默认取该区段首条（父亲）→ 父亲
_gate_default = pipeline._build_result(
    make_field("i14-e1", "请选择主要家庭成员", group_id="g-fam", control_type="panel_select"),
    REAL, _by_key(REAL), PROFILE, [_FATHER_REC, _MOTHER_REC], {"g-fam": "family"}, {}, None,
)
check("I-e ① 默认记录：闸门 resolved family.relation",
      (_gate_default.status, _gate_default.source.field_key), ("resolved", "family.relation"))
check("I-e ① 值取自首条 family 记录（父亲）",
      (_gate_default.source.record_id, _gate_default.value.value), ("rec-fam-1", "父亲"))
# ② 绑定母亲记录路径：bound map 按 group_id 取母亲 → 母亲（不串父亲值）
_gate_bound = pipeline._build_result(
    make_field("i14-e2", "请选择主要家庭成员", group_id="g-mother", control_type="panel_select"),
    REAL, _by_key(REAL), PROFILE, [_FATHER_REC, _MOTHER_REC],
    {"g-mother": "family"}, {"g-mother": _MOTHER_REC}, None,
)
check("I-e ② 绑定母亲记录：闸门 resolved 且值=母亲",
      (_gate_bound.status, _gate_bound.source.field_key,
       _gate_bound.source.record_id, _gate_bound.value.value),
      ("resolved", "family.relation", "rec-fam-2", "母亲"))
# ③ 绑定父亲记录路径：与 ② 同目录同 scope，仅绑定不同 → 父亲
_gate_bound2 = pipeline._build_result(
    make_field("i14-e3", "请选择主要家庭成员", group_id="g-father", control_type="panel_select"),
    REAL, _by_key(REAL), PROFILE, [_FATHER_REC, _MOTHER_REC],
    {"g-father": "family"}, {"g-father": _FATHER_REC}, None,
)
check("I-e ③ 绑定父亲记录：值=父亲",
      (_gate_bound2.source.record_id, _gate_bound2.value.value), ("rec-fam-1", "父亲"))

# ===========================================================================
# Part J. 目录 1.3.15（2026-11-11 中国航空集团智联家庭明细区实测）：家庭姓名 scope
# 特例 + family.position「工作职务」别名。真站家庭分区选「父亲」后展开明细 label=
# 姓名/工作单位/工作部门/工作职务：姓名此前命中 basics.full_name（T24b 豁免兜底
# 抢占，本人姓名有串入家庭字段风险，T35 现场已拦住未写入）；工作部门档案无对应
# 字段，如实 missing 不编造。修复（契约裁定）：目录 1.3.15 两副本加
# family.member_name 精确别名「姓名」、family.position 精确别名「工作职务」；
# matching._scoped_tiers 仅加 family 特例——section_scope=="family" 且全部 tiers
# 存在 family.member_name 候选时，文本层剔除 basics.full_name（仅这对姓名键，
# key_candidates 层不剔——用户显式选择豁免契约不变）。全部合成值，不用真实资料。
# ===========================================================================

# J-a 版本纪律：1.3.15 两条新别名宿主唯一 + 无 scope「姓名」仍本人（basics.full_name，
#     label 层精确命中优先于别名层——个人表单行为完全不回归）
check("J-a 目录版本 1.3.31", load_catalog()["catalog_version"], "1.3.31")
check("J-a' 别名「姓名」宿主唯一（family.member_name）",
      _alias_keys(REAL, "姓名"), ["family.member_name"])
check("J-a'' 别名「工作职务」宿主唯一（family.position）",
      _alias_keys(REAL, "工作职务"), ["family.position"])
check("J-a''' 无 scope：「姓名」仍命中 basics.full_name（本人，alias/high）",
      matching.match_field(make_field("j15-a", "姓名", control_type="text"), REAL),
      ("basics.full_name", "alias", "high"))

# J-b 匹配层（动机场景）：scope=family 时「姓名」→ family.member_name
#     （basics.full_name 文本层让位剔除 → 别名层 family 候选以 section_scope/medium 胜出）
check("J-b scope=family：「姓名」命中 family.member_name（section_scope/medium）",
      matching.match_field(make_field("j15-b", "姓名", control_type="text"), REAL, None, "family"),
      ("family.member_name", "section_scope", "medium"))

# J-c 混合个人区不回退（T24b 豁免保持）：scope=education（杂票场景）时「姓名」仍本人
check("J-c T24b 不回退：scope=education「姓名」仍 basics.full_name（alias/high）",
      matching.match_field(make_field("j15-c", "姓名", control_type="text"), REAL, None, "education"),
      ("basics.full_name", "alias", "high"))

# J-d key_candidates 显式选择契约不变：scope=family + key_candidates=[basics.full_name]
#     → exact_key 照旧（组上下文无权否决用户显式选择）
_kc_field = make_field("j15-d", "姓名", control_type="text")
_kc_field.key_candidates = ["basics.full_name"]
check("J-d key 层豁免：scope=family 显式 key_candidates=[basics.full_name] 照旧 exact_key",
      matching.match_field(_kc_field, REAL, None, "family"),
      ("basics.full_name", "exact_key", "high"))

# J-e 真站五 label 全景（scope=family）：姓名/工作单位/工作职务 resolved + 工作部门如实
#     missing（全目录无候选，档案无不编造；工作单位/关复归原有 section_scope 路径）
check("J-e scope=family：「工作职务」命中 family.position（alias/high）",
      matching.match_field(make_field("j15-e1", "工作职务", control_type="text"), REAL, None, "family"),
      ("family.position", "alias", "high"))
check("J-e' 无 scope：「工作职务」唯一命中 family.position（alias/high）",
      matching.match_field(make_field("j15-e2", "工作职务", control_type="text"), REAL),
      ("family.position", "alias", "high"))
check("J-e'' scope=family：「工作单位」照旧 family.employer（section_scope/medium）",
      matching.match_field(make_field("j15-e3", "工作单位", control_type="text"), REAL, None, "family"),
      ("family.employer", "section_scope", "medium"))
check("J-e''' scope=family：「工作部门」无候选 → missing（档案无不编造）",
      matching.match_field(make_field("j15-e4", "工作部门", control_type="text"), REAL, None, "family"),
      (None, "", ""))

# J-f 槽位前缀路径不回归：scope=family「父亲姓名」照旧走 T14/T17 槽位（新别名不与槽竞争）
check("J-f scope=family：「父亲姓名」照旧槽位 family.member_name:slot:f_父亲",
      matching.match_field(make_field("j15-f", "父亲姓名", control_type="text"), REAL, None, "family")[0],
      "family.member_name:slot:f_父亲")

# J-g 端到端（合成父母绑定记录）：家庭组「姓名」随绑定记录取值——父/母各取各的，
#     绝不取 basics_json 的本人姓名；默认（无绑定）取区段首条。合成值，非真实资料。
_PROFILE_SYNTH = types.SimpleNamespace(
    id="p1", user_id="u1", revision=7,
    basics_json={"basics.full_name": "张启明", "basics.gender": "男", "basics.ethnicity": "汉族"},
    intention_json={},
)
# 海外说明只从这段教育记录读取，布尔值和其他记录都不能补成“无”。
_overseas_key = "education.overseas_work_study"
_edu_a = types.SimpleNamespace(id="ea", profile_id="p1", section="education", sort_order=0,
    content_json={_overseas_key: "短期访学，参加工程制图课程"})
_edu_b = types.SimpleNamespace(id="eb", profile_id="p1", section="education", sort_order=1,
    content_json={"education.is_overseas_study": False, "education.is_overseas_school": False})


def _overseas_result(rec):
    return pipeline._build_result(
        make_field("visit", "境外工作或学习经历", group_id="ed", control_type="textarea"),
        REAL, _by_key(REAL), _PROFILE_SYNTH, [_edu_a, _edu_b], {"ed": "education"}, {"ed": rec}, None,
    )


_visit = _overseas_result(_edu_a)
check("教育海外说明按当前绑定取值", (_visit.status, _visit.source.record_id, _visit.value.value),
      ("resolved", "ea", _edu_a.content_json[_overseas_key]))
_empty_visit = _overseas_result(_edu_b)
check("同组缺说明不借用其他记录或是否留学", (_empty_visit.status, _empty_visit.missing_field_key, _empty_visit.value),
      ("missing", _overseas_key, None))
_edu_b.content_json[_overseas_key] = "无"
check("本人明确填写的无按原文输出", _overseas_result(_edu_b).value.value, "无")

_FATHER_REC2 = types.SimpleNamespace(
    id="rec-fam-1", profile_id="p1", section="family", sort_order=0,
    content_json={"family.relation": "父亲", "family.member_name": "张远山",
                  "family.employer": "某机械厂", "family.position": "钳工"},
)
_MOTHER_REC2 = types.SimpleNamespace(
    id="rec-fam-2", profile_id="p1", section="family", sort_order=1,
    content_json={"family.relation": "母亲", "family.member_name": "张远海",
                  "family.employer": "某纺织厂", "family.position": "挡车工"},
)
_name_father = pipeline._build_result(
    make_field("j15-g1", "姓名", group_id="g-father", control_type="text"),
    REAL, _by_key(REAL), _PROFILE_SYNTH, [_FATHER_REC2, _MOTHER_REC2],
    {"g-father": "family"}, {"g-father": _FATHER_REC2}, None,
)
check("J-g 绑定父亲：「姓名」resolved family.member_name",
      (_name_father.status, _name_father.source.field_key), ("resolved", "family.member_name"))
check("J-g' 绑定父亲：值=父亲姓名（不串本人 basics.full_name）",
      (_name_father.source.record_id, _name_father.value.value), ("rec-fam-1", "张远山"))
check("J-g'' match_method 映射协议枚举 alias、中置信、消解原因写入",
      (_name_father.source.match_method, _name_father.confidence,
       "组内上下文消解" in (_name_father.source.reason or "")),
      ("alias", "medium", True))
_name_mother = pipeline._build_result(
    make_field("j15-g2", "姓名", group_id="g-mother", control_type="text"),
    REAL, _by_key(REAL), _PROFILE_SYNTH, [_FATHER_REC2, _MOTHER_REC2],
    {"g-mother": "family"}, {"g-mother": _MOTHER_REC2}, None,
)
check("J-g''' 绑定母亲：值=母亲姓名（rec-fam-2）",
      (_name_mother.status, _name_mother.source.record_id, _name_mother.value.value),
      ("resolved", "rec-fam-2", "张远海"))
_name_default = pipeline._build_result(
    make_field("j15-g3", "姓名", group_id="g-fam", control_type="text"),
    REAL, _by_key(REAL), _PROFILE_SYNTH, [_FATHER_REC2, _MOTHER_REC2],
    {"g-fam": "family"}, {}, None,
)
check("J-g'''' 无绑定默认记录：值=首条 family 记录（父亲）",
      (_name_default.source.record_id, _name_default.value.value), ("rec-fam-1", "张远山"))

# J-g5 工作职务端到端：值取自绑定 family 记录的职务（合成「钳工」），工作单位照旧
_pos_fam = pipeline._build_result(
    make_field("j15-g5", "工作职务", group_id="g-father", control_type="text"),
    REAL, _by_key(REAL), _PROFILE_SYNTH, [_FATHER_REC2, _MOTHER_REC2],
    {"g-father": "family"}, {"g-father": _FATHER_REC2}, None,
)
check("J-g5 绑定父亲：「工作职务」resolved family.position 值=钳工",
      (_pos_fam.status, _pos_fam.source.field_key, _pos_fam.value.value),
      ("resolved", "family.position", "钳工"))

# J-h 混合个人区端到端（T24b 回归）：个人信息组杂票 scope=education，姓名/性别/民族
#     仍从 basics_json 取本人合成值，不被记录区段吞掉
_mixed_req = types.SimpleNamespace(section_scope=None, groups=[_G("g-personal", [])], fields=[
    make_field("j15-h0", "姓名", "g-personal", "text"),
    make_field("j15-h1", "性别", "g-personal", "text"),
    make_field("j15-h2", "民族", "g-personal", "text"),
    make_field("j15-h3", "学校名称", "g-personal", "text"),  # 唯一记录区段票 → education
])
_mixed_pass1 = {f.field_id: matching.match_field(f, REAL) for f in _mixed_req.fields}
_mixed_votes = pipeline._group_section_votes(_mixed_req.fields, _mixed_pass1)
_mixed_scopes = pipeline._group_match_scopes(_mixed_req, _mixed_votes)
check("J-h 杂票 scope=education（basics 不计票口径不变）", _mixed_scopes, {"g-personal": "education"})
for _i, (_lbl, _key, _val) in enumerate([
        ("姓名", "basics.full_name", "张启明"),
        ("性别", "basics.gender", "男"),
        ("民族", "basics.ethnicity", "汉族")]):
    _it = pipeline._build_result(
        _mixed_req.fields[_i], REAL, _by_key(REAL), _PROFILE_SYNTH, RECORDS,
        _mixed_scopes, {}, None,
    )
    check(f"J-h' 混合个人区「{_lbl}」仍 resolved {_key}（本人合成值）",
          (_it.status, _it.source.field_key, _it.value.value), ("resolved", _key, _val))

# ===========================================================================
# Part T38. 页面级 section_scope（非组字段）+「毕业时间」消解 + basics 白名单（2026-11-30）
# 银联 cid=10150073 个人信息页实测：目录里 basics.graduation_date 与 education.end_date
# 的 label 都是「毕业时间」，无 scope 时同层命中 → ambiguous。插件大项识别出个人信息表单
# 后随请求携带 section_scope=basics，非组字段匹配用它剔除区段外候选。
# ===========================================================================

# T38-1 回归根因：无 scope 时「毕业时间」仍 ambiguous（同层双 key）
check("T38-1 无 scope：毕业时间 ambiguous",
      matching.match_field(make_field("f1", "毕业时间"), REAL),
      (None, "ambiguous", ""))

# T38-2 页面级 scope=basics：education.end_date 被剔除 → basics.graduation_date 唯一命中
check("T38-2 scope=basics：毕业时间 → basics.graduation_date（section_scope/medium）",
      matching.match_field(make_field("f1", "毕业时间"), REAL, None, "basics"),
      ("basics.graduation_date", "section_scope", "medium"))

# T38-3 basics 白名单：education.degree_cert_date（预计取得毕业证、学位证时间——既验收的
# 个人信息投影键，decision.ts projectionKeys 同键）不误杀
# 该 label 本就是 degree_cert_date 的精确别名：白名单保留后原生命中照旧（alias/high，
# 不走 section_scope 消解标记——胜者未因剔除改变，FIX-B 既有语义）
check("T38-3 scope=basics 白名单放行 degree_cert_date（原生命中 alias/high）",
      matching.match_field(make_field("f1", "预计取得毕业证、学位证时间"), REAL, None, "basics",
                           frozenset({"education.degree_cert_date"})),
      ("education.degree_cert_date", "alias", "high"))

# T38-4 派生：在读最高记录的 end_date（预计取得毕业证时间口径）
_REC_CURRENT = types.SimpleNamespace(
    id="rec-edu-cur", profile_id="p1", section="education", sort_order=0,
    content_json={
        "education.school_name": "清华大学",
        "education.education_status": "在读",
        "education.education_level": "硕士研究生",
        "education.end_date": "2027-06-30",
    },
)
_REC_GRAD = types.SimpleNamespace(
    id="rec-edu-grad", profile_id="p1", section="education", sort_order=1,
    content_json={
        "education.school_name": "某大学",
        "education.education_status": "毕业",
        "education.education_level": "本科",
        "education.end_date": "2024-06-30",
    },
)
check("T38-4 派生 graduation_date：在读最高记录 end_date",
      deriving.derive("basics.graduation_date", PROFILE, [_REC_CURRENT, _REC_GRAD]),
      "2027-06-30")
check("T38-5 派生 graduation_date：无在读回退最高已毕业记录",
      deriving.derive("basics.graduation_date", PROFILE, [_REC_GRAD]),
      "2024-06-30")
check("T38-6 派生 graduation_date：无教育记录 → None（不编造）",
      deriving.derive("basics.graduation_date", PROFILE, []), None)

# T38-7 页面级 scope 端到端（非组字段走 _build_result 的 page_scope 回退）：resolved basics
_item_t38 = pipeline._build_result(
    make_field("f-grad", "毕业时间"), REAL, _by_key(REAL), PROFILE, RECORDS, {}, {}, None,
    page_scope="basics",
)
check("T38-7 端到端 page_scope=basics：毕业时间 resolved（消解原因注明表单区段）",
      (_item_t38.status, _item_t38.source.field_key, _item_t38.source.match_method,
       "表单" in _item_t38.source.reason),
      ("resolved", "basics.graduation_date", "alias", True))

# ===========================================================================
# Part T48. 目录 1.3.22：「企业名称」「职位名称」「职务名称」别名（2026-12-03 用户反馈）
# 银联模板「实习/工作经历」表单的「企业名称 / 职位名称」此前不在目录 → 面板只能「仅本次填写」。
# 加为 work / internship 的公司名称与职位别名。两区段同层命中：无 scope 时 ambiguous（回归
# 保护，同「开始时间」口径）；按区段 scope 各自唯一命中；组绑定记录后端到端取值自绑定记录
# （该分区是多候选分区，插件不标 section_candidates，scope 来自绑定记录的区段）。
# ===========================================================================

_T48_LABELS = (("企业名称", "company_name"), ("职位名称", "position"), ("职务名称", "position"),
               ("经历类别", "employment_type"))
for _lbl, _suffix in _T48_LABELS:
    check(f"T48-1 无 scope：「{_lbl}」ambiguous（work / internship 同层别名）",
          matching.match_field(make_field("f1", _lbl), REAL),
          (None, "ambiguous", ""))
    for _sec in ("work", "internship"):
        check(f"T48-2 scope={_sec}：「{_lbl}」→ {_sec}.{_suffix}（section_scope/medium）",
              matching.match_field(make_field("f1", _lbl), REAL, None, _sec),
              (f"{_sec}.{_suffix}", "section_scope", "medium"))

_PROFILE_T48 = types.SimpleNamespace(id="p1", user_id="u1", revision=3, basics_json={}, intention_json={})
_REC_WORK_T48 = types.SimpleNamespace(
    id="rec-work-t48", profile_id="p1", section="work", sort_order=0,
    content_json={"work.company_name": "某银行", "work.position": "开发工程师", "work.employment_type": "全职"},
)
_REC_INTERN_T48 = types.SimpleNamespace(
    id="rec-intern-t48", profile_id="p1", section="internship", sort_order=0,
    content_json={"internship.company_name": "某科技公司", "internship.position": "实习生",
                  "internship.employment_type": "实习"},
)
def _sig_t48(it):
    """结果签名（未 resolved 的项可能没有 source/value 属性——getattr 取，失败时如实 FAIL 不崩溃）。"""
    src = getattr(it, "source", None)
    val = getattr(it, "value", None)
    return (it.status, getattr(src, "field_key", None), getattr(val, "value", None),
            getattr(src, "record_id", None))


for _g, _rec, _sec, _company, _position, _etype in (
        ("g-work", _REC_WORK_T48, "work", "某银行", "开发工程师", "全职"),
        ("g-intern", _REC_INTERN_T48, "internship", "某科技公司", "实习生", "实习")):
    for _lbl, _suffix, _expect in (("企业名称", "company_name", _company),
                                   ("职位名称", "position", _position),
                                   ("职务名称", "position", _position),
                                   # 经历类别（选项 实习/全职）= 记录自己的用工性质：工作记录→全职、实习记录→实习
                                   ("经历类别", "employment_type", _etype)):
        _it = pipeline._build_result(
            make_field(f"t48-{_g}-{_lbl}", _lbl, group_id=_g, control_type="text"),
            REAL, _by_key(REAL), _PROFILE_T48, [_rec], {_g: _sec}, {_g: _rec}, None,
        )
        check(f"T48-3 端到端：绑定 {_sec} 记录的组「{_lbl}」resolved {_sec}.{_suffix}（值取自绑定记录）",
              _sig_t48(_it),
              ("resolved", f"{_sec}.{_suffix}", _expect, _rec.id))

# ===========================================================================
# Part T48c. 目录 1.3.22 续（2026-12-13 用户在真实页面「个人信息」反馈的字段）
# 「是否接受职位调配」→ intention.accept_adjustment（是否接受调剂）别名（profile JSON 区段，不受表单区段强约束）；
# 「户口所在地址」→ 新字段 basics.hukou_address——此前目录只有户口所在地（省/市/区），详细地址无处可存；
# 既有标签「户口所在地」「户籍地址」仍归 basics.hukou_region（新字段不抢）。
# ===========================================================================

check("T48c-1 是否接受职位调配 → intention.accept_adjustment（alias/high）",
      matching.match_field(make_field("f1", "是否接受职位调配", None, "select"), REAL),
      ("intention.accept_adjustment", "alias", "high"))
check("T48c-2 个人信息表单（scope=basics）：是否接受职位调配 仍命中 intention.accept_adjustment",
      matching.match_field(make_field("f1", "是否接受职位调配", None, "select"), REAL, None, "basics"),
      ("intention.accept_adjustment", "alias", "high"))
check("T48c-3 户口所在地址 → basics.hukou_address（目录 label 命中，对外 match_method=alias）",
      matching.match_field(make_field("f1", "户口所在地址", None, "text"), REAL),
      ("basics.hukou_address", "alias", "high"))
check("T48c-4 户籍所在地址 → basics.hukou_address（alias/high）",
      matching.match_field(make_field("f1", "户籍所在地址", None, "text"), REAL),
      ("basics.hukou_address", "alias", "high"))
check("T48c-5 户口所在地 仍是 basics.hukou_region（目录 label 命中，新字段不抢原标签）",
      matching.match_field(make_field("f1", "户口所在地", None, "text"), REAL),
      ("basics.hukou_region", "alias", "high"))
check("T48c-6 户籍地址 仍是 basics.hukou_region（alias/high，既有别名不变）",
      matching.match_field(make_field("f1", "户籍地址", None, "text"), REAL),
      ("basics.hukou_region", "alias", "high"))

_PROFILE_T48C = types.SimpleNamespace(
    id="p1", user_id="u1", revision=14,
    basics_json={"basics.hukou_address": "某省某市某区某路1号"},
    intention_json={"intention.accept_adjustment": False},
)
_item_t48c = pipeline._build_result(
    ResolveField(
        field_id="t48c-adj", group_id=None, label="是否接受职位调配", key_candidates=[],
        control=ControlMeta(type="select", required=True, options_truncated=False,
                            options=[OptionItem(value="是", label="是"), OptionItem(value="否", label="否")]),
        current_value=CurrentValue(state="empty"),
    ),
    REAL, _by_key(REAL), _PROFILE_T48C, [], {}, {}, None, page_scope="basics",
)
check("T48c-7 端到端：是否接受职位调配（选项 是/否）取简历「否」",
      _sig_t48(_item_t48c),
      ("resolved", "intention.accept_adjustment", "否", None))
_item_t48c2 = pipeline._build_result(
    make_field("t48c-addr", "户口所在地址", None, "text"),
    REAL, _by_key(REAL), _PROFILE_T48C, [], {}, {}, None, page_scope="basics",
)
check("T48c-8 端到端：户口所在地址 取 basics.hukou_address",
      _sig_t48(_item_t48c2),
      ("resolved", "basics.hukou_address", "某省某市某区某路1号", None))

# ===========================================================================
# Part T50. 值等价补登记（2026-12-13 用户在真实页面「个人信息」反馈「维护的简历里不是有健康状况吗，
# 怎么没有匹配到」）。标签其实已命中 basics.health_status，卡在值这一步：简历存「健康」，智联校园该下拉
# 为 优秀／良好／一般／其他，目录枚举为 健康／一般／有慢性疾病；converting._VALUE_SYNONYMS 补「健康 ↔ 良好」
# （保守对应，不替用户选「优秀」；「有慢性疾病」仍如实失败，由用户当场选）。
# ===========================================================================

_HEALTH_OPTS = [OptionItem(value=v, label=v) for v in ("优秀", "良好", "一般", "其他")]
_PROFILE_T50 = types.SimpleNamespace(
    id="p1", user_id="u1", revision=15,
    basics_json={"basics.health_status": "健康"}, intention_json={},
)
_item_t50 = pipeline._build_result(
    ResolveField(
        field_id="t50-health", group_id=None, label="健康状况", key_candidates=[],
        control=ControlMeta(type="select", required=False, options_truncated=False, options=_HEALTH_OPTS),
        current_value=CurrentValue(state="empty"),
    ),
    REAL, _by_key(REAL), _PROFILE_T50, [], {}, {}, None, page_scope="basics",
)
check("T50-1 健康状况 标签命中 basics.health_status（缺失态下命中键在 missing_field_key）",
      getattr(getattr(_item_t50, "source", None), "field_key", None)
      or getattr(_item_t50, "missing_field_key", None), "basics.health_status")
check("T50-2 端到端：资料「健康」+ 选项 优秀／良好／一般／其他 → 取「良好」",
      _sig_t48(_item_t50),
      ("resolved", "basics.health_status", "良好", None))
_item_t50r = pipeline._build_result(
    ResolveField(
        field_id="t50-health-r", group_id=None, label="健康状况", key_candidates=[],
        control=ControlMeta(type="select", required=False, options_truncated=False,
                            options=[OptionItem(value=v, label=v) for v in ("健康", "一般", "有慢性疾病")]),
        current_value=CurrentValue(state="empty"),
    ),
    REAL, _by_key(REAL), types.SimpleNamespace(
        id="p1", user_id="u1", revision=16,
        basics_json={"basics.health_status": "良好"}, intention_json={}),
    [], {}, {}, None, page_scope="basics",
)
check("T50-3 反向端到端：资料「良好」+ 选项 健康／一般／有慢性疾病 → 取「健康」",
      _sig_t48(_item_t50r),
      ("resolved", "basics.health_status", "健康", None))

# ---------- 汇总 ----------
failed = [r for r in results if not r[1]]
for name, ok, detail in results:
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
if failed:
    print("FAILED")
    sys.exit(1)
print("ALL PASS")
