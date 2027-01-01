"""P3.2 离线单测（无 DB 依赖）：字段别名纯逻辑。

覆盖（任务书要求的三块 + matching 别名匹配）：
1. aliases.platform_aliases_enabled —— platform 范围生效判定（adapter.id 精确匹配，防串扰）；
2. aliases.merge_alias_maps —— 别名合并去重（目录 + global + platform + user 拼接口径）；
3. aliases.missing_seeds —— ensure_platform_seeds 的幂等判定（存在即跳过）；
4. matching.match_field / collect_candidates 的 extra_aliases —— DB 别名并入
   aliases 精确层与归一化层，None 时行为不变。

运行：`uv run --directory backend python scripts_offline/aliases_unit.py`（本地无 sqlalchemy/pydantic 也可跑：
sqlalchemy 缺失时打桩，app.models 一律打桩——纯函数不触 ORM，不建引擎不连库）。
输出逐项 PASS，结尾 ALL PASS。
"""
import sys
import types
from pathlib import Path

API_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(API_ROOT))


def _stub(name: str, **attrs) -> types.ModuleType:
    mod = types.ModuleType(name)
    for k, v in attrs.items():
        setattr(mod, k, v)
    sys.modules[name] = mod
    return mod


# app.services.aliases 顶层 import sqlalchemy / app.models；纯函数测试不触 ORM，
# app.models 一律打桩（避免 app.db 建引擎 / app.config 依赖 pydantic_settings）。
_stub("app.models", FieldAlias=type("FieldAlias", (), {}))
try:
    import sqlalchemy  # noqa: F401
except ModuleNotFoundError:
    _stub("sqlalchemy", and_=object(), or_=object(), select=object())
    _stub("sqlalchemy.orm", Session=type("Session", (), {}))

from app.services import aliases  # noqa: E402
from app.services.resolver import matching  # noqa: E402

results: list[tuple[str, bool, str]] = []


def check(name: str, actual, expect) -> None:
    ok = actual == expect
    results.append((name, ok, "" if ok else f"expect={expect!r} actual={actual!r}"))


# ---------- 1. platform 过滤条件 adapter.id 判定 ----------
check("platform: zhaopin-campus 命中", aliases.platform_aliases_enabled("zhaopin-campus"), True)
check("platform: generic 不生效", aliases.platform_aliases_enabled("generic"), False)
check("platform: 缺省 None 不生效", aliases.platform_aliases_enabled(None), False)
check("platform: 空串不生效", aliases.platform_aliases_enabled(""), False)
check("platform: 其他平台不生效", aliases.platform_aliases_enabled("boss"), False)
check("platform: 前缀相似不生效", aliases.platform_aliases_enabled("zhaopin"), False)
check("platform: 前缀超集不生效", aliases.platform_aliases_enabled("zhaopin-campus-x"), False)
check("platform: 参数化平台自匹配", aliases.platform_aliases_enabled("boss", platform="boss"), True)

# ---------- 2. aliases 合并去重 ----------
check(
    "merge: 目录+DB 拼接去重保序",
    aliases.merge_alias_maps(
        {"k": ["学校", "院校"]}, {"k": ["院校", "毕业院校", " "]}, None, {"k2": ["x"]}
    ),
    {"k": ["学校", "院校", "毕业院校"], "k2": ["x"]},
)
check("merge: 全空输入", aliases.merge_alias_maps({}, None, {}), {})
check("merge: 空白别名剔除", aliases.merge_alias_maps({"k": ["", "  ", "a"]}), {"k": ["a"]})
check("merge: 同 key 首见顺序保留", aliases.merge_alias_maps({"k": ["b", "a"]}, {"k": ["a", "c"]}), {"k": ["b", "a", "c"]})

# 目录内置别名（真实 field-catalog.json，只读文件不触 DB）
cat = aliases.catalog_aliases()
check(
    "catalog_aliases: 抽样（school_name / degree_cert_date）",
    [cat.get("education.school_name"), cat.get("education.degree_cert_date")],
    [
        ["学校", "院校", "毕业院校"],
        ["学位授予日期", "预计取得毕业证、学位证时间", "预计取得毕业证学位证时间", "毕业证学位证时间"],
    ],
)

# ---------- 3. ensure_platform_seeds 幂等判定 ----------
check("seeds: 契约锁定（docs §5 四条）", aliases.PLATFORM_SEEDS, [
    ("education.degree_cert_date", "最高学历证明落款时间"),
    ("education.degree_cert_date", "学历证明时间"),
    ("education.is_national_unified_admission", "最高学历是否统招"),
    ("basics.fertility_status", "生育状况"),
])
check("seeds: 空库全插入", aliases.missing_seeds(set()), aliases.PLATFORM_SEEDS)
check("seeds: 已存在全跳过", aliases.missing_seeds(set(aliases.PLATFORM_SEEDS)), [])
check(
    "seeds: 部分存在只插缺失",
    aliases.missing_seeds({("education.degree_cert_date", "最高学历证明落款时间")}),
    aliases.PLATFORM_SEEDS[1:],
)
check(
    "seeds: 库中多余行不影响判定",
    aliases.missing_seeds({("education.degree_cert_date", "别的别名")}),
    aliases.PLATFORM_SEEDS,
)

# ---------- 4. matching 的 extra_aliases ----------
CATALOG = {
    "sections": [
        {
            "id": "education",
            "fields": [
                {"key": "education.degree_cert_date", "label": "学历授予日期", "type": "date", "aliases": ["学位授予日期"]},
                {"key": "education.is_national_unified_admission", "label": "是否统招", "type": "boolean", "aliases": ["是否统一招生(统招)"]},
                {"key": "education.school_name", "label": "学校名称", "aliases": ["学校", "院校"]},
            ],
        },
        {"id": "basics", "fields": [{"key": "basics.fertility_status", "label": "生育状况", "type": "enum"}]},
    ]
}


def _field(label: str, key_candidates: list[str] | None = None):
    return types.SimpleNamespace(label=label, key_candidates=key_candidates or [])


EXTRA = {
    "education.degree_cert_date": ["最高学历证明落款时间", "学历证明时间"],
    "education.is_national_unified_admission": ["最高学历是否统招"],
    "basics.fertility_status": ["生育状况"],
}

# 4a. extra_aliases 命中 aliases 精确层（目录 aliases 不含该文本）
check(
    "match: extra 别名精确命中",
    matching.match_field(_field("最高学历证明落款时间"), CATALOG, EXTRA),
    ("education.degree_cert_date", "alias", "high"),
)
check(
    "match: 无 extra 时同标签不命中（向后兼容）",
    matching.match_field(_field("最高学历证明落款时间"), CATALOG),
    (None, "", ""),
)
check(
    "match: user 别名命中",
    matching.match_field(_field("我的统招标记"), CATALOG, {"education.is_national_unified_admission": ["我的统招标记"]}),
    ("education.is_national_unified_admission", "alias", "high"),
)

# 4b. extra 与目录 alias 重复 → 去重不产生假歧义
check(
    "match: extra 重复目录 alias 不歧义",
    matching.match_field(_field("学位授予日期"), CATALOG, {"education.degree_cert_date": ["学位授予日期"]}),
    ("education.degree_cert_date", "alias", "high"),
)
check(
    "match: extra 重复目录 alias 不歧义(user 别名)",
    matching.match_field(_field("学校"), CATALOG, {"education.school_name": ["学校"]}),
    ("education.school_name", "alias", "high"),
)

# 4c. extra 别名撞到多个 key → 同层歧义（collect_candidates 候选一致）
ambiguous_extra = {
    "education.school_name": ["统招"],
    "education.degree_cert_date": ["统招"],
}
check(
    "match: extra 撞多 key 歧义",
    matching.match_field(_field("统招"), CATALOG, ambiguous_extra),
    (None, "ambiguous", ""),
)
check(
    "collect: 歧义候选含全部命中 key",
    sorted(matching.collect_candidates(_field("统招"), CATALOG, ambiguous_extra)),
    ["education.degree_cert_date", "education.school_name"],
)

# 4d. extra 参与归一化层（去括注/全半角/空白），置信度 medium
check(
    "match: extra 归一化命中（括注折叠）",
    matching.match_field(_field("最高学历是否统招（必答）"), CATALOG, EXTRA),
    ("education.is_national_unified_admission", "alias", "medium"),
)
check(
    "match: extra 归一化命中（同义折叠 日期→时间）",
    matching.match_field(_field("学历证明日期"), CATALOG, EXTRA),
    ("education.degree_cert_date", "alias", "medium"),
)

# 4e. 层级次序不变：key_candidates 精确 > label 精确 > aliases 精确
check(
    "match: key_candidates 优先于 extra 别名",
    matching.match_field(_field("生育状况", ["basics.fertility_status"]), CATALOG, EXTRA),
    ("basics.fertility_status", "exact_key", "high"),
)
check(
    "match: label 精确优先于 extra 别名（异 key 同文本场景）",
    matching.match_field(_field("生育状况"), CATALOG, {"education.school_name": ["生育状况"]}),
    ("basics.fertility_status", "alias", "high"),
)

# 4f. 目录内不存在的 key 的 extra 别名被忽略（防御脏数据，不产出目录外 key）
check(
    "match: 目录外 key 的 extra 忽略",
    matching.match_field(_field("未知别名"), CATALOG, {"ghost.key": ["未知别名"]}),
    (None, "", ""),
)

# ---------- 汇总 ----------
failed = [r for r in results if not r[1]]
for name, ok, detail in results:
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
if failed:
    print("FAILED")
    sys.exit(1)
print("ALL PASS")
