"""Private name variants belong to a single education record, outside the field catalog."""
import unicodedata

ALIASES = "education.school_aliases"
PRIMARY = "education.school_name"


def name_key(name: str) -> str:
    return "".join(unicodedata.normalize("NFKC", name).split()).lower()


def normalize_school_names(section: str, content: dict) -> dict:
    if ALIASES not in content:
        return content
    names = content[ALIASES]
    if section != "education" or not isinstance(names, list):
        raise ValueError("学校别名须为教育记录中的名称列表")
    primary = content.get(PRIMARY)
    seen = {name_key(v) for v in primary.split("|")} if isinstance(primary, str) else set()
    aliases = []
    for raw in names:
        if not isinstance(raw, str) or len(raw) > 200 or "|" in unicodedata.normalize("NFKC", raw):
            raise ValueError("单个学校别名须为 200 字以内的名称，不含竖线")
        key = name_key(raw)
        if key and key not in seen:
            aliases.append(raw.strip())
            seen.add(key)
    if len(aliases) > 10:
        raise ValueError("一条教育记录最多维护 10 个学校别名")
    if aliases and not (isinstance(primary, str) and primary.strip().strip("|").strip()):
        raise ValueError("请先填写学校名称")
    result = dict(content)
    if aliases:
        result[ALIASES] = aliases
    else:
        del result[ALIASES]
    return result
