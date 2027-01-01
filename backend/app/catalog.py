"""装载 backend/data/field-catalog.json。文档镜像见 docs/field-catalog-v1.json。

目录是版本化声明文件；本模块只读装载并做结构校验（key 唯一、前缀与分区一致、计数一致）。
"""
import json
from functools import lru_cache
from pathlib import Path

CATALOG_PATH = Path(__file__).resolve().parent.parent / "data" / "field-catalog.json"


class CatalogError(Exception):
    pass


def _validate(catalog: dict) -> None:
    sections = catalog.get("sections") or []
    if not sections:
        raise CatalogError("目录缺少 sections")
    seen_keys: set[str] = set()
    counts: dict[str, int] = {}
    for section in sections:
        sid = section.get("id", "")
        counts[sid] = len(section.get("fields") or [])
        for field in section.get("fields") or []:
            key = field.get("key", "")
            if key in seen_keys:
                raise CatalogError(f"字段 key 重复: {key}")
            if not key.startswith(f"{sid}."):
                raise CatalogError(f"字段 key 前缀与分区不符: {key} (section={sid})")
            for attr in ("aliases", "section_aliases"):
                names = field.get(attr, [])
                if not isinstance(names, list) or any(not isinstance(n, str) or not n.strip() for n in names):
                    raise CatalogError(f"{key}.{attr} 应为非空字符串组成的列表")
            common = {n.strip().casefold() for n in [field.get("label", ""), *field.get("aliases", [])]}
            if any(n.strip().casefold() in common for n in field.get("section_aliases", [])):
                raise CatalogError(f"{key} 的区段别名与标准名称或通用别名重复")
            seen_keys.add(key)
    declared = catalog.get("counts", {}).get("by_section", {})
    if declared and declared != counts:
        raise CatalogError(f"counts.by_section 与实际不一致: 实际={counts}")
    total = catalog.get("counts", {}).get("unique_fields_total")
    if total is not None and total != len(seen_keys):
        raise CatalogError(f"counts.unique_fields_total={total} 与实际={len(seen_keys)} 不一致")


@lru_cache
def load_catalog() -> dict:
    if not CATALOG_PATH.exists():
        raise CatalogError(f"字段目录文件不存在: {CATALOG_PATH}")
    catalog = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    _validate(catalog)
    return catalog
