"""One local decision for the profile editor and single-field activity rollups."""
import re
from typing import Literal

from app.models import ResumeRecord
from app.schemas.fill import ClubCounts


def _club_record(data: dict, name: str) -> bool:
    """本人标记优先。旧档案只接受组织名的明确类别，不搜索职务或工作内容。"""
    flag = data.get("campus.is_club")
    if flag is not None:
        return flag is True
    if re.search(r"(?:非|不是|不属(?:于)?)\s*(?:学生|校园)?(?:社团|俱乐部)", name):
        return False
    return bool(re.search(
        r"^(?:学生|校园)?社团\s*[:：·/]\s*\S|[（(【\[]\s*(?:学生|校园)?社团\s*[）)】\]]$"
        r"|^.+(?:学生社团|校园社团|俱乐部)$", name
    ))


def club_fields(data: dict) -> tuple[str, str, str, str]:
    def text(key: str) -> str:
        value = data.get("campus." + key)
        return value.strip() if isinstance(value, str) else ""

    return text("organization_name"), text("position"), text("content"), text("duties")


def club_status(data: dict) -> Literal["included", "pending", "excluded", "incomplete"]:
    if data.get("campus.is_club") is False:
        return "excluded"
    fields = club_fields(data)
    if not any(fields):
        return "incomplete"
    return "included" if _club_record(data, fields[0]) else "pending"


# Conservative eligibility, not an inference of membership. Never send free-form descriptions.
_NAME = re.compile(r"[一-鿿a-zA-Z· ]{1,44}(?:社|会|团|队|组|中心|办公室|工作室|学部|协会|研究所|实验室|俱乐部|Club)", re.I)
_PRIVATE = re.compile(
    r"党|团委|团支部|共青团|政治|宗教|教会|佛教|基督|伊斯兰|军|武装|国防|保密|"
    r"民族|心理|医疗|疾病|健康|残疾|性别|性向|家庭|身份证|联系方式|电话|邮箱|地址|"
    r"religio|christian|muslim|politic|communist|military|health", re.I
)


def club_review(data: dict) -> dict:
    status = club_status(data)
    name = club_fields(data)[0]
    eligible = (status == "pending" and data.get("campus.is_club") is None
                and _NAME.fullmatch(name) is not None and not _PRIVATE.search(name.replace(" ", "")))
    return {"status": status, "ai_available": eligible}


def club_entries(records: list[ResumeRecord]) -> tuple[list[str], ClubCounts]:
    """Count records before deduplicating rendered lines. Never export skipped text."""
    rows: list[str] = []
    counts = ClubCounts()
    campus = sorted((r for r in records if r.section == "campus"), key=lambda r: r.sort_order or 0)
    for record in campus:
        data = record.content_json or {}
        review = club_review(data)
        status = review["status"]
        if review["ai_available"]:
            counts.ai_eligible += 1
        setattr(counts, status, getattr(counts, status) + 1)
        if status != "included":
            continue
        name, position, content, duties = club_fields(data)
        header = " · ".join(dict.fromkeys(filter(None, (name, position))))
        body = " ".join(dict.fromkeys(filter(None, (content, duties))))
        rows.append("：".join(filter(None, (header, body))))
    return list(dict.fromkeys(rows)), counts


def club_summary(records: list[ResumeRecord]) -> tuple[str | None, ClubCounts]:
    entries, counts = club_entries(records)
    return "\n".join(entries) or None, counts
