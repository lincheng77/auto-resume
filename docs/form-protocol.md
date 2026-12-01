# 表单协议 v1（fill protocol）

> `schema_version = 1`。模型见 `apps/api/app/schemas/fill.py`，TS 镜像见 `apps/extension/src/messaging.ts`。本文校正说明，不改变接口或新增协议字段；自主流程目标见 `pipeline-spec.md`。

## 1. 原则与职责

插件上传字段元信息，后端返回资料值、来源与解释。无 HTML、DOM 片段、locator、完整 URL 或可执行脚本。页面已有原值仅供插件本地识别与比较，协议只传已有值状态。

核心流程为“解析 → 思考 → 执行”。本地规则决定页面身份和动作，后端 resolver 完成字段语义与取值。`bound_record_id` 表示已由插件决策确定的绑定，不要求每组都由人手选。正常流程不以逐项勾选／确认作为前提；无法确定的事实或真实歧义才需要用户补充。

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

`value.type` 为 `string | number | boolean | date | region | multi`。`source.match_method` 为 `platform_alias | exact_key | alias | semantic`；当前规则实现未接 semantic／大模型。`confidence` 为 high/medium/low 规则等级，不是概率。

`requires_confirmation` 保留为谨慎处理标志，true 的结果不能直接自动执行。它不表示所有 resolved 项都必须人点确认；后续规则若能消解，应产生新的明确方案，否则作为阻塞报告。未来 semantic 结果仍须受约束验证。

| 匹配态 | 含义与处理 |
|---|---|
| resolved | 唯一资料值且转换成功；结合本地身份、已有值及执行门槛决定动作 |
| missing | 资料缺失、枚举无法落入或目录未识别，按 reason 区分；需要时请求补充 |
| ambiguous | 多候选无法确定；可返回 `candidates: [{field_key,value}]`，规则继续消解，仍不确定则停下说明 |
| unsupported | 控件或结构不支持，报告能力边界 |

missing 可含 `missing_field_key` 和 `prompt_to_profile`。枚举无匹配可用 `enum_no_match` 原因；目录外标签的 `prompt_to_profile=false`，不能误称为资料缺失。日期精度不足、不明确的个人事实不能伪装为 resolved。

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

可选 `ReportItem.source` 为 `profile | derived | adhoc`。`user_added` 条目为 `{field_key, value, saved_to_profile}`，记录用户补充，不授权插件猜测未知事实。自动保存及保存后推进属于本地适配编排，不能从 report 成功推定页面已保存。

## 5. 补资料与记录摘要

`POST /api/v1/fill/save-field`：`{profile_id, field_key, record_id|null, value}`。字段必须在目录，否则 422；归属越权／不存在返回 404。basics/intention 写 profile JSON，记录区段写 record.content_json，键为完整 field_key。写后增加 profile.revision，返回 `{ok, revision}`。

接口兼容行为：缺省 record_id 时取区段默认记录。自主流程对重复记录补资料应明确指定已确定的 record_id，避免错写；保存到资料与仅本次使用需尊重用户选择。

记录摘要不属于后端 `FillResolveResponse`。当前扩展后台通过 `GET /profiles/{id}/records` 获取，整理成 `{id, section, sort_order, label, start_date?, end_date?}`，通过内部 `AR_LIST_RECORDS` 或 `AR_RESOLVE` 的外层 `records` 传给本地流程。摘要用于身份和占用判断，不下发整份档案或令牌。

## 6. 版本、过期与重试

目标约束：方案关联 `document_id + form_revision + profile_revision` 和有效期，任何相关变化都应拒绝旧方案并重新解析／匹配。组号不是跨轮稳定身份，条件展开后须重新校验。

当前协议已返回 profile_revision/expires_at，但 resolve 请求不含期望资料版本；不能据此声称三者的完整执行前校验已经实现。端到端版本及过期校验属于待补能力。

相同 resolve 请求的网络重试复用 request_id；页面、绑定或裁决发生变化时生成新请求。report 至少一次送达及幂等合并是可靠性要求，不能仅凭接口存在认为已验证。

HTTP 错误按接口实际 reason 处理：401 授权失效、403 无权访问、409 冲突、413 载荷超限、422 校验失败。不得把旧阶段计划中的 409 路径当成现有版本校验保证。

## 7. 隐私

上行仅域名、字段元信息、显式申请上下文及绑定 ID。不传整页 HTML、DOM、locator、完整 URL、Cookie、已有原值、验证码、文件内容。下行仅当前方案所需字段值、来源及必要记录摘要，不传整份档案。令牌只在后台。

日志仅统计、状态、原因和字段 key，不保存资料全文或凭据。`.playwright-mcp/` 不读取、提交或同步；秘密只在 docker/.env，不读值、不打印。
