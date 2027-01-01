"""T6+T8 离线单测（无 DB 依赖）：panel 系控件放行 + 页面选项并入别名层（流水线 2.2 思考）。

任务书四场景：
T6 ① 四类 panel 控件（panel_select/region_cascade/date_panel/search_select）
     is_supported_control=True，原生控件不回归，未支持类型仍拒；
T6 ② 放行端到端：四类控件 × 对应目录类型（enum/string、region、date、string）转换成立，
     FillValue.type 不变（string/region/date），探针失败降级（options 空）走既有直通；
T8 ③ 页面选项映射（matching 兜底批）：options 非空时选项 label 作为额外别名候选，
     label 归一化后相等→page_option（pipeline 映射 alias + reason 注明「页面选项」）；
     资料值与选项不等→missing（不做模糊猜测）；同文本多来源/重复项/同 key 多查询
     去重不产生假歧义；选项噪声不改写 label 命中（label 三层恒优先）；
T8 ④ options 空或非 panel 系控件（原生 select/radio）行为与现状完全一致（回归）；
T14/T17（Part H）：SLOT_TABLE 前缀槽位家族——教育两槽（第一学历/最高学历 × 学校/专业/
     学历/毕业时间/开始时间）+ 家庭角色槽（父亲/母亲/配偶/子女 × 姓名/政治面貌/
     工作单位及职务/年龄）：槽标记匹配、槽记录选取（edu_first 最早非高中/edu_highest
     层次最高/角色精确等于）、年龄周岁派生、单位职务组合值、无该角色记录如实 missing、
     label 精确优先与剩余词对不上落回普通匹配、端到端协议形态（record_id=槽记录、
     match_method=alias）。

运行：`uv run --directory backend python scripts_offline/resolver_release_unit.py`（本地无 pydantic/fastapi/
sqlalchemy/argon2 时逐项打桩——纯函数与 _build_result 不触 ORM 不建引擎；装有依赖的
环境则用真实 pydantic 模型与 fastapi，行为一致）。输出逐项 PASS，结尾 ALL PASS。
"""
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


# ---------- 依赖打桩（同 resolver_scope_unit.py 口径） ----------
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

from app.catalog import CatalogError, _validate, load_catalog  # noqa: E402
from app.schemas.fill import ControlMeta, CurrentValue, OptionItem, ResolveField  # noqa: E402
from app.services.resolver import converting as _cv  # noqa: E402
from app.services.resolver import deriving as _dv  # noqa: E402
from app.services.resolver import matching  # noqa: E402
from app.services.resolver import pipeline  # noqa: E402

results: list[tuple[str, bool, str]] = []


def check(name: str, actual, expect) -> None:
    ok = actual == expect
    results.append((name, ok, "" if ok else f"expect={expect!r} actual={actual!r}"))


# ---------- 测试数据 ----------
# 迷你目录：ethnicity 用 string（复刻真实目录口径），gender/highest_education 用 enum
# （选项约束转换），fertility_status 的别名「院校」用于选项文本撞多 key 的真歧义场景。
MC = {
    "sections": [
        {
            "id": "basics",
            "fields": [
                {"key": "basics.ethnicity", "label": "民族", "type": "string", "aliases": ["族别"]},
                {"key": "basics.highest_education", "label": "最高学历", "type": "enum", "aliases": ["学历层次"]},
                {"key": "basics.birth_date", "label": "出生日期", "type": "date"},
                {"key": "basics.gender", "label": "性别", "type": "enum"},
                {"key": "basics.native_place", "label": "籍贯", "type": "region"},
                {"key": "basics.fertility_status", "label": "生育状况", "type": "enum", "aliases": ["院校"]},
            ],
        },
        {
            "id": "education",
            "fields": [
                {"key": "education.school_name", "label": "学校名称", "aliases": ["学校", "院校"]},
            ],
        },
    ]
}


def _by_key(cat: dict) -> dict[str, dict]:
    return {f["key"]: f for s in cat["sections"] for f in s["fields"]}


def opts(*texts: str) -> list[OptionItem]:
    """探针写入口径：label=value=文本。"""
    return [OptionItem(value=t, label=t) for t in texts]


def make_field(
    field_id: str,
    label: str,
    control_type: str = "text",
    options: list[OptionItem] | None = None,
    key_candidates: list[str] | None = None,
    group_id: str | None = None,
) -> ResolveField:
    return ResolveField(
        field_id=field_id,
        group_id=group_id,
        label=label,
        key_candidates=key_candidates or [],
        control=ControlMeta(type=control_type, required=False, options=options or [], options_truncated=False),
        current_value=CurrentValue(state="empty"),
    )


def base_field(label: str, key_candidates: list[str] | None = None):
    """T8 前行为替身：无 control 属性 → 匹配层读不到 options（查询串退化为 [label]）。"""
    return types.SimpleNamespace(label=label, key_candidates=key_candidates or [])


PROFILE_MAIN = types.SimpleNamespace(
    id="p1", user_id="u1", revision=7,
    basics_json={
        "basics.gender": "女",
        "basics.ethnicity": "汉族",
        "basics.birth_date": "1998-05-01",
        "basics.native_place": "河南省/周口市/川汇区",
    },
    intention_json={},
)
PROFILE_EDU = types.SimpleNamespace(
    id="p1", user_id="u1", revision=7, basics_json={"basics.highest_education": "本科"}, intention_json={},
)
PROFILE_EDU_VAGUE = types.SimpleNamespace(
    id="p1", user_id="u1", revision=7, basics_json={"basics.highest_education": "硕士研究生在读"}, intention_json={},
)
EDU_REC = types.SimpleNamespace(
    id="rec-edu-1", profile_id="p1", section="education", sort_order=0,
    content_json={
        "education.school_name": "南湾示例工业大学",
        "education.education_status": "毕业",
        "education.education_level": "本科",
    },
)
RECORDS = [EDU_REC]


def _build(field, catalog, profile=None, records=None, group_scopes=None, bound=None):
    return pipeline._build_result(
        field, catalog, _by_key(catalog), profile or PROFILE_MAIN,
        RECORDS if records is None else records,
        {} if group_scopes is None else group_scopes,
        {} if bound is None else bound,
        None,
    )


# ===========================================================================
# Part A. T6：控件支持矩阵（is_supported_control）
# ===========================================================================

# A1 ① 四类 panel 控件放行
for _t in ("panel_select", "region_cascade", "date_panel", "search_select"):
    check(f"A1 panel 系放行：{_t}", matching.is_supported_control(ControlMeta(type=_t)), (True, ""))

# A2 ① 原生控件不回归
for _t in ("text", "textarea", "select", "radio", "checkbox-group", "date", "number", "tel", "email"):
    check(f"A2 原生不回归：{_t}", matching.is_supported_control(ControlMeta(type=_t)), (True, ""))

# A3 ① 未支持类型仍拒（原因文案不变）
check("A3 未支持类型仍拒：file", matching.is_supported_control(ControlMeta(type="file"))[0], False)
check("A3 未支持原因文案", matching.is_supported_control(ControlMeta(type="file"))[1], "控件类型 file 暂不支持自动填写")
check("A3 空类型按 unknown 拒", matching.is_supported_control(ControlMeta(type="")),
      (False, "控件类型 unknown 暂不支持自动填写"))

# ===========================================================================
# Part B. T6：放行端到端（值转换成立，FillValue.type 不变；映射预演 missing）
# ===========================================================================

# B1 ② panel_select ← enum 资料（性别）：选项命中回 option 文本，ValueOut string
b1 = _build(make_field("b1", "性别", "panel_select", opts("男", "女")), MC)
check("B1 panel_select×enum resolved", (b1.status, b1.source.field_key, b1.source.match_method),
      ("resolved", "basics.gender", "alias"))
check("B1 值=选项文本（string）", (b1.value.type, b1.value.value), ("string", "女"))

# B2 ② region_cascade ← region 资料（籍贯）：ValueOut region，路径原样
b2 = _build(make_field("b2", "籍贯", "region_cascade", opts("北京市", "河南省", "广东省")), MC)
check("B2 region_cascade×region resolved", (b2.status, b2.source.field_key, b2.confidence),
      ("resolved", "basics.native_place", "high"))
check("B2 值类型 region、三级路径不拆不改", (b2.value.type, b2.value.value),
      ("region", "河南省/周口市/川汇区"))

# B3 ② date_panel ← date 资料：ValueOut date（ISO）
b3 = _build(make_field("b3", "出生日期", "date_panel"), MC)
check("B3 date_panel×date resolved", (b3.status, b3.source.field_key), ("resolved", "basics.birth_date"))
check("B3 值类型 date、ISO 格式", (b3.value.type, b3.value.value), ("date", "1998-05-01"))

# B4 ② search_select ← string 资料（学校名称）：记录区段取值，ValueOut string
b4 = _build(make_field("b4", "学校名称", "search_select", opts("南湾示例工业大学", "示例工程大学")), MC)
check("B4 search_select×string resolved", (b4.status, b4.source.field_key, b4.source.record_id),
      ("resolved", "education.school_name", "rec-edu-1"))
check("B4 值类型 string", (b4.value.type, b4.value.value), ("string", "南湾示例工业大学"))

# B5 ② 探针失败降级（options 空）：enum 走既有直通（§4.2 选项未知，目录枚举兜底）
b5 = _build(make_field("b5", "性别", "panel_select"), MC)
check("B5 options 空降级 resolved", (b5.status, b5.value.type, b5.value.value), ("resolved", "string", "女"))

# B6 ③ 映射预演：资料值与页面选项归一化后不等 → missing（如实上报，不做模糊猜测）
b6 = _build(make_field("b6", "最高学历", "panel_select", opts("初中及以下", "高中", "本科", "硕士研究生")),
            MC, profile=PROFILE_EDU_VAGUE)
check("B6 ③ 选项不含资料值 → missing", (b6.status, b6.missing_field_key),
      ("missing", "basics.highest_education"))
check("B6 ③ 原因注明不在选项中（不猜）", "不在控件选项中" in (b6.reason or ""), True)

# B7 ③ 映射预演命中：资料值在选项内 → resolved
b7 = _build(make_field("b7", "最高学历", "panel_select", opts("初中及以下", "高中", "本科", "硕士研究生")),
            MC, profile=PROFILE_EDU)
check("B7 ③ 选项含资料值 → resolved", (b7.status, b7.value.type, b7.value.value), ("resolved", "string", "本科"))

# ===========================================================================
# Part C. T8：匹配层单元（页面选项兜底批 / 去重 / 回归）
# ===========================================================================

# C1 ③ 页面选项精确命中目录 label（页面 label 本身匹配不上）→ page_option/high
check("C1 ③ 选项精确命中目录 label",
      matching.match_field(make_field("c1", "意向学历", "panel_select", opts("本科", "最高学历")), MC),
      ("basics.highest_education", "page_option", "high"))

# C2 ③ 页面选项归一化命中（空白/括注折叠）→ page_option/medium
check("C2 ③ 选项归一化命中",
      matching.match_field(make_field("c2", "意向学历", "panel_select", opts("学 历 层 次")), MC),
      ("basics.highest_education", "page_option", "medium"))

# C3 ③ 选项文本与目录别名同文本、页面 label 不同 → 单候选命中（无假歧义）
c3_field = make_field("c3", "毕业学校", "panel_select", opts("清华大学", "学校"))
check("C3 ③ 选项命中目录别名（唯一）",
      matching.match_field(c3_field, MC), ("education.school_name", "page_option", "high"))
check("C3 ③ collect_candidates 无假歧义",
      matching.collect_candidates(c3_field, MC), ["education.school_name"])

# C4 ③ 选项文本与页面 label 同文本：同文本多来源只算一层，来源记 label（非 page_option）
check("C4 ③ 选项与 label 同文本只算一层",
      matching.match_field(make_field("c4", "学校", "panel_select", opts("学校")), MC),
      ("education.school_name", "alias", "high"))

# C5 ③ 选项重复项（探针脏数据）不产生假歧义
check("C5 ③ 选项重复项不歧义",
      matching.match_field(make_field("c5", "学校", "panel_select", opts("学校", "学校")), MC),
      ("education.school_name", "alias", "high"))

# C6 ④ options 空时与 T8 前行为完全一致（回归：有 control 替身 vs 无 control 替身）
for _lbl in ("民族", "学校名称", "意向学历"):
    check(f"C6 ④ options 空 == 旧行为（{_lbl}）",
          matching.match_field(make_field("c6", _lbl, "panel_select"), MC),
          matching.match_field(base_field(_lbl), MC))
check("C6 ④ options 空 == 旧行为（非 panel 控件）",
      matching.match_field(make_field("c6", "民族", "date"), MC),
      matching.match_field(base_field("民族"), MC))

# C7 ④ 原生控件（select/radio）options 为 parser 直读、不并入匹配（行为与 T8 前一致）
check("C7 ④ radio 带 options 不并入",
      matching.match_field(make_field("c7", "性别", "radio", opts("男", "女")), MC),
      matching.match_field(base_field("性别"), MC))
check("C7 ④ radio 带 options 结果不变",
      matching.match_field(make_field("c7", "性别", "radio", opts("男", "女")), MC),
      ("basics.gender", "alias", "high"))
check("C7 ④ select 带 options 不并入",
      matching.match_field(make_field("c7", "民族", "select", opts("汉族", "回族")), MC),
      matching.match_field(base_field("民族"), MC))

# C8 ③ 选项文本命中两个 key → 歧义（既有规则不放松：真歧义如实上抛）
check("C8 ③ 选项撞多 key 歧义",
      matching.match_field(make_field("c8", "毕业学校", "panel_select", opts("院校")), MC),
      (None, "ambiguous", ""))

# C9 ③ key_candidates 层不受页面选项影响
check("C9 ③ key_candidates 优先于选项兜底",
      matching.match_field(make_field("c9", "意向学历", "panel_select", opts("最高学历"),
                                      key_candidates=["basics.ethnicity"]), MC),
      ("basics.ethnicity", "exact_key", "high"))

# C10 ③ label 命中优先于选项命中（字段名证据恒优先，选项噪声不改写 label 层结果）
check("C10 ③ label 命中不被选项噪声拖成歧义",
      matching.match_field(make_field("c10", "民族", "panel_select", opts("最高学历")), MC),
      ("basics.ethnicity", "alias", "high"))

# C11 ③ label 为空（提示语归一化后为空的退化场景）时选项批仍可兜底
check("C11 ③ 无 label 选项兜底",
      matching.match_field(make_field("c11", "", "panel_select", opts("最高学历")), MC),
      ("basics.highest_education", "page_option", "high"))

# C12 ③ 跨批优先级：label 归一化弱命中也优先于选项精确命中
check("C12 ③ label 归一化命中优先于选项精确命中",
      matching.match_field(make_field("c12", "学历层次（最高）", "panel_select", opts("最高学历")), MC),
      ("basics.highest_education", "alias", "medium"))

# ===========================================================================
# Part D. T8：端到端（page_option → 协议枚举 alias + reason 注明「页面选项」）
# ===========================================================================

# D1 ③ 选项精确命中端到端：match_method 映射回协议枚举 alias，reason 注明来源
d1 = _build(make_field("d1", "意向学历", "panel_select", opts("本科", "最高学历")), MC, profile=PROFILE_EDU)
check("D1 ③ status resolved", (d1.status, d1.source.field_key), ("resolved", "basics.highest_education"))
check("D1 ③ match_method=alias（协议枚举）", d1.source.match_method, "alias")
check("D1 ③ reason 注明「页面选项」来源", "页面选项" in (d1.source.reason or ""), True)
check("D1 ③ 置信度沿用精确层 high", (d1.confidence, d1.requires_confirmation), ("high", False))
check("D1 ③ 值照常转换", (d1.value.type, d1.value.value), ("string", "本科"))

# D2 ③ 选项归一化命中端到端：confidence=medium
d2 = _build(make_field("d2", "意向学历", "panel_select", opts("学 历 层 次", "本科")), MC, profile=PROFILE_EDU)
check("D2 ③ 归一化命中 resolved/alias/medium",
      (d2.status, d2.source.match_method, d2.confidence), ("resolved", "alias", "medium"))
check("D2 ③ reason 注明「页面选项」来源", "页面选项" in (d2.source.reason or ""), True)

# D3 ③ 真歧义端到端：候选可见（ambiguous 语义与 T8 前一致）
d3 = _build(make_field("d3", "毕业学校", "panel_select", opts("院校")), MC)
check("D3 ③ 歧义候选 2 个",
      (d3.status, sorted(c.field_key for c in d3.candidates)),
      ("ambiguous", ["basics.fertility_status", "education.school_name"]))

# ===========================================================================
# Part E. 真实字段目录回归（backend/data/field-catalog.json，智联动机场景）
# ===========================================================================
REAL = load_catalog()

# E1 ④ 真实目录：民族下拉带选项清单，匹配结果与 T8 前完全一致（options 不干扰）
_nation_opts = opts("汉族", "回族", "满族", "壮族", "其他")
check("E1 ④ 真实目录 options 不干扰（请选择民族）",
      matching.match_field(make_field("e1", "请选择民族", "panel_select", _nation_opts), REAL),
      matching.match_field(base_field("请选择民族"), REAL))
check("E1 ④ 请选择民族归一化命中 ethnicity",
      matching.match_field(make_field("e1", "请选择民族", "panel_select", _nation_opts), REAL),
      ("basics.ethnicity", "alias", "medium"))

# E2 ② 民族端到端（真实目录 string 类型 → 直通 + 选项命中文本）
e2 = _build(make_field("e2", "请选择民族", "panel_select", _nation_opts), REAL)
check("E2 ② 民族 resolved（原「不支持」变「可填」）",
      (e2.status, e2.source.field_key, e2.value.type, e2.value.value),
      ("resolved", "basics.ethnicity", "string", "汉族"))

# E3 ② 籍贯端到端：region_cascade 放行 + region 值原样
e3 = _build(make_field("e3", "籍贯", "region_cascade", opts("北京市", "河南省", "广东省")), REAL)
check("E3 ② 籍贯 resolved/region",
      (e3.status, e3.source.field_key, e3.confidence, e3.value.type, e3.value.value),
      ("resolved", "basics.native_place", "high", "region", "河南省/周口市/川汇区"))

# E4 ② 出生日期端到端：date_panel 放行 + date 值
e4 = _build(make_field("e4", "出生日期", "date_panel"), REAL)
check("E4 ② 出生日期 resolved/date",
      (e4.status, e4.source.field_key, e4.value.type, e4.value.value),
      ("resolved", "basics.birth_date", "date", "1998-05-01"))

# E5 ② 学校名称端到端：search_select 放行 + string 值（记录区段）
e5 = _build(make_field("e5", "学校名称", "search_select", opts("南湾示例工业大学", "示例工程大学")), REAL)
check("E5 ② 学校名称 resolved/string",
      (e5.status, e5.source.field_key, e5.value.type, e5.value.value, e5.source.record_id),
      ("resolved", "education.school_name", "string", "南湾示例工业大学", "rec-edu-1"))

# E6 ④ 真实目录：最高学历下拉带枚举清单，匹配与 T8 前一致（选项文本均非目录字段名）
_edu_opts = opts("初中及以下", "高中", "中专", "大专", "本科", "硕士研究生", "博士研究生")
check("E6 ④ 真实目录 options 不干扰（最高学历）",
      matching.match_field(make_field("e6", "最高学历", "panel_select", _edu_opts), REAL),
      matching.match_field(base_field("最高学历"), REAL))
check("E6 ④ 最高学历 label 精确命中",
      matching.match_field(make_field("e6", "最高学历", "panel_select", _edu_opts), REAL),
      ("basics.highest_education", "alias", "high"))

# E7 ③ §5 动机案例：学历口径「硕士研究生在读」对下拉枚举「硕士研究生」→ missing 不猜。
# （records 置空绕开 derive_highest_education——EDU_REC 毕业/本科会被既有派生先改成
# 「本科」并命中选项，那是另一条正确路径；本例聚焦映射预演本身，B6 已锁定同语义。）
e7 = _build(make_field("e7", "最高学历", "panel_select", _edu_opts), REAL, profile=PROFILE_EDU_VAGUE, records=[])
check("E7 ③ 口径不等 → missing",
      (e7.status, e7.missing_field_key), ("missing", "basics.highest_education"))
check("E7 ③ 原因如实（不在控件选项中）", "不在控件选项中" in (e7.reason or ""), True)

# ---------- Part F：值等价匹配（2026-11-03 智联真站校准，converting._value_equiv） ----------
# 语义：精确相等 → 归一化（NFKC/去空白/去括注）→ 显式同义词表（本科↔大学本科、
# 未生育↔未育、已生育↔已育、硕士研究生↔研究生；
# T50 健康↔良好）；表外不近似（不猜红线）。
class _Opt:
    def __init__(self, v, l):
        self.value, self.label = v, l


check("F1 政治面貌：中共党员 ↔ 中共党员（含预备党员）",
      _cv._match_option([_Opt("团员", "团员"), _Opt("中共党员（含预备党员）", "中共党员（含预备党员）"), _Opt("群众", "群众")], "中共党员"),
      "中共党员（含预备党员）")
check("F2 学历：本科 ↔ 大学本科",
      _cv._match_option([_Opt("大学本科", "大学本科"), _Opt("硕士研究生", "硕士研究生")], "本科"), "大学本科")
check("F3 生育：未生育 ↔ 未育",
      _cv._match_option([_Opt("已育", "已育"), _Opt("未育", "未育")], "未生育"), "未育")
check("F4 证件类型：身份证精确命中",
      _cv._match_option([_Opt("身份证", "身份证"), _Opt("其他", "其他")], "身份证"), "身份证")
check("F5 不等值不命中（表外不近似）",
      _cv._match_option([_Opt("是", "是"), _Opt("否", "否")], "未婚"), None)

_HEALTH = [_Opt("优秀", "优秀"), _Opt("良好", "良好"), _Opt("一般", "一般"), _Opt("其他", "其他")]
check("F6 健康状况：健康 →「良好」（智联校园下拉 优秀／良好／一般／其他）",
      _cv._match_option(_HEALTH, "健康"), "良好")
check("F7 健康状况：一般 精确命中",
      _cv._match_option(_HEALTH, "一般"), "一般")
check("F8 健康状况：健康不命中「优秀」（保守对应，不替用户升级）",
      _cv._match_option([_Opt("优秀", "优秀"), _Opt("一般", "一般")], "健康"), None)
check("F9 健康状况：反向 良好 → 选项「健康」（目录枚举 健康／一般／有慢性疾病）",
      _cv._match_option([_Opt("健康", "健康"), _Opt("一般", "一般"), _Opt("有慢性疾病", "有慢性疾病")], "良好"), "健康")
check("F10 健康状况：有慢性疾病 不命中「其他」（表外不近似）",
      _cv._match_option(_HEALTH, "有慢性疾病"), None)

# ---------- Part G：T13 学习经历字段对齐（2026-11-06 智联真站校准） ----------
# 覆盖：converting 带单位数字（学制 4 ↔「4年」）+ 统招同义词（受教育类型）；deriving
# derive_has_makeup_exam（挂科数派生补考布尔）；matching 长label说明文字剥离（专业名称）；
# 三个新目录字段（has_makeup_exam / is_overseas_study / is_fresh_graduate）真实目录可命中。

# G 批 1：带单位数字规则（显式枚举：数字全等 + 单位白名单，不是模糊近似）
_YEARS = opts("1年", "2年", "3年", "4年", "5年", "6年", "其他")
check("G1 学制 4 →「4年」", _cv._match_option(_YEARS, "4"), "4年")
check("G2 学制 5 →「5年」", _cv._match_option(_YEARS, "5"), "5年")
check("G3 「4」不命中「5年」（数字全等）", _cv._match_option([_Opt("5年", "5年")], "4"), None)
check("G4 非纯数字不走单位规则", _cv._match_option([_Opt("4年", "4年")], "4.5"), None)
check("G5 单位白名单外不命中", _cv._match_option([_Opt("4课时", "4课时")], "4"), None)
check("G6 括注选项「4年（全日制）」命中", _cv._match_option([_Opt("4年（全日制）", "4年（全日制）")], "4"), "4年（全日制）")

# G 批 2：值同义词「统招 ↔ 全日制统分统招」（受教育类型下拉）
_ADMISSION = [
    _Opt("全日制统分统招", "全日制统分统招"), _Opt("海外留学", "海外留学"),
    _Opt("成人教育", "成人教育"), _Opt("定向", "定向"), _Opt("非定向", "非定向"), _Opt("其他", "其他"),
]
check("G7 统招 →「全日制统分统招」", _cv._match_option(_ADMISSION, "统招"), "全日制统分统招")
check("G8 非定向直接命中（精确层）", _cv._match_option(_ADMISSION, "非定向"), "非定向")
check("G9 统招不命中「非定向」（同义不外溢）", _cv._match_option([_Opt("非定向", "非定向")], "统招"), None)

# G 批 3：derive_has_makeup_exam（同记录 failed_courses_count；默认记录=毕业且层次最高）


def _edu_rec(extra: dict) -> types.SimpleNamespace:
    return types.SimpleNamespace(
        id="rec-edu-g", profile_id="p1", section="education", sort_order=0,
        content_json={"education.education_status": "毕业", "education.education_level": "本科", **extra},
    )


check("G10 补考派生 0 → False", _dv.derive("education.has_makeup_exam", PROFILE_MAIN, [_edu_rec({"education.failed_courses_count": 0})]), False)
check("G11 补考派生 3 → True", _dv.derive("education.has_makeup_exam", PROFILE_MAIN, [_edu_rec({"education.failed_courses_count": 3})]), True)
check("G12 补考派生 缺省 → False", _dv.derive("education.has_makeup_exam", PROFILE_MAIN, [_edu_rec({})]), False)
check("G13 无教育记录 → None（不编造）", _dv.derive("education.has_makeup_exam", PROFILE_MAIN, []), None)
check("G14 未毕业记录非默认记录 → None", _dv.derive(
    "education.has_makeup_exam", PROFILE_MAIN,
    [types.SimpleNamespace(id="r", profile_id="p1", section="education", sort_order=0,
                           content_json={"education.failed_courses_count": 3})]), None)

# G 批 4：长label说明文字剥离（normalize_text，智联实测「请填写专业名称，所填专业须与学位证书一致」）
check("G15 长label剥离匹配 education.major",
      matching.match_field(make_field("g15", "请填写专业名称，所填专业须与学位证书一致", "text"), REAL),
      ("education.major", "alias", "medium"))
check("G16 「专业名称」单独命中（alias 精确层）",
      matching.match_field(make_field("g16", "专业名称", "text"), REAL),
      ("education.major", "alias", "high"))
check("G17 无逗号行为不变（括注剥离路径回归）",
      matching.match_field(make_field("g17", "专业名称（必填）", "text"), REAL),
      matching.match_field(base_field("专业名称（必填）"), REAL))
check("G17 括注 label 归一化命中 education.major（medium）",
      matching.match_field(make_field("g17", "专业名称（必填）", "text"), REAL),
      ("education.major", "alias", "medium"))
check("G18 首段超长（>10 字）不剥离 → 未命中",
      matching.match_field(make_field("g18", "专业名称和相关信息用于核验学位证书一致性，请如实填写", "text"), REAL),
      (None, "", ""))
check("G19 首段过短（1 字）不剥离 → 未命中",
      matching.match_field(make_field("g19", "是，否", "select"), REAL),
      (None, "", ""))

# G 批 5：三个新目录字段在真实目录可被 label/alias 匹配
check("G20 has_makeup_exam label 精确命中",
      matching.match_field(make_field("g20", "是否有补考情况", "select"), REAL),
      ("education.has_makeup_exam", "alias", "high"))
check("G21 has_makeup_exam alias「补考情况」命中",
      matching.match_field(make_field("g21", "补考情况", "select"), REAL),
      ("education.has_makeup_exam", "alias", "high"))
check("G22 is_overseas_study label「本段是否留学经历」命中",
      matching.match_field(make_field("g22", "本段是否留学经历", "select"), REAL),
      ("education.is_overseas_study", "alias", "high"))
check("G23 is_overseas_study alias「是否为留学经历」命中",
      matching.match_field(make_field("g23", "是否为留学经历", "select"), REAL),
      ("education.is_overseas_study", "alias", "high"))
check("G24 is_fresh_graduate alias「是否为应届毕业生」命中",
      matching.match_field(make_field("g24", "是否为应届毕业生", "select"), REAL),
      ("education.is_fresh_graduate", "alias", "high"))
check("G25 is_fresh_graduate alias「本教育阶段是否为应届毕业生」命中",
      matching.match_field(make_field("g25", "本教育阶段是否为应届毕业生", "select"), REAL),
      ("education.is_fresh_graduate", "alias", "high"))

# G 批 6：补考端到端（REAL 目录 + 默认教育记录无挂科数 → 派生 False → 选项「否」）
g26 = _build(make_field("g26", "是否有补考情况", "panel_select", opts("是", "否")), REAL)
check("G26 补考端到端 resolved（缺省派生 False → 否）",
      (g26.status, g26.source.field_key, g26.value.type, g26.value.value),
      ("resolved", "education.has_makeup_exam", "string", "否"))
check("G26 补考端到端 reason 注明派生来源", "derive_has_makeup_exam" in (g26.source.reason or ""), True)

# G 批 7（主会话裁定补丁 2026-11-06）：convert_value 的 integer/number 分支在控件带
# 选项清单时先走 _match_option（学制 4 →「4年」端到端），未命中回退数字字符串直通；
# options 空（探针降级/原生无枚举）行为与补丁前完全不变。
_NO_CTRL = types.SimpleNamespace(options=[])
# 等级的可接受范围由本人逐条维护。顺序和网页展示顺序独立，网页内部代码不能冒充等级。
def skill_level(value, options, kind="select", truncated=False):
    control = types.SimpleNamespace(type=kind, options=options, options_truncated=truncated)
    return _cv.convert_value("skills.proficiency", {"type": "enum"}, control, value)


_levels = [_Opt("v1", "可独立操作"), _Opt("v2", "熟练"), _Opt("v3", "初级")]
check("等级按资料优先级返回网页代码", skill_level("熟练|可独立操作", _levels), (True, "v2"))
check("等级反序且保留自定义文字", skill_level("可独立操作|熟练", _levels[::-1]), (True, "v1"))
check("等级首项缺失时取首个可用项", skill_level("进阶|初级|熟练", _levels, "radio"), (True, "v3"))
check("等级未知动态菜单保留完整顺序", skill_level("高级|中级", [], "panel_select"), (True, "高级|中级"))
check("已知弹层选项按可见文字操作", skill_level("熟练|初级", _levels, "panel_select"), (True, "熟练"))
check("普通文本只写首选等级", skill_level("初级|了解", [], "text"), (True, "初级"))
check("单等级兼容", skill_level("熟练", _levels), (True, "v2"))
check("等级均缺失时拒绝匹配", skill_level("见习|入门", _levels)[0], False)
check("同名高优先级项不能随意换成备选", skill_level("初级|熟练", _levels + [_Opt("v4", "初级")])[0], False)
check("内部编码与等级文字碰撞时按可见等级判断", skill_level("高级|初级", [_Opt("高级", "初级"), _Opt("v5", "高级")]), (True, "v5"))
check("不将另一领域的同义词用作等级", skill_level("良好", [_Opt("v6", "健康")])[0], False)
check("保留括号内的等级条件", skill_level("中级", [_Opt("v7", "中级（已认证）")])[0], False)
check("截断选项不能用于降级", skill_level("高级|熟练", _levels, truncated=True)[0], False)
check("空候选不下发", skill_level(" | ", [], "panel_select")[0], False)
check("全角及空白匹配", skill_level("Ｌ ２|L1", [_Opt("2", "l2")]), (True, "2"))

_YEARS_CTRL = types.SimpleNamespace(options=_YEARS)
check("G27 number+options 直测：学制 4 →「4年」",
      _cv.convert_value("education.schooling_years", {"type": "number"}, _YEARS_CTRL, 4),
      (True, "4年"))
check("G28 number+options 直测：小数 4.0 同样命中「4年」",
      _cv.convert_value("education.schooling_years", {"type": "number"}, _YEARS_CTRL, 4.0),
      (True, "4年"))
check("G29 number+options 未命中回退数字字符串（如实不猜）",
      _cv.convert_value("education.schooling_years", {"type": "number"},
                        types.SimpleNamespace(options=[_Opt("其他", "其他")]), 4),
      (True, "4"))
check("G30 options 空回归：数字原样直通（补丁前行为）",
      _cv.convert_value("education.schooling_years", {"type": "number"}, _NO_CTRL, 4),
      (True, "4"))
check("G31 options 缺省回归：数字原样直通",
      _cv.convert_value("education.schooling_years", {"type": "number"},
                        types.SimpleNamespace(options=None), 4),
      (True, "4"))
# G32 管道端到端：学制时间（alias）→ number 资料 → 选项「4年」
_EDU_REC_YEARS = _edu_rec({"education.schooling_years": 4})
g32 = _build(make_field("g32", "学制时间", "panel_select", _YEARS), REAL, records=[_EDU_REC_YEARS])
check("G32 学制端到端 resolved（number→选项「4年」）",
      (g32.status, g32.source.field_key, g32.value.type, g32.value.value),
      ("resolved", "education.schooling_years", "string", "4年"))
# G33 含年份版 alias（智联真站原串）精确命中 is_fresh_graduate
check("G33 is_fresh_graduate 含年份 alias「本教育阶段是否为2027年应届毕业生」命中",
      matching.match_field(make_field("g33", "本教育阶段是否为2027年应届毕业生", "select"), REAL),
      ("education.is_fresh_graduate", "alias", "high"))


# ---------- Part H：T14/T17 槽位家族（SLOT_TABLE 教育两槽 + 家庭角色槽，2026-11-08） ----------
# 覆盖：H0 匹配层槽标记（field_key=基字段 key:slot:槽 id / method=slot / high）+
#       derive_age_from_birthdate 纯函数（含 basics.age 重构回归）；
# H1 教育槽端到端：槽记录选取（edu_first=最早非高中 / edu_highest=层次最高 /
#       高中排除与全高中回退 / 并列取 sort_order 第一 / 无日期不抢占）；
# H2 家庭槽端到端：姓名 / 年龄周岁（固定 today 打桩 + 管道当日口径）/
#       无该角色记录 missing / 单位职务组合值（双方/仅一方/都空）；
# H3 优先级：label 恰为「学校名称」走既有路径；前缀命中但剩余为空或对不上 → 落回普通匹配；
# H4 端到端协议形态：source.record_id=槽记录 id、match_method=协议枚举 alias。
# Part I（T19）：实习/工作经历申请级闸门字段 work.has_experience（2026-11-10 智联
#     CC120896810 实测）：label 层精确/别名「是否参加工作」命中、端到端派生（work/
#     internship 任一区段有记录→「是」，两区段均无→「否」，False 亦 resolved 不误报
#     missing）、record_id=None（不走记录取值路径）、derive 存在性判定纯函数单元。
# Part J（T20）：跨区段键映射（work↔internship 兄弟区段取值侧）——组绑定 internship
#     记录 + 字段命中 work.* key 时按 _SIBLING_KEYS 显式映射表换前缀再取（唯一不同名对
#     work_description↔internship_description，其余同名直接换前缀）：company_name/
#     work_description/start_date 端到端、无绑定与同区段绑定回归不变、目标 key 缺失/
#     空白 → missing 如实、非兄弟 key 查不到映射维持现状、反向 internship→work、
#     field_key 保持命中 key、映射表规模锁定。
from datetime import date as _date

_EDU_FIRST_H = types.SimpleNamespace(
    id="rec-edu-first", profile_id="p1", section="education", sort_order=0,
    content_json={
        "education.school_name": "南湾示例工业大学",
        "education.major": "计算机科学与技术",
        "education.education_level": "本科",
        "education.education_status": "毕业",
        "education.start_date": "2017-09-01",
        "education.end_date": "2021-06-30",
    },
)
_EDU_HIGHEST_H = types.SimpleNamespace(
    id="rec-edu-highest", profile_id="p1", section="education", sort_order=1,
    content_json={
        "education.school_name": "北岸应用工程大学",
        "education.major": "软件工程",
        "education.education_level": "硕士研究生",
        "education.education_status": "毕业",
        "education.start_date": "2024-09-01",
        "education.end_date": "2027-06-30",
    },
)
_SENIOR_HIGH_H = types.SimpleNamespace(
    id="rec-edu-high", profile_id="p1", section="education", sort_order=0,
    content_json={
        "education.school_name": "南湾示例高级中学",
        "education.education_level": "高中",
        "education.education_status": "毕业",
        "education.start_date": "2014-09-01",
        "education.end_date": "2017-06-30",
    },
)
_EDU_TIE_H = types.SimpleNamespace(
    id="rec-edu-tie", profile_id="p1", section="education", sort_order=0,
    content_json={"education.school_name": "并列硕士", "education.education_level": "硕士研究生",
                  "education.start_date": "2024-09-01"},
)
_EDU_NODATE_H = types.SimpleNamespace(
    id="rec-edu-nodate", profile_id="p1", section="education", sort_order=0,
    content_json={"education.school_name": "无日期大学", "education.education_level": "本科"},
)
_FATHER_H = types.SimpleNamespace(
    id="rec-fam-father", profile_id="p1", section="family", sort_order=0,
    content_json={
        "family.relation": "父亲",
        "family.member_name": "王小明",
        "family.birth_date": "1968-03-15",
        "family.employer": "示例电力公司",
        "family.position": "工程师",
    },
)
_MOTHER_H = types.SimpleNamespace(
    id="rec-fam-mother", profile_id="p1", section="family", sort_order=1,
    content_json={
        "family.relation": "母亲",
        "family.member_name": "李秀华",
        "family.birth_date": "1970-02-28",
    },
)
_CHILD_H = types.SimpleNamespace(
    id="rec-fam-child", profile_id="p1", section="family", sort_order=2,
    content_json={
        "family.relation": "女儿",
        "family.member_name": "王小小",
        "family.employer": "腾讯科技",
        "family.position": "产品经理",
    },
)
_SON_H = types.SimpleNamespace(
    id="rec-fam-son", profile_id="p1", section="family", sort_order=0,
    content_json={"family.relation": "子", "family.member_name": "王小二"},
)
H_EDU = [_EDU_FIRST_H, _EDU_HIGHEST_H]
H_FAMILY = [_FATHER_H, _MOTHER_H, _CHILD_H]

# H 批 1：匹配层槽标记（槽标记随 field_key 以「基字段 key:slot:槽 id」带出）
check("H0 SLOT_TABLE 规模（教育 2×5 + 高中 3 + 家庭 4×4）", len(matching.SLOT_TABLE), 29)
check("H0 保留原教育和家庭规则", len([s for s in matching.SLOT_TABLE if s[2] != "edu_high_school"]), 26)
check("高中槽仅包含学校与起止时间", {s[1] for s in matching.SLOT_TABLE if s[2] == "edu_high_school"},
      {"education.school_name", "education.start_date", "education.end_date"})
check("H0 SLOT_TABLE 教育槽在前（首条=edu_first×school_name）",
      matching.SLOT_TABLE[0][1:], ("education.school_name", "edu_first"))
check("H0 第一学历学校 → 槽 edu_first×school_name",
      matching.match_field(make_field("h0a", "第一学历学校", "text"), REAL),
      ("education.school_name:slot:edu_first", "slot", "high"))
check("H0 最高学历学校 → 槽 edu_highest×school_name",
      matching.match_field(make_field("h0b", "最高学历学校", "text"), REAL),
      ("education.school_name:slot:edu_highest", "slot", "high"))
check("H0 初始学历专业 → 槽 edu_first×major",
      matching.match_field(make_field("h0c", "初始学历专业", "text"), REAL),
      ("education.major:slot:edu_first", "slot", "high"))
check("H0 父亲姓名 → 槽 f_父亲×member_name",
      matching.match_field(make_field("h0d", "父亲姓名", "text"), REAL),
      ("family.member_name:slot:f_父亲", "slot", "high"))
check("H0 母亲年龄 → 槽 f_母亲×birth_date",
      matching.match_field(make_field("h0e", "母亲年龄", "text"), REAL),
      ("family.birth_date:slot:f_母亲", "slot", "high"))
check("H0 配偶政治面貌 → 槽 f_配偶×political_status",
      matching.match_field(make_field("h0f", "配偶政治面貌", "text"), REAL),
      ("family.political_status:slot:f_配偶", "slot", "high"))
check("H0 孩子工作单位及职务 → 槽 f_子女×employer",
      matching.match_field(make_field("h0g", "孩子工作单位及职务", "text"), REAL),
      ("family.employer:slot:f_子女", "slot", "high"))

# H 批 2：derive_age_from_birthdate 纯函数（basics.age 重构回归）
check("H0 derive_age_from_birthdate 固定 today（1970-02-28 @2026-11-08 → 56）",
      _dv.derive_age_from_birthdate("1970-02-28", _date(2026, 11, 8)), 56)
check("H0 derive_age_from_birthdate 缺省 → None（不编造）",
      _dv.derive_age_from_birthdate(None), None)
_TODAY_H = _date.today()
check("H0 basics.age 派生回归（纯函数重构后行为不变）",
      _dv.derive("basics.age", PROFILE_MAIN, []),
      _TODAY_H.year - 1998 - ((_TODAY_H.month, _TODAY_H.day) < (5, 1)))

# H 批 3：教育槽端到端（H1）
h1a = _build(make_field("h1a", "第一学历学校", "text"), REAL, records=H_EDU)
check("H1 第一学历学校 → 本科记录（2017 最早非高中）",
      (h1a.status, h1a.source.field_key, h1a.source.record_id, h1a.value.type, h1a.value.value),
      ("resolved", "education.school_name", "rec-edu-first", "string", "南湾示例工业大学"))
h1b = _build(make_field("h1b", "最高学历学校", "text"), REAL, records=H_EDU)
check("H1 最高学历学校 → 硕士记录",
      (h1b.status, h1b.source.record_id, h1b.value.type, h1b.value.value),
      ("resolved", "rec-edu-highest", "string", "北岸应用工程大学"))
h1c = _build(make_field("h1c", "最高学历毕业时间", "text"), REAL, records=H_EDU)
check("H1 最高学历毕业时间 → 硕士记录 2027-06-30（date）",
      (h1c.status, h1c.source.field_key, h1c.source.record_id, h1c.value.type, h1c.value.value),
      ("resolved", "education.end_date", "rec-edu-highest", "date", "2027-06-30"))
h1d = _build(make_field("h1d", "第一学历毕业时间", "text"), REAL, records=H_EDU)
check("H1 第一学历毕业时间 → 本科记录 2021-06-30（date）",
      (h1d.status, h1d.source.record_id, h1d.value.type, h1d.value.value),
      ("resolved", "rec-edu-first", "date", "2021-06-30"))
h1e = _build(make_field("h1e", "第一学历专业", "text"), REAL, records=H_EDU)
check("H1 第一学历专业 → 本科记录专业",
      (h1e.status, h1e.source.record_id, h1e.value.value),
      ("resolved", "rec-edu-first", "计算机科学与技术"))
h1f = _build(make_field("h1f", "最高学历学历", "text"), REAL, records=H_EDU)
check("H1 最高学历学历 → 枚举直通 硕士研究生",
      (h1f.status, h1f.source.field_key, h1f.value.value),
      ("resolved", "education.education_level", "硕士研究生"))
h1g = _build(make_field("h1g", "第一学历学校", "text"), REAL,
             records=[_SENIOR_HIGH_H, _EDU_FIRST_H, _EDU_HIGHEST_H])
check("H1 高中记录被排除（否则 2014 高中 start 最早会误中）",
      (h1g.status, h1g.source.record_id, h1g.value.value),
      ("resolved", "rec-edu-first", "南湾示例工业大学"))
h1h = _build(make_field("h1h", "第一学历学校", "text"), REAL, records=[_SENIOR_HIGH_H])
check("H1 全为高中回退：就取 start_date 最早",
      (h1h.status, h1h.source.record_id, h1h.value.value),
      ("resolved", "rec-edu-high", "南湾示例高级中学"))
check("H1 edu_highest 层次并列取 sort_order 第一条",
      pipeline._slot_record("edu_highest", [_EDU_HIGHEST_H, _EDU_TIE_H]).id, "rec-edu-tie")
check("H1 edu_first 无 start_date 记录不抢占（视为最晚）",
      pipeline._slot_record("edu_first", [_EDU_NODATE_H, _EDU_FIRST_H]).id, "rec-edu-first")

# H 批 4：家庭槽端到端（H2）
h2a = _build(make_field("h2a", "父亲姓名", "text"), REAL, records=H_FAMILY)
check("H2 父亲姓名 → 父亲记录 member_name",
      (h2a.status, h2a.source.field_key, h2a.source.record_id, h2a.value.type, h2a.value.value),
      ("resolved", "family.member_name", "rec-fam-father", "string", "王小明"))
_EXPECT_MOTHER_AGE = _TODAY_H.year - 1970 - ((_TODAY_H.month, _TODAY_H.day) < (2, 28))
h2b = _build(make_field("h2b", "母亲年龄", "text"), REAL, records=H_FAMILY)
check("H2 母亲年龄 → birth_date 1970-02-28 周岁整数（number 直出，不走 date 转换）",
      (h2b.status, h2b.source.field_key, h2b.source.record_id, h2b.value.type, h2b.value.value),
      ("resolved", "family.birth_date", "rec-fam-mother", "number", _EXPECT_MOTHER_AGE))
h2c = _build(make_field("h2c", "配偶政治面貌", "text"), REAL, records=H_FAMILY)
check("H2 配偶政治面貌无配偶记录 → missing",
      (h2c.status, h2c.missing_field_key), ("missing", "family.political_status"))
check("H2 missing reason 注明「无该角色记录」（诚实报告）",
      "无该角色记录" in (h2c.reason or ""), True)
h2d = _build(make_field("h2d", "子女工作单位及职务", "text"), REAL, records=H_FAMILY)
check("H2 子女工作单位及职务 → 女儿记录 单位+职务组合",
      (h2d.status, h2d.source.record_id, h2d.value.type, h2d.value.value),
      ("resolved", "rec-fam-child", "string", "腾讯科技 产品经理"))
check("H2 组合值单元：双方有值 →「单位 职务」",
      pipeline._slot_raw("f_子女", "family.employer", _CHILD_H), "腾讯科技 产品经理")
check("H2 组合值单元：仅单位",
      pipeline._slot_raw("f_子女", "family.employer",
                         types.SimpleNamespace(section="family", sort_order=0,
                                               content_json={"family.employer": "只有单位"})),
      "只有单位")
check("H2 组合值单元：仅职务",
      pipeline._slot_raw("f_子女", "family.employer",
                         types.SimpleNamespace(section="family", sort_order=0,
                                               content_json={"family.position": "只有职务"})),
      "只有职务")
check("H2 组合值单元：都空 → None（如实 missing）",
      pipeline._slot_raw("f_子女", "family.employer",
                         types.SimpleNamespace(section="family", sort_order=0, content_json={})),
      None)
check("H2 角色折叠单元：relation=子 → 子女槽（并列取 sort_order 第一）",
      pipeline._slot_record("f_子女", [_SON_H, _CHILD_H]).id, "rec-fam-son")
check("H2 角色精确单元：relation=兄弟 不入任何角色槽",
      pipeline._slot_record("f_父亲", H_FAMILY + [types.SimpleNamespace(
          id="rec-fam-bro", profile_id="p1", section="family", sort_order=4,
          content_json={"family.relation": "兄弟"})]).id, "rec-fam-father")

# H 批 5：优先级（H3）
check("H3 label 恰为「学校名称」不进槽（匹配结果与既有路径一致）",
      matching.match_field(make_field("h3a", "学校名称", "text"), REAL),
      matching.match_field(base_field("学校名称"), REAL))
check("H3 「学校名称」走既有 alias/high",
      matching.match_field(make_field("h3a", "学校名称", "text"), REAL),
      ("education.school_name", "alias", "high"))
h3a = _build(make_field("h3a", "学校名称", "search_select"), REAL, records=H_EDU)
check("H3 「学校名称」端到端走默认记录路径（毕业且层次最高 → 硕士，非槽选取）",
      (h3a.status, h3a.source.match_method, h3a.source.record_id),
      ("resolved", "alias", "rec-edu-highest"))
check("H3 「第一学历」只有前缀剩余为空 → 落回普通匹配（未命中）",
      matching.match_field(make_field("h3b", "第一学历", "text"), REAL), (None, "", ""))
h3c = _build(make_field("h3c", "第一学历", "text"), REAL, records=H_EDU)
check("H3 「第一学历」端到端 missing（不编造槽值）", h3c.status, "missing")
check("H3 「第一学历春游心得」剩余对不上基字段 → 落回普通匹配（未命中）",
      matching.match_field(make_field("h3d", "第一学历春游心得", "text"), REAL), (None, "", ""))

# H 批 6：端到端协议形态（H4）
h4 = _build(make_field("h4", "最高学历学校", "text"), REAL, records=H_EDU)
check("H4 source.record_id=槽记录 id", h4.source.record_id, "rec-edu-highest")
check("H4 match_method=协议枚举 alias（slot 内部标记已映射）", h4.source.match_method, "alias")
check("H4 field_key=协议干净基字段 key（槽标记已拆出）", h4.source.field_key, "education.school_name")
check("H4 confidence=high 且不需人工确认", (h4.confidence, h4.requires_confirmation), ("high", False))
check("H4 reason 注明槽位来源", "槽位匹配" in (h4.source.reason or ""), True)


# ---------- Part I：T19 实习/工作经历闸门字段（2026-11-10 智联 CC120896810 实测） ----------
# 申请级闸门题：表单仅 1 字段「是否有实习/工作经历」（panel_select，选项 是/否，空）。
# 产品定义（主会话裁定）：由资料派生——work/internship 任一区段有记录→是(true)，两区段
# 均无记录→否(false)；资料记录即事实来源（与 has_makeup_exam 同模式，不编造）。字段不在
# 任何记录 content_json 里，pipeline 不走记录取值路径（record_id=None），目录无 derivation
# 处理器属性（派生域=跨区段记录存在性），按 key 接通派生分支。
_I_WORK = types.SimpleNamespace(
    id="rec-work-t19", profile_id="p1", section="work", sort_order=0,
    content_json={"work.company_name": "某科技公司", "work.position": "开发工程师"},
)
_I_INTERN = types.SimpleNamespace(
    id="rec-intern-t19", profile_id="p1", section="internship", sort_order=0,
    content_json={"internship.company_name": "某实习单位"},
)
_YES_NO = opts("是", "否")

# I 批 1：匹配层（label 层精确 + 别名；无 scope）
check("I0 label 层精确定位（_text_tiers 首层=label 且唯一）",
      matching._text_tiers(["是否有实习/工作经历"], REAL, None)[0],
      ("label", [("work.has_experience", "是否有实习/工作经历")]))
check("I1 label「是否有实习/工作经历」label 层精确命中（alias/high）",
      matching.match_field(make_field("i1", "是否有实习/工作经历", "panel_select", _YES_NO), REAL),
      ("work.has_experience", "alias", "high"))
check("I2 label 命中唯一候选（无假歧义）",
      matching.collect_candidates(make_field("i2", "是否有实习/工作经历", "panel_select", _YES_NO), REAL),
      ["work.has_experience"])
check("I3 别名「是否参加工作」命中 work.has_experience",
      matching.match_field(make_field("i3", "是否参加工作", "panel_select", _YES_NO), REAL),
      ("work.has_experience", "alias", "high"))

# I 批 2：端到端——1 条 work 记录 → 派生 True →「是」
i4 = _build(make_field("i4", "是否有实习/工作经历", "panel_select", _YES_NO), REAL, records=[_I_WORK])
check("I4 端到端 resolved（work 1 条，match_method=alias）",
      (i4.status, i4.source.field_key, i4.source.match_method),
      ("resolved", "work.has_experience", "alias"))
check("I4 值=「是」（string）", (i4.value.type, i4.value.value), ("string", "是"))
check("I4 reason 含派生来源", "派生" in (i4.source.reason or ""), True)
check("I4 record_id=None（值来自记录存在性，不指向单条记录）", i4.source.record_id, None)
check("I4 confidence=high 且不需人工确认", (i4.confidence, i4.requires_confirmation), ("high", False))
check("I5 internship 1 条同样派生 True →「是」（任一区段皆可）",
      _build(make_field("i5", "是否有实习/工作经历", "panel_select", _YES_NO), REAL,
             records=[_I_INTERN]).value.value, "是")

# I 批 3：两区段均无记录 → 派生 False →「否」（False 亦是派生答案，不误报 missing）
i6 = _build(make_field("i6", "是否有实习/工作经历", "panel_select", _YES_NO), REAL, records=[EDU_REC])
check("I6 无 work/internship 记录 resolved「否」",
      (i6.status, i6.source.field_key, i6.value.type, i6.value.value),
      ("resolved", "work.has_experience", "string", "否"))
check("I6 False 亦注明派生来源", "派生" in (i6.source.reason or ""), True)

# I 批 4：derive 纯函数单元（存在性判定恒有答案，永不 None）
check("I7 derive: work 记录 → True", _dv.derive("work.has_experience", PROFILE_MAIN, [_I_WORK]), True)
check("I8 derive: internship 记录 → True", _dv.derive("work.has_experience", PROFILE_MAIN, [_I_INTERN]), True)
check("I9 derive: work+internship 并存 → True",
      _dv.derive("work.has_experience", PROFILE_MAIN, [_I_WORK, _I_INTERN]), True)
check("I10 derive: 仅无关区段（education）记录 → False",
      _dv.derive("work.has_experience", PROFILE_MAIN, [EDU_REC]), False)
check("I11 derive: 空记录 → False", _dv.derive("work.has_experience", PROFILE_MAIN, []), False)

# I 批 5：别名端到端
i12 = _build(make_field("i12", "是否参加工作", "panel_select", _YES_NO), REAL, records=[_I_WORK])
check("I12 别名「是否参加工作」端到端 resolved「是」",
      (i12.status, i12.source.field_key, i12.value.type, i12.value.value),
      ("resolved", "work.has_experience", "string", "是"))


# ---------- Part J：T20 跨区段键映射（work↔internship 兄弟区段，取值侧，2026-11-10） ----------
# 背景：智联「实习/工作经历」分区 SECTION_MAP=[internship, work]（分区别名批次），
# 面板空表单消除法（identityBinding.suggestRemainingBinding）把工作向 label 的新开空表单
# 绑到 internship 记录，字段仍命中 work.* key（匹配层不动）而记录里只有 internship.* 键
# → pipeline 取值路径按显式映射表 _SIBLING_KEYS 换前缀再取。覆盖：
#   a) 组绑定 internship 记录 + work.company_name 命中 → 取实习记录 internship.company_name，
#      reason 注明「跨区段键映射 work.company_name→internship.company_name」；
#   b) work.work_description 命中 + internship 绑定 → internship.internship_description
#      （唯一不同名对）；另验 work.start_date 日期值同路；
#   c) 无绑定/同区段绑定回归：默认记录路径不变、不触发 sibling 分支（reason 无映射字样）；
#   d) sibling 目标 key 不在记录内容 → missing 如实；目标值为空串 → missing 如实；
#      映射命中但绑定记录无目标键 → missing 如实（T28 后 referee 三键已入映射表，
#      原该场景改由 Part M ③ 正向断言覆盖）；
#   e) 反向 internship→work 同样成立；source.field_key 保持命中 key、record_id=绑定记录。
_J_WORK = types.SimpleNamespace(
    id="rec-work-j", profile_id="p1", section="work", sort_order=0,
    content_json={
        "work.company_name": "某科技公司",
        "work.position": "开发工程师",
        "work.start_date": "2021-07-01",
        "work.work_description": "负责网关开发",
        "work.referee_name": "张三",
    },
)
_J_INTERN = types.SimpleNamespace(
    id="rec-intern-j", profile_id="p1", section="internship", sort_order=1,
    content_json={
        "internship.company_name": "某实习单位",
        "internship.position": "Java开发实习生",
        "internship.start_date": "2020-07-01",
        "internship.end_date": "2020-08-30",
        "internship.internship_description": "负责订单模块开发",
    },
)
_J_INTERN_BARE = types.SimpleNamespace(
    id="rec-intern-j-bare", profile_id="p1", section="internship", sort_order=2,
    content_json={"internship.position": "实习生（无公司名）"},
)
_J_INTERN_BLANK = types.SimpleNamespace(
    id="rec-intern-j-blank", profile_id="p1", section="internship", sort_order=3,
    content_json={"internship.company_name": "   "},
)
_J_BOTH = [_J_WORK, _J_INTERN]

# J 批 1（场景 a）：组绑定 internship 记录 + 字段命中 work.company_name
j1 = _build(
    make_field("j1", "工作单位", "text", key_candidates=["work.company_name"], group_id="gj"),
    REAL, records=_J_BOTH, bound={"gj": _J_INTERN},
)
check("J1 跨区段绑定 resolved", (j1.status, j1.source.field_key), ("resolved", "work.company_name"))
check("J1 值=实习记录的 internship.company_name", (j1.value.type, j1.value.value), ("string", "某实习单位"))
check("J1 reason 注明跨区段键映射",
      "跨区段键映射 work.company_name→internship.company_name" in (j1.source.reason or ""), True)
check("J1 record_id=绑定记录", j1.source.record_id, "rec-intern-j")
check("J1 field_key 保持命中 key（匹配层不动）", j1.source.field_key, "work.company_name")

# J 批 2（场景 b）：唯一不同名对 work.work_description ↔ internship.internship_description
j2 = _build(
    make_field("j2", "工作内容", "text", key_candidates=["work.work_description"], group_id="gj"),
    REAL, records=_J_BOTH, bound={"gj": _J_INTERN},
)
check("J2 work_description 跨区段 resolved",
      (j2.status, j2.value.type, j2.value.value), ("resolved", "string", "负责订单模块开发"))
check("J2 reason 注明不同名对映射",
      "跨区段键映射 work.work_description→internship.internship_description" in (j2.source.reason or ""), True)
j3 = _build(
    make_field("j3", "入职时间", "date_panel", key_candidates=["work.start_date"], group_id="gj"),
    REAL, records=_J_BOTH, bound={"gj": _J_INTERN},
)
check("J3 start_date 跨区段取实习起 2020-07-01（date）",
      (j3.status, j3.value.type, j3.value.value, j3.source.record_id),
      ("resolved", "date", "2020-07-01", "rec-intern-j"))

# J 批 4（场景 c）：回归——无绑定走默认记录路径；绑定记录与 key 前缀同区段直取；都不触发 sibling
j4 = _build(
    make_field("j4", "工作单位", "text", key_candidates=["work.company_name"], group_id="gj"),
    REAL, records=_J_BOTH,  # bound={}：默认记录（work 区段 sort_order 第一条）
)
check("J4 无绑定回归：默认 work 记录直取、无映射字样",
      (j4.status, j4.value.value, j4.source.record_id), ("resolved", "某科技公司", "rec-work-j"))
check("J4 无绑定回归：reason 不含「跨区段键映射」", "跨区段键映射" in (j4.source.reason or ""), False)
j5 = _build(
    make_field("j5", "公司名称", "text", key_candidates=["work.company_name"], group_id="gw"),
    REAL, records=_J_BOTH, bound={"gw": _J_WORK},  # 同区段绑定：直接取，不查表
)
check("J5 同区段绑定回归：直取命中值、无映射字样",
      (j5.status, j5.value.value, j5.source.record_id), ("resolved", "某科技公司", "rec-work-j"))
check("J5 同区段绑定回归：reason 不含「跨区段键映射」", "跨区段键映射" in (j5.source.reason or ""), False)

# J 批 5（场景 d）：目标 key 不在记录内容 / 目标值为空 / 映射表查不到
j6 = _build(
    make_field("j6", "工作单位", "text", key_candidates=["work.company_name"], group_id="gj"),
    REAL, records=_J_BOTH + [_J_INTERN_BARE], bound={"gj": _J_INTERN_BARE},
)
check("J6 目标 key 不在记录内容 → missing 如实",
      (j6.status, j6.missing_field_key), ("missing", "work.company_name"))
j7 = _build(
    make_field("j7", "工作单位", "text", key_candidates=["work.company_name"], group_id="gj"),
    REAL, records=_J_BOTH + [_J_INTERN_BLANK], bound={"gj": _J_INTERN_BLANK},
)
check("J7 目标值为空白串 → missing 如实（不以空值冒充 resolved）",
      (j7.status, j7.missing_field_key), ("missing", "work.company_name"))
j8 = _build(
    make_field("j8", "证明人", "text", key_candidates=["work.referee_name"], group_id="gj"),
    REAL, records=_J_BOTH, bound={"gj": _J_INTERN},  # T28：referee_name 已入映射表，但 _J_INTERN 无目标键
)
check("J8 映射命中但绑定记录无 internship.referee_name → missing 如实",
      (j8.status, j8.missing_field_key), ("missing", "work.referee_name"))

# J 批 6（场景 e）：反向 internship→work；绑定 work 记录 + internship.position 命中 → work.position
j9 = _build(
    make_field("j9", "实习职位", "text", key_candidates=["internship.position"], group_id="gj"),
    REAL, records=_J_BOTH, bound={"gj": _J_WORK},
)
check("J9 反向映射 resolved",
      (j9.status, j9.source.field_key, j9.value.value), ("resolved", "internship.position", "开发工程师"))
check("J9 反向 reason 注明 internship.position→work.position",
      "跨区段键映射 internship.position→work.position" in (j9.source.reason or ""), True)
check("J9 反向 record_id=work 绑定记录", j9.source.record_id, "rec-work-j")

# 映射表单元：规模锁定（防误改/误泛化——只有 work↔internship 一对；T28 起每方向
# 14 键 = 12 同名换前缀 + description/region 两个不同名对）
check("J0 _SIBLING_KEYS 方向对", sorted(pipeline._SIBLING_KEYS.keys()),
      [("internship", "work"), ("work", "internship")])
check("J0 每方向 14 键（12 同名 + description + region 对；T28 +referee 三键）",
      sorted(len(v) for v in pipeline._SIBLING_KEYS.values()), [14, 14])
check("J0 唯一不同名对锁定", pipeline._SIBLING_KEYS[("work", "internship")]["work.work_description"],
      "internship.internship_description")


# ---------- Part K：T24 申请级闸门字段批次二（2026-11-11 智联 CC424774210 实测） ----------
# 背景：中国航空集团站个人信息表单 5 个缺失项，本批可解 3 项 + 1 项别名补正 + 1 项如实
# missing（退化 label「请选择」信息不足，不猜）。覆盖：
#   a) 「国籍是否为中国」（panel_select 是/否，必填）：label 精确命中目录新字段
#      basics.is_chinese_nationality；值由 basics.nationality 派生（含「中国」→「是」，
#      不含/缺省→「否」；T19 work.has_experience 同款「资料派生布尔」，恒有答案）；
#   b) 「是否有海外学习经历」（panel_select 是/否，必填）：label 精确命中目录新字段
#      education.has_overseas_study_experience；教育记录无海外标记 → 派生「否」，
#      任一记录 is_overseas_study/is_overseas_school/is_overseas 为真 → 「是」
#      （申请级汇总口径，与记录级 is_overseas_study「本段」区分）；
#   c) 「预计取得毕业证、学位证时间（海外留学人员需填写完成教育部认证时间）」
#      （date_panel，必填）：档案 education.degree_cert_date 已有值，缺口在 label 太长
#      ——目录 1.3.7 加别名三个，真站长 label 括注剥离后归一化命中 + 端到端 date 值；
#   d) 回归：本批别名不破坏既有 label 精确命中；「通信地址」补正挂 basics.home_address
#      （CC120896810 曾 filled、CC424774210 missing 的缺口：目录只有「通讯地址」）；
#      退化 label「请选择」如实 missing。
_K_PROFILE_CN = types.SimpleNamespace(
    id="p1", user_id="u1", revision=7,
    basics_json={"basics.nationality": "中国"},
    intention_json={},
)
_K_PROFILE_FOREIGN = types.SimpleNamespace(
    id="p1", user_id="u1", revision=7,
    basics_json={"basics.nationality": "加拿大"},
    intention_json={},
)
_K_PROFILE_ADDR = types.SimpleNamespace(
    id="p1", user_id="u1", revision=7,
    basics_json={"basics.home_address": "河南省郑州市金水区某街道 1 号"},
    intention_json={},
)
_K_EDU_PLAIN = types.SimpleNamespace(
    id="rec-edu-k1", profile_id="p1", section="education", sort_order=0,
    content_json={
        "education.school_name": "南湾示例工业大学",
        "education.education_level": "本科",
        "education.education_status": "毕业",
        "education.degree_cert_date": "2027-06-30",
    },
)
_K_EDU_OVERSEAS = types.SimpleNamespace(
    id="rec-edu-k2", profile_id="p1", section="education", sort_order=1,
    content_json={
        "education.school_name": "University of Toronto",
        "education.education_level": "硕士研究生",
        "education.education_status": "毕业",
        "education.is_overseas_study": True,
    },
)

# K 批 a（国籍闸门）：匹配层 label 精确 + 两个别名
check("K-a1 「国籍是否为中国」label 层精确定位（_text_tiers 首层=label 且唯一）",
      matching._text_tiers(["国籍是否为中国"], REAL, None)[0],
      ("label", [("basics.is_chinese_nationality", "国籍是否为中国")]))
check("K-a2 label「国籍是否为中国」命中（alias/high）",
      matching.match_field(make_field("k-a2", "国籍是否为中国", "panel_select", _YES_NO), REAL),
      ("basics.is_chinese_nationality", "alias", "high"))
check("K-a3 别名「国籍是否中国」命中",
      matching.match_field(make_field("k-a3", "国籍是否中国", "panel_select", _YES_NO), REAL),
      ("basics.is_chinese_nationality", "alias", "high"))
check("K-a4 别名「是否中国国籍」命中",
      matching.match_field(make_field("k-a4", "是否中国国籍", "panel_select", _YES_NO), REAL),
      ("basics.is_chinese_nationality", "alias", "high"))
check("K-a5 端到端 resolved（nationality=中国 派生 True，match_method=alias）",
      (lambda _r: (_r.status, _r.source.field_key, _r.source.match_method))(
          _build(make_field("k-a5", "国籍是否为中国", "panel_select", _YES_NO), REAL, profile=_K_PROFILE_CN)),
      ("resolved", "basics.is_chinese_nationality", "alias"))
check("K-a6 值=「是」（string，选项是/否映射）",
      _build(make_field("k-a6", "国籍是否为中国", "panel_select", _YES_NO), REAL, profile=_K_PROFILE_CN).value.value,
      "是")
check("K-a7 reason 注明派生来源",
      "派生" in (_build(make_field("k-a7", "国籍是否为中国", "panel_select", _YES_NO), REAL,
                       profile=_K_PROFILE_CN).source.reason or ""), True)
check("K-a8 record_id=None（值来自 profile JSON，不指向记录）",
      _build(make_field("k-a8", "国籍是否为中国", "panel_select", _YES_NO), REAL,
             profile=_K_PROFILE_CN).source.record_id, None)
check("K-a9 nationality 不含中国 → resolved「否」（False 亦是派生答案）",
      (lambda _r: (_r.status, _r.value.value))(
          _build(make_field("k-a9", "国籍是否为中国", "panel_select", _YES_NO), REAL, profile=_K_PROFILE_FOREIGN)),
      ("resolved", "否"))

# K 批 a 补充：derive 纯函数单元（恒有答案，永不 None）
check("K-a10 derive: nationality=中国 → True",
      _dv.derive("basics.is_chinese_nationality", _K_PROFILE_CN, []), True)
check("K-a11 derive: nationality=加拿大 → False",
      _dv.derive("basics.is_chinese_nationality", _K_PROFILE_FOREIGN, []), False)
check("K-a12 derive: nationality 缺省 → False（恒有答案不返回 None）",
      _dv.derive("basics.is_chinese_nationality", PROFILE_MAIN, []), False)
check("K-a13 derive: 含「中国」的长值（中国国籍）→ True",
      _dv.derive("basics.is_chinese_nationality",
                 types.SimpleNamespace(basics_json={"basics.nationality": "中国国籍"}, intention_json={}), []),
      True)

# K 批 b（海外学习经历闸门）：匹配层 label 精确 + 两个别名
check("K-b1 「是否有海外学习经历」label 层精确定位（首层=label 且唯一）",
      matching._text_tiers(["是否有海外学习经历"], REAL, None)[0],
      ("label", [("education.has_overseas_study_experience", "是否有海外学习经历")]))
check("K-b2 label「是否有海外学习经历」命中（alias/high）",
      matching.match_field(make_field("k-b2", "是否有海外学习经历", "panel_select", _YES_NO), REAL),
      ("education.has_overseas_study_experience", "alias", "high"))
check("K-b3 别名「是否有海外留学经历」命中",
      matching.match_field(make_field("k-b3", "是否有海外留学经历", "panel_select", _YES_NO), REAL),
      ("education.has_overseas_study_experience", "alias", "high"))
check("K-b4 别名「有无海外学习经历」命中",
      matching.match_field(make_field("k-b4", "有无海外学习经历", "panel_select", _YES_NO), REAL),
      ("education.has_overseas_study_experience", "alias", "high"))
check("K-b5 端到端 resolved（教育记录无海外标记 派生 False）",
      (lambda _r: (_r.status, _r.source.field_key))(
          _build(make_field("k-b5", "是否有海外学习经历", "panel_select", _YES_NO), REAL,
                 profile=PROFILE_MAIN, records=[_K_EDU_PLAIN])),
      ("resolved", "education.has_overseas_study_experience"))
check("K-b6 值=「否」（False 亦是派生答案，不误报 missing）",
      _build(make_field("k-b6", "是否有海外学习经历", "panel_select", _YES_NO), REAL,
             profile=PROFILE_MAIN, records=[_K_EDU_PLAIN]).value.value,
      "否")
check("K-b7 reason 注明派生来源",
      "派生" in (_build(make_field("k-b7", "是否有海外学习经历", "panel_select", _YES_NO), REAL,
                       profile=PROFILE_MAIN, records=[_K_EDU_PLAIN]).source.reason or ""), True)
check("K-b8 record_id=None（值来自跨记录汇总，不指向单条记录）",
      _build(make_field("k-b8", "是否有海外学习经历", "panel_select", _YES_NO), REAL,
             profile=PROFILE_MAIN, records=[_K_EDU_PLAIN]).source.record_id, None)
check("K-b9 任一教育记录 is_overseas_study 为真 → 「是」",
      _build(make_field("k-b9", "是否有海外学习经历", "panel_select", _YES_NO), REAL,
             profile=PROFILE_MAIN, records=[_K_EDU_PLAIN, _K_EDU_OVERSEAS]).value.value,
      "是")

# K 批 b 补充：derive 纯函数单元（存在性判定恒有答案；申请级汇总与记录级口径区分）
check("K-b10 derive: 无教育记录 → False（恒有答案不返回 None）",
      _dv.derive("education.has_overseas_study_experience", PROFILE_MAIN, []), False)
check("K-b11 derive: 教育记录标记 False → False",
      _dv.derive("education.has_overseas_study_experience", PROFILE_MAIN,
                 [types.SimpleNamespace(id="r-k11", profile_id="p1", section="education", sort_order=0,
                                        content_json={"education.is_overseas_study": False})]), False)
check("K-b12 derive: is_overseas_school 为真 → True",
      _dv.derive("education.has_overseas_study_experience", PROFILE_MAIN,
                 [_K_EDU_PLAIN,
                  types.SimpleNamespace(id="r-k12", profile_id="p1", section="education", sort_order=1,
                                        content_json={"education.is_overseas_school": True})]), True)
check("K-b13 derive: is_overseas 为真 → True（三标记任一即可）",
      _dv.derive("education.has_overseas_study_experience", PROFILE_MAIN,
                 [types.SimpleNamespace(id="r-k13", profile_id="p1", section="education", sort_order=0,
                                        content_json={"education.is_overseas": True})]), True)
check("K-b14 derive: 非教育区段记录不参与（work.is_overseas 不算海外学习）",
      _dv.derive("education.has_overseas_study_experience", PROFILE_MAIN,
                 [types.SimpleNamespace(id="r-k14", profile_id="p1", section="work", sort_order=0,
                                        content_json={"work.is_overseas": True})]), False)
check("K-b15 记录级 is_overseas_study 不回归（label「本段是否留学经历」仍命中记录级字段）",
      matching.match_field(make_field("k-b15", "本段是否留学经历", "select"), REAL),
      ("education.is_overseas_study", "alias", "high"))

# K 批 c（毕业证/学位证时间）：目录 1.3.7 别名命中 + 真站长 label 括注剥离
check("K-c1 别名「预计取得毕业证、学位证时间」精确命中（alias/high）",
      matching.match_field(make_field("k-c1", "预计取得毕业证、学位证时间", "date_panel"), REAL),
      ("education.degree_cert_date", "alias", "high"))
check("K-c2 别名无顿号变体「预计取得毕业证学位证时间」命中",
      matching.match_field(make_field("k-c2", "预计取得毕业证学位证时间", "date_panel"), REAL),
      ("education.degree_cert_date", "alias", "high"))
check("K-c3 短别名「毕业证学位证时间」命中",
      matching.match_field(make_field("k-c3", "毕业证学位证时间", "date_panel"), REAL),
      ("education.degree_cert_date", "alias", "high"))
check("K-c4 真站长 label（带括注说明）括注剥离后归一化命中（alias/medium）",
      matching.match_field(
          make_field("k-c4", "预计取得毕业证、学位证时间（海外留学人员需填写完成教育部认证时间）", "date_panel"), REAL),
      ("education.degree_cert_date", "alias", "medium"))
_k_c = _build(
    make_field("k-c5", "预计取得毕业证、学位证时间（海外留学人员需填写完成教育部认证时间）", "date_panel"),
    REAL, profile=PROFILE_MAIN, records=[_K_EDU_PLAIN],
)
check("K-c5 端到端 resolved（默认教育记录 degree_cert_date）",
      (_k_c.status, _k_c.source.field_key), ("resolved", "education.degree_cert_date"))
check("K-c6 值类型 date、ISO（2027-06-30）", (_k_c.value.type, _k_c.value.value), ("date", "2027-06-30"))
check("K-c7 record_id=默认教育记录（毕业且层次最高）", _k_c.source.record_id, "rec-edu-k1")

# K 批 d（回归 + 通信地址补正 + 退化 label 如实 missing）
check("K-d1 既有 label「学历授予日期」精确命中不回归",
      matching.match_field(make_field("k-d1", "学历授予日期", "date_panel"), REAL),
      ("education.degree_cert_date", "alias", "high"))
check("K-d2 既有别名「学位授予日期」命中不回归",
      matching.match_field(make_field("k-d2", "学位授予日期", "date_panel"), REAL),
      ("education.degree_cert_date", "alias", "high"))
check("K-d3 「通信地址」→ basics.home_address（1.3.7 补正：此前目录只有「通讯地址」）",
      matching.match_field(make_field("k-d3", "通信地址", "text"), REAL),
      ("basics.home_address", "alias", "high"))
check("K-d4 既有别名「通讯地址」命中不回归",
      matching.match_field(make_field("k-d4", "通讯地址", "text"), REAL),
      ("basics.home_address", "alias", "high"))
check("K-d5 既有 label「家庭住址」精确命中不回归",
      matching.match_field(make_field("k-d5", "家庭住址", "text"), REAL),
      ("basics.home_address", "alias", "high"))
check("K-d6 「通信地址」端到端 resolved（basics_json.home_address 直取）",
      (lambda _r: (_r.status, _r.source.field_key, _r.value.value))(
          _build(make_field("k-d6", "通信地址", "text"), REAL, profile=_K_PROFILE_ADDR)),
      ("resolved", "basics.home_address", "河南省郑州市金水区某街道 1 号"))
check("K-e1 退化 label「请选择」如实 missing（信息不足不猜，转人工）",
      (lambda _r: (_r.status, getattr(_r, "missing_field_key", None)))(
          _build(make_field("k-e1", "请选择", "text"), REAL)),
      ("missing", None))


# ---------- Part L：T25 教育默认记录在读优先（2026-11-11 智联 CC424774210 实测） ----------
# 背景：个人信息表单「预计取得毕业证、学位证时间」命中 education.degree_cert_date，
# 未绑定组取默认记录——旧规则「毕业且层次最高」把在读硕士过滤掉，默认记录落到毕业
# 本科，预计毕业证时间被写成本科的 2021-06-30（正确值在硕士在读记录 2027-06-30）。
# 产品裁定（主会话）：有在读记录（education_status=在读）→ 教育默认记录取在读中
# 层次最高者（并列取 sort_order 第一）；无在读 → 维持「毕业且层次最高」（毕业用户
# 行为完全不变）。影响面：default_record_for_section 的 education 分支 +
# basics.highest_education 派生（最高学历=当前最高学历含在读，与槽位 edu_highest
# 不滤状态同口径）；毕业院校/专业（basics.graduate_school/graduate_major）语义是
# 「毕业」，维持旧 _highest_graduated_record 口径不动。覆盖：
#   a) 在读硕士+毕业本科 → 默认记录=在读硕士（在读 sort_order 靠后仍胜出）；
#   b) 全毕业无在读 → 行为与改前一致（回归）；肄业两池都不入；
#   c) 端到端：未绑定组「预计取得毕业证、学位证时间」date_panel → 值=在读硕士的
#      2027-06-30（本 bug 回归锁定）；
#   d) 在读内部选取：层次最高优先；两条在读并列 → sort_order 第一；
#   e) 派生口径随行：highest_education 用新规则（在读硕士→硕士研究生），毕业院校/
#      专业维持毕业口径（取本科毕业记录），has_makeup_exam 随默认记录（在读记录
#      挂科数），其余区段（work）sort_order 第一条不变。
_L_EDU_MASTER = types.SimpleNamespace(
    id="rec-edu-l-master", profile_id="p1", section="education", sort_order=1,
    content_json={
        "education.school_name": "中国航空研究院",
        "education.major": "航空工程",
        "education.education_level": "硕士研究生",
        "education.education_status": "在读",
        "education.start_date": "2024-09-01",
        "education.end_date": "2027-06-30",
        "education.degree_cert_date": "2027-06-30",
        "education.failed_courses_count": 2,
    },
)
_L_EDU_BACHELOR = types.SimpleNamespace(
    id="rec-edu-l-bachelor", profile_id="p1", section="education", sort_order=0,
    content_json={
        "education.school_name": "南湾示例工业大学",
        "education.major": "计算机科学与技术",
        "education.education_level": "本科",
        "education.education_status": "毕业",
        "education.degree_cert_date": "2021-06-30",
        "education.failed_courses_count": 0,
    },
)
_L_EDU_TIE_IN_PROGRESS = types.SimpleNamespace(
    id="rec-edu-l-tie", profile_id="p1", section="education", sort_order=0,
    content_json={"education.school_name": "并列在读硕士", "education.education_level": "硕士研究生",
                  "education.education_status": "在读", "education.degree_cert_date": "2026-06-30"},
)
_L_EDU_PHD_IN_PROGRESS = types.SimpleNamespace(
    id="rec-edu-l-phd", profile_id="p1", section="education", sort_order=1,
    content_json={"education.school_name": "在读博士", "education.education_level": "博士研究生",
                  "education.education_status": "在读", "education.degree_cert_date": "2029-06-30"},
)
_L_EDU_SUSPENDED = types.SimpleNamespace(
    id="rec-edu-l-susp", profile_id="p1", section="education", sort_order=2,
    content_json={"education.school_name": "肄业硕士", "education.education_level": "硕士研究生",
                  "education.education_status": "肄业", "education.degree_cert_date": "2025-06-30"},
)
_L_WORK_FIRST = types.SimpleNamespace(
    id="rec-work-l", profile_id="p1", section="work", sort_order=0,
    content_json={"work.company_name": "首选公司"},
)
_L_WORK_SECOND = types.SimpleNamespace(
    id="rec-work-l2", profile_id="p1", section="work", sort_order=1,
    content_json={"work.company_name": "第二条公司"},
)

# L 批 a：默认记录在读优先
check("L-a1 在读硕士+毕业本科 → 默认记录=在读硕士（在读 sort_order=1 靠后仍胜出，非「第一条」路径）",
      _dv.default_record_for_section("education", [_L_EDU_BACHELOR, _L_EDU_MASTER]).id,
      "rec-edu-l-master")
check("L-a2 默认记录函数：空记录 → None（不编造）",
      _dv.default_record_for_section("education", []), None)

# L 批 b：全毕业无在读 → 与改前一致（毕业用户行为不变）
check("L-b1 全毕业（本科+硕士）→ 默认记录=层次最高毕业记录（回归）",
      _dv.default_record_for_section("education", H_EDU).id, "rec-edu-highest")
check("L-b2 仅毕业本科 → 默认记录=本科记录（回归）",
      _dv.default_record_for_section("education", [_L_EDU_BACHELOR]).id, "rec-edu-l-bachelor")
check("L-b3 肄业不入在读池也不入毕业池 → None（与改前一致，不外溢）",
      _dv.default_record_for_section("education", [_L_EDU_SUSPENDED]), None)

# L 批 c：端到端——未绑定组「预计取得毕业证、学位证时间」（本 bug 回归锁定）
_l_c = _build(
    make_field("l-c1", "预计取得毕业证、学位证时间（海外留学人员需填写完成教育部认证时间）", "date_panel"),
    REAL, records=[_L_EDU_BACHELOR, _L_EDU_MASTER],
)
check("L-c1 端到端 resolved（默认记录=在读硕士）",
      (_l_c.status, _l_c.source.field_key), ("resolved", "education.degree_cert_date"))
check("L-c2 值=在读硕士的 2027-06-30（date；旧规则会错取本科 2021-06-30）",
      (_l_c.value.type, _l_c.value.value), ("date", "2027-06-30"))
check("L-c3 record_id=在读硕士记录", _l_c.source.record_id, "rec-edu-l-master")
_l_c2 = _build(make_field("l-c4", "预计取得毕业证、学位证时间", "date_panel"), REAL,
               records=[_L_EDU_BACHELOR, _L_EDU_MASTER])
check("L-c4 短 label 同路：alias 命中后默认记录同源（2027-06-30/在读硕士）",
      (_l_c2.value.value, _l_c2.source.record_id), ("2027-06-30", "rec-edu-l-master"))

# L 批 d：在读池内选取——层次最高优先；并列取 sort_order 第一
check("L-d1 在读博士 sort_order 靠后仍胜在读硕士（在读池内层次最高优先）",
      _dv.default_record_for_section("education", [_L_EDU_MASTER, _L_EDU_PHD_IN_PROGRESS]).id,
      "rec-edu-l-phd")
check("L-d2 两条在读硕士并列 → sort_order 第一",
      _dv.default_record_for_section("education", [_L_EDU_MASTER, _L_EDU_TIE_IN_PROGRESS]).id,
      "rec-edu-l-tie")
check("L-d3 在读+肄业 → 在读记录入选（肄业不进在读池）",
      _dv.default_record_for_section("education", [_L_EDU_SUSPENDED, _L_EDU_TIE_IN_PROGRESS]).id,
      "rec-edu-l-tie")

# L 批 e：派生口径随行（默认取值→新规则；毕业语义→旧函数）
check("L-e1 derive highest_education：在读硕士+毕业本科 → 硕士研究生（当前最高学历含在读）",
      _dv.derive("basics.highest_education", PROFILE_MAIN, [_L_EDU_BACHELOR, _L_EDU_MASTER]),
      "硕士研究生")
check("L-e2 derive highest_education：全毕业回归不变（层次最高毕业记录）",
      _dv.derive("basics.highest_education", PROFILE_MAIN, H_EDU), "硕士研究生")
check("L-e3 derive graduate_school 保持毕业口径 → 本科毕业记录学校",
      _dv.derive("basics.graduate_school", PROFILE_MAIN, [_L_EDU_BACHELOR, _L_EDU_MASTER]),
      "南湾示例工业大学")
check("L-e4 derive graduate_major 保持毕业口径 → 本科毕业记录专业",
      _dv.derive("basics.graduate_major", PROFILE_MAIN, [_L_EDU_BACHELOR, _L_EDU_MASTER]),
      "计算机科学与技术")
check("L-e5 derive has_makeup_exam 随默认记录 → 在读硕士挂科数 2 → True（旧规则会取毕业本科 0 → False）",
      _dv.derive("education.has_makeup_exam", PROFILE_MAIN, [_L_EDU_BACHELOR, _L_EDU_MASTER]), True)
check("L-e6 补考派生回归：仅毕业本科挂科 0 → False",
      _dv.derive("education.has_makeup_exam", PROFILE_MAIN, [_L_EDU_BACHELOR]), False)
check("L-e7 work 默认记录仍 sort_order 第一（本任务不改动）",
      _dv.default_record_for_section("work", [_L_WORK_SECOND, _L_WORK_FIRST]).id, "rec-work-l")
_l_e8 = _build(make_field("l-e9", "最高学历", "panel_select", _edu_opts), REAL,
               records=[_L_EDU_BACHELOR, _L_EDU_MASTER])
check("L-e8 端到端 最高学历派生在读优先：下拉 resolved=硕士研究生（非本科）",
      (_l_e8.status, _l_e8.value.value), ("resolved", "硕士研究生"))


# ---------- Part M：T28 经历卡闸门字段 work.has_referee + 证明人跨区段映射（2026-11-11 智联 CC424774210 实测） ----------
# 背景：实习卡申请题「是否有证明人」（panel_select 是/否）目录无字段 → 面板报「未匹配
# 到字段目录」；选「是」后站点展开证明人明细（证明人姓名/职务/联系电话），组票选
# scope=work（工作向模板）而实习卡绑定 internship 记录 → 取值需 _SIBLING_KEYS 跨区段
# 映射。覆盖：
#   a) 闸门匹配层：label「是否有证明人」label 层精确命中 work.has_referee（无假歧义）；
#   b) 闸门端到端（派生域=单条绑定/默认经历记录，deriving.derive_has_referee）：
#      绑定 internship 记录（referee_name 非空）→「是」；绑定无 referee_name 记录 →
#      「否」（False 亦是答案）；无 work/internship 记录 → missing 如实；无绑定回退
#      默认记录（work 缺 → internship）→「是」；
#   c) 证明人明细跨区段：scope=work + 绑定 internship 记录，label 证明人姓名/联系电话/
#      职务 → work.* 命中（同层兄弟让位）经 _SIBLING_KEYS 取 internship.* 值
#      （reason 注明映射）；目录 1.3.11 别名批生效；
#   d) derive_has_referee 纯函数：None→None、空记录→False、姓名空白→False、
#      work/internship 前缀任一非空→True、仅职务/电话非空不算。
_M_INTERN_REF = types.SimpleNamespace(
    id="rec-intern-m-ref", profile_id="p1", section="internship", sort_order=0,
    content_json={
        "internship.company_name": "示例港务",
        "internship.position": "实习生",
        "internship.referee_name": "李示例",
        "internship.referee_position": "港务团队主管",
        "internship.referee_phone": "13000000001",
    },
)
_M_INTERN_BARE = types.SimpleNamespace(
    id="rec-intern-m-bare", profile_id="p1", section="internship", sort_order=1,
    content_json={"internship.company_name": "某实习单位"},  # 无证明人姓名
)
_M_WORK_REF = types.SimpleNamespace(
    id="rec-work-m-ref", profile_id="p1", section="work", sort_order=0,
    content_json={"work.company_name": "某公司", "work.referee_name": "张三"},
)

# M 批 a：闸门匹配层
check("M-a1 label「是否有证明人」label 层精确定位（首层=label 且唯一）",
      matching._text_tiers(["是否有证明人"], REAL, None)[0],
      ("label", [("work.has_referee", "是否有证明人")]))
check("M-a2 label「是否有证明人」命中（alias/high）",
      matching.match_field(make_field("m-a2", "是否有证明人", "panel_select", _YES_NO), REAL),
      ("work.has_referee", "alias", "high"))
check("M-a3 候选唯一（无假歧义）",
      matching.collect_candidates(make_field("m-a3", "是否有证明人", "panel_select", _YES_NO), REAL),
      ["work.has_referee"])

# M 批 b：闸门端到端（派生域=单条绑定/默认经历记录）
_m_b1 = _build(make_field("m-b1", "是否有证明人", "panel_select", _YES_NO, group_id="gm"),
               REAL, records=[_M_INTERN_REF], group_scopes={"gm": "work"}, bound={"gm": _M_INTERN_REF})
check("M-b1 组 scope=work 绑定 internship 记录 resolved（match_method=alias）",
      (_m_b1.status, _m_b1.source.field_key, _m_b1.source.match_method),
      ("resolved", "work.has_referee", "alias"))
check("M-b1 值=「是」（True 走既有布尔转换）", (_m_b1.value.type, _m_b1.value.value), ("string", "是"))
check("M-b1 reason 注明派生来源", "派生" in (_m_b1.source.reason or ""), True)
check("M-b1 record_id=绑定记录", _m_b1.source.record_id, "rec-intern-m-ref")
_m_b2 = _build(make_field("m-b2", "是否有证明人", "panel_select", _YES_NO, group_id="gm"),
               REAL, records=[_M_INTERN_BARE], group_scopes={"gm": "work"}, bound={"gm": _M_INTERN_BARE})
check("M-b2 绑定记录无 referee_name →「否」（False 亦是派生答案）",
      (_m_b2.status, _m_b2.value.value), ("resolved", "否"))
check("M-b2 False 亦注明派生来源", "派生" in (_m_b2.source.reason or ""), True)
_m_b3 = _build(make_field("m-b3", "是否有证明人", "panel_select", _YES_NO), REAL, records=[EDU_REC])
check("M-b3 无 work/internship 记录（默认回退落空）→ missing 如实",
      (_m_b3.status, _m_b3.missing_field_key), ("missing", "work.has_referee"))
_m_b4 = _build(make_field("m-b4", "是否有证明人", "panel_select", _YES_NO), REAL, records=[_M_INTERN_REF])
check("M-b4 无绑定回退默认记录（work 缺 → internship）→「是」",
      (_m_b4.status, _m_b4.value.value), ("resolved", "是"))

# M 批 c：证明人明细跨区段（scope=work + 绑定 internship 记录，_SIBLING_KEYS 取值）
_m_c1 = _build(make_field("m-c1", "证明人姓名", "text", group_id="gm"),
               REAL, records=[_M_INTERN_REF], group_scopes={"gm": "work"}, bound={"gm": _M_INTERN_REF})
check("M-c1 「证明人姓名」scope=work resolved（同层兄弟让位 → work.referee_name）",
      (_m_c1.status, _m_c1.source.field_key, _m_c1.source.match_method),
      ("resolved", "work.referee_name", "alias"))
check("M-c1 经 _SIBLING_KEYS 取到 internship.referee_name=李示例",
      (_m_c1.value.type, _m_c1.value.value), ("string", "李示例"))
check("M-c1 reason 注明跨区段键映射",
      "跨区段键映射 work.referee_name→internship.referee_name" in (_m_c1.source.reason or ""), True)
check("M-c1 record_id=绑定 internship 记录", _m_c1.source.record_id, "rec-intern-m-ref")
_m_c2 = _build(make_field("m-c2", "证明人联系电话", "text", group_id="gm"),
               REAL, records=[_M_INTERN_REF], group_scopes={"gm": "work"}, bound={"gm": _M_INTERN_REF})
check("M-c2 「证明人联系电话」→ internship.referee_phone=13000000001",
      (_m_c2.status, _m_c2.source.field_key, _m_c2.value.value),
      ("resolved", "work.referee_phone", "13000000001"))
_m_c3 = _build(make_field("m-c3", "证明人职务", "text", group_id="gm"),
               REAL, records=[_M_INTERN_REF], group_scopes={"gm": "work"}, bound={"gm": _M_INTERN_REF})
check("M-c3 「证明人职务」→ internship.referee_position=港务团队主管",
      (_m_c3.status, _m_c3.source.field_key, _m_c3.value.value),
      ("resolved", "work.referee_position", "港务团队主管"))

# M 批 d：derive_has_referee 纯函数（绑定/默认记录即事实来源，不编造）
check("M-d1 derive_has_referee(None) → None（调用方按 missing）", _dv.derive_has_referee(None), None)
check("M-d2 空记录 → False", _dv.derive_has_referee(types.SimpleNamespace(content_json={})), False)
check("M-d3 content_json 缺省（None）→ False",
      _dv.derive_has_referee(types.SimpleNamespace(content_json=None)), False)
check("M-d4 internship.referee_name 非空 → True", _dv.derive_has_referee(_M_INTERN_REF), True)
check("M-d5 work.referee_name 非空 → True", _dv.derive_has_referee(_M_WORK_REF), True)
check("M-d6 姓名「   」空白 → False（strip 后非空才算）",
      _dv.derive_has_referee(types.SimpleNamespace(content_json={"internship.referee_name": "   "})), False)
check("M-d7 仅职务/电话非空（姓名空）→ False（只看证明人姓名）",
      _dv.derive_has_referee(types.SimpleNamespace(
          content_json={"internship.referee_position": "主管", "work.referee_phone": "137"})), False)


# 基本信息与求职意向同页。只用合成资料验证区段、单位和证据，不接触实际档案。
def resolve_card(label, *, scope="basics", basics=None, entries=None, kind="text"):
    person = types.SimpleNamespace(
        basics_json=basics or {}, intention_json={"intention.expected_salary_yearly": 184500},
    )
    return pipeline._build_result(
        make_field("f", label, kind), REAL, _by_key(REAL), person, entries or [], {}, {}, None, page_scope=scope,
    )


def card_value(*args, **kwargs):
    item = resolve_card(*args, **kwargs)
    return None if item.value is None else str(item.value.value)


_contact = {"basics.email": "local@example.org", "basics.emergency_contact_phone": "00000000",
            "basics.birth_date": "2001-03-16", "basics.native_place": "甲省/乙市/丙区"}
for _label, _key, _type in [
    ("电子邮件", "basics.email", "text"), ("Email", "basics.email", "email"),
    ("紧急联系方式", "basics.emergency_contact_phone", "tel"),
    ("紧急联系人联系方式", "basics.emergency_contact_phone", "text"),
    ("出生日期", "basics.birth_date", "date_panel"), ("籍贯", "basics.native_place", "region_cascade"),
]:
    _res = resolve_card(_label, basics=_contact, kind=_type)
    check(_label + " 标准字段与值", (_res.source.field_key, _res.value.value) if _res.source else _res.status,
          (_key, _contact[_key]))
check("紧急联系人邮箱不取本人邮箱或电话", card_value("紧急联系人电子邮箱", basics=_contact), None)
check("非个人的地址标签不使用籍贯", card_value("通讯地址", basics=_contact), None)
for _label, _out in [("期望年薪（万/年）", "18.45"), ("预期年薪 (万元/年)", "18.45"),
                     ("期望年薪（元/年）", "184500"), ("意向年薪", "184500"),
                     ("期望年薪（千元/月）", None), ("期望年薪（税后）", None)]:
    check(_label, card_value(_label), _out)
_job = types.SimpleNamespace(section="work", id="w1", sort_order=0, content_json={
    "work.company_name": "示例机构", "work.annual_salary": 126000})
_intern = types.SimpleNamespace(section="internship", id="i1", sort_order=0, content_json={"internship.company_name": "示例单位"})
check("求职意向的年薪", card_value("年薪", scope="intention", entries=[_job]), "184500")
check("经历的年薪", card_value("年薪", scope="work", entries=[_job]), "126000")
check("经历的万元单位", card_value("年薪（万元/年）", scope="work", entries=[_job]), "12.6")
check("工作经历不含糊推断为期望薪资", card_value("年薪", entries=[_job]), None)
check("未提供薪资不得擅自换算月薪", card_value("期望月薪"), None)
check("有真实工作记录", card_value("有无工作经验", entries=[_job]), "True")
check("有工作年限", card_value("是否有工作经验", basics={"basics.work_years": 3}), "True")
check("仅有实习不推断有正式工作", card_value("是否有工作经验", entries=[_intern]), None)
check("手填布尔值优先", card_value("是否有工作经验", entries=[_job], basics={"basics.has_work_experience": False}), "False")
for _kind, _out in [("集体户口", "True"), ("家庭户口", "False"), ("城镇", None), ("农村", None)]:
    check("户别和城乡属性 " + _kind, card_value("是否为集体户口", basics={"basics.hukou_type": _kind}), _out)


# 同区段简称只匹配标签。用独立构造的地点字段验证规则不依赖具体字段名。
location_catalog = {"sections": [
    {"id": "work", "fields": [
        {"key": "work.site", "label": "办公地点", "aliases": ["办公地址"], "section_aliases": ["地点", "所在地"]},
        {"key": "work.base", "label": "派驻城市", "section_aliases": ["所在地"]},
    ]},
    {"id": "education", "fields": [
        {"key": "education.campus", "label": "所在地", "section_aliases": ["地点"]},
    ]},
]}
_validate(location_catalog)
location_db = {"work.site": ["办公场所"]}
for _scope, _label, _expected in [
    ("work", "地点", "work.site"), ("education", "地点", "education.campus"),
    ("work", "请填写地点（城市）", "work.site"), (None, "地点", None),
    ("family", "地点", None), ("work", "活动地点", None),
    (None, "办公地址", "work.site"), ("work", "办公场所", "work.site"),
]:
    check(f"地点标签 {_scope} {_label}", matching.match_field(
        base_field(_label), location_catalog, location_db, section_scope=_scope,
    )[0], _expected)
check("局部别名不污染请求共享映射", location_db, {"work.site": ["办公场所"]})
check("局部别名不参与下拉值兜底", matching.match_field(
    make_field("x", "未分类", "panel_select", opts("地点")), location_catalog, section_scope="work",
)[0], None)
check("显式指定优先于区段简称", matching.match_field(
    base_field("地点", ["education.campus"]), location_catalog, section_scope="work",
), ("education.campus", "exact_key", "high"))
for _group in [None, "g"]:
    _choice = pipeline._build_result(
        make_field("x", "所在地", group_id=_group), location_catalog, _by_key(location_catalog),
        PROFILE_MAIN, [], {"g": "work"}, {}, None, page_scope="education" if _group else "work",
    )
    check(f"区段内同名保留歧义，过滤区段外同名 {_group}",
          (_choice.status, [c.field_key for c in _choice.candidates or []]),
          ("ambiguous", ["work.site", "work.base"]))

for _bad in ["简称", [" "], [None], ["单位名称"], ["机构"]]:
    _bad_field = {"key": "work.unit", "label": "单位名称", "aliases": ["机构"], "section_aliases": _bad}
    try:
        _validate({"sections": [{"id": "work", "fields": [_bad_field]}]})
    except CatalogError as _err:
        check(f"拒绝无效区段别名 {_bad}", "work.unit" in str(_err), True)
    else:
        check(f"拒绝无效区段别名 {_bad}", "通过", "拒绝")

check("区段简称带明确单位", card_value("年薪（万元）", scope="intention", entries=[_job]), "18.45")
check("户别推断保留已填写的否", card_value("是否为集体户口", basics={
    "basics.hukou_type": "集体户", "basics.is_collective_hukou": False,
}), "False")


# 同一组的歧义预览和用户指定后的取值必须采用同一张卡。故意与默认记录顺序相反。
_default_job = types.SimpleNamespace(section="work", id="first", sort_order=0, content_json={
    "work.site": "甲市", "work.base": "乙市",
})
_bound_job = types.SimpleNamespace(section="work", id="second", sort_order=1, content_json={"work.site": "丙市"})


def location_result(keys=None):
    return _build(make_field("x", "所在地", group_id="group", key_candidates=keys), location_catalog,
                  records=[_default_job, _bound_job], group_scopes={"group": "work"}, bound={"group": _bound_job})


_choices = {c.field_key: c.value.value if c.value else None for c in location_result().candidates or []}
check("预览显示指定工作卡的值", _choices.get("work.site"), "丙市")
check("指定卡缺值时不借用其他工作的值", _choices, {"work.site": "丙市", "work.base": None})
_selected = location_result(["work.site"])
check("选定后与绑定卡预览一致", (_selected.source.record_id, _selected.value.value), ("second", "丙市"))
check("指定卡缺值时选定也保持缺失", location_result(["work.base"]).status, "missing")


# 混合教育表单。绑定较低学历，确认不会从汇总字段或另一条学历记录借值。
def study_row(rid, level, **values):
    content = {"education.education_level": level, **{"education." + k: v for k, v in values.items()}}
    return types.SimpleNamespace(section="education", id=rid, sort_order=0, content_json=content)


_postgrad = study_row("pg", "硕士研究生", school_name="示例研究院", degree="硕士", education_status="毕业")
_college = study_row("ug", "本科", school_name="示例学院", degree="学士", start_date="2018-09-01",
                     end_date="2022-06-30", education_mode="全日制", courses="示例课程", grade_rank="前20%",
                     class_rank="5/40", major_rank="18/120", position="示例职务", minor="示例辅修")
_school = study_row("hs", "高中", school_name="示例中学", start_date="2015-09-01", end_date="2018-06-30")


def study_result(label, schools=(_school,), keys=None, selected=_college):
    return _build(make_field("u", label, group_id="study", key_candidates=keys), REAL,
                  records=[_postgrad, selected, *schools], group_scopes={"study": "education"},
                  bound={"study": selected})


for _word, _field, _v in [
    ("学历层次", "education_level", "本科"), ("请选择学习方式", "education_mode", "全日制"),
    ("毕业学校", "school_name", "示例学院"), ("就读学校", "school_name", "示例学院"),
    ("最高学位", "degree", "学士"), ("最高学位（本阶段）", "degree", "学士"),
    ("担任职务", "position", "示例职务"), ("辅修专业名称", "minor", "示例辅修"),
    ("主要课程及成绩", "courses", "示例课程"), ("入学日期", "start_date", "2018-09-01"),
]:
    _r = study_result(_word)
    check("绑定学历字段 " + _word, (_r.source.field_key, _r.source.record_id, _r.value.value)
          if _r.source else _r.status, ("education." + _field, "ug", _v))

for _word, _v in [
    ("高中所在学校", "示例中学"), ("高级中学毕业院校", "示例中学"),
    ("高中阶段入学日期", "2015-09-01"), ("高中毕业时间", "2018-06-30"),
]:
    _r = study_result(_word)
    check("固定教育阶段 " + _word, (_r.source.record_id, _r.value.value) if _r.source else _r.status,
          ("hs", _v))
for _case, _schools in [
    ("未登记", []), ("同阶段多条", [_school, study_row("transfer", "高中")]),
    ("中专不能替代", [study_row("secondary", "中专", school_name="示例中专")]),
    ("高中学校缺值", [study_row("blank", "高中")]),
]:
    _r = study_result("高中学校", _schools)
    check("高中不可误用主卡或向其补录 " + _case, (_r.status, _r.prompt_to_profile), ("missing", False))

check("无教育上下文保留个人汇总", matching.match_field(base_field("最高学位"), REAL)[0], "basics.highest_degree")
check("非教育区职务仍取校园经历", matching.match_field(
    base_field("担任职务"), REAL, section_scope="campus")[0], "campus.position")
check("指定字段优先于区段标签", matching.match_field(
    base_field("最高学位", ["basics.highest_degree"]), REAL, section_scope="education")[0], "basics.highest_degree")
check("其他专业不复制主修", study_result("其他专业").status, "missing")
check("其他教育阶段不借用高中学校", study_result("初中所在学校").status, "missing")
check("缺辅修不借主修", study_result("辅修专业", selected=study_row("s", "本科", major="示例主修")).status, "missing")
_rank = study_result("学习成绩排名")
check("未声明排名口径保留选择", (_rank.status, {c.field_key for c in _rank.candidates or []}),
      ("ambiguous", {"education.grade_rank", "education.class_rank", "education.major_rank"}))
check("指定专业排名后读取同一张教育卡", study_result(
    "学业成绩排名", keys=["education.major_rank"]).value.value, "18/120")


# 个人常住地、籍贯和户籍是三项独立事实。参加工作时间与某段经历的开始时间分开。
_areas = {
    "basics.residence_region": "甲省/乙市/丙区", "basics.native_place": "丁省/戊市/己区",
    "basics.hukou_region": "庚省/辛市/壬区", "basics.work_years": 4.5,
    "basics.first_work_date": "2017-09-13",
}
_for_job = types.SimpleNamespace(section="work", id="recent", sort_order=0,
                                content_json={"work.start_date": "2022-04-06"})
for _label, _suffix in [("目前居住地", "residence_region"), ("请选择现居地", "residence_region"),
                        ("当前居住地（省市）", "residence_region"), ("籍贯", "native_place"),
                        ("户籍地址", "hukou_region"), ("户口所在地", "hukou_region")]:
    _r = resolve_card(_label, basics=_areas, kind="region_cascade")
    _key = "basics." + _suffix
    check("地区独立取值 " + _label, (_r.source.field_key, _r.value.value) if _r.source else _r.status,
          (_key, _areas[_key]))
check("仅存现居地不推断户籍", card_value("户口所在地", basics={"basics.residence_region": "甲省/乙市"}), None)
check("年限保留小数", card_value("实际工作年限（年）", basics=_areas), "4.5")
check("明确的零年保留", card_value("累计工作年数", basics={"basics.work_years": 0}), "0")
check("工作年限不匹配行业年限", card_value("本行业工作年限", basics=_areas), None)
for _label in ["参加工作日期", "参加工作时间", "首次参加工作时间"]:
    check("个人首次工作 " + _label, card_value(_label, basics=_areas, entries=[_for_job], kind="date_panel"),
          "2017-09-13")
check("工作经历仍取该段时间", card_value("参加工作时间", scope="work", basics=_areas, entries=[_for_job]),
      "2022-04-06")
check("工作记录与工龄不足以确定首次工作", card_value(
    "参加工作日期", basics={"basics.work_years": 5}, entries=[_for_job]), None)
check("首次日期不补日", card_value("参加工作日期", basics={"basics.first_work_date": "2018-04"}), None)


# 固定阶段必须来自解析器确认的槽位，不能由记录类型、字段 key 或手动映射推断。
for _label, _key in [("高级中学所在学校", "school_name"), ("高中入学时间", "start_date"),
                     ("高中阶段毕业日期", "end_date")]:
    _item = study_result(_label)
    check("独立教育阶段来源 " + _key,
          (_item.source.field_key, _item.source.record_id, _item.source.record_slot),
          ("education." + _key, "hs", "edu_high_school"))
for _label in ["学校名称", "入学日期", "毕业日期"]:
    _item = study_result(_label)
    check("普通教育字段仍绑定主记录 " + _label, (_item.source.record_id, _item.source.record_slot),
          ("ug", None))
check("仅凭学校键不能标记固定阶段",
      study_result("就读学校", keys=["education.school_name"]).source.record_slot, None)
check("高中记录作为主记录时仍区分普通字段",
      study_result("毕业时间", selected=_school, schools=[]).source.record_slot, None)



# 经历表常在字段名前加工作或实习。两份同单位记录使用不同部门和内容，另有独立项目和早期工作。
_old_job = types.SimpleNamespace(section="work", id="old", sort_order=0, content_json={
    "work.department": "旧部门", "work.work_description": "早期内容", "work.social_insurance_paid": True,
})
_current_job = types.SimpleNamespace(section="work", id="new", sort_order=1, content_json={
    "work.company_name": "示例公司", "work.department": "质量组", "work.position": "测试工程师",
    "work.start_date": "2022-02-03", "work.end_date": "2023-08-22", "work.employment_type": "全职",
    "work.work_description": "负责交付验证",
})
_trainee = types.SimpleNamespace(section="internship", id="trainee", sort_order=0, content_json={
    "internship.company_name": "示例公司", "internship.department": "研发组", "internship.position": "技术助理",
    "internship.internship_description": "整理接口文档",
})
_separate_project = types.SimpleNamespace(section="project", id="separate", sort_order=0, content_json={
    "project.project_description": "独立项目内容",
})


def job_result(record, title, control="text"):
    others = [r for r in (_old_job, _current_job, _trainee, _separate_project) if r.id != record.id]
    return _build(make_field("experience", title, control, group_id="job"), REAL,
                  records=[*others, record],
                  group_scopes={"job": record.section}, bound={"job": record})


for _row, _label, _key, _control in [
    (_current_job, "工作开始日期", "work.start_date", "date_panel"),
    (_current_job, "请填写工作开始时间", "work.start_date", "date_panel"),
    (_current_job, "工作结束日期", "work.end_date", "date_panel"),
    (_current_job, "工作结束时间（年月日）", "work.end_date", "date_panel"),
    (_current_job, "工作部门", "work.department", "text"),
    (_current_job, "任职部门", "work.department", "text"),
    (_current_job, "工作职位", "work.position", "text"),
    (_current_job, "工作岗位", "work.position", "text"),
    (_current_job, "工作描述", "work.work_description", "textarea"),
    (_current_job, "请填写职责描述", "work.work_description", "textarea"),
    (_trainee, "实习部门", "internship.department", "text"),
    (_trainee, "实习所在部门", "internship.department", "text"),
    (_trainee, "实习描述", "internship.internship_description", "textarea"),
    (_trainee, "实习工作内容", "internship.internship_description", "textarea"),
    (_separate_project, "项目描述", "project.project_description", "textarea"),
]:
    _r = job_result(_row, _label, _control)
    check("按经历记录取值 " + _label, (_r.source.field_key, _r.source.record_id, _r.value.value)
          if _r.source else _r.status, (_key, _row.id, _row.content_json[_key]))

for _row, _label in [
    (_trainee, "工作部门"), (_current_job, "实习部门"), (_trainee, "是否缴纳社保"),
    (_trainee, "工作项目描述"), (_current_job, "实习项目描述"), (_separate_project, "工作项目描述"),
    (_current_job, "工作项目描述"), (_trainee, "实习项目描述"),
    (_current_job, "工作项目负责人"), (_current_job, "工作部门电话"), (_trainee, "实习项目名称"),
    (_current_job, "是否缴纳公积金"),
]:
    check("限定经历类别及完整含义 " + _label, job_result(_row, _label).status, "missing")
check("无区段时不凭经历别名猜测", pipeline.matching.match_field(make_field("d", "工作部门"), REAL)[0], None)
_insurance_key = "work.social_insurance_paid"
_unknown = job_result(_current_job, "是否缴纳社保", "panel_select")
check("正式工作及另一份工作的社保都不能证明本条已缴费",
      (_unknown.status, _unknown.missing_field_key, _unknown.prompt_to_profile), ("missing", _insurance_key, True))
for _answer in [False, True]:
    _insured = types.SimpleNamespace(section="work", id="paid", sort_order=2, content_json={_insurance_key: _answer})
    _r = job_result(_insured, "是否缴纳社会保险", "panel_select")
    check("已确认的社保答案 " + str(_answer), (_r.source.record_id, _r.value.type, _r.value.value)
          if _r.source else _r.status, ("paid", "boolean", _answer))



# 同一张表里每个家庭角色和语言栏都独立绑定，不能借用第一条记录或本人信息。
def detail_record(section, rid, **data):
    return types.SimpleNamespace(section=section, id=rid, sort_order=0,
                                 content_json={section + "." + k: v for k, v in data.items()})


def detail_result(entry, label, others=(), kind="text"):
    return _build(make_field("detail", label, kind, group_id="detail"), REAL, records=[*others, entry],
                  group_scopes={"detail": entry.section}, bound={"detail": entry})


# 51job 自我评价使用个人资料。实践表按所选记录确定日期和描述，证书只取该条证书。
check("自我评价复用自我介绍", card_value("自我评价", basics={"basics.self_introduction":"方案评审"}, kind="textarea"), "方案评审")
for _kind, _label, _content_key in [
    ("campus", "工作内容", "content"),
    ("social_practice", "实践内容", "description"),
    ("project", "项目描述", "project_description"),
]:
    _chosen = detail_record(_kind, "chosen", start_date="2022-09-03", end_date="2023-04-27", **{_content_key:"实践样例"})
    _unused = detail_record(_kind, "unused", start_date="2010-01-01", **{_content_key:"另一条"})
    for _field, _key, _value in [("开始时间", "start_date", "2022-09-03"), ("结束时间", "end_date", "2023-04-27"),
                                  (_label, _content_key, "实践样例")]:
        _got = detail_result(_chosen, _field, [_unused], "textarea" if _field == _label else "date_panel")
        check("实践按绑定记录取值 " + _kind + _field, (_got.source.field_key, _got.source.record_id, _got.value.value)
              if _got.value else _got.status, (_kind + "." + _key, "chosen", _value))
    check("空实践描述不得借用 " + _kind, detail_result(detail_record(_kind,"empty"), _label, [_unused], "textarea").status, "missing")
_issued = detail_record("certificates", "chosen-cert", certificate_name="专项能力认证", obtain_date="2024-11-12")
for _field, _expected in [("证书名称","专项能力认证"), ("获得时间","2024-11-12")]:
    _got = detail_result(_issued, _field, kind="text" if _field == "证书名称" else "date_panel")
    check("获得证书按绑定记录取值 " + _field, (_got.source.record_id, _got.value.value)
          if _got.value else _got.status, ("chosen-cert", _expected))

_parent = detail_record("family", "pa", member_name="甲", employer="单位一", position="经理",
                        political_status="群众", birth_date="1974-03-02", relation="父亲")
_other = detail_record("family", "pb", member_name="乙", employer="单位二", position="工程师",
                       political_status="中共党员", birth_date="1980-11-01", relation="母亲")
for _label, _suffix, _val in [
    ("姓名", "member_name", "乙"), ("称谓", "relation", "母亲"), ("工作单位", "employer", "单位二"),
    ("政治面貌", "political_status", "中共党员"), ("职务", "position", "工程师"),
    ("年龄", "age", str(_dv.derive_age_from_birthdate("1980-11-01"))),
]:
    _res = detail_result(_other, _label, [_parent])
    check("家庭成员独立取值 " + _label, (_res.source.field_key, _res.source.record_id, _res.value.value)
          if _res.source else _res.status, ("family." + _suffix, "pb", _val))
check("成员生日缺失不借用家人年龄", detail_result(detail_record("family", "pc"), "年龄", [_parent]).status, "missing")
_en = detail_record("language", "en", language="英语", exam_type="CET-4", total_score=503)
_foreign = detail_record("language", "fr", language="法语", exam_type="DELF")
for _row, _label, _other_row, _want in [(_en, "英语水平", _foreign, "英语 / CET-4 / 503分"),
                                          (_foreign, "其他外语", _en, "法语 / DELF")]:
    _res = detail_result(_row, _label, [_other_row], "panel_select")
    check("语言分组 " + _label, (_res.source.field_key, _res.source.record_id, _res.value.value)
          if _res.source else _res.status, ("language.exam_result", _row.id, _want))
check("无考试记录时不能套用其他考试", detail_result(detail_record("language", "none", language="英语"),
      "英语水平", [_en]).status, "missing")
_cert = detail_record("certificates", "cert", certificate_name="技术证书", description="中级", certificate_no="ABC")
for _title, _answer in [("职称/资格证书", "技术证书"), ("证书编号", "ABC"), ("备注", "中级"),
                        ("证书名称及说明", "技术证书\n中级"), ("通过科目", None)]:
    _r = detail_result(_cert, _title)
    check("资格证书 " + _title, _r.value.value if _r.value else None, _answer)
_awards = [detail_record("awards", "a", award_name="贡献奖", award_date="2023-05-01", issuer="协会"),
           detail_record("awards", "b", award_name="进步奖", award_grade="一等奖")]
check("多奖项按条汇总，不附加处分结论", card_value("奖惩情况", entries=_awards, kind="textarea"),
      "2023-05-01 · 贡献奖 · 协会\n进步奖 · 一等奖")
check("无奖项不自动回答无奖惩", card_value("奖惩情况", entries=[]), None)
check("是否服从调剂取明确意向", _build(make_field("adjust", "是否服从调剂", "panel_select"), REAL,
      profile=types.SimpleNamespace(basics_json={}, intention_json={"intention.accept_adjustment": False})).value.value, False)

# ---------- 汇总 ----------
failed = [r for r in results if not r[1]]
for name, ok, detail in results:
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
if failed:
    print("FAILED")
    sys.exit(1)
print("ALL PASS")
