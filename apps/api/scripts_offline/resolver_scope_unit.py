"""FIX-B + T18b-①/T18c-② 离线单测（无 DB 依赖）：组内上下文区段强约束（section_scope）。

FIX-B 四场景（T18b-① 升级为强约束后的语义）：
① 组 section_candidates=[education] 时「开始时间」→ education.start_date resolved；
② 无组上下文时仍 ambiguous；
③ votes 生效路径（组内先有学校字段命中 education，再看开始时间）；
④ scope 区段在候选中无命中 → 区段外命中全部剔除 → 无命中（missing 路径，
   reason 注明「区段外命中已拒」——强约束语义，不再回退 ambiguous）。

另覆盖：section_candidates 优先级高于票选 / 未声明 group 退回票选（与原 P2.3 行为对齐）/
真实字段目录（apps/api/data/field-catalog.json）上的动机场景回归。
Part E（T18b-①+T18c-②，2026-11-08）：
a. scope=family、label「职位」：label 层唯一命中 work.position 被剔除 → 别名层
   family.position 胜出（section_scope/medium；端到端映射 alias、取值来自 family 记录）；
b. scope=education、label「年级排名」教育区内无候选 → section_scope_reject → missing
   且 reason 含「区段外命中已拒（组区段=education）」；
c. 无 scope 时「职位」仍命中 work.position（回归保护）；
d. pipeline 端到端（打桩 DB）：两个未绑定 education 组的 resolve 请求 → 响应
   group_bindings == []（T18c-② 删除 _suggest_group_bindings 后恒空）。

运行：`python apps/api/scripts_offline/resolver_scope_unit.py`（本地无 pydantic/fastapi/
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
from app.schemas.fill import ControlMeta, CurrentValue, ResolveField  # noqa: E402
from app.services.resolver import matching  # noqa: E402
from app.services.resolver import pipeline  # noqa: E402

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
    types.SimpleNamespace(groups=[g_edu], fields=[f_start]), {"g1": "work"}  # 票选 work 也应被压过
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
req3 = types.SimpleNamespace(groups=[_G("g1", [])], fields=[f_school, f_start])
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
    types.SimpleNamespace(groups=[_G("g1", ["project"])], fields=[f_start]), {}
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
    content_json={"internship.company_name": "上海金融期货信息技术有限公司",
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
req5 = types.SimpleNamespace(groups=[_G("g1", ["work"])], fields=[f_school, f_start])
votes5 = pipeline._group_section_votes(req5.fields, {f.field_id: matching.match_field(f, MC_MAIN) for f in req5.fields})
scopes5 = pipeline._group_match_scopes(req5, votes5)
item5 = _build(f_start, MC_MAIN, scopes5)
check("C5 section_candidates 唯一优先于票选 → work.start_date",
      (scopes5["g1"], item5.status, item5.source.field_key),
      ("work", "resolved", "work.start_date"))

# C6 未声明的 group_id 退回票选（与 P2.3 votes 消解口径一致）
req6 = types.SimpleNamespace(groups=[], fields=[f_school, f_start])
votes6 = pipeline._group_section_votes(req6.fields, {f.field_id: matching.match_field(f, MC_MAIN) for f in req6.fields})
scopes6 = pipeline._group_match_scopes(req6, votes6)
item6 = _build(f_start, MC_MAIN, scopes6)
check("C6 未声明 group 退回票选 → education.start_date",
      (scopes6["g1"], item6.status, item6.source.field_key),
      ("education", "resolved", "education.start_date"))

# C7 section_candidates 多值且无票选 → scope None → ambiguous
scopes7 = pipeline._group_match_scopes(
    types.SimpleNamespace(groups=[_G("g1", ["education", "work"])], fields=[f_start]), {}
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
# Part D. 真实字段目录回归（apps/api/data/field-catalog.json）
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
req_d = types.SimpleNamespace(groups=[_G("g1", [])], fields=[f_rschool, f_rstart])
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
    _req_edu = types.SimpleNamespace(
        schema_version=1,
        request_id="req-t18c-20261108",
        profile_id="p1",
        adapter=types.SimpleNamespace(id="generic", version="1"),
        page=types.SimpleNamespace(host_hint="xiaoyuan.zhaopin.com", document_id="doc-1", form_revision="rev-1",
                                   application_context=None),
        groups=[
            types.SimpleNamespace(group_id="g1", section_candidates=["education"], index=1,
                                  bound_record_id=None, label_hint=None),
            types.SimpleNamespace(group_id="g2", section_candidates=["education"], index=2,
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
       "internship": frozenset(_SIB[("internship", "work")].values())})

# ---------- 汇总 ----------
failed = [r for r in results if not r[1]]
for name, ok, detail in results:
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
if failed:
    print("FAILED")
    sys.exit(1)
print("ALL PASS")
