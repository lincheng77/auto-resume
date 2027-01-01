"""Exercise HTTP routing against a fresh in-memory database. No server, real user or provider."""
import asyncio
import hashlib
import json
import sys
import unittest
from unittest.mock import patch
from datetime import timedelta
from pathlib import Path

from sqlalchemy import DefaultClause, MetaData, create_engine, text
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.config import Settings
from app.db import Base, get_db
from app.main import app
from app.models import AuthSession, FillSession, ResumeProfile, ResumeRecord, User
from app.security import utcnow


class BoundaryTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
        self.addCleanup(engine.dispose)
        metadata = MetaData()
        for source in Base.metadata.sorted_tables:
            table = source.to_metadata(metadata)
            if "updated_at" in table.c:
                table.c.updated_at.server_default = DefaultClause(text("CURRENT_TIMESTAMP"))
        metadata.create_all(engine)
        self.engine = engine

        def database():
            with Session(engine, expire_on_commit=False, autoflush=False) as db:
                yield db

        app.dependency_overrides[get_db] = database
        self.addCleanup(app.dependency_overrides.clear)
        with Session(engine) as db:
            for uid in ["one", "two"]:
                db.add(User(id=uid, username=uid, password_hash="unused"))
                for kind in ["web", "ext"]:
                    digest = hashlib.sha256((kind + uid).encode()).hexdigest()
                    db.add(AuthSession(user_id=uid, kind=kind, token_hash=digest,
                                       expires_at=utcnow() + timedelta(hours=1)))
                db.add(ResumeProfile(id=uid, name=uid, user_id=uid, revision=1,
                                     basics_json={"basics.full_name": "private"}))
                for i in range(2):
                    db.add(ResumeRecord(id=uid + str(i), section="work", profile_id=uid, sort_order=i,
                                        content_json={"work.company_name": uid + str(i),
                                                      "work.work_description": "private"}))
            db.add(ResumeProfile(id="alternate", name="another", user_id="one", revision=1))
            db.commit()

    def call(self, endpoint, body=None, *, method=None, web=None, ext=None, status=200):
        path, _, query = endpoint.partition("?")
        headers = [(b"content-type", b"application/json")]
        if web:
            headers.append((b"cookie", ("ar_sid=web" + web).encode()))
        if ext:
            headers.append((b"authorization", ("Bearer ext" + ext).encode()))
        scope = dict(type="http", http_version="1.1", scheme="http", path="/api/v1" + path,
                     method=method or ("POST" if body is not None else "GET"),
                     headers=headers, query_string=query.encode(), root_path="")
        events = []

        async def receive():
            return {"type": "http.request", "body": json.dumps(body).encode(), "more_body": False}

        async def send(event):
            events.append(event)

        asyncio.run(app(scope, receive, send))
        data = b"".join(e.get("body", b"") for e in events)
        self.assertEqual(events[0]["status"], status, (endpoint, data[:300]))
        return json.loads(data) if data else None

    def request(self):
        return dict(request_id="example-input", profile_id="one", page={"form_revision": "test"},
                    groups=[dict(group_id="group", bound_record_id="one0", section_candidates=["work"])],
                    fields=[dict(field_id="f", label="岗位", group_id="group", key_candidates=["work.position"],
                                 current_value={"state": "empty"}, control={"type": "text"})])

    def plan(self):
        plan = self.call("/fill/resolve", self.request(), ext="one")
        self.assertTrue(plan["results"][0]["prompt_to_profile"])
        return dict(session_id=plan["session_id"], profile_id="one", form_revision="test")

    def test_shortening_roundtrip_is_bound_to_resolved_field_and_extension(self):
        settings = Settings(_env_file=None, DEEPSEEK_API_KEY="", local_ai_host="host.docker.internal",
                            local_ai_model="demo")
        self.call("/profiles/one/records", dict(section="campus", expected_revision=1, content={
            "campus.organization_name": "科幻俱乐部", "campus.content": "负责征文和作品展览。协助组织读者交流。",
        }), web="one", status=201)
        req = dict(request_id="shorten-roundtrip", profile_id="one", adapter={"id": "boss-campus"},
                   page={"host_hint": "xiaoyuan.zhipin.com", "form_revision": "boss:act"},
                   section_scope="basics", groups=[], fields=[dict(field_id="f", label="社团活动",
                   key_candidates=["basics.club_activities_summary"], current_value={"state": "empty"},
                   control={"type": "textarea", "max_length": 15})])
        with patch("app.services.ai_assist.shortening.get_settings", return_value=settings), \
                patch("app.services.ai_assist.shortening._local_reply") as invoke:
            invoke.return_value = json.dumps({"choices": [{"finish_reason": "stop", "message":
                {"content": json.dumps({"parts": ["科幻俱乐部：组织征文"]})}}]}).encode()
            plan = self.call("/fill/resolve", req, ext="one")
            self.assertEqual(plan["results"][0]["shortening"]["providers"], ["local"])
            body = dict(profile_id="one", session_id=plan["session_id"], profile_revision=2,
                        field_id="f", form_revision="boss:act", provider="local", limit=15, consent=True)
            self.call("/fill/shorten", body, web="one", status=401)
            self.call("/fill/shorten", body, ext="two", status=404)
            self.call("/fill/shorten", dict(body, text="arbitrary"), ext="one", status=422)
            self.call("/fill/shorten", dict(body, provider="deepseek"), ext="one", status=409)
            invoke.assert_not_called()
            draft = self.call("/fill/shorten", body, ext="one")
            self.assertEqual(draft["text"], "科幻俱乐部：组织征文")
            invoke.assert_called_once()
            self.assertEqual(self.call("/profiles/one", web="one")["revision"], 2)

    def test_school_names_stay_on_one_record(self):
        url = "/profiles/one/records"
        key = "education.school_aliases"
        content = {"education.school_name": "南岛学院", key: [" 南岛 学院 ", "旧港 学院", "旧港学院", "海湾学校"],
                   "education.major": "private"}
        created = self.call(url, dict(section="education", expected_revision=1, content=content), web="one", status=201)
        self.assertEqual(created["content"][key], ["旧港 学院", "海湾学校"])
        summary = self.call("/fill" + url, ext="one")
        self.assertEqual(next(r for r in summary if r["id"] == created["id"])["content"],
                         {"education.school_name": "南岛学院", key: ["旧港 学院", "海湾学校"]})
        self.call("/fill" + url, ext="two", status=404)
        self.assertNotIn(key, str(self.call("/fill/profiles/alternate/records", ext="one")))
        data = self.call("/profiles/one/export", web="one")
        report = self.call("/profiles/import", dict(mode="merge", target_profile_id="one", data=data, dry_run=True), web="one")
        self.assertNotIn(key, report["unknown_keys"])
        self.assertEqual(report["will_create_records"], 0)
        patch = url + "/" + created["id"]
        for bad in ["text", ["school|other"], [None], ["z" * 201], list(map(str, range(11)))]:
            self.call(patch, dict(expected_revision=2, content={**content, key: bad}), method="PATCH", web="one", status=422)
        self.call(url, dict(section="work", expected_revision=2, content=content), web="one", status=422)
        self.call(patch, dict(content={**content, key: []}, expected_revision=2), method="PATCH", web="one")
        self.assertNotIn(key, str(self.call("/fill" + url, ext="one")))

    def test_account_provisioning_and_private_aliases(self):
        from app.create_user import create_user
        from app.services.aliases import effective_aliases
        from app.security import verify_password
        from sqlalchemy import select
        from secrets import token_urlsafe

        password = token_urlsafe(18)
        with Session(self.engine) as db:
            create_user(db, "new", password)
            with self.assertRaises(ValueError):
                create_user(db, "new", token_urlsafe(18))
            row = db.scalar(select(User).where(User.username == "new"))
            self.assertTrue(verify_password(password, row.password_hash))
            self.assertFalse(db.scalar(select(ResumeProfile).where(ResumeProfile.user_id == row.id)))
        body = {"alias": "项目联系代号", "field_key": "work.position"}
        self.call("/field-aliases", body, web="one", status=201)
        with Session(self.engine) as db:
            for uid, expected in [("one", True), ("two", False)]:
                aliases = effective_aliases(db, uid, "generic")
                self.assertEqual(body["alias"] in aliases.get(body["field_key"], []), expected)

    def test_extension_approval_and_single_use(self):
        from app.services.auth_ext import _pkce_challenge
        from secrets import token_urlsafe
        verifier, state = token_urlsafe(48), token_urlsafe(24)
        request = self.call("/auth/ext/start", {"state": state, "code_challenge": _pkce_challenge(verifier)})
        body = dict(request, state=state, expected_user_id="one")
        self.call("/auth/ext/approve", body, web="two", status=409)
        self.call("/auth/ext/approve", dict(body, state="different"), web="one", status=400)
        code = self.call("/auth/ext/approve", body, web="one")
        self.call("/auth/ext/approve", body, web="one", status=409)
        exchange = dict(request, code_verifier=verifier, **code)
        self.assertIn("token", self.call("/auth/ext/token", exchange))
        self.call("/auth/ext/token", exchange, status=409)

    def test_reader_is_bearer_only_and_minimal(self):
        self.call("/fill/profiles", web="two", status=401)
        self.call("/fill/profiles", ext="invalid", web="two", status=401)
        self.call("/profiles", ext="one", status=401)
        brief = self.call("/fill/profiles", ext="two", web="one")
        self.assertEqual(brief, [dict(id="two", name="two", is_default=False)])
        rows = self.call("/fill/profiles/two/records", ext="two", web="one")
        self.assertEqual([r["content"] for r in rows], [{"work.company_name": "two0"}, {"work.company_name": "two1"}])
        self.call("/fill/profiles/one/records", ext="two", web="one", status=404)
        self.call("/profiles/one/export", web="two", status=404)

    def test_no_substitution_for_invalid_binding(self):
        for rid in ["two0", "absent"]:
            req = self.request()
            req["groups"][0]["bound_record_id"] = rid
            self.call("/fill/resolve", req, ext="one", status=409)
        req = self.request()
        req["fields"] *= 2
        self.call("/fill/resolve", req, ext="one", status=422)

    def test_guard_ownership_form_and_payload_replay(self):
        scope = self.plan()
        self.call("/fill/check", scope, ext="one")
        self.call("/fill/check", scope, ext="two", web="one", status=404)
        self.call("/fill/check", dict(scope, profile_id="alternate"), ext="one", status=404)
        self.call("/fill/check", dict(scope, form_revision="other"), ext="one", status=409)
        self.assertEqual(scope, self.plan())
        changed = self.request()
        changed["groups"][0]["bound_record_id"] = "one1"
        self.call("/fill/resolve", changed, ext="one", status=409)

    def test_addition_bound_to_session_record_and_missing_key(self):
        scope = self.plan()
        add = dict(scope, field_id="f", field_key="work.position", record_id="one0", value="editor")
        for rid in [None, "two0", "one1"]:
            self.call("/fill/save-field", dict(add, record_id=rid), ext="one", status=409)
        self.call("/fill/save-field", dict(add, field_key="work.company_name"), ext="one", status=422)
        self.call("/fill/save-field", add, ext="two", status=404)
        for _ in range(2):
            self.assertEqual(self.call("/fill/save-field", add, ext="one")["revision"], 2)
        self.call("/fill/check", scope, ext="one")
        self.call("/fill/save-field", dict(add, value="changed"), ext="one", status=409)
        self.call("/fill/resolve", self.request(), ext="one", status=409)
        self.call("/profiles/one/records/one1", dict(content={}, expected_revision=2), method="PATCH", web="one")
        self.call("/fill/check", scope, ext="one", status=409)
        self.call("/fill/save-field", add, ext="one", status=409)

    def test_explicit_none_reused_only_on_the_confirmed_education(self):
        def add_education(rev):
            return self.call("/profiles/one/records", dict(section="education", expected_revision=rev,
                content={"education.is_overseas_study": False}), web="one", status=201)["id"]

        first, second = add_education(1), add_education(2)
        key = "education.overseas_work_study"

        def match(rid, request_id):
            return self.call("/fill/resolve", dict(request_id="overseas-" + request_id, profile_id="one",
                adapter={"id": "boss-campus"}, section_scope="education",
                page={"host_hint": "xiaoyuan.zhipin.com", "form_revision": "boss:ed"},
                groups=[dict(group_id="ed", section_candidates=["education"], bound_record_id=rid, index=1)],
                fields=[dict(field_id="summary", label="海外工作/学习经历", key_candidates=[key],
                    group_id="ed", current_value={"state": "empty"}, control={"type": "textarea"})]), ext="one")

        plan = match(second, "before")
        self.assertTrue(plan["results"][0]["prompt_to_profile"])
        self.assertEqual(plan["results"][0]["missing_cause"], "no_value")
        save = dict(profile_id="one", session_id=plan["session_id"], form_revision="boss:ed",
                    field_id="summary", field_key=key, value="无", record_id=second)
        self.call("/fill/save-field", dict(save, record_id=first), ext="one", status=409)
        self.call("/fill/save-field", save, ext="two", status=404)
        self.assertEqual(self.call("/fill/save-field", save, ext="one")["revision"], 4)
        after = match(second, "after")["results"][0]
        self.assertEqual((after["value"]["value"], after["source"]["record_id"]), ("无", second))
        self.assertEqual(match(first, "sibling")["results"][0]["status"], "missing")

    def test_campus_review_requires_own_web_session_and_separate_save(self):
        route = "/profiles/one/records"
        name = "校园器乐交流社"
        content = {"campus.organization_name": name, "campus.content": "local only"}
        row = self.call(route, dict(section="campus", content=content, expected_revision=1),
                        web="one", status=201)
        self.assertEqual(row["club_review"], {"status": "pending", "ai_available": True})
        entry = route + "/" + row["id"]
        endpoint = entry + "/club-suggestion"
        body = dict(expected_revision=2, confirmed_name=name, consent=True)
        with patch("app.routers.profiles.get_settings"), patch("app.routers.profiles.DeepSeekMatcher") as client:
            suggest = client.return_value.suggest_club
            suggest.return_value = {"category": "club"}
            self.call(endpoint, body, status=401)
            self.call(endpoint, body, ext="one", status=401)
            self.call(endpoint, body, web="two", status=404)
            self.call(endpoint.replace("/one/", "/alternate/"), body, web="one", status=404)
            self.call(endpoint, dict(body, consent=False), web="one", status=422)
            self.call(endpoint, dict(body, confirmed_name="替换名称"), web="one", status=409)
            suggest.assert_not_called()
            self.assertEqual(self.call(endpoint, body, web="one"), {"category": "club"})
            suggest.assert_called_once_with(name)
            unchanged, = self.call(route + "?section=campus", web="one")
            self.assertEqual(unchanged["content"], content)
            updated = self.call(entry, dict(expected_revision=2, content={**content, "campus.is_club": False}),
                                method="PATCH", web="one")
            self.assertEqual(updated["club_review"], {"status": "excluded", "ai_available": False})
            self.call(endpoint, body, web="one", status=409)
            self.call(endpoint, dict(body, expected_revision=3), web="one", status=422)
            suggest.assert_called_once()

    def test_record_mutations_and_atomic_section_order(self):
        scope = self.plan()
        route = "/profiles/one/records"
        change = dict(expected_revision=1, section="work", content={})
        self.call(route, change, web="two", status=404)
        self.call(route, change, web="one", status=201)
        self.call("/fill/check", scope, ext="one", status=409)
        self.call(route, change, web="one", status=409)
        self.call(route + "/one1?expected_revision=2", method="DELETE", web="one", status=204)
        order = dict(section="work", expected_revision=3)
        for ids in [["one0", "two0"], ["one0", "one0"]]:
            self.call(route + "/reorder", dict(order, record_ids=ids), web="one", status=409)
        ids = [r["id"] for r in self.call(route, web="one")]
        self.assertEqual(len(ids), 2)
        moved = self.call(route + "/reorder", dict(order, record_ids=ids[::-1]), web="one")
        self.assertEqual(moved["revision"], 4)
        self.assertEqual([r["id"] for r in self.call(route, web="one")], ids[::-1])

    def test_unconfirmed_negative_answer_and_explicit_fact(self):
        req = self.request()
        req["groups"] = []
        req["fields"] = [
            dict(field_id=key, label="", key_candidates=[key],
                 control={"type": "select"}, current_value={"state": "empty"})
            for key in ("basics.is_chinese_nationality", "work.has_experience")
        ]
        negative, positive = self.call("/fill/resolve", req, ext="one")["results"]
        self.assertTrue(negative["requires_confirmation"])
        self.assertTrue(negative["review_reason"])
        self.assertFalse(positive["requires_confirmation"])

    def test_option_ranking_and_ties(self):
        from app.schemas.fill import OptionItem
        from app.services.resolver.converting import _match_option, _parse_date

        options = [OptionItem(value="a", label="设计（平面）"), OptionItem(value="b", label="设计（交互）")]
        for order in (options, options[::-1]):
            self.assertIsNone(_match_option(order, "设计"))
            self.assertEqual(_match_option(order, "设计（交互）"), "b")
            self.assertEqual(_match_option(order + [OptionItem(value="c", label="设计")], "设计"), "c")
        self.assertIsNone(_parse_date("2023年2月29日"))

    def test_report_redaction_and_expiry(self):
        scope = self.plan()
        body = dict(session_id=scope["session_id"], form_revision="test",
                    items=[dict(field_id="f", status="failed", reason="private-raw")],
                    user_added=[dict(field_key="work.position", value={"type": "string", "value": "private-raw"})])
        self.call("/fill/report", body, ext="two", status=404)
        self.call("/fill/report", dict(body, form_revision="bad"), ext="one", status=409)
        self.call("/fill/report", body, ext="one")
        with Session(self.engine) as db:
            row = db.get(FillSession, scope["session_id"])
            self.assertNotIn("private-raw", row.summary_json)
            data = json.loads(row.summary_json)
            data["expires_at"] = (utcnow() - timedelta(minutes=1)).isoformat()
            row.summary_json = json.dumps(data)
            db.commit()
        self.call("/fill/check", scope, ext="one", status=409)
        self.call("/fill/resolve", self.request(), ext="one", status=409)


if __name__ == "__main__":
    unittest.main()
