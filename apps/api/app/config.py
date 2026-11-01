from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="APP_", env_file=".env", extra="ignore")

    # 显式别名：compose/migrate 统一用 DATABASE_URL 传入
    database_url: str = Field(
        default="mysql+pymysql://root@localhost/auto_resume",
        validation_alias="DATABASE_URL",
    )
    admin_username: str = "admin"
    admin_initial_password: str = ""
    session_ttl_hours: int = 24 * 7
    cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173"


@lru_cache
def get_settings() -> Settings:
    return Settings()
