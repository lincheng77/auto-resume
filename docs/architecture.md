# auto-resume 系统架构

> P0 设计文档。配套阅读：`implementation-plan.md`（总入口）、`form-protocol.md`（协议）、`adapter-guide.md`（插件适配）。
> 状态：已批准的实施蓝图，实现细节可在各阶段修订并回写本文。

## 1. 系统总览

```text
┌─ 招聘网站页面（第三方域） ─────────────────────────────┐
│  content script（解析字段 / 定位控件 / 执行填写 / 回读） │
│  悬浮面板 Shadow DOM（步骤 UI，Vue 3）                  │
└──────────────┬───────────────────────────────────────┘
               │ 扩展内部消息（受约束的命令集）
┌──────────────▼───────────────┐
│  background service worker   │
│  认证态 / API 客户端 / 任务状态(chrome.storage)
└──────────────┬───────────────┘
               │ HTTPS + Bearer 扩展令牌
┌──────────────▼───────────────────────────────────────┐
│  Nginx（web 容器）                                      │
│   ├─ /        → 管理网站静态资源（Vue 3 + AntDV）      │
│   └─ /api/*   → FastAPI（api 容器）                    │
│                          │                             │
│                          ▼                             │
│                    MySQL 8.4（mysql 容器，内部网络）    │
└────────────────────────────────────────────────────────┘
```

组件职责边界（一句话版）：

- **插件 content script**：回答"这个页面上有哪些字段、控件在哪、怎么操作"。
- **扩展后台**：唯一持有令牌、唯一与后端通信的模块；管理任务的可恢复状态。
- **后端**：回答"这些字段对应资料里的什么、应该填什么值、为什么"。
- **管理网站**：维护资料、字段、授权；不参与页面填写。
- 后端**不下发**任何 JavaScript、CSS 选择器或页面操作脚本；页面规则只存在于插件代码里，随插件版本发布。

## 2. 后端模块划分（模块化单体）

```text
apps/api/app/
  api/v1/            # 路由层：auth、profiles、records、fields、dictionaries、fill、health
  schemas/           # Pydantic 模型（协议契约源，OpenAPI 由此生成）
  models/            # SQLAlchemy ORM 实体
  services/
    auth/            # 会话、密码(Argon2id)、扩展授权(state+PKCE+授权码)
    profiles/        # 档案 CRUD、revision 乐观锁、记录排序、JSON 导入导出
    resolver/        # 规则匹配流水线（P2 实现，接口 P0 定义）
    catalog/         # 字段目录装载、校验、版本管理
  field_catalog/     # 声明式字段目录（版本化数据文件，见 §5）
alembic/             # 迁移
```

依赖方向：`api → services → models`；`schemas` 被两侧引用。resolver 通过 provider 接口预留 LLM 扩展位（首版只有 rules provider）。

## 3. 数据模型

### 3.1 设计原则

1. **归属/排序/版本用关系列，资料内容用 JSON**。不做几百列大宽表，也不做纯 EAV 键值行。
2. JSON 内容必须经字段目录 + Pydantic 校验后才能落库；前端校验只是交互优化。
3. 所有用户资料查询以服务端认证上下文过滤归属，`user_id` 永不来自客户端参数。
4. 记录有稳定 ID（非自增顺序暴露），复制档案时生成新记录 ID。

### 3.2 实体清单

| 表 | 关键列 | 说明 |
|---|---|---|
| `users` | id, username, password_hash(Argon2id), status, created_at | 首版无公开注册，管理员 CLI 创建 |
| `auth_sessions` | id, user_id, kind(web/ext), token_hash, expires_at, revoked_at | 网站会话与扩展令牌统一表；只存摘要 |
| `extension_authorizations` | id, user_id, state_hash, code_challenge, code_hash, expires_at, used_at | 短时一次性授权码流程；用后即焚 |
| `resume_profiles` | id, user_id, name, basics_json, intention_json, catalog_version, revision, is_default | 单份资料：个人信息+求职意向存两块 JSON |
| `resume_records` | id, profile_id, section(枚举), sort_order, content_json, revision | 重复经历：教育/工作/实习/项目/校园/社会实践/培训/技能/证书/外语/家庭/获奖/专利/论文 |
| `field_definitions` | id, scope(system/custom), owner_user_id?, key, section, definition_json | 系统字段来自声明式目录；自定义字段按用户隔离 |
| `field_aliases` | id, field_key, alias, scope(global/platform/user), platform?, owner_user_id? | 三级范围：全局 > 平台 > 个人 |
| `fill_sessions` | id, user_id, profile_id, profile_revision, host_hint, adapter_id, adapter_version, summary_json, request_id(幂等键) | 只存统计与原因，不存完整简历 |

字典数据（行政区划、学科目录、行业）作为版本化静态数据随 API 发布（`/api/v1/dictionaries`），不建库表，避免频繁变更写库。

### 3.3 关键语义

- **revision 乐观锁**：profile 与 record 各自维护；保存携带期望 revision，冲突返回 409 + 最新数据，前端提示刷新/合并，绝不静默覆盖。
- **学历派生**：「最高已取得学历」「当前在读学历」由教育记录按学位层次与状态**计算**，列表排序只是展示偏好，不参与派生。
- **空值语义**（存储层用显式标记，不用 null 混淆）：`unknown`（未知）/ `not_applicable`（不适用）/ `explicit_no`（明确没有）/ 值本身。
- **申请级问题**（如"是否有亲属在本公司"）默认只随 fill_session 保存上下文，不写入 profile 全局事实。

## 4. 认证与授权

### 4.1 管理网站会话

- 账号密码登录（首版），Argon2id 摘要；HttpOnly + SameSite=Lax Cookie，生产加 Secure。
- 状态修改请求校验 Origin/CSRF token；会话可撤销，登出即删。

### 4.2 扩展授权（时序）

```text
扩展后台                管理网站                 API
  │ 1.生成 state+PKCE verifier   │                │
  │ 2.launchWebAuthFlow ────────▶│ 3.用户登录并确认 │
  │                              │ 4.下发一次性授权码(短时) │
  │ 5.code+verifier 换令牌 ──────────────────────▶│
  │ ◀────────── 扩展令牌(有限期，库存摘要) ─────────│
```

- 回调地址用 `chrome.identity.getRedirectURL()` 生成，服务端登记**精确匹配**的回调（区分 Edge/Chrome、开发/发布扩展 ID），拒绝开放重定向。
- 授权码一次性、短时（≤60s）；扩展令牌可撤销、可轮换；**长期令牌绝不出现在 URL**。
- 令牌只存后台（`chrome.storage.local`，非明文日志）；content script 只接收"本次确认填写的字段值"，永远拿不到令牌与整份资料。

## 5. 字段目录（field_catalog）

- 形态：版本化声明文件（JSON），随 API 代码发布；部署时同步进 `field_definitions(scope=system)`， Alembic 迁移管理结构、目录同步管理数据。
- 每字段：`key`（如 `basics.phone`）、`section`、类型、控件建议、标签/说明/别名、枚举或字典源、单位、长度、空值语义、敏感标记、派生规则 ID、适用条件。
- 派生规则是**已实现的处理器标识**（如 `derive_age_from_birthdate`），数据库里不存任意可执行表达式。
- 完成度分母 = 该档案适用字段数（不适用与敏感未填不计入催填）；资料完整度与"本次网页必填项缺失"分别计算展示。

## 6. 部署拓扑（a6000）

- Compose 项目名 `auto-resume`（小写），不固定 `container_name`。
- 服务：`web`（Nginx，多阶段构建管理站 + 反代 `/api`）、`api`（FastAPI，非 root，健康检查）、`mysql`（8.4 固定小版本系列，named volume，应用专用账号，**不发布宿主端口**）。
- 发布顺序：`alembic upgrade head`（一次性任务）成功 → 再启新版 api；迁移失败停止发布。
- 入口：先绑回环，经现有 HTTPS 反代或 SSH 隧道访问；端口与域名部署前实查，不复用参考项目的 80/443/3306。
- 备份：定时 mysqldump `--single-transaction` + 时间戳保留策略；恢复演练在临时库执行，不覆盖运行库。

## 7. 关键技术决策记录（ADR 摘要）

| # | 决策 | 理由 |
|---|---|---|
| 1 | MySQL 而非 PG/Mongo | 资料为中心的关系+JSON 混合负载；与部署参考一致；团队熟悉 |
| 2 | 模块化单体而非微服务 | 三端一个人维护；P5 前无需拆分成本 |
| 3 | 悬浮球+面板而非侧边栏 | 实测竞品均用悬浮球；不占侧边栏；样式 Shadow DOM 隔离 |
| 4 | 页面规则随插件发布，后端只管字段语义 | 安全边界：后端永不返回可执行内容；插件可离线迭代适配器 |
| 5 | 字段目录声明文件而非纯库表 | 可版本控制、可 review、可程序统计；库表只做同步副本 |
| 6 | JSON 载荷存资料 | 16 分区 240+ 唯一字段全建列不可维护；EAV 查询痛苦；校验在 Pydantic 层 |
| 7 | 首版账号密码 | 自用优先；微信扫码/短信需第三方资质，后置 |

## 8. 安全边界清单（实现时逐条对照）

1. 不自动**投递**；默认跳过非空字段，覆盖逐项确认。**保存例外（用户决策 2026-11-02）**：填充全部成功（failed=0 且 stale=0）后自动点页面「保 存」；「立即投递」「预览」永不点击。
2. 不解析密码框、验证码、隐藏字段、禁用控件。
3. 插件→后端只传字段元信息（label/type/options/必填/分组），不传 HTML、不传带 token 的 URL。
4. 令牌/完整资料不下发 content script；日志不落完整简历与凭据。
5. 真实 `.env`、备份、导出资料、`.crx` 一律 gitignore。
6. 页面内容（label/option 文本）是不可信输入：仅用于匹配，绝不 eval/注入。
7. 扩展消息通道校验 sender 与命令白名单，防网页借插件调 API。

## 产品独立性原则（用户决策 2026-11-08）

- **插件是完全独立的交付物**：交付后运行不依赖任何 AI/主会话——所有能力必须在插件代码内闭环；主会话只负责开发期规划/监督/修插件。
- **多平台复用架构**：当前按智联（zhaopin）类型表单开发；后续接入其它招聘网站时做各自的平台适配（adapter），通用层（解析器/控件驱动/协议/面板/流水线）尽量复用，新平台只写差异部分。
- 主会话/任何 AI 不得在真实使用场景中代替插件操作页面（诊断只读探查除外）。
