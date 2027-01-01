# 表单协议 v1（fill protocol）

> `schema_version = 1`。模型见 `backend/app/schemas/fill.py`，TS 镜像见 `frontend/extension/src/messaging.ts`。页面动作和保存门槛见[填写流程](pipeline-spec.md)。

## 1. 原则与职责

插件上传字段元信息，后端返回资料值、来源与解释。无 HTML、DOM 片段、locator、完整 URL 或可执行脚本。页面已有原值仅供插件本地识别与比较，协议只传已有值状态。

核心流程为“解析 → 思考 → 执行”。本地规则决定页面身份和动作，后端 resolver 完成字段语义与取值。`bound_record_id` 表示已由插件决策确定的绑定，不要求每组都由人手选。分步模式在用户确认方案后才写入。自动化模式逐项判断能否执行，遇到资料缺失或歧义时说明原因。

匹配态 `resolved / missing / ambiguous / unsupported` 与执行态 `filled / skipped / failed / stale` 独立。匹配成功不代表已经写入，更不代表已经保存。

## 2. resolve 请求

`POST /api/v1/fill/resolve`，Authorization 为后台持有的 Bearer 扩展令牌。

```jsonc
{
  "schema_version": 1,
  "request_id": "f81d4fae-7dec-11d0-a765-00a0c91e6bf6", // 客户端生成；同一请求重试复用
  "profile_id": "prf_example",
  "adapter": {"id": "zhaopin-campus", "version": "0.1.0"},
  "page": {
    "host_hint": "career.example.com", // 仅域名，无路径或查询
    "document_id": "doc_example",
    "form_revision": "rev_3",
    "application_context": {"company": "示例公司", "job_title": "后端开发工程师"}
  },
  "groups": [{
    "group_id": "g_edu_1",
    "section_candidates": ["education"],
    "index": 1,
    "bound_record_id": "rec_example", // 本地身份／槽位规则确定；无绑定时可空
    "label_hint": "教育经历 1"
  }],
  "fields": [{
    "field_id": "f_0001",
    "group_id": "g_edu_1",
    "label": "学校名称",
    "key_candidates": ["education.school_name"],
    "control": {
      "type": "text",
      "required": true,
      "options": [],
      "options_truncated": false,
      "max_length": 100,
      "placeholder": "请输入学校全称"
    },
    "current_value": {"state": "empty"},
    "depends_on": []
  }]
}
```

`current_value.state` 为 `empty | non_empty | partial | unknown`。选择控件提供 `{value,label}` 选项，超出限制截断并标记。`depends_on` 表示上游字段；变更上游引发重绘时必须重新解析。

限制：`fields ≤ 300`、每字段 `options ≤ 200`、`groups ≤ 50`、请求体 ≤ 256 KB，超限按现行接口返回 413/422。申请上下文不自动成为全局资料事实。

未绑定时后端部分字段可能采用区段默认记录；这只是取值兜底，不能证明页面身份。插件必须阻止身份未确定的重复组进入自动填写。

## 3. resolve 响应

```jsonc
{
  "schema_version": 1,
  "request_id": "f81d4fae-7dec-11d0-a765-00a0c91e6bf6",
  "profile_revision": 17,
  "session_id": "fs_example",
  "expires_at": "2026-11-11T13:00:00Z",
  "results": [{
    "field_id": "f_0001",
    "status": "resolved",
    "value": {"type": "string", "value": "示例大学"},
    "source": {
      "field_key": "education.school_name",
      "record_id": "rec_example",
      "match_method": "alias",
      "reason": "命中学校名称别名，取绑定教育记录"
    },
    "confidence": "high",
    "requires_confirmation": false
  }],
  "group_bindings": [], // 保留兼容字段；当前后端恒空，本地推导绑定
  "warnings": []
}
```

`value.type` 为 `string | number | boolean | date | region | multi`。`source.match_method` 为 `platform_alias | exact_key | alias | semantic`；规则与主动请求的 AI 建议分开处理。`confidence` 为 high/medium/low 规则等级，不是概率。

`source.record_slot` 是可选的固定阶段标记。`edu_high_school` 表示按唯一高中记录取到的学校或起止时间，`source.record_id` 仍是实际取值的记录 ID。缺省或空值沿用原有组绑定校验。标记只由后端给出，不能根据 `reason`、学校名称或 key 猜测。扩展在本地教育摘要中保留 `education_level` 核实阶段。`AR_FILL` 仍只携带已确认的字段和值，不传整条经历。

`requires_confirmation` 保留为谨慎处理标志，true 的结果不能直接自动执行。它不表示所有 resolved 项都必须人点确认；后续规则若能消解，应产生新的明确方案，否则作为阻塞报告。未来 semantic 结果仍须受约束验证。

| 匹配态 | 含义与处理 |
|---|---|
| resolved | 唯一资料值且转换成功；结合本地身份、已有值及执行门槛决定动作 |
| missing | 资料缺失、枚举无法落入或目录未识别，按 reason 区分；需要时请求补充 |
| ambiguous | 多候选无法确定；可返回 `candidates: [{field_key,value}]`，规则继续消解，仍不确定则停下说明 |
| unsupported | 控件或结构不支持，报告能力边界 |

missing 可含 `missing_field_key` 和 `prompt_to_profile`。枚举无匹配可用 `enum_no_match` 原因；目录外标签的 `prompt_to_profile=false`，不能误称为资料缺失。日期精度不足、不明确的个人事实不能伪装为 resolved。

可选字段 `missing_cause` 区分 `no_value`（已识别但无值）、`too_long`（内容超限）、`incompatible`（资料无法转换到网页控件）。缺省时客户端不可推断具体原因。旧客户端可忽略这些增量字段。

社团汇总键 `basics.club_activities_summary` 在 resolved 或 missing 时可附 `club_counts`。`included`、`pending`、`excluded`、`incomplete` 是文本去重前互斥的记录数。`ai_eligible` 是 pending 中符合名称送审条件的数量，不再加到总数。计数不含被排除记录的原文或编号。现有网页值、长度限制和用户确认条件仍分别检查。

BOSS 超长描述结果可带 `shortening` 对象。`limit` 是网页上限，`part_lengths` 是逐条原文的 UTF-16 长度，条目间另加一个换行。`providers` 只列出已配置且允许的 `local` 和 `deepseek`。旧服务缺少此对象时仍可手动编辑。

扩展本人确认后调用 `POST /api/v1/fill/shorten`，请求字段限 `session_id`、`profile_id`、`profile_revision`、`form_revision`、`field_id`、`limit`、`provider` 和 `consent: true`。本机从未过期的当前用户会话获取原文。响应返回 `session_id`、`profile_revision`、`field_id`、`provider` 和 `text`。不得将建议直接当作用户已确认的填充值。

## 4. report 上报

`POST /api/v1/fill/report`，同一 session 的执行摘要。

```jsonc
{
  "schema_version": 1,
  "session_id": "fs_example",
  "form_revision": "rev_3",
  "items": [
    {"field_id":"f_0001", "status":"filled", "verified":true},
    {"field_id":"f_0003", "status":"skipped", "reason":"按已有值保护策略保留"},
    {"field_id":"f_0005", "status":"failed", "reason":"回读不一致", "error_code":"verify_mismatch"},
    {"field_id":"f_0007", "status":"stale", "reason":"字段已从 DOM 消失"}
  ],
  "user_added": []
}
```

- `filled`：已写入且真实回读一致，不能凭无异常生成 verified。
- `skipped`：策略保留或停止等未写入情形；reason 需准确，不等同整项完成。
- `failed`：尝试执行失败。
- `stale`：方案或定位失效，回到解析。

可选 `ReportItem.source` 为 `profile | derived | adhoc`。扩展只上传状态、核验标记、错误码和来源。服务器忽略报告条目的原始原因及 `user_added` 的值。报告需匹配原表单版本。原始匹配快照仍包含资料值，应按敏感数据管理。

## 5. 执行前检查、补录与记录摘要

- 教育记录的 `content["education.school_aliases"]` 为可选字符串数组，最多 10 个名称，每项不超过 200 字，不含竖线。保存时去掉空项、主名称和重复名称，提交空数组可清空。此项随教育记录导出、导入和扩展摘要返回，不是独立填表字段。扩展在本地核对别名，提交匹配请求时用记录编号绑定。用户确认的学校搜索框在扩展执行消息中可附 `schoolNames`，不改变后端方案的主名称。
- `GET /api/v1/fill/profiles` 返回当前账号下的档案列表，每项含档案 ID、名称及默认标记。`GET /api/v1/fill/profiles/{id}/records` 仅投影展示和绑定所需的名称、日期和区段专属字段。两个接口都要求扩展 Bearer，不接受管理站 Cookie 代替授权。旧的 `/profiles` 编辑接口仍只服务于 Web。
- `POST /api/v1/fill/check` 接受 `{profile_id, session_id, form_revision}`。网页执行开始前必须收到 `{ok:true}`。无权限或不存在返回 404，过期或版本冲突返回 409。前端还会核对本地选择、有效期和页面结构。
- `POST /api/v1/fill/save-field` 接受上述范围与 `{field_id, field_key, record_id, value}`。字段须在原方案中标明允许补录。个人与意向字段的 `record_id` 为 null。经历必须为原绑定记录且区段一致。已存在的不同值不得覆盖。成功增加档案版本，返回 `{ok,revision}`，同方案同目标同值的重试不重复写入。
- `requires_confirmation` 为真时，扩展展示 `review_reason` 或通用提示，用户必须单独勾选。默认勾选、全选和自主流程都不能替其确认。

## 6. 版本、过期与重试

目标约束：方案关联 `document_id + form_revision + profile_revision` 和有效期，任何相关变化都应拒绝旧方案并重新解析／匹配。组号不是跨轮稳定身份，条件展开后须重新校验。

旧版本方案缺少执行元数据，升级后需要重新解析。保存经历时，管理站提交 `expected_revision`。新增、修改、删除和分区重排均推进档案版本。`POST /profiles/{id}/records/reorder` 要求该分区完整的 `record_ids`、`section` 和 `expected_revision`，在一个事务中校验并更新。删除经历时通过查询参数提交期望版本。补录仅允许当前方案自身推进执行版本，不延长方案有效期。

相同 resolve 请求的网络重试复用 request_id；页面、绑定或裁决发生变化时生成新请求。report 在同一会话内按字段 ID 合并。断网重试和送达保证仍需单独验证。

HTTP 错误按接口实际 reason 处理：401 授权失效、403 无权访问、409 冲突、413 载荷超限、422 校验失败。不得把旧阶段计划中的 409 路径当成现有版本校验保证。

## 7. 隐私

上行仅域名、字段元信息、显式申请上下文及绑定 ID。不传整页 HTML、DOM、locator、完整 URL、Cookie、已有原值、验证码、文件内容。下行仅当前方案所需字段值、来源及必要记录摘要，不传整份档案。令牌只在后台。

日志仅统计、状态、原因和字段 key，不保存资料全文或凭据。`.playwright-mcp/` 不读取、提交或同步；秘密只在 docker/.env，不读值、不打印。

## 8. 授权与存储

- 网页使用会话 Cookie。扩展后台生成 state 和 PKCE S256 校验材料，打开普通管理端标签页。用户登录并批准后，后台通过 `tabs.onUpdated` 识别回调，用一次性授权码和 verifier 换取扩展令牌。批准窗口为 15 分钟，授权码有效期 60 秒。
- 管理端的 `/extension-auth` 独立核对账号。预检和批准时返回 401 都将原路径和完整查询串作为单个 `redirect` 参数带到登录页。登录成功后替换登录历史项，重新读取当前账号，等待本人批准。其他失败显示错误，登录失败留在登录页。过期或缺失的授权请求由扩展重新发起。
- 默认网页会话 7 天，扩展会话 30 天。批准时提交 `authorization_id`、`state` 与预览账号 `expected_user_id`。换码同时返回 `user_id`，账号变化时清除旧档案选择。扩展请求只使用扩展令牌。只重试读取步骤，写入结果未知时先核实状态。
- 业务表为 `users`、`auth_sessions`、`extension_authorizations`、`resume_profiles`、`resume_records`、`field_aliases` 和 `fill_sessions`。另有迁移元数据表 `alembic_version`。用户资料按归属隔离。
- 字段定义与字典读取 [API 字段目录](../backend/data/field-catalog.json)。[文档副本](field-catalog-v1.json)须与其逐字节一致。字段变更后同步计数、版本和扩展精简目录，重启更新后的 API 以刷新缓存。
- `GET /api/v1/field-catalog/sections` 一次返回 `catalog_version` 和 `sections`。每个分区与单独请求 `/sections/{section_id}` 的结构一致，字段可带 `aliases` 和 `section_aliases` 字符串数组。后者只在同区段内匹配标签。此接口只读内置目录，不含用户别名和简历值。匹配请求和响应仍用 `schema_version = 1`，详见[字段适配手册](field-mapping.md)。

## 可选字段辅助接口

`POST /api/v1/fill/assist` 由扩展用户明确触发，复用 `/fill/resolve` 返回的会话与可选 `assist` 元数据。请求仅包含会话、档案、表单版本及选中字段编号。响应建议不带答案，必须确认后按 `key_candidates` 重新走本机取值。普通匹配流程不请求模型。详见 [AI 设计与契约](ai-assist.md) 和 [接口模型](../backend/app/schemas/assist.py)。

51job 与 BOSS 各自核对适配器、域名和表单版本前缀。BOSS 仅支持空白描述性文本的辅助匹配。已知来源的限字草稿留在扩展内，沿用原有填写前校验及回读报告。
