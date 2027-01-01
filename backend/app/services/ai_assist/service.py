"""Authorise each review against a real plan. Never perform a fill or create aliases here."""
from collections import deque
from threading import Lock
from time import monotonic

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.catalog import load_catalog
from app.models import FillSession, ResumeProfile
from app.schemas.assist import AssistRequest, AssistResponse
from app.schemas.fill import FillResolveResponse
from app.security import utcnow

from .deepseek import Matcher, ProviderError
from .policy import allowed_site, permitted_keys, safe_label


class Gate:
    """Bounded, process-local admission for the single-worker deployment."""

    def __init__(self):
        self.lock = Lock()
        self.active = set()
        self.starts = deque(maxlen=60)
        self.cache = {}

    def call(self, key, invoke):
        user = key[0]
        now = monotonic()
        with self.lock:
            self.cache = {k: v for k, v in self.cache.items() if v[0] > now}
            if key in self.cache:
                return self.cache[key][1]
            while self.starts and self.starts[0][1] <= now - 60:
                self.starts.popleft()
            if (user in self.active or len(self.active) >= 4 or len(self.starts) >= 60
                    or sum(uid == user for uid, _ in self.starts) >= 6):
                raise HTTPException(429, "AI 解析正在进行或请求过于频繁，请稍后再试。")
            self.active.add(user)
            self.starts.append((user, now))
        try:
            result = invoke()
            with self.lock:
                self.cache[key] = (monotonic() + 60, result)
            return result
        finally:
            with self.lock:
                self.active.discard(user)


gate = Gate()


def _review(db: Session, uid: str, body: AssistRequest):
    row = db.execute(
        select(FillSession.summary_json, FillSession.profile_revision, ResumeProfile.revision,
               FillSession.adapter_id, FillSession.host_hint)
        .join(ResumeProfile, ResumeProfile.id == FillSession.profile_id)
        .where(FillSession.id == body.session_id, FillSession.user_id == uid,
               FillSession.profile_id == body.profile_id, ResumeProfile.user_id == uid)
    ).one_or_none()
    if row is None:
        raise HTTPException(404, "找不到当前匹配方案")
    try:
        snapshot = FillResolveResponse.model_validate_json(row[0] or "{}")
    except ValueError:
        raise HTTPException(409, "方案不可用，请再次解析。") from None
    plan = snapshot.assist
    if plan and not allowed_site(row.adapter_id, row.host_hint, plan.form_revision):
        raise HTTPException(404, "找不到当前匹配方案")
    if (not plan or snapshot.session_id != body.session_id or row[1] != row[2]
            or row[1] != snapshot.profile_revision or snapshot.expires_at <= utcnow()
            or body.form_revision != plan.form_revision):
        raise HTTPException(409, "方案已过期或档案已变化，请再次解析。")
    selected = set(body.field_ids)
    targets = [t for t in plan.fields if t.field_id in selected]
    if len(selected) != len(body.field_ids) or len(targets) != len(selected):
        raise HTTPException(422, "只能选择当前方案内可辅助的字段")
    return plan.section, snapshot, targets


def suggest(db: Session, uid: str, body: AssistRequest, matcher: Matcher) -> AssistResponse:
    section, snapshot, targets = _review(db, uid, body)
    catalog = {f["key"]: f for s in load_catalog()["sections"] for f in s["fields"]}
    items = {item.field_id: item for item in snapshot.results}
    for target in targets:
        item = items.get(target.field_id)
        allowed = set(permitted_keys(section, target.control, catalog))
        if item and item.status == "ambiguous":
            allowed.intersection_update(c.field_key for c in item.candidates or [])
        if (not item or item.status not in ("missing", "ambiguous") or item.missing_field_key
                or safe_label(target.label) != target.label or not target.keys or not allowed.issuperset(target.keys)):
            raise HTTPException(409, "字段目录或候选已变化，请再次解析。")
    # End the read transaction before potentially slow external I/O. Recheck after it.
    db.rollback()
    key = (uid, body.session_id, tuple(t.field_id for t in targets))
    try:
        choices = gate.call(key, lambda: matcher.suggest(section, targets, catalog))
    except ProviderError as exc:
        raise HTTPException(503, str(exc)) from None
    _review(db, uid, body)
    return AssistResponse(session_id=body.session_id, profile_revision=snapshot.profile_revision, suggestions=choices)
