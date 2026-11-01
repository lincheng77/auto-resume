"""表单协议 v1 的 Pydantic 模型（docs/form-protocol.md §1/§2/§3）。

契约源：协议文档；本文件与 TS 类型（apps/extension/src/messages.ts）都由协议派生，
三方不一致视为缺陷。schema_version = 1。
"""
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

# ---------------------------------------------------------------------------
# 匹配态 / 执行态枚举（两套状态正交，严禁混用）
# ---------------------------------------------------------------------------

MatchStatus = Literal["resolved", "missing", "ambiguous", "unsupported"]
FillStatus = Literal["filled", "skipped", "failed", "stale"]
MatchMethod = Literal["platform_alias", "exact_key", "alias", "semantic"]
Confidence = Literal["high", "medium", "low"]
ValueState = Literal["empty", "non_empty", "partial", "unknown"]


class OptionItem(BaseModel):
    value: str = ""
    label: str = ""


class ControlMeta(BaseModel):
    """协议 §1 fields[*].control：控件元信息（不含任何选择器/DOM）。"""

    type: str  # text|textarea|select|radio|checkbox|date|search_select|cascader|unknown...
    required: bool = False
    options: list[OptionItem] = Field(default_factory=list)  # select/radio/checkbox 必带
    options_truncated: bool = False  # 选项过多截断时置 true
    max_length: int | None = None
    placeholder: str | None = None


class CurrentValue(BaseModel):
    """只传已有值状态枚举，不传原值（协议 §5 隐私边界）。"""

    state: ValueState


class ResolveField(BaseModel):
    field_id: str = Field(min_length=1, max_length=64)
    group_id: str | None = None
    label: str = ""
    key_candidates: list[str] = Field(default_factory=list)  # 插件侧标准 key 候选（可信度递减）
    control: ControlMeta
    current_value: CurrentValue
    depends_on: list[str] = Field(default_factory=list)


class ResolveGroup(BaseModel):
    group_id: str = Field(min_length=1, max_length=64)
    section_candidates: list[str] = Field(default_factory=list)
    index: int = 0
    bound_record_id: str | None = None  # 用户确认绑定的资料记录（首轮可空）
    label_hint: str | None = None


class AdapterInfo(BaseModel):
    id: str = "generic"
    version: str = "0"


class ApplicationContext(BaseModel):
    """本次申请上下文（非全局事实）。未知字段放行但仅作透传展示。"""

    model_config = ConfigDict(extra="allow")

    company: str | None = None
    job_title: str | None = None


class PageMeta(BaseModel):
    host_hint: str = ""  # 仅注册域名，无路径无查询
    document_id: str = ""
    form_revision: str = ""
    application_context: ApplicationContext | None = None


class FillResolveRequest(BaseModel):
    schema_version: int = 1
    request_id: str = Field(min_length=8, max_length=64)  # UUIDv4，客户端生成，幂等键
    profile_id: str = Field(min_length=1, max_length=32)
    adapter: AdapterInfo = Field(default_factory=AdapterInfo)
    page: PageMeta = Field(default_factory=PageMeta)
    groups: list[ResolveGroup] = Field(default_factory=list)  # ≤50
    fields: list[ResolveField]  # ≤300


# ---------------------------------------------------------------------------
# resolve 响应
# ---------------------------------------------------------------------------


class ValueOut(BaseModel):
    type: Literal["string", "number", "boolean", "date", "region", "multi"]
    value: Any  # str | int | float | bool | list


class SourceInfo(BaseModel):
    field_key: str
    record_id: str | None = None  # 值来自哪条资料记录
    match_method: MatchMethod
    reason: str = ""


class CandidateItem(BaseModel):
    field_key: str
    value: ValueOut | None = None


class ResolveResultItem(BaseModel):
    field_id: str
    status: MatchStatus
    value: ValueOut | None = None
    source: SourceInfo | None = None
    reason: str | None = None
    confidence: Confidence | None = None  # 规则等级，非概率
    requires_confirmation: bool = False  # semantic 一律 true（P2.2 未实现 semantic）
    missing_field_key: str | None = None
    prompt_to_profile: bool = False  # 面板可引导"补到资料"或"仅本次"
    candidates: list[CandidateItem] | None = None  # ambiguous 时的候选


class GroupBinding(BaseModel):
    group_id: str
    record_id: str
    match_basis: str


class FillResolveResponse(BaseModel):
    schema_version: int = 1
    request_id: str
    profile_revision: int  # 匹配所用资料版本
    session_id: str  # fill_session ID
    expires_at: datetime  # 方案有效期（15 分钟）
    results: list[ResolveResultItem]
    group_bindings: list[GroupBinding] = Field(default_factory=list)  # P2.2 为空，P2.3 做绑定
    warnings: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# report 上报（§3）
# ---------------------------------------------------------------------------


class ReportItem(BaseModel):
    field_id: str
    status: FillStatus
    verified: bool = False  # filled 必须来自真实回读
    reason: str | None = None
    error_code: str | None = None


class UserAddedItem(BaseModel):
    field_key: str
    value: ValueOut
    saved_to_profile: bool = False


class FillReportRequest(BaseModel):
    schema_version: int = 1
    session_id: str = Field(min_length=1, max_length=32)
    form_revision: str | None = None  # 执行时的页面版本（≠resolve 时即 stale）
    items: list[ReportItem] = Field(default_factory=list)
    user_added: list[UserAddedItem] = Field(default_factory=list)


class FillReportResponse(BaseModel):
    ok: bool = True
    session_id: str
    stats: dict[str, int]
