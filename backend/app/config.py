from functools import lru_cache

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="APP_", env_file=".env", extra="ignore")

    # 显式别名：compose/migrate 统一用 DATABASE_URL 传入
    database_url: str = Field(
        default="mysql+pymysql://root@localhost/auto_resume",
        validation_alias="DATABASE_URL",
    )
    deepseek_api_key: SecretStr = Field(default=SecretStr(""), validation_alias="DEEPSEEK_API_KEY")
    deepseek_model: str = Field(default="deepseek-flash", pattern=r"^deepseek-[a-z0-9.-]{1,48}$")
    deepseek_timeout: float = Field(default=12.0, ge=1, le=20)
    # Optional trusted OpenAI-compatible inference server, configured by the operator only.
    local_ai_host: str = ""
    local_ai_port: int = Field(default=8000, ge=1, le=65535)
    local_ai_model: str = ""
    local_ai_api_key: SecretStr = Field(default=SecretStr(""))
    admin_username: str = "admin"
    admin_initial_password: str = ""
    session_ttl_hours: int = 24 * 7
    cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173"


@lru_cache
def get_settings() -> Settings:
    return Settings()
