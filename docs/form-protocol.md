# 表单协议 v1（fill protocol）

> P0 设计文档。本协议是插件 ↔ 后端的唯一契约；Pydantic 模型（`apps/api/app/schemas/form.py`）与前端 TS 类型都由本文件派生，三方不一致视为缺陷。
> 版本：`schema_version = 1`

## 0. 总原则

1. 插件上传的是**字段元信息**，不是页面：无 HTML、无 DOM 片段、无带查询参数的完整 URL。
2. 后端返回的是**值与解释**，不是脚本：无选择器、无 JS、无"操作指令"。
3. 两套状态正交，严禁混用：
   - **匹配态**（resolve 响应）：`resolved / missing / ambiguous / unsupported`
   - **执行态**（report 上报）：`filled / skipped / failed / stale`
4. 请求幂等：`request_id` 相同的 resolve 重试，后端返回同一结果，不产生重复 fill_session。

## 1. resolve 请求

`POST /api/v1/fill/resolve`（Authorization: Bearer 扩展令牌）

```jsonc
{
  "schema_version": 1,
  "request_id": "f81d4fae-7dec-11d0-a765-00a0c91e6bf6",   // UUIDv4，客户端生成，幂等键
  "profile_id": "prf_01hx...",                              // 使用的资料档案
  "adapter": {
    "id": "generic",                                        // "generic" | 平台适配器标识
    "version": "0.1.0"
  },
  "page": {
    "host_hint": "career.example.com",                      // 仅注册域名，无路径无查询
    "document_id": "doc_9f2c...",                           // 本次文档实例（跳转即变）
    "form_revision": "rev_3",                               // 页面结构指纹（重绘后递增）
    "application_context": {                                // 可选：本次申请上下文（非全局事实）
      "company": "示例公司",
      "job_title": "后端开发工程师"
    }
  },
  "groups": [                                               // 重复组（页面侧）
    {
      "group_id": "g_edu_1",
      "section_candidates": ["education"],                  // 解析器判定的分区候选
      "index": 1,                                           // 页面第几组
      "bound_record_id": "rec_01hx...",                     // 用户确认绑定的资料记录（首轮可空）
      "label_hint": "教育经历 1"
    }
  ],
  "fields": [
    {
      "field_id": "f_0001",                                 // 本次解析内唯一
      "group_id": "g_edu_1",                                // 属于哪个重复组（可空=独立字段）
      "label": "学校名称",
      "key_candidates": ["education.school_name"],          // 插件侧标准 key 候选（可信度递减）
      "control": {
        "type": "text",                                     // text|textarea|select|radio|checkbox|date|search_select|cascader|unknown
        "required": true,
        "options": [                                        // select/radio/checkbox 必带
          {"value": "1", "label": "本科"},
          {"value": "2", "label": "硕士"}
        ],
        "options_truncated": false,                         // 选项过多截断时置 true
        "max_length": 100,
        "placeholder": "请输入学校全称"
      },
      "current_value": {"state": "empty"},                  // empty | non_empty | partial | unknown
      "depends_on": ["f_0002"]                              // 级联上游字段
    }
  ]
}
```

**限制**（超出返回 413/422）：`fields ≤ 300`；`fields[*].options ≤ 200`（超出截断并标记）；请求体 ≤ 256 KB；`groups ≤ 50`。

## 2. resolve 响应

```jsonc
{
  "schema_version": 1,
  "request_id": "f81d4fae-...",                             // 回显
  "profile_revision": 17,                                   // 匹配所用资料版本
  "session_id": "fs_01hx...",                               // fill_session ID
  "expires_at": "2026-11-01T13:00:00Z",                     // 方案有效期
  "results": [
    {
      "field_id": "f_0001",
      "status": "resolved",
      "value": { "type": "string", "value": "郑州轻工业大学" },
      "source": {
        "field_key": "education.school_name",
        "record_id": "rec_01hx...",                         // 值来自哪条资料记录
        "match_method": "platform_alias | exact_key | alias | semantic",   // semantic 一律 requires_confirmation
        "reason": "命中平台字段映射 education.school_name"
      },
      "confidence": "high",                                 // high | medium | low（规则等级，非概率）
      "requires_confirmation": false
    },
    {
      "field_id": "f_0009",
      "status": "missing",
      "reason": "资料中无 [籍贯（省市）] 的值",
      "missing_field_key": "basics.native_place",
      "prompt_to_profile": true                             // 面板可引导"补到资料"或"仅本次"
    },
    {
      "field_id": "f_0010",
      "status": "ambiguous",
      "candidates": [
        {"field_key": "basics.current_salary_monthly", "value": {"type":"number","value":17000}},
        {"field_key": "basics.expected_salary_monthly", "value": {"type":"number","value":20000}}
      ],
      "reason": "标签「薪资」匹配到多个字段，需用户选择"
    },
    {
      "field_id": "f_0012",
      "status": "unsupported",
      "reason": "控件类型 cascader 暂不支持自动填写"
    }
  ],
  "group_bindings": [                                        // 后端建议的组↔记录绑定（待用户确认）
    {"group_id": "g_edu_1", "record_id": "rec_01hx...", "match_basis": "education, index 1 ↔ 最高学历在读"}
  ],
  "warnings": ["2 个字段选项列表被截断"]
}
```

### 状态语义（严格定义）

| 匹配态 | 含义 | 面板行为 |
|---|---|---|
| `resolved` | 唯一资料值 + 类型/枚举转换成功 | 预览待填；confidence=low 或 requires_confirmation 时需勾选 |
| `missing` | 字段可识别但资料无值 | 列入缺失清单，可现场补（仅本次/存资料） |
| `ambiguous` | 多个候选无法自动裁决 | 展示候选让用户选 |
| `unsupported` | 控件/结构超出当前支持矩阵 | 如实报告，转人工 |

**禁止**：用 `resolved` 表达"大概对"；日期精度不足时宁可 `missing`+reason，不虚构；无依据的性别/意向推断一律不做。

**边界状态裁定（P2.2 实现定稿）**：
- 匹配成功但枚举选项不含资料值 → `missing`，reason 建议码 `enum_no_match`（字段可识别、资料有值、但放不进该控件选项）。
- 标签完全未匹配到字段目录 → `missing` 且 `prompt_to_profile=false`（说明是目录外的字段，不是资料缺失）。
- report 的 revision 冲突路径（409）：resolve 请求当前不含期望资料版本，待 P2.3 引入 group_bindings 确认回传时一并对齐。

## 3. report 上报

`POST /api/v1/fill/report`（同一 session 的执行摘要）

```jsonc
{
  "schema_version": 1,
  "session_id": "fs_01hx...",
  "form_revision": "rev_3",                                  // 执行时的页面版本（≠resolve 时即 stale）
  "items": [
    {"field_id": "f_0001", "status": "filled",  "verified": true},
    {"field_id": "f_0003", "status": "skipped", "reason": "已有值，默认不覆盖"},
    {"field_id": "f_0005", "status": "failed",  "reason": "回读值与目标不一致", "error_code": "verify_mismatch"},
    {"field_id": "f_0007", "status": "stale",   "reason": "执行时字段已从 DOM 消失"}
  ],
  "user_added": [                                            // 用户现场补充
    {"field_key": "basics.native_place", "value": {"type":"region","value":"河南省/周口市"}, "saved_to_profile": true}
  ]
}
```

执行态语义：`filled`=已写入且回读一致（`verified` 必须来自真实回读，不可凭"没报错"）；`skipped`=策略性跳过（含已有值保护、用户取消）；`failed`=尝试但失败；`stale`=方案过期（页面变化）。`ReportItem.source`（P2.3）：`profile | derived | adhoc` 透传，标记值来源。

### 3.1 save-field（P2.3 新增，Bearer 扩展令牌）

`POST /api/v1/fill/save-field` `{profile_id, field_key, record_id|null, value}`——面板"存到资料"通道。规则：field_key 必须在字段目录（否则 422）；归属校验越权/不存在一律 404；basics/intention 写 profile JSON、记录区段写 record.content_json（**键=完整 field_key**，与编辑器 SchemaForm 存储约定一致；record_id 缺省取该区段确定性默认记录）；写后 bump profile.revision；返回 `{ok, revision}`。

### 3.2 resolve 响应可选 `records`（P2.3 新增）

`FillResolveResponse.records?: [{id, section, display}]`——绑定下拉所需的记录摘要由 resolve 响应顺带回传（令牌不进面板、面板不单独拉档案）。失败可缺省，面板降级为仅展示建议。

## 4. 过期与重试

- 方案绑定 `document_id + form_revision + profile_revision`。执行前插件校验三者，任一变化 → 拒绝执行，重新解析（多轮 resolve 合法）。
- resolve 网络失败重试沿用同一 `request_id`；report 至少一次送达（可重复，服务端按 session 幂等合并）。
- HTTP 语义：401 令牌失效（触发重新授权）｜403 无权访问该 profile｜409 revision 冲突｜413 载荷超限｜422 schema_version 不支持（响应携带支持的版本列表）。

## 5. 隐私边界（协议层强制）

- 上行只含：注册域名、字段元信息、申请上下文的显式字段。
- 禁止上行：整页 HTML、DOM 片段、完整 URL（含 query）、Cookie、页面中已有字段的原值（只传 `current_value.state` 枚举）、验证码图片、文件内容。
- 下行只含：目标字段值及其解释；不下发整份资料——content script 每次只收到已确认字段的值。
- 日志（fill_session）只存：统计、状态、reason、字段 key；不存资料全文。
