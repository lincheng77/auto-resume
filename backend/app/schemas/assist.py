"""AI 辅助只返回字段映射。调用方不能提交提示词、网页原文或候选值。"""
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

Id = Annotated[str, Field(min_length=1, max_length=64)]
MAX_FIELDS = 12


class Target(BaseModel):
    field_id: Id
    label: str
    control: str
    keys: list[str]


class AssistPlan(BaseModel):
    section: str
    form_revision: str
    fields: list[Target]


class AssistRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    session_id: Id
    profile_id: Id
    form_revision: str = Field(min_length=1, max_length=512)
    field_ids: list[Id] = Field(min_length=1, max_length=MAX_FIELDS)


class Suggestion(BaseModel):
    field_id: Id
    field_key: str
    requires_confirmation: Literal[True] = True


class AssistResponse(BaseModel):
    session_id: str
    profile_revision: int
    suggestions: list[Suggestion]
