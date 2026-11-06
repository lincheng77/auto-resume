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
T8 ④ options 空或非 panel 系控件（原生 select/radio）行为与现状完全一致（回归）。

运行：`python apps/api/scripts_offline/resolver_release_unit.py`（本地无 pydantic/fastapi/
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

from app.catalog import load_catalog  # noqa: E402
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
) -> ResolveField:
    return ResolveField(
        field_id=field_id,
        group_id=None,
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
        "education.school_name": "郑州轻工业大学",
        "education.education_status": "毕业",
        "education.education_level": "本科",
    },
)
RECORDS = [EDU_REC]


def _build(field, catalog, profile=None, records=None):
    return pipeline._build_result(
        field, catalog, _by_key(catalog), profile or PROFILE_MAIN,
        RECORDS if records is None else records, {}, {}, None,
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
b4 = _build(make_field("b4", "学校名称", "search_select", opts("郑州轻工业大学", "河南工业大学")), MC)
check("B4 search_select×string resolved", (b4.status, b4.source.field_key, b4.source.record_id),
      ("resolved", "education.school_name", "rec-edu-1"))
check("B4 值类型 string", (b4.value.type, b4.value.value), ("string", "郑州轻工业大学"))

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
# Part E. 真实字段目录回归（apps/api/data/field-catalog.json，智联动机场景）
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
e5 = _build(make_field("e5", "学校名称", "search_select", opts("郑州轻工业大学", "河南工业大学")), REAL)
check("E5 ② 学校名称 resolved/string",
      (e5.status, e5.source.field_key, e5.value.type, e5.value.value, e5.source.record_id),
      ("resolved", "education.school_name", "string", "郑州轻工业大学", "rec-edu-1"))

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
# 未生育↔未育、已生育↔已育、硕士研究生↔研究生）；表外不近似（不猜红线）。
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


# ---------- 汇总 ----------
failed = [r for r in results if not r[1]]
for name, ok, detail in results:
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
if failed:
    print("FAILED")
    sys.exit(1)
print("ALL PASS")
