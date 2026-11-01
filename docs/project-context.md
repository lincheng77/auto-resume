# auto-resume 项目上下文与已定决策

> 本文档是项目的**唯一权威上下文**，供后续任何模型/开发者接手时快速对齐。技术调研细节见同目录另外三个文档。
> 最后更新：2026-11-01

## 1. 项目目标

自动填写求职简历表单系统。用户维护一份结构化简历资料，在各类招聘网站/企业官网网申页面，通过浏览器插件完成：

```
第一步 解析 —— 插件识别当前页面表单字段
第二步 思考 —— 字段数据发到后端，后端匹配资料、补全字段值
第三步 填充 —— 插件根据后端返回结果逐字段填写，并回读验证
```

**红线**：不自动提交；默认跳过已有值的字段，覆盖需显式选择。

## 2. 三端架构（已定）

| 端 | 形态 | 职责 |
|---|---|---|
| 浏览器插件 | Edge/Chrome 扩展（MV3） | 解析表单、请求后端、操作控件、回读验证 |
| 管理前端 | 浏览器网站 | 简历资料维护、字段管理、插件授权 |
| 后端 | Python FastAPI | 登录授权、资料存取、字段匹配、值转换 |

## 3. 技术选型（全部已确认，勿再讨论）

| 部分 | 选型 |
|---|---|
| 管理网站 | **Vue 3 + TypeScript + Vite + Ant Design Vue**（用户明确不要 Element Plus） |
| 插件框架 | **WXT + Vue 3 + TypeScript**，Manifest V3 |
| 插件界面形态 | 悬浮球+面板（参考来个简历实测，见 plugin-research-notes.md） |
| 后端 | **FastAPI + Pydantic + SQLAlchemy 2 + Alembic** |
| 数据库 | **MySQL 8.4** |
| 部署 | **Docker Compose**，部署在 a6000 服务器（SSH 免密别名 `a6000`） |
| AI（后续） | 第一版不引入 LangGraph，只留 resolver 接口；模型不得编造事实 |

## 4. 数据库设计（规划已定）

核心表（全部带 user_id / profile_id 归属，Alembic 管理迁移）：

- `users` —— 用户、账号状态
- `resume_profiles` —— 多份简历档案
- `resume_records` —— 重复分组记录（教育/工作/实习/项目/校园/家庭/获奖/专利/论文/培训），含类别+排序
- `field_definitions` —— 标准/自定义字段：分区、key、类型、控件、说明、别名词表、是否可推导、推导规则、是否敏感
- `field_aliases` —— 别名映射（通用/平台/个人三范围）
- `custom_field_values` —— 用户自定义字段值（对应竞品"智能记忆"体验）
- `extension_tokens` —— 插件授权令牌（只存摘要，可撤销）
- `fill_sessions` —— 填充会话摘要（适配器版本、结果统计，不含完整简历内容）

字段字典的权威定义见 **`docs/field-catalog-v1.json`**（16 分区 / 256 个唯一字段，程序校验：无重复 key、前缀与分区一致）；`field-dictionary-draft.md` 保留为调研底稿（其"400+"为竞品资料展开后的字段实例量级，非唯一字段数）。

**实施入口**：`docs/implementation-plan.md`（P0-P5 总规划，已批准）；配套设计：`architecture.md`、`form-protocol.md`、`adapter-guide.md`。

## 5. 表单协议 v1（规划已定）

**请求**（插件 → 后端）：
`schema_version, request_id, adapter_id, adapter_version, profile_id, form_revision, 字段数组[{field_id, 标签, 控件类型, 必填, 选项, 分组, 重复组序号, 当前值状态}]`
- 只上传匹配所需字段元信息，不上传整页 HTML，不携带 URL 中的令牌
- DOM 定位信息保留在插件本地，不上传

**响应**（按 field_id）：
`status: resolved / missing / ambiguous / unsupported` + `value, source, profile_record_id, confidence, reason`

规则：日期保留原始精度，"至今/在读"是明确状态值，不虚构日期。

## 6. 适配器设计（规划已定）

- **通用解析器**兜底：企业自建系统归入通用；解析利用 label/name/placeholder/ARIA/分组标题
- **平台专用适配器**：`detect() / parse() / resolveTarget() / fill() / verify()` 五接口；首个专用适配器按用户真实投递站点确定（北森/Moka/大易仅为候选）
- 复杂场景必须覆盖：React/Vue 受控组件驱动、级联下拉（省市区/学校搜索）、重复经历分组绑定、分步表单、页面重绘后重定位、iframe/Shadow DOM
- 关键原则：重复经历同一组的字段必须来自同一条资料记录；填后回读验证

## 7. 登录鉴权（参考实测结论，见 plugin-research-notes.md 第三节）

- 采用来个简历方案：**网页登录 + 令牌回调扩展**（chrome-extension:// 回调页）
- 插件持可撤销 token（extension_tokens），由 background service worker 统一携带；令牌不进招聘页面 content script
- 管理网站用登录会话；两者鉴权分离

## 8. 部署方案（调研已定）

- a6000 上独立目录 + 小写 Compose 项目名 `auto-resume`
- 首期仅三容器：`web`（Nginx 托管管理站构建产物 + 反代 /api）、`api`（FastAPI 镜像）、`mysql`（8.4，独立卷、内部网络、不发布公网端口）
- 迁移作为部署步骤先于新版 API 启动；配健康检查、restart 策略、`.env.example`
- 参考对象：`a6000:/opt/dmd/code/SSG-LLM-DEV-10/016-deepagents/02-deep/docker`（RAGFlow 那套的 Compose 组织、MySQL 持久卷、Nginx SPA+API 反代可参考；其 RAGFlow 基础设施、特权容器、明文凭据不照搬）
- 部署后必须做一次备份 + 恢复演练
- 浏览器插件打包为独立安装产物，不是常驻 Docker 服务

## 9. 用户已拍板的决定

1. **字段范围对标全量 400+**（16 分区全做），但**分批交付**
2. **使用范围**：先自己使用，数据模型从一开始预留多用户隔离
3. 管理端 UI 用 Ant Design Vue（觉得 Element Plus 不好看）
4. AI/LangGraph 后置，第一版纯规则引擎

## 10. 分阶段交付计划（已批准过的版本）

| 阶段 | 内容 | 验收 |
|---|---|---|
| 0 | 调研 ✅ 已完成（见三份调研文档） | — |
| 1 | 三端骨架：登录/授权、MySQL/Alembic、核心 7 分区录入、协议 v1 | 资料可录入保存，接口返回确定性填充值 |
| 2 | 插件闭环：通用解析器 + 基础控件驱动 + 三步 UI + 回读 | 测试表单页完成解析→请求→预览→填充→报告 |
| 3 | 真实站点：首个专用适配器、级联/重复经历/重绘处理 | 真实投递页验证，不自动提交 |
| 4 | 全量字段分区补齐 + 管理端完善 | 16 分区可录入可填充 |
| 5 | 部署交付：Compose 上 a6000、扩展打包、备份恢复演练 | 容器重建数据仍在 |
| 后续 | AI 语义匹配、智能记忆、LangGraph、多平台适配 | 按失败案例驱动 |

## 11. 管理端必抄的竞品体验（见 competitor-analysis.md 第五节）

完成度统计（已填/总数、百分比）、未补齐清单、自动推导字段（生日→年龄、起止时间拼接、最高学历推导院校专业）、示例简历、字段说明文字即别名字典、面板内切换简历+快速补字段、一键/选区填写分层。

**差异化机会**：填写过程透明化（逐字段显示匹配来源/置信度/跳过原因的可解释填写报告）——两家竞品都没有。

## 12. 仓库结构（规划）

```
auto-resume/
  apps/
    extension/        # WXT 插件（content/background/侧边栏或面板/适配器）
    admin/            # Vue3+AntDV 管理站
    api/              # FastAPI（api/v1、models、schemas、services/resolver、alembic）
  packages/api-client/ # 生成的接口类型与客户端
  tests/fixtures/forms/ # 脱敏表单测试页
  docker/            # compose.yml、Dockerfile.api/web、nginx.conf、.env.example
  docs/              # 本目录四份文档
```

## 13. 尚未决定 / 待后续确认

- ~~首个专用适配器选哪个平台~~ **已定：智联招聘·校园网申**（xiaoyuan.zhaopin.com/scrd/resume2，用户 2026-11-01 指定；调研见 `docs/adapter-zhaopin-campus.md`）
- a6000 入口端口与 HTTPS/域名方案（部署前查占用）
- 管理端登录方式（账号密码 vs 微信扫码 vs 短信——自用第一版建议最简单的账号密码）
- 插件 UI 最终形态细节（悬浮球面板 vs 侧边栏——倾向悬浮球，参考实测）
- 简历导入：是否支持上传 PDF/Word 解析成结构化字段（竞品都有，工作量大，可后置）
