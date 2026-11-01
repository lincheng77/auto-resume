from fastapi import APIRouter, HTTPException

from app.catalog import load_catalog

router = APIRouter(prefix="/field-catalog", tags=["field-catalog"])


def _catalog() -> dict:
    return load_catalog()


@router.get("/summary")
def summary() -> dict:
    c = _catalog()
    return {
        "catalog_version": c["catalog_version"],
        "counts": c["counts"],
        "sections": [
            {
                "id": s["id"],
                "name": s["name"],
                "repeatable": s["repeatable"],
                "field_count": len(s["fields"]),
            }
            for s in c["sections"]
        ],
    }


@router.get("/sections/{section_id}")
def section_detail(section_id: str) -> dict:
    for s in _catalog()["sections"]:
        if s["id"] == section_id:
            return s
    raise HTTPException(status_code=404, detail=f"分区不存在: {section_id}")
