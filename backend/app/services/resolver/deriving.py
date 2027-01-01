"""派生规则：目录里 derivation 标识对应的已实现处理器（不存任意表达式）。

P2.2 实现（任务书范围）：
- basics.age ← basics.birth_date（derive_age_from_birthdate；T14/T17 起为独立纯函数，
  同一逻辑供 pipeline 槽位「年龄」复用）
- *.date_range ← 记录 start_date/end_date 拼接（derive_range_from_start_end）
- basics.highest_education ← 在读优先的最高学历记录（T25 2026-11-11 智联
  CC424774210：有在读记录时取在读中层次最高，无在读回退毕业层次最高；最高学历
  =当前最高学历含在读，与槽位 edu_highest 不滤状态同口径）/ graduate_school /
  graduate_major ← 状态=毕业 且层次最高记录（毕业院校/专业保持「毕业」口径，
  derive_highest_education / derive_from_highest_education_record）
- education.has_makeup_exam ← 同记录 education.failed_courses_count
  （derive_has_makeup_exam，T13 2026-11-06 智联真站校准：0/缺省 → False，>0 → True；
  记录取 default_record_for_section，与 pipeline 的确定性默认记录同源）
- work.has_experience ← work/internship 任一区段有记录（T19 2026-11-10 智联
  CC120896810 实测：申请级闸门题「是否有实习/工作经历」下拉 是/否；资料记录即事实
  来源，与 has_makeup_exam 同为「资料派生布尔」，不是编造；存在性判定恒有答案，
  不返回 None）
- basics.is_chinese_nationality ← basics.nationality 含「中国」（T24 2026-11-11 智联
  CC424774210 实测：申请级闸门题「国籍是否为中国」下拉 是/否；与 work.has_experience
  同款「资料派生布尔」，恒有答案不返回 None）
- education.has_overseas_study_experience ← 任一教育记录的
  is_overseas_study/is_overseas_school/is_overseas 为真（T24 同站实测「是否有海外学习
  经历」下拉 是/否；申请级汇总口径，与记录级 is_overseas_study「本段」区分）
- work.has_referee ← 绑定（或默认）经历记录的证明人姓名（derive_has_referee，T28
  2026-11-11 智联 CC424774210 实测：实习卡闸门题「是否有证明人」panel_select 是/否；
  派生域是单条经历记录而非全区段——记录 work.referee_name 或 internship.referee_name
  任一非空 → True，为空 → False；记录不存在 → None 调用方按 missing 处理）

存储约定（P2.3 修正，同 commit 0a1bf20 对 pipeline._raw_value 的修正口径）：
basics_json/intention_json/content_json 的键一律为**完整字段 key**（如 "basics.birth_date"、
"education.education_status"），与管理端 SchemaForm 及字段目录一致。本模块此前按去前缀
key 读取，真实编辑器数据永远匹配不上（见 AGENTS.md 第 6 节）。
"""
from datetime import date

from app.services.campus_clubs import club_summary
from app.models import ResumeRecord

# 学历层次排序（docs/field-catalog-v1.json：basics.highest_education / education.education_level）
_LEVEL_ORDER = {"高中": 1, "中专": 2, "大专": 3, "本科": 4, "硕士研究生": 5, "博士研究生": 6}


def _parse_date(value) -> date | None:
    if isinstance(value, date):
        return value
    s = str(value or "").strip()
    try:
        from datetime import datetime

        return datetime.strptime(s[:10], "%Y-%m-%d").date()
    except ValueError:
        return None


def _basics(profile) -> dict:
    return getattr(profile, "basics_json", None) or {}


def _graduated_education_records(records: list[ResumeRecord]) -> list[ResumeRecord]:
    return [
        r
        for r in records
        if r.section == "education" and (r.content_json or {}).get("education.education_status") == "毕业"
    ]


def _highest_graduated_record(records: list[ResumeRecord]) -> ResumeRecord | None:
    def level_key(r: ResumeRecord) -> int:
        return _LEVEL_ORDER.get((r.content_json or {}).get("education.education_level") or "", 0)

    graduated = sorted(_graduated_education_records(records), key=level_key, reverse=True)
    return graduated[0] if graduated else None


def _highest_current_record(records: list[ResumeRecord]) -> ResumeRecord | None:
    """T25（2026-11-11 智联 CC424774210）在读优先的最高学历记录：
    有在读记录（education_status=在读）→ 在读中层次最高（并列取 sort_order 第一）；
    无在读 → 维持 _highest_graduated_record（毕业且层次最高，毕业用户行为不变）。
    肄业/缺状态既不入在读池也不入毕业池（两池口径都不收）。"""
    def level_key(r: ResumeRecord) -> int:
        return _LEVEL_ORDER.get((r.content_json or {}).get("education.education_level") or "", 0)

    in_progress = sorted(
        (
            r
            for r in records
            if r.section == "education"
            and (r.content_json or {}).get("education.education_status") == "在读"
        ),
        key=lambda r: (-level_key(r), r.sort_order or 0),
    )
    return in_progress[0] if in_progress else _highest_graduated_record(records)


def _as_int(value) -> int | None:
    """宽松取整：bool 不算数（True/False 不是挂科数），非法/缺省回 None。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if value == int(value) else None
    s = str(value or "").strip()
    return int(s) if s.isdigit() else None


def derive_age_from_birthdate(birth, today: date | None = None) -> int | None:
    """出生日期 → 周岁整数（T14/T17 抽出的纯函数，basics.age 派生同一逻辑）。

    birth 接受 date/ISO 字符串；无法解析/缺省返回 None（调用方按 missing 处理，不编造）。
    today 参数供离线单测固定时钟；缺省用当天日期。
    """
    d = _parse_date(birth)
    if d is None:
        return None
    ref = today or date.today()
    return ref.year - d.year - ((ref.month, ref.day) < (d.month, d.day))


# 可手填字段仅在档案缺值时使用下方规则。保留用户明确填写的 False。
FALLBACK_REASONS = {
    "basics.has_work_experience": "由工作经历或工作年限判断",
    "basics.is_collective_hukou": "由户口性质中的户别判断",
}


def derive(field_key: str, profile, records: list[ResumeRecord]):
    """按 field_key 派生值；无依据返回 None（调用方按 missing 处理，不编造）。"""
    if field_key == "basics.is_collective_hukou":
        # 户别与城乡分类是两个维度，城乡信息不足以判断集体户。
        kind = (profile.basics_json or {}).get("basics.hukou_type")
        return {"集体户口": True, "集体户": True, "家庭户口": False, "家庭户": False}.get(str(kind).strip())

    if field_key == "basics.has_work_experience":
        # 不用实习或一张空白工作记录作为证据。记录缺失不等于从未工作。
        if any(r.section == "work" and any(
            str((r.content_json or {}).get(k) or "").strip()
            for k in ("work.company_name", "work.position")
        ) for r in records):
            return True
        try:
            years = float((profile.basics_json or {}).get("basics.work_years"))
        except (ValueError, TypeError):
            return None
        return True if years > 0 else None

    if field_key == "basics.club_activities_summary":
        return summarize_club_activities(records)

    if field_key == "basics.awards_summary":
        # 按档案顺序汇总，保留同名而时间不同的奖项。没有获奖记录不等于没有处分。
        return "\n".join(" · ".join(dict.fromkeys(filter(None, parts))) for parts in _award_rows(records)) or None

    if field_key in {"family.age", "language.exam_result", "certificates.named_note"}:
        if len(records) != 1 or records[0].section != field_key.split(".")[0]:
            return None
        row = records[0].content_json or {}
        if field_key == "family.age":
            age = derive_age_from_birthdate(row.get("family.birth_date"))
            return age if age is not None and age >= 0 else None
        if field_key == "certificates.named_note":
            name = str(row.get("certificates.certificate_name") or "").strip()
            detail = str(row.get("certificates.description") or "").strip()
            return "\n".join(dict.fromkeys(s for s in (name, detail) if s)) if name else None
        language = str(row.get("language.language") or "").strip()
        exam = str(row.get("language.exam_type") or "").strip()
        if not language or not exam or "其他" in (language, exam) or "|" in language + exam:
            return None
        score = row.get("language.total_score")
        result = f"{language} / {exam}"
        if score is not None and str(score).strip():
            try:
                number = float(score)
            except (TypeError, ValueError):
                return None
            if not 0 <= number < float("inf") or isinstance(score, bool):
                return None
            result += f" / {number:g}分"
        return result

    if field_key == "basics.age":
        return derive_age_from_birthdate(_basics(profile).get("basics.birth_date"))

    if field_key.endswith(".date_range"):
        if not records:
            return None
        section = field_key.split(".", 1)[0]  # 记录键=完整 key（work.start_date / project.start_date / …）
        content = records[0].content_json or {}
        start = _parse_date(content.get(f"{section}.start_date"))
        end_text = str(content.get(f"{section}.end_date") or "").strip()
        if start is None:
            return None
        if end_text in ("", "present", "至今", "now"):
            return f"{start.isoformat()} ~ 至今"
        end = _parse_date(end_text)
        if end is None:
            return None
        return f"{start.isoformat()} ~ {end.isoformat()}"

    if field_key in ("basics.highest_education", "basics.graduate_school", "basics.graduate_major"):
        # T25：最高学历=当前最高学历（含在读：在读层次最高优先）；毕业院校/专业保持
        # 「毕业」口径（毕业语义派生，不随在读记录走）。
        if field_key == "basics.highest_education":
            record = _highest_current_record(records)
        else:
            record = _highest_graduated_record(records)
        if record is None:
            return None
        content = record.content_json or {}
        if field_key == "basics.highest_education":
            return content.get("education.education_level") or None
        if field_key == "basics.graduate_school":
            return content.get("education.school_name") or None
        return content.get("education.major") or None

    if field_key == "basics.graduation_date":
        # T38（2026-11-30 智联银联模板个人信息页「毕业时间」）：个人信息表单的毕业时间
        # = 预计取得毕业证时间——在读最高记录的 education.end_date；无在读记录回退最高
        # 已毕业记录（毕业口径，与 T25 毕业院校/专业同源）。无教育记录 → None（missing，
        # 不编造）。目录 1.3.17 登记 derivation=derive_graduation_date_from_education。
        record = _highest_current_record(records) or _highest_graduated_record(records)
        if record is None:
            return None
        return (record.content_json or {}).get("education.end_date") or None

    if field_key == "education.has_makeup_exam":
        # T13（2026-11-06 智联真站「是否有补考情况」下拉 是/否）：目录无独立布尔事实，
        # 由同记录挂科数派生。record 取确定性默认记录（与 pipeline._default_record 同源）；
        # 无教育记录时无依据 → None（调用方按 missing 处理，不编造）。
        record = default_record_for_section("education", records)
        if record is None:
            return None
        failed = _as_int((record.content_json or {}).get("education.failed_courses_count"))
        return bool(failed)  # 0/缺省(None) → False；>0 → True

    if field_key == "work.has_experience":
        # T19（2026-11-10 智联 CC120896810 实测「是否有实习/工作经历」下拉 是/否）：
        # 申请级闸门题，由资料派生——work 或 internship 任一区段有记录 → True（页面填
        # 「是」），两区段均无记录 → False（页面填「否」）。资料记录即事实来源，不编造；
        # 存在性判定恒有答案（不返回 None），False 也须进入既有布尔转换（True/False→是/否）。
        return any(r.section in ("work", "internship") for r in records)

    if field_key == "basics.is_chinese_nationality":
        # T24（2026-11-11 智联 CC424774210 实测「国籍是否为中国」下拉 是/否）：
        # 申请级闸门题，由 basics.nationality 派生——值含「中国」→ True（页面填「是」），
        # 不含（含缺省）→ False（页面填「否」）。profile 取值与 basics.age 同源
        # （basics_json 完整 key）；与 work.has_experience 同款「资料派生布尔」，
        # 恒有答案（不返回 None），False 也须进入既有布尔转换（True/False→是/否）。
        return "中国" in str(_basics(profile).get("basics.nationality") or "")

    if field_key == "education.has_overseas_study_experience":
        # T24（2026-11-11 智联 CC424774210 实测「是否有海外学习经历」下拉 是/否）：
        # 申请级闸门题（申请级汇总口径，与记录级 is_overseas_study「本段」区分），
        # 由教育记录派生——任一记录的 is_overseas_study/is_overseas_school/is_overseas
        # 真值 → True，全部缺失或假 → False。教育记录是海外标记的事实来源，不编造；
        # 存在性判定恒有答案（不返回 None），False 也须进入既有布尔转换。
        return any(
            (r.content_json or {}).get(flag)
            for r in records
            if r.section == "education"
            for flag in (
                "education.is_overseas_study",
                "education.is_overseas_school",
                "education.is_overseas",
            )
        )

    return None


def derive_has_referee(record: ResumeRecord | None) -> bool | None:
    """T28（2026-11-11 智联 CC424774210 实测「是否有证明人」下拉 是/否）：经历卡闸门题，
    派生域是单条经历记录而非全区段（与 work.has_experience 的跨区段存在性判定不同）。

    绑定（或默认）记录即事实来源，不编造：记录为 None → None（调用方按 missing 处理）；
    记录 content_json 中 work.referee_name 或 internship.referee_name 任一非空
    （strip 后非空字符串）→ True（页面填「是」）；记录存在但两个键都空 → False
    （页面填「否」——False 亦是答案，调用方须让它进入既有布尔转换 True/False→是/否）。
    只看证明人姓名（不看职务/电话）：站点闸门题答「是」后展开的明细以姓名为锚。
    """
    if record is None:
        return None
    content = record.content_json or {}
    for key in ("work.referee_name", "internship.referee_name"):
        value = content.get(key)
        if isinstance(value, str) and value.strip():
            return True
    return False


def default_record_for_section(section: str, records: list[ResumeRecord]) -> ResumeRecord | None:
    """P2.2 无组绑定时记录区段字段的默认取值记录（确定性，P2.3 由 group_bindings 替代）。

    education：有在读记录（education_status=在读）→ 在读中层次最高者优先（T25
    2026-11-11 智联 CC424774210 实测：在读用户网申教育信息主体就是在读记录——预计
    毕业时间/在读学历等取在读记录；并列取 sort_order 第一），无在读 → 维持毕业且
    层次最高（毕业用户行为不变）；其余区段按 sort_order 取第一条。
    """
    if section == "education":
        return _highest_current_record(records)
    section_records = sorted(
        (r for r in records if r.section == section), key=lambda r: r.sort_order or 0
    )
    return section_records[0] if section_records else None


def summarize_club_activities(records: list[ResumeRecord]) -> str | None:
    return club_summary(records)[0]


def _award_rows(records):
    for entry in sorted((r for r in records if r.section == "awards"), key=lambda r: r.sort_order):
        data = entry.content_json or {}
        parts = [str(data.get("awards." + key) or "").strip() for key in
                 ("award_date", "award_name", "award_level", "award_grade", "issuer")]
        if parts[1]:
            yield parts


def numbered_awards(records) -> str | None:
    """51job 编号格式。保留资料中的日期精度，不推断缺失的日期和处分。"""
    lines = []
    for index, (date, name, *details) in enumerate(_award_rows(records), 1):
        stamp = date.replace("-", ".").replace("/", ".") + " " if date else ""
        extra = "、".join(dict.fromkeys(s for s in details if s and s != name))
        verb = "" if name.startswith(("获", "荣获")) else "获得"
        lines.append(f"{index}. {stamp}{verb}{name}" + (f"（{extra}）" if extra else ""))
    return "\n".join(lines) or None
