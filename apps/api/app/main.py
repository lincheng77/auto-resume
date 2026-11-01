from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.catalog import load_catalog
from app.config import get_settings
from app.routers import auth, catalog, health, profiles
from app.seed import ensure_admin

app = FastAPI(title="auto-resume API", version="0.1.0")

settings = get_settings()
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in settings.cors_origins.split(",") if o.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(health.router, prefix="/api/v1")
app.include_router(auth.router, prefix="/api/v1")
app.include_router(catalog.router, prefix="/api/v1")
app.include_router(profiles.router, prefix="/api/v1")


@app.on_event("startup")
def on_startup() -> None:
    load_catalog()  # 目录非法直接拒绝启动
    ensure_admin()
