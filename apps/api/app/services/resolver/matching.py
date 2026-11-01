"""字段匹配：把页面字段（label/key_candidates）对到字段目录的稳定 key。

匹配序（P2 任务书）：key_candidates 精确 → 目录 label/aliases 精确 → 归一化文本比对。
semantic 匹配不实现（协议规定 semantic 一律 requires_confirmation，首版无 LLM）。

match_method 取值（协议枚举）：
- exact_key：插件侧 key_candidates 命中目录 key
- alias：label/aliases 文本命中（精确或归一化；platform_alias/semantic 由后续阶段提供）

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


def _tiers(field, catalog: dict) -> list[tuple[str, list[tuple[str, str]]]]:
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

    # 3. aliases 精确
    if label:
        exact_alias = [(f["key"], a) for f in _iter_catalog_fields(catalog) for a in _aliases_of(f) if a == label]
        if exact_alias:
            tiers.append(("alias", exact_alias))

    # 4. 归一化文本比对（label + aliases 一并归一化）
    if label:
        query = normalize_text(label)
        if query:
            norm_hits: list[tuple[str, str]] = []
            seen: set[str] = set()
            for f in _iter_catalog_fields(catalog):
                key = f.get("key")
                if not key or key in seen:
                    continue
                texts = [_label_of(f), *_aliases_of(f)]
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


def collect_candidates(field, catalog: dict) -> list[str]:
    """首个命中层的全部候选 key（ambiguous 时供 pipeline 展示/组内消解）。"""
    hit = _first_hit(_tiers(field, catalog))
    if hit is None:
        return []
    return [k for k, _text in hit[1]]


def match_field(field, catalog: dict) -> tuple[str | None, str, str]:
    """匹配一个页面字段。

    返回 (field_key | None, match_method, confidence)：
    - 命中唯一：("education.school_name", "exact_key"|"alias", "high"|"medium")
    - 歧义（同层多候选）：(None, "ambiguous", "")
    - 未命中：(None, "", "")
    """
    hit = _first_hit(_tiers(field, catalog))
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
