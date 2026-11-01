"""字段匹配：把页面字段（label/key_candidates）对到字段目录的稳定 key。

匹配序（P2 任务书）：key_candidates 精确 → 目录 label/aliases 精确 → 归一化文本比对。
P3.2 起：aliases 层与归一化层在目录 aliases 之外并入 DB 别名（extra_aliases，由
pipeline 经 services.aliases.effective_aliases 合并传入）；extra_aliases=None 时
行为与 P2 完全一致。
semantic 匹配不实现（协议规定 semantic 一律 requires_confirmation，首版无 LLM）。

match_method 取值（协议枚举）：
- exact_key：插件侧 key_candidates 命中目录 key
- alias：label/aliases 文本命中（精确或归一化；DB 别名命中同样记 alias）

跨区段歧义（如「开始日期」同命中 education/project/... 的 alias）由 pipeline 结合
组内上下文二次消解，本模块只负责返回候选与歧义标记。
"""
import re
import unicodedata

# 控件支持矩阵（与插件 native 驱动能力一致，docs/adapter-guide.md §3.1 + P2 范围）
SUPPORTED_CONTROL_TYPES = {
    "text", "textarea", "select", "radio", "checkbox-group",
    "date", "number", "tel", "email",
}
UNSUPPORTED_REASON = "控件类型 {t} 暂不支持自动填写"

_PAREN_RE = re.compile(r"[（(][^（）()]*[）)]")
# 极小同义折叠：页面常把「入学/毕业时间」写成「日期」；目录与页面口径统一后再比对
_SYNONYM_FOLDS = (("日期", "时间"),)


def normalize_text(text: str) -> str:
    """归一化：NFKC（全半角）→ 小写 → 去空白 → 去括注（如 籍贯（省市））→ 同义折叠。"""
    if not text:
        return ""
    s = unicodedata.normalize("NFKC", text).lower()
    s = _PAREN_RE.sub("", s)
    s = re.sub(r"\s+", "", s)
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


def _aliases_of(field: dict) -> list[str]:
    return [a.strip() for a in (field.get("aliases") or []) if a and a.strip()]


def _field_aliases(field: dict, key: str, extra_aliases: dict[str, list[str]] | None) -> list[str]:
    """目录 aliases + DB 别名（extra_aliases）按 key 合并，去重保序。

    extra 只对目录内存在的 key 并入（router 已保证 DB 别名的 field_key 在目录内，
    这里防御 key 不在目录的脏数据，避免匹配出 catalog_by_key 查不到的 key）。
    extra_aliases 为空时等价于 _aliases_of(field)，行为与 P2 一致。
    """
    base = _aliases_of(field)
    if not extra_aliases:
        return base
    out = list(base)
    seen = set(base)
    for a in extra_aliases.get(key) or []:
        text = (a or "").strip()
        if text and text not in seen:
            seen.add(text)
            out.append(text)
    return out


def _tiers(
    field, catalog: dict, extra_aliases: dict[str, list[str]] | None = None
) -> list[tuple[str, list[tuple[str, str]]]]:
    """按匹配序返回各层 [(层级名, [(key, 命中文本)])]；同层多个候选即歧义。"""
    label = (field.label or "").strip()
    tiers: list[tuple[str, list[tuple[str, str]]]] = []

    # 1. key_candidates 精确（可信度递减，取第一个命中）
    known = {f.get("key"): f for f in _iter_catalog_fields(catalog)}
    key_hits: list[tuple[str, str]] = []
    for kc in field.key_candidates or []:
        if kc and kc in known:
            key_hits.append((kc, kc))
    if key_hits:
        tiers.append(("key", key_hits[:1]))

    # 2. label 精确
    if label:
        exact_label = [(f["key"], _label_of(f)) for f in _iter_catalog_fields(catalog) if _label_of(f) == label]
        if exact_label:
            tiers.append(("label", exact_label))

    # 3. aliases 精确（目录 aliases + DB 别名 extra_aliases）
    if label:
        exact_alias: list[tuple[str, str]] = []
        for f in _iter_catalog_fields(catalog):
            key = f.get("key")
            for a in _field_aliases(f, key or "", extra_aliases):
                if a == label:
                    exact_alias.append((key, a))
        if exact_alias:
            tiers.append(("alias", exact_alias))

    # 4. 归一化文本比对（label + 目录/DB aliases 一并归一化）
    if label:
        query = normalize_text(label)
        if query:
            norm_hits: list[tuple[str, str]] = []
            seen: set[str] = set()
            for f in _iter_catalog_fields(catalog):
                key = f.get("key")
                if not key or key in seen:
                    continue
                texts = [_label_of(f), *_field_aliases(f, key, extra_aliases)]
                if any(normalize_text(t) == query for t in texts if t):
                    norm_hits.append((key, label))
                    seen.add(key)
            if norm_hits:
                tiers.append(("norm", norm_hits))

    return tiers


def _first_hit(tiers) -> tuple[str, list[tuple[str, str]]] | None:
    for tier in tiers:
        if tier[1]:
            return tier
    return None


def collect_candidates(
    field, catalog: dict, extra_aliases: dict[str, list[str]] | None = None
) -> list[str]:
    """首个命中层的全部候选 key（ambiguous 时供 pipeline 展示/组内消解）。

    与 match_field 同参：match_field 判为 ambiguous 的层，本函数必须能看到同样的
    候选（含 DB 别名），否则组内消解/候选展示会与判定脱节。
    """
    hit = _first_hit(_tiers(field, catalog, extra_aliases))
    if hit is None:
        return []
    return [k for k, _text in hit[1]]


def match_field(
    field, catalog: dict, extra_aliases: dict[str, list[str]] | None = None
) -> tuple[str | None, str, str]:
    """匹配一个页面字段。

    extra_aliases（P3.2）：DB 别名 key→aliases，与目录 aliases 同层精确匹配并参与
    归一化比对；None 时行为与 P2 完全一致（向后兼容）。

    返回 (field_key | None, match_method, confidence)：
    - 命中唯一：("education.school_name", "exact_key"|"alias", "high"|"medium")
    - 歧义（同层多候选）：(None, "ambiguous", "")
    - 未命中：(None, "", "")
    """
    hit = _first_hit(_tiers(field, catalog, extra_aliases))
    if hit is None:
        return None, "", ""
    kind, hits = hit
    if len(hits) > 1:
        return None, "ambiguous", ""
    key = hits[0][0]
    if kind == "key":
        return key, "exact_key", "high"
    if kind in ("label", "alias"):
        return key, "alias", "high"
    return key, "alias", "medium"  # 归一化命中：规则等级降为 medium
