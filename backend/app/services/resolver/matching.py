"""字段匹配：把页面字段（label/key_candidates）对到字段目录的稳定 key。

匹配序（P2 任务书）：key_candidates 精确 → 目录 label/aliases 精确 → 归一化文本比对。
P3.2 起：aliases 层与归一化层在目录 aliases 之外并入 DB 别名（extra_aliases，由
pipeline 经 services.aliases.effective_aliases 合并传入）。section_aliases 只用于已有
同区段证据的字段标签，不参与首轮区段投票或页面选项兜底。
semantic 匹配不实现（协议规定 semantic 一律 requires_confirmation，首版无 LLM）。

match_method 取值（协议枚举）：
- exact_key：插件侧 key_candidates 命中目录 key
- alias：label/aliases 文本命中（精确或归一化；DB 别名命中同样记 alias）

跨区段歧义（如「开始时间」同命中多区段 start_date）由 pipeline 结合组内上下文二次
消解；FIX-B 起消解过滤下沉到本模块，T18b-①（2026-11-08）升级为强约束：match_field 的
section_scope 非 None 时，先把所有层（label 精确/别名/槽位/页面选项）候选中
区段 != section_scope 的命中全部剔除（槽位 key 以「基字段 key:slot:槽 id」带出，按基
字段 key 的区段判定；key_candidates 层是用户显式选择，不剔除），再走既有分层择优——
真实目录里「开始时间」的候选横跨 label 层 social_practice/training 与 aliases 层
education/work/...，仅过滤首层会使组上下文消解对真实页面标签失效，且「职位」在 label
层唯一命中 work.position、family.position 只在别名层的跨层串值必须被拒。剔除后：
- 首中层未被剔除影响（层与命中集合原样）→ 原生命中照旧返回原 method/confidence；
- 胜者因剔除改变（被剔除者本会在更早层胜出/首层歧义被过滤）→ 内部标记
  match_method="section_scope"、confidence="medium"——"section_scope" 不是协议枚举，
  调用方（pipeline）须映射为 "alias" 后再入响应；剔除后同层仍多 → 维持 ambiguous；
- 剔除后无任何候选（原生有命中）→ 内部标记 match_method="section_scope_reject"
  （同样不是协议枚举），pipeline 映射为 missing 并注明「区段外命中已拒」；原生本就
  无命中则与无 scope 一致返回 (None, "", "")。
section_scope 为 None 时行为完全不变。

T37（2026-11-11 中国航空集团智联家庭明细区实测，契约裁定）：family scope 姓名特例——
目录 1.3.15 给 family.member_name 加精确别名「姓名」后，真站家庭展开的裸「姓名」在
别名层有了 family 候选；但 basics.full_name（label「姓名」精确层命中）经 T24b 兜底在
更早层存活并抢占，仍把本人姓名绑进家庭姓名字段（串人）。故 _scoped_tiers 在
section_scope=="family" 且全部 tiers 中存在 family.member_name 候选时，把文本层的
basics.full_name 命中剔除（**仅这一对姓名键**；basics/intention 其余字段的 T24b 豁免
不变，混合个人区回归照旧），family 候选即以既有 section_scope→alias/medium 路径胜出，
取值经绑定记录（父/母各取各的）。key_candidates 层不参与剔除——用户显式选择无权否决
的既有契约不变。

页面选项并入别名层（T8，2026-11-03，docs/pipeline-spec.md §3）：panel 系控件
（_PAGE_OPTION_CONTROL_TYPES，探针枚举 options 的来源，probe.ts）且 control.options
非空时，每个 option 的 label 文本作为该页面字段的**额外别名候选**并入文本匹配层，
作为 label 三层之后的兜底批（同走 label 精确/aliases 精确/归一化三层，key_candidates
层不受影响）——字段名证据恒优先于选项值证据，选项文本只在页面 label 各层均未命中时
参与，避免选项噪声把本可唯一命中的 label 拖成歧义。归一化后精确相等才算命中，不做
任何模糊猜测；命中记内部标记 match_method="page_option"（同样不是协议枚举，pipeline
映射为 "alias" 并在 reason 注明「页面选项」来源），置信度沿用所在层（精确=high/
归一化=medium）。去重口径：同文本多来源只算一层（选项文本与页面 label 相同则不入列），
层内按 key 去重（防多查询命中同 key 被计成假歧义）；options 为空或控件非 panel 系时
无兜底批，行为与 T8 之前完全一致。

T14/T17（2026-11-08，前缀槽位家族）：记录式数据被页面摊平成「前缀+基字段」的固定字段
（教育阶段槽：第一学历|最高学历|高中 × 学校/专业/学历/毕业时间/开始时间；家庭角色槽：
父亲|母亲|配偶|子女 × 姓名/政治面貌/工作单位及职务/年龄），目录/档案是记录式，用统一的
SLOT_TABLE 有序规则表抽象对上：每条 = (label 前缀正则[归一化后匹配], 基字段 key, 槽 id)，
label 前缀后剩余部分经 normalize_text 与该规则基字段的剩余词集比对。命中时 match_field
返回内部标记：field_key = 基字段 key + ":slot:" + 槽 id（走 section_scope/page_option
先例，不是协议 key），match_method="slot"（同样不是协议枚举）——pipeline 拆出基字段
key、映射协议枚举 "alias"，并从槽记录取值（见 pipeline._slot_record/_slot_raw）。匹配
优先级：label 精确层之后、别名层之前——普通 label 完全相等的目录字段优先（如页面真有
label 恰为「学校名称」的重复组字段走既有组绑定路径）；前缀命中且剩余词对得上才按槽
处理（不再与普通别名竞争），剩余对不上（含只有前缀无剩余）落回普通匹配。

T21（2026-11-10，跨区段放行白名单）：站点分区与档案区段错位（如智联「技能/爱好」分区
标 skills，而「个人爱好」的档案数据在 basics.hobbies）时，强约束会把区段外命中全拒；
match_field 新增 cross_allow（key 集合，pipeline._CROSS_SECTION_ALLOW 按组 scope 从
显式登记表取出传入）——_scoped_tiers 在区段判定之前放行 key ∈ cross_allow 的命中；
登记制、不泛化不自动推导，None 时行为完全不变。
"""
import re
import unicodedata

# profile JSON 直存区段（与 pipeline.PROFILE_JSON_SECTIONS 同口径；T24b 区段约束豁免用）
_PROFILE_JSON_SECTIONS = frozenset({"basics", "intention"})

# 控件支持矩阵（与插件 native 驱动能力一致，docs/pipeline-spec.md §4；
# T6 2026-11-03 放行 panel 系四类——识别/驱动/探针已在 P4.5 闭环，值转换经 converting
# 按目录类型分发与控件类型解耦，docs/pipeline-spec.md §3）
SUPPORTED_CONTROL_TYPES = {
    "text", "textarea", "select", "radio", "checkbox-group",
    "date", "number", "tel", "email",
    "panel_select", "region_cascade", "date_panel", "search_select",
}
UNSUPPORTED_REASON = "控件类型 {t} 暂不支持自动填写"

# T8：选项文本并入别名层的控件范围 = panel 系（探针枚举 options 的写入对象，probe.ts：
# panel_select/region_cascade 现行枚举，search_select/date_panel 预留）。原生
# select/radio/checkbox 的 options 为 parser 直读、协议初期即有且从未参与匹配——并入会
# 给已验收的原生字段引入新歧义面，故不并入（原生字段行为不变）。
_PAGE_OPTION_CONTROL_TYPES = frozenset(
    {"panel_select", "region_cascade", "date_panel", "search_select"}
)

_PAREN_RE = re.compile(r"[（(][^（）()]*[）)]")
# 极小同义折叠：页面常把「入学/毕业时间」写成「日期」；目录与页面口径统一后再比对
_SYNONYM_FOLDS = (("日期", "时间"),)
# P4.2 真站校准：智联等站点 label 退化为 placeholder 提示语（「请填写您的身高」「请选择民族」），
# 剥离提示语前缀后再与目录字段名比对（只剥前缀，不做尾部猜测，避免误归）。
_PROMPT_PREFIX_RE = re.compile(
    r"^(请您|麻烦您|烦请|请按照要求|请按|请|按照要求|按)?(准确|如实|有效|真实|完整|规范)?(填写|选择|输入|录入|提供|确认)?(您的|你的|您|的)?"
)


def normalize_text(text: str) -> str:
    """归一化：NFKC（全半角）→ 小写 → 去空白 → 去括注 → 提示语前缀迭代剥离
    → 说明文字剥离 → 同义折叠。

    迭代剥离处理组合提示语（如「请填写您**有效的**证件号码」：请+填写+您 → 有效 → 的），
    全组可空使正则可匹配空串（sub 无变化即终止，不会死循环）。
    """
    if not text:
        return ""
    s = unicodedata.normalize("NFKC", text).lower()
    s = _PAREN_RE.sub("", s)
    s = re.sub(r"\s+", "", s)
    prev = None
    while prev != s:
        prev = s
        s = _PROMPT_PREFIX_RE.sub("", s, count=1)
        s = re.sub(r"^的", "", s)
    # T13（2026-11-06 智联真站校准）：长 label 说明文字剥离。智联把填写说明缀在字段名后
    # （实测「请填写专业名称，所填专业须与学位证书一致」，与目录别名「专业名称」全等失败）。
    # 保守规则：归一化串含逗号（NFKC 已把全角「，」折为半角「,」，此处兼容两种）且首段
    # 2-10 字时只保留首段；只剥一次，首段为空/过短/超长（>10 字）不动，防误归。
    m = re.search(r"[,，]", s)
    if m:
        first = s[: m.start()]
        if 2 <= len(first) <= 10:
            s = first
    for a, b in _SYNONYM_FOLDS:
        s = s.replace(a, b)
    return s


def is_supported_control(control) -> tuple[bool, str]:
    """控件支持矩阵判断。control: schemas.fill.ControlMeta"""
    t = (control.type or "").strip().lower()
    if t in SUPPORTED_CONTROL_TYPES:
        return True, ""
    return False, UNSUPPORTED_REASON.format(t=t or "unknown")


def _iter_catalog_fields(catalog: dict):
    for section in catalog.get("sections") or []:
        for field in section.get("fields") or []:
            yield field


def _label_of(field: dict) -> str:
    return (field.get("label") or "").strip()


def _section_labels(field: dict, section_scope: str | None) -> list[str]:
    """明确登记的区段名与本区段标准标签同层，避免档案汇总字段抢占记录字段。"""
    if not section_scope or field["key"].partition(".")[0] != section_scope:
        return []
    return [n.strip() for n in field.get("section_aliases") or []]


def _field_aliases(field: dict, extra_aliases: dict[str, list[str]] | None) -> list[str]:
    """合并通用和数据库别名，保序去重，不改动目录或请求共享的别名表。"""
    key = field["key"]
    names = list(field.get("aliases") or [])
    if extra_aliases:
        names.extend(extra_aliases.get(key) or [])
    return list(dict.fromkeys(name.strip() for name in names if name and name.strip()))


def _control_type_of(field) -> str:
    """页面字段控件类型（field 可能无 control 属性——离线单测的极简替身，按缺省处理）。"""
    return (getattr(getattr(field, "control", None), "type", "") or "").strip().lower()


def _option_texts(field) -> list[str]:
    """control.options 的 label 文本（探针写入 label=value=文本），去空白去重保序。"""
    options = getattr(getattr(field, "control", None), "options", None) or []
    out: list[str] = []
    seen: set[str] = set()
    for opt in options:
        text = (getattr(opt, "label", "") or "").strip()
        if text and text not in seen:
            seen.add(text)
            out.append(text)
    return out


def _option_queries(field) -> list[str]:
    """T8 兜底批的查询串：panel 系控件的页面选项 label（control.options 非空时）。

    同文本多来源只算一层：与页面 label 相同的文本不入列（label 批已覆盖）。控件非
    panel 系（_PAGE_OPTION_CONTROL_TYPES）时返回空——原生 select/radio/checkbox 的
    options 为 parser 直读、从未参与匹配，保持不变。
    """
    if _control_type_of(field) not in _PAGE_OPTION_CONTROL_TYPES:
        return []
    label = (field.label or "").strip()
    out: list[str] = []
    for text in _option_texts(field):
        if text != label and text not in out:
            out.append(text)
    return out


def _via_page_option(field, hits: list[tuple[str, str]]) -> bool:
    """首中层的命中是否经页面选项文本（而非页面 label）产生。

    _tiers 的命中文本 = 产生命中的查询串，命中串属于选项文本集合（且异于页面 label）
    即页面选项来源。label 查询的命中串恒为 label 自身，不会被误判。
    """
    label = (field.label or "").strip()
    option_set = {t for t in _option_texts(field) if t != label}
    return any(text in option_set for _key, text in hits)


# ---------------------------------------------------------------------------
# T14/T17 槽位表（SLOT_TABLE）：前缀槽位形态的统一抽象（教育阶段槽 + 家庭角色槽）。
# 规则匹配：label 归一化后按表序找「前缀命中且剩余词对得上该规则基字段」的规则；
# 命中返回 field_key = 基字段 key + ":slot:" + 槽 id（内部标记，pipeline 拆解）。
# ---------------------------------------------------------------------------

_SLOT_EDU_BASES = (
    "education.school_name", "education.major", "education.education_level",
    "education.end_date", "education.start_date",
)
_SLOT_FAMILY_BASES = (
    "family.member_name", "family.political_status", "family.employer", "family.birth_date",
)

# 基字段 key → 可接受的「前缀后剩余词」原串（比对前经 normalize_text；目录 label/别名
# 去掉「成员/学校名称」等整词差异后与真站实测词合并显式维护——family 目录 label 带
# 「成员」前缀而真站剩余词不带，纯 label/别名比对对不上，故按任务书映射显式列出）。
_SLOT_REMAINDERS: dict[str, tuple[str, ...]] = {
    "education.school_name": ("学校", "学校名称", "所在学校", "院校", "毕业院校", "毕业学校", "就读学校"),
    "education.major": ("专业", "专业名称"),
    "education.education_level": ("学历",),
    "education.end_date": ("毕业时间", "结束时间"),
    "education.start_date": ("入学时间", "开始时间"),
    "family.member_name": ("姓名", "成员姓名"),
    "family.political_status": ("政治面貌", "成员政治面貌"),
    "family.employer": ("工作单位及职务", "工作单位", "成员工作单位"),
    "family.birth_date": ("年龄", "成员年龄"),
}
_SLOT_REMAINDER_NORM = {
    key: frozenset(normalize_text(w) for w in words) for key, words in _SLOT_REMAINDERS.items()
}


def _build_slot_table() -> list[tuple[re.Pattern, str, str]]:
    """有序规则表（教育阶段槽在前、家庭角色槽在后；同前缀内基字段按目录顺序）。

    前缀正则按归一化后 label 匹配；同位置前缀互斥（父亲/母/配偶/子女……首字不同），
    表序即确定性优先序。
    """
    table: list[tuple[re.Pattern, str, str]] = []
    for pattern, slot, bases in (
        (r"^(第一学历|初始学历)", "edu_first", _SLOT_EDU_BASES),
        (r"^最高学历", "edu_highest", _SLOT_EDU_BASES),
        (r"^(?:高中|高级中学)(?:阶段)?", "edu_high_school",
         ("education.school_name", "education.start_date", "education.end_date")),
        (r"^(父亲|父)", "f_父亲", _SLOT_FAMILY_BASES),
        (r"^(母亲|母)", "f_母亲", _SLOT_FAMILY_BASES),
        (r"^(配偶|爱人)", "f_配偶", _SLOT_FAMILY_BASES),
        (r"^(子女|孩子)", "f_子女", _SLOT_FAMILY_BASES),
    ):
        rx = re.compile(pattern)
        for base in bases:
            table.append((rx, base, slot))
    return table


SLOT_TABLE: list[tuple[re.Pattern, str, str]] = _build_slot_table()


def _slot_hit(label: str) -> tuple[str, str] | None:
    """前缀槽位匹配：返回 (带槽标记的 field_key, 命中文本=label) 或 None。

    只剩前缀（剩余为空）或剩余词对不上任何基字段 → None（落回普通匹配，如实
    missing/别名竞争，不猜）；前缀互斥保证至多一条规则完整命中，表序即结果。
    """
    nlabel = normalize_text(label)
    if not nlabel:
        return None
    for rx, base, slot in SLOT_TABLE:
        m = rx.match(nlabel)
        if m and nlabel[m.end():] in _SLOT_REMAINDER_NORM.get(base, ()):
            return f"{base}:slot:{slot}", label
    return None


def _text_tiers(
    queries: list[str], catalog: dict, extra_aliases: dict[str, list[str]] | None,
    section_scope: str | None = None,
) -> list[tuple[str, list[tuple[str, str]]]]:
    """一批查询串的三层文本命中：label 精确 → aliases 精确 → 归一化。

    层内按 key 去重（同 key 被多个查询串命中只记一层，防假歧义——T8 去重口径）；
    命中文本 = 产生命中的查询串。单查询（页面 label）时与 T8 之前的行为一致。
    """
    tiers: list[tuple[str, list[tuple[str, str]]]] = []

    # label 精确
    exact_label: list[tuple[str, str]] = []
    seen: set[str] = set()
    for q in queries:
        for f in _iter_catalog_fields(catalog):
            key = f.get("key")
            if not key or key in seen:
                continue
            if _label_of(f) == q or q in _section_labels(f, section_scope):
                seen.add(key)
                exact_label.append((key, q))
    if exact_label:
        tiers.append(("label", exact_label))

    # 通用和数据库别名同层比较
    exact_alias: list[tuple[str, str]] = []
    seen = set()
    for q in queries:
        for f in _iter_catalog_fields(catalog):
            key = f.get("key")
            if not key or key in seen:
                continue
            if q in _field_aliases(f, extra_aliases):
                seen.add(key)
                exact_alias.append((key, q))
    if exact_alias:
        tiers.append(("alias", exact_alias))

    # 归一化文本比对（查询串 + 目录/DB aliases 一并归一化；同 key 只记一次）
    norm_queries: list[tuple[str, str]] = []
    seen_query: set[str] = set()
    for q in queries:
        nq = normalize_text(q)
        if nq and nq not in seen_query:
            seen_query.add(nq)
            norm_queries.append((q, nq))
    if norm_queries:
        norm_hits: list[tuple[str, str]] = []
        seen = set()
        for f in _iter_catalog_fields(catalog):
            key = f.get("key")
            if not key or key in seen:
                continue
            texts = [_label_of(f), *_section_labels(f, section_scope), *_field_aliases(f, extra_aliases)]
            for q, nq in norm_queries:
                if any(normalize_text(t) == nq for t in texts if t):
                    norm_hits.append((key, q))
                    seen.add(key)
                    break
        if norm_hits:
            tiers.append(("norm", norm_hits))

    return tiers


def _tiers(
    field, catalog: dict, extra_aliases: dict[str, list[str]] | None = None,
    section_scope: str | None = None,
) -> list[tuple[str, list[tuple[str, str]]]]:
    """按匹配序返回各层 [(层级名, [(key, 命中文本)])]；同层多个候选即歧义。

    文本层查询串分两批、按证据强度排序（T8）：页面 label 三层在前，panel 系控件的
    页面选项 label 三层在后兜底——字段名证据恒优先于选项值证据，选项文本只在 label
    各层均未命中时参与。命中文本 = 产生该命中的查询串，供 match_field 判定命中是否
    来自页面选项；label 批（单查询）与 T8 之前的取值一致。
    T14/T17：页面 label 精确层未中时插入槽位层（kind="slot"，单候选）——前缀命中且
    剩余词对得上 SLOT_TABLE 基字段才按槽处理，不再与普通别名竞争；未中则原样落回
    label 批的 aliases/归一化层（行为与槽位引入前一致）。
    """
    tiers: list[tuple[str, list[tuple[str, str]]]] = []

    # 1. key_candidates 精确（可信度递减，取第一个命中）——不受页面选项影响
    known = {f.get("key"): f for f in _iter_catalog_fields(catalog)}
    key_hits: list[tuple[str, str]] = []
    for kc in field.key_candidates or []:
        if kc and kc in known:
            key_hits.append((kc, kc))
    if key_hits:
        tiers.append(("key", key_hits[:1]))

    # 2-4. 页面 label 的三层文本比对（T14/T17：label 精确未中时先试槽位层，再落别名层）
    label = (field.label or "").strip()
    if label:
        label_tiers = _text_tiers([label], catalog, extra_aliases, section_scope)
        if label_tiers and label_tiers[0][0] == "label":
            # 普通 label 完全相等的目录字段优先（如「学校名称」重复组字段走既有组绑定路径）
            tiers.extend(label_tiers)
        else:
            slot = _slot_hit(label)
            if slot is not None:
                tiers.append(("slot", [slot]))  # 前缀命中即按槽处理，不与普通别名竞争
            else:
                tiers.extend(label_tiers)  # 槽未命中：普通 aliases/归一化层照旧竞争

    # 5-7. 页面选项 label 的三层文本比对（T8 兜底批，仅 panel 系控件且 options 非空）
    option_queries = _option_queries(field)
    if option_queries:
        # 下拉选项是值证据，不启用区段专用的字段简称。
        tiers.extend(_text_tiers(option_queries, catalog, extra_aliases))

    return tiers


def _first_hit(tiers) -> tuple[str, list[tuple[str, str]]] | None:
    for tier in tiers:
        if tier[1]:
            return tier
    return None


def collect_candidates(
    field, catalog: dict, extra_aliases: dict[str, list[str]] | None = None,
    section_scope: str | None = None,
    cross_allow: frozenset[str] | None = None,
) -> list[str]:
    """首个命中层的全部候选 key（ambiguous 时供 pipeline 展示/组内消解）。

    与 match_field 同参：match_field 判为 ambiguous 的层，本函数必须能看到同样的
    候选（含 DB 别名），否则组内消解/候选展示会与判定脱节。
    """
    tiers = _tiers(field, catalog, extra_aliases, section_scope)
    if section_scope is not None:
        tiers = _scoped_tiers(tiers, section_scope, cross_allow)
    hit = _first_hit(tiers)
    if hit is None:
        return []
    return [k for k, _text in hit[1]]


def _hit_section(key: str) -> str:
    """命中 key 的区段：T14/T17 槽位 key（基字段 key:slot:槽 id）按基字段 key 判定。"""
    base = key.split(":slot:", 1)[0]
    return base.split(".", 1)[0]


def _scoped_tiers(
    tiers, section_scope: str, cross_allow: frozenset[str] | None = None
) -> list[tuple[str, list[tuple[str, str]]]]:
    """T18b-① 强约束：剔除各区层中区段 != section_scope 的命中（空层丢弃）。

    key_candidates 层（kind="key"）不剔除——那是用户在 ambiguous 候选里的显式选择，
    组上下文无权否决；其余层（label/alias/norm/slot/页面选项批）一律按区段过滤。
    T21（2026-11-10）：key ∈ cross_allow 的候选在区段判定之前保留——站点分区与档案
    区段错位的显式放行白名单（pipeline._CROSS_SECTION_ALLOW 按组 scope 传入，登记制
    不泛化）；None 时行为与 T21 之前完全一致。
    T24b（2026-11-11 CC424774210 实测）：basics/intention 候选（profile JSON 区段）
    **不受记录区段 scope 约束**——混合表单（个人信息：basics 字段为主 + 个别 education
    字段）票选时 basics 命中不计票（_group_section_votes 口径），个别记录区段票会成为
    唯一 scope → 强约束把全表 basics 候选拒尽。basics/intention 的 label（姓名/籍贯/
    身高等）与记录区段字段几乎不撞，放行无串数据风险；强约束的目标（记录区段之间
    互串，如 work.position→family）不受影响。
    T27c-r1（2026-11-11 同批回归实测）：cross_allow 命中与 scope 命中**同层相撞时
    让位剔除**——work↔internship 兄弟区段 label/别名高度重叠（企业性质/公司规模/
    部门/工作类型/开始时间/结束时间两边同名），整组放行必同层歧义。兄弟命中只在
    **严格更优**（所在层先于一切 scope 命中，或 scope 侧本就无命中，如「实习单位的
    离职时间」→internship.end_date）时存活；同层竞争让给 scope 侧命中，取值侧
    pipeline._SIBLING_KEYS 换前缀兜底，值仍取自绑定记录（与 T24b-rev basics 让位
    同一语义家族）。key_candidates 层不参与（用户显式选择无权否决，规则不变）。
    """
    out: list[tuple[str, list[tuple[str, str]]]] = []
    # T37（契约裁定）：family scope 且 tiers 全层存在 family.member_name 候选时，
    # 文本层的 basics.full_name 让位剔除（仅这对姓名键；key 层不剔，见模块 docstring）
    family_name_preempts = section_scope == "family" and any(
        k == "family.member_name" for _kind, hits in tiers for k, _t in hits
    )
    for kind, hits in tiers:
        if kind == "key":
            out.append((kind, list(hits)))
            continue
        kept: list[tuple[str, str]] = []
        for k, t in hits:
            if family_name_preempts and k == "basics.full_name":
                continue  # T37：家庭组姓名让位 family.member_name（仅这对键）
            if cross_allow and k in cross_allow:  # T21：白名单显式放行，不参与区段判定
                kept.append((k, t))
            elif _hit_section(k) == section_scope:
                kept.append((k, t))
            elif _hit_section(k) in _PROFILE_JSON_SECTIONS:
                # T24b 修订（2026-11-11 教育表单毕业时间歧义回归实测）：basics 候选是
                # 「没有记录区段候选可配时的兜底」——同层存在 scope 命中的记录区段候选时
                # 让位剔除（教育表单「毕业时间」=education.end_date，不让位会与
                # basics.graduation_date 恒歧义）；无 scope 命中才保留（混合表单 basics 兜底）。
                if any(_hit_section(k2) == section_scope for k2, _t2 in hits):
                    continue
                kept.append((k, t))
        # T27c-r1：cross_allow 命中与 scope 命中同层相撞 → 兄弟命中让位剔除
        #（严格更优才存活，语义见函数 docstring T27c-r1 段）
        if cross_allow and any(_hit_section(k) == section_scope for k, _t in kept):
            kept = [(k, t) for k, t in kept if k not in cross_allow]
        if kept:
            out.append((kind, kept))
    return out


def _match_hit(tiers, field) -> tuple[str | None, str, str]:
    """既有分层择优（首中层的原生判定）：scope=None 的原路径，也是 scoped 首中层
    未被剔除影响时的复用路径（保证原 method/confidence 不变）。"""
    hit = _first_hit(tiers)
    if hit is None:
        return None, "", ""
    kind, hits = hit
    if len(hits) > 1:
        return None, "ambiguous", ""
    key = hits[0][0]
    if kind == "key":
        return key, "exact_key", "high"
    if kind == "slot":
        # T14/T17 槽位命中：确定性（前缀 + 剩余词双精确），confidence=high；
        # 槽标记随 field_key 带出（协议响应由 pipeline 拆解还原为基字段 key）
        return key, "slot", "high"
    if kind in ("label", "alias"):
        if _via_page_option(field, hits):
            return key, "page_option", "high"
        return key, "alias", "high"
    if _via_page_option(field, hits):
        return key, "page_option", "medium"  # 页面选项归一化命中：规则等级降为 medium
    return key, "alias", "medium"  # 归一化命中：规则等级降为 medium


def match_field(
    field,
    catalog: dict,
    extra_aliases: dict[str, list[str]] | None = None,
    section_scope: str | None = None,
    cross_allow: frozenset[str] | None = None,
) -> tuple[str | None, str, str]:
    """匹配一个页面字段。

    extra_aliases（P3.2）：DB 别名 key→aliases，与目录 aliases 同层精确匹配并参与
    归一化比对；None 时行为与 P2 完全一致（向后兼容）。

    section_scope（FIX-B → T18b-① 强约束）：组上下文区段（pipeline 按
    section_candidates 唯一 > 组内票选 > None 计算后传入）。非 None 时先把各文本层
    （label/alias/norm/slot/页面选项批；key_candidates 层除外）中区段外的命中全部
    剔除（槽位按基字段 key 的区段判定），再做既有分层择优：
    - 首中层未被剔除影响 → 原生判定（原 method/confidence，走 _match_hit）；
    - 胜者因剔除改变 → ("family.position", "section_scope", "medium") 形态的内部标记
      （调用方须映射为协议枚举 "alias"）；剔除后同层仍多 → ambiguous；
    - 剔除后无任何候选且原生有命中 → (None, "section_scope_reject", "")——内部标记，
      pipeline 映射为 missing 并注明「区段外命中已拒（组区段=<scope>）」；
    - 原生本就无命中 → (None, "", "")，与无 scope 一致。
    None 时行为完全不变（向后兼容）。

    cross_allow（T21，2026-11-10）：跨区段放行白名单（key 集合，pipeline 依组 scope
    从 _CROSS_SECTION_ALLOW 显式登记表取出传入）。非 None 时 _scoped_tiers 在区段
    判定之前放行 key ∈ cross_allow 的命中（如「个人爱好」在 skills 组里命中
    basics.hobbies，方法/置信度沿用所在层原生命中）；None 时行为完全不变（向后兼容）。

    返回 (field_key | None, match_method, confidence)：
    - 命中唯一：("education.school_name", "exact_key"|"alias"|"section_scope"|"page_option"|"slot", "high"|"medium")
      （"section_scope"/"page_option" 为内部标记，不是协议枚举，调用方须映射为 "alias"
      后再入响应；page_option = 经页面选项文本命中，见模块 docstring T8 段；
      "slot" 同为内部标记：field_key 以「基字段 key:slot:槽 id」带出槽标记，调用方拆出
      基字段 key、映射 "alias" 并按槽记录取值，见模块 docstring T14/T17 段）
    - 歧义（同层多候选且 scope 过滤无果）：(None, "ambiguous", "")
    - 区段外全拒 / 未命中：(None, "section_scope_reject"|"", "")
    """
    tiers = _tiers(field, catalog, extra_aliases, section_scope)
    if section_scope is None:
        return _match_hit(tiers, field)
    # T18b-①：先剔除区段外命中，再做既有分层择优
    base = _first_hit(tiers)
    scoped = _scoped_tiers(tiers, section_scope, cross_allow)
    hit = _first_hit(scoped)
    if hit is None:
        if base is None:
            return None, "", ""  # 原生无命中：与无 scope 一致
        return None, "section_scope_reject", ""  # 原生命中全在区段外：拒绝（missing 路径）
    if base is not None and hit == base:
        return _match_hit(tiers, field)  # 首中层未被剔除影响：原生 method/confidence 不变
    kind, hits = hit
    if len(hits) > 1:
        return None, "ambiguous", ""  # 剔除后同层仍多：维持歧义
    return hits[0][0], "section_scope", "medium"  # 胜者因剔除改变：组上下文消解
