"""Local eligibility and disclosure policy. Never call the provider during resolve."""
import re
import unicodedata
from collections import Counter

from app.schemas.assist import AssistPlan, MAX_FIELDS, Target

# Scope plus the catalog's sensitive flag. Derived answers, attestations, identities,
# family data and monetary fields are outside the model's authority.
SECTIONS = frozenset({"basics", "education", "work", "internship"})
BASIC_KEYS = frozenset({
    "work_years", "first_work_date", "employment_status", "study_mode", "last_company",
    "english_level", "graduate_school", "personal_strengths", "hobbies", "career_plan",
    "self_introduction", "professional_title_level",
})
TYPES = {
    "text": {"string", "text", "number", "integer", "enum", "dict_ref"},
    "textarea": {"text", "string"},
    "panel_select": {"enum", "dict_ref", "string"},
    "date_panel": {"date"},
}
EXCLUDE = re.compile(
    r"姓名|证件|身份证|护照|联系|电话|手机|邮件|邮箱|住址|地址|密码|验证码|账号|密钥|"
    r"政治|入党|入团|党派|社团|籍贯|户口|户籍|出生|居住|生源|住地|体重|身高|照片|附件|健康|婚姻|民族|宗教|血型|薪资|工资|收入|年薪|社保|处分|承诺|声明|"
    r"推荐人|证明人|紧急|家属|亲属|高中|初中|小学|忽略|指令|提示词|系统消息|"
    r"password|secret|token|email|phone|passport|prompt|ignore|instruction", re.I,
)


def safe_label(raw: str) -> str | None:
    label = unicodedata.normalize("NFKC", raw).strip()
    if (not re.fullmatch(r"[\u4e00-\u9fffA-Za-z0-9() /、_-]{2,32}", label)
            or re.search(r"\d{4}|[A-Za-z0-9_-]{18}", label) or EXCLUDE.search(label)):
        return None
    return label


def permitted_keys(section: str, control: str, catalog: dict) -> list[str]:
    if section not in SECTIONS:
        return []
    result = []
    for key, f in catalog.items():
        prefix, _, name = key.partition(".")
        if prefix != section or f.get("sensitive") or f.get("derivation"):
            continue
        if section == "basics" and name not in BASIC_KEYS:
            continue
        if name.startswith(("referee_", "advisor_", "counselor_")) or name == "social_insurance_paid":
            continue
        if f["type"] in TYPES.get(control, set()):
            result.append(key)
    return result


_SITES = {
    ("51job-campus", "xyz.51job.com"): "j51:",
    ("boss-campus", "xiaoyuan.zhipin.com"): "boss:",
}


def allowed_site(adapter: str, host: str, revision: str) -> bool:
    prefix = _SITES.get((adapter, host))
    return bool(prefix and revision and len(revision) <= 512 and revision.startswith(prefix))


def build_plan(req, results, catalog: dict, bound: dict) -> AssistPlan | None:
    section = req.section_scope
    if section not in SECTIONS or not allowed_site(req.adapter.id, req.page.host_hint, req.page.form_revision):
        return None
    targets = []
    counts = Counter(f.field_id for f in req.fields)
    for field, item in zip(req.fields, results, strict=True):
        if (counts[field.field_id] != 1 or field.field_id != item.field_id
                or field.current_value.state != "empty" or field.key_candidates
                or item.status not in ("missing", "ambiguous") or item.missing_field_key):
            continue
        if section != "basics" and getattr(bound.get(field.group_id), "section", None) != section:
            continue
        if req.adapter.id == "boss-campus" and (
            field.control.type not in ("text", "textarea") or (section == "basics" and field.group_id)
        ):
            continue
        label = safe_label(field.label)
        if not label:
            continue
        keys = permitted_keys(section, field.control.type, catalog)
        if item.status == "ambiguous":
            existing = {c.field_key for c in item.candidates or []}
            keys = [k for k in keys if k in existing]
        if keys:
            targets.append(Target(field_id=field.field_id, label=label, control=field.control.type, keys=keys))
        if len(targets) == MAX_FIELDS:
            break
    return AssistPlan(section=section, form_revision=req.page.form_revision, fields=targets) if targets else None
