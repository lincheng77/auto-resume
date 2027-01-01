"""值转换：把资料里的原始值转换成控件可填写的值（协议：resolved = 转换成功）。

规则（P2 任务书）：
- 枚举：资料值 == 选项 label 或 value（优先回 option.value，供原生 select/radio 精确选中）
- 日期：统一 YYYY-MM-DD；精度不足（只有年/月）宁可失败，不虚构
- 布尔：是/否 → true/false
- 数字：转字符串（控件填的是文本；17000.0 → "17000"）

返回 (ok, value | reason)。失败时第二个元素是给人看的 reason 字符串。
"""
import re
import unicodedata
from datetime import date, datetime

_DATE_FORMATS = (
    "%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d", "%Y%m%d", "%Y年%m月%d日", "%Y-%m-%dT%H:%M:%S",
)
_LEVEL_TO_BOOL = {"是": True, "否": False, "true": True, "false": False, "y": True, "n": False}


def _parse_date(value) -> date | None:
    if isinstance(value, date):
        return value
    s = str(value).strip()
    # 月/年精度：date 控件填不了完整日期，宁缺勿错（协议 §2 禁止虚构）
    if re.fullmatch(r"\d{4}[-/.年]\d{1,2}月?", s):
        return None
    for fmt in _DATE_FORMATS:
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    m = re.fullmatch(r"(\d{4})年(\d{1,2})月(\d{1,2})[日号]?", s)
    if m:
        try:
            return date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            return None
    return None


def _as_number(value) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    s = str(value).strip().replace(",", "").replace("，", "")
    if re.fullmatch(r"-?\d+(\.\d+)?", s):
        return float(s)
    return None


def _number_to_str(n: float) -> str:
    if n == int(n):
        return str(int(n))
    return f"{n:.6f}".rstrip("0").rstrip(".")


_PAREN_RE = re.compile(r"[（(][^（）()]*[）)]")

# 值同义词表（2026-11-03 智联真站校准）：目录枚举值 ↔ 平台选项常见异写。
# 只收「同一概念的公认写法差异」，显式人工维护，不做模糊近似（不猜红线）。
# T13（2026-11-06）：智联「受教育类型」下拉用「全日制统分统招」，目录值为「统招」。
# T50（2026-12-13 智联校园实测）：健康状况下拉为 优秀／良好／一般／其他，目录枚举为 健康／一般／
# 有慢性疾病；「健康」取保守对应「良好」（不替用户选「优秀」，「有慢性疾病」不映射到「其他」）。
_VALUE_SYNONYMS: list[tuple[str, str]] = [
    ("本科", "大学本科"),
    ("未生育", "未育"),
    ("已生育", "已育"),
    ("硕士研究生", "研究生"),
    ("统招", "全日制统分统招"),
    ("健康", "良好"),
]

# 带单位数字（T13，2026-11-06 智联真站校准）：资料值为纯数字、选项文本恰为「数字+单位」
# 时等价（学制 4 ↔ 下拉选项「4年」）。显式枚举规则：数字必须全等、单位只认白名单，
# 不是模糊近似（「4」不命中「5年」，纯数字之外一律不走本规则）。
_PURE_DIGITS_RE = re.compile(r"^\d+$")
_UNIT_WHITELIST = ("年", "个月", "月", "人", "次", "岁")


def _unit_number_equiv(wanted: str, option_text: str) -> bool:
    """wanted 为纯数字且选项文本 == wanted+白名单单位 → 等价（比对前走去括注归一化）。"""
    if not _PURE_DIGITS_RE.fullmatch(wanted):
        return False
    text = _norm_option_text(option_text)
    return bool(text) and any(text == wanted + unit for unit in _UNIT_WHITELIST)


def _norm_option_text(s: str) -> str:
    """选项/值比对归一化：NFKC → 去空白 → 去括注（政治面貌「中共党员（含预备党员）」↔「中共党员」）。"""
    return _PAREN_RE.sub("", unicodedata.normalize("NFKC", s or "")).replace(" ", "")


def _value_equiv(a: str, b: str) -> bool:
    """枚举值等价：strip 精确 → 归一化（去括注）→ 同义词表（双向）。"""
    if a == b:
        return True
    na, nb = _norm_option_text(a), _norm_option_text(b)
    if na and na == nb:
        return True
    for x, y in _VALUE_SYNONYMS:
        if (na == _norm_option_text(x) and nb == _norm_option_text(y)) or (
            na == _norm_option_text(y) and nb == _norm_option_text(x)
        ):
            return True
    return False


def _match_option(options, value) -> str | None:
    """Prefer literal matches over formatting variants, synonyms and unit conversion.

    Never let display order break ties between different site values.
    """
    wanted = str(value).strip()
    if not wanted:
        return None
    normalized = _norm_option_text(wanted)
    ranks: list[set[str]] = [set() for _ in range(4)]
    for opt in options or []:
        code = (opt.value or "").strip()
        label = (opt.label or "").strip()
        for candidate in (code, label):
            if not candidate:
                continue
            if candidate == wanted:
                ranks[0].add(code or label)
            elif normalized and normalized == _norm_option_text(candidate):
                ranks[1].add(code or label)
            elif _value_equiv(wanted, candidate):
                ranks[2].add(code or label)
            elif _unit_number_equiv(wanted, candidate):
                ranks[3].add(code or label)
    for hits in ranks:
        if hits:
            return next(iter(hits)) if len(hits) == 1 else None
    return None


def _skill_level(control, profile_value):
    """只按用户选择的等级匹配可见选项，不把网站编码、跨字段同义词当作等级。"""
    if not isinstance(profile_value, str):
        return False, "技能等级应为按优先级排列的文字"
    choices = [item.strip() for item in profile_value.split("|") if item.strip()]
    if not choices:
        return False, "未设置技能等级"
    kind = getattr(control, "type", None)
    if kind in {"text", "textarea"}:
        return True, choices[0]
    if getattr(control, "options_truncated", False):
        return False, "技能等级选项不完整，请人工核对"
    options = getattr(control, "options", None) or []
    if not options:
        # 动态控件交给执行器读取实际菜单，保留完整的优先级。
        return True, "|".join(choices)

    def level_key(text: str) -> str:
        return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text)).lower()

    by_label: dict[str, list[str]] = {}
    for option in options:
        code = (option.value or "").strip()
        label = (option.label or "").strip() or code
        if label:
            value = code if code and kind in {"select", "radio", "select-multiple"} else label
            by_label.setdefault(level_key(label), []).append(value)
    for choice in choices:
        matches = by_label.get(level_key(choice), [])
        if len(matches) > 1:
            return False, "网页中有多个同名技能等级，请人工核对"
        if matches:
            return True, matches[0]
    return False, "网页中没有符合档案候选的技能等级"


def annual_salary_for_label(label: str, yuan):
    """按年薪输入框标注的单位换算，资料中始终保留元/年。"""
    text = re.sub(r"\s+", "", unicodedata.normalize("NFKC", label))
    annotations = re.findall(r"\(([^()]*)\)", text)
    units = [part.replace("税前", "").strip(",，、") for part in annotations]
    units = [u for u in units if u]
    if not units or units in (["元"], ["元/年"], ["元每年"]):
        return True, yuan
    if len(units) != 1 or units[0] not in {"万", "万元", "万/年", "万元/年", "万元每年"}:
        return False, "请人工核对年薪单位或税前税后口径"
    # 整数元除以一万最多四位小数，不把余数截断。
    return True, yuan / 10000


def convert_value(field_key: str, catalog_field: dict, control, profile_value, *, label: str = ''):
    """按目录类型转换资料值。返回 (ok, value|reason)。"""
    if profile_value is None:
        return False, "资料值为空"
    ftype = (catalog_field.get("type") or "string").strip()
    options = list(getattr(control, "options", None) or [])

    if ftype == "boolean":
        raw = profile_value
        if isinstance(raw, bool):
            b = raw
        else:
            b = _LEVEL_TO_BOOL.get(str(raw).strip().lower())
            if b is None:
                b = _LEVEL_TO_BOOL.get(str(raw).strip())
            if b is None and isinstance(raw, (int, float)):
                b = bool(raw)
        if b is None:
            return False, f"布尔值无法识别：{raw}"
        hit = _match_option(options, "是" if b else "否")
        return (True, hit) if hit is not None else (True, b)

    if ftype in ("enum", "dict_ref"):
        if field_key == "skills.proficiency":
            return _skill_level(control, profile_value)
        # T43（2026-11-30 用户需求）：多候选值优先级——字符串值可用「|」携带候选链
        # （如「统招|非定向」，优先级从左到右），逐候选按页面选项匹配，第一个命中的胜出；
        # 全部未命中且页面有选项 → 如实失败；页面无选项（探针降级）→ 整链透传，
        # 由插件填充端 splitValueCandidates 逐候选尝试。单值行为完全不变。
        candidates = (
            [c.strip() for c in str(profile_value).split("|") if c.strip()]
            if isinstance(profile_value, str)
            else [profile_value]
        )
        for cand in candidates:
            hit = _match_option(options, cand)
            if hit is not None:
                return True, hit
        if options:
            return False, f"资料值「{profile_value}」不在控件选项中"
        if isinstance(profile_value, (str, int, float)) and not isinstance(profile_value, bool):
            return True, str(profile_value).strip()
        return False, "枚举值类型不支持"

    if ftype == "date":
        d = _parse_date(profile_value)
        if d is None:
            return False, f"日期精度不足或格式无法解析：{profile_value}（宁缺勿错，不虚构）"
        return True, d.isoformat()

    if ftype in ("integer", "number"):
        n = _as_number(profile_value)
        if n is None:
            return False, f"资料值不是数字：{profile_value}"
        # T13（2026-11-06 智联真站校准）：控件带选项清单时先按选项匹配（学制 4 → 下拉「4年」，
        # _match_option 内含带单位数字规则）；未命中回退数字字符串直通（如实上报口径外的
        # 选项由插件侧如实失败，不猜）。options 为空（探针失败降级/原生无枚举）行为完全不变。
        if field_key in {"intention.expected_salary_yearly", "work.annual_salary"}:
            ok, adjusted = annual_salary_for_label(label, n)
            if not ok:
                return False, adjusted
            n = adjusted
        text = _number_to_str(n)
        if options:
            hit = _match_option(options, text)
            if hit is not None:
                return True, hit
        return True, text

    if ftype == "multi_enum":
        items = profile_value if isinstance(profile_value, list) else [profile_value]
        texts = [str(x).strip() for x in items if str(x).strip()]
        if not texts:
            return False, "资料值为空"
        return True, "、".join(texts)

    if ftype == "region":
        if isinstance(profile_value, list):
            texts = [str(x).strip() for x in profile_value if str(x).strip()]
            return (True, "/".join(texts)) if texts else (False, "资料值为空")
        s = str(profile_value).strip()
        return (True, s) if s else (False, "资料值为空")

    if ftype in ("string", "text", "url"):
        s = str(profile_value).strip()
        return (True, s) if s else (False, "资料值为空")

    return False, f"字段类型 {ftype} 暂不支持自动转换"
