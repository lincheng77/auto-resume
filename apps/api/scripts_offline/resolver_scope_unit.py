"""FIX-B 离线单测（无 DB 依赖）：跨区段别名的组内上下文消解（section_scope）。

任务书四场景：
① 组 section_candidates=[education] 时「开始时间」→ education.start_date resolved；
② 无组上下文时仍 ambiguous；
③ votes 生效路径（组内先有学校字段命中 education，再看开始时间）；
④ scope 过滤后为空回退原判定（ambiguous）。

另覆盖：scope 对唯一命中无干扰 / 过滤后仍多回退 / section_candidates 优先级高于票选 /
未声明 group 退回票选（与原 P2.3 行为对齐）/ 真实字段目录（apps/api/data/field-catalog.json）
上的动机场景回归。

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

# A3 scope 对唯一命中无干扰（单候选不经过滤分支）
check("A3 scope 不影响唯一命中",
      matching.match_field(make_field("f1", "学校名称"), MC_MAIN, None, "work"),
      ("education.school_name", "alias", "high"))

# A4 ④ 匹配层：scope 区段在候选并集中无命中 → 维持原判定 ambiguous
check("A4 scope 过滤后为空：回退 ambiguous",
      matching.match_field(make_field("f1", "开始时间"), MC_NO_WORK_ALIAS, None, "work"),
      (None, "ambiguous", ""))

# A5 ④' scope 过滤后仍多（同区段两个候选）→ 维持原判定 ambiguous
check("A5 scope 过滤后仍多：维持 ambiguous",
      matching.match_field(make_field("f1", "开始时间"), MC_MULTI_IN_SCOPE, None, "education"),
      (None, "ambiguous", ""))

# A6 scope 区段不存在 → 维持原判定
check("A6 scope 区段不在候选内：ambiguous",
      matching.match_field(make_field("f1", "开始时间"), MC_MAIN, None, "basics"),
      (None, "ambiguous", ""))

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

# C4 ④ 端到端：scope=work 但候选并集中无 work → 回退 ambiguous 并列出候选
scopes4 = pipeline._group_match_scopes(
    types.SimpleNamespace(groups=[_G("g1", ["work"])], fields=[f_start]), {}
)
item4 = _build(f_start, MC_NO_WORK_ALIAS, scopes4)
check("C4 ④ scope 过滤为空回退 ambiguous（候选 3 个）",
      (item4.status, len(item4.candidates)),
      ("ambiguous", 3))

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

# D5 scope 区段无候选 → ambiguous
check("D5 真实目录 scope=basics：ambiguous",
      matching.match_field(make_field("f1", "开始时间"), REAL, None, "basics"),
      (None, "ambiguous", ""))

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

# ---------- 汇总 ----------
failed = [r for r in results if not r[1]]
for name, ok, detail in results:
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
if failed:
    print("FAILED")
    sys.exit(1)
print("ALL PASS")
