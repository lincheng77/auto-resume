# auto-resume 实施总规划

> 本文档是实施执行入口。已获用户批准。先执行 P0，再进入工程实现；不要重新讨论已确认技术选型。
> 日期：2026-11-01

## 入口文档

开始前读取（P0 调研底稿 4 份——project-context / plugin-research-notes /
competitor-analysis / field-dictionary-draft——已于 2026-11-03 清理，内容已吸收进下列文档）：

1. `docs/pipeline-spec.md`：流水线规范 v2（逐大项 选择→编辑→解析→思考→填充→保存）。
2. `docs/field-catalog-v1.json`：字段目录（唯一事实，258 字段）。
3. `docs/form-protocol.md`：插件↔后端协议 v1。
4. `docs/architecture.md`：架构、数据模型、安全红线。
5. `docs/adapter-guide.md` + `docs/adapter-zhaopin-*.md`：适配层与智联实测笔记。
6. `docs/dev-workflow.md`：开发流程与事故日志。

## 已确认的不可变约束

- 三端：Edge/Chrome MV3 扩展、Vue 管理网站、FastAPI 后端。
- Vue 3 + TypeScript + Vite + Ant Design Vue；WXT + Vue 3；FastAPI + Pydantic + SQLAlchemy 2 + Alembic；MySQL 8.4；Docker Compose/a6000。
- 目标是 16 个资料分区，分阶段交付；先自用但数据隔离按多用户设计。
- 首版纯规则匹配，不接 LLM/LangGraph；不得编造个人事实。
- 不自动提交；默认不覆盖已有页面值，覆盖须显式确认；缺失、歧义、不支持要如实报告。
- 插件只上传字段元信息，不上传整页 HTML；长期令牌不进入招聘页面脚本。

## P0：先做契约，不先堆业务代码（✅ 已完成，产出为 field-catalog-v1.json + 本文档 + architecture/form-protocol/adapter-guide；调研底稿已清理）

1. 校正调研文档中“实测/推断”、竞品成功率和“400+”口径。400+ 表示某份资料展开后的字段实例量级，不等于唯一字段定义数。
2. 形成 16 分区字段目录 v1：稳定 key、类型、控件、单位、枚举、空值语义（未知/明确没有/不适用/已填写）、说明、别名、敏感标记、派生规则、适用条件。工作经历尾部、社会实践、技能、证书、外语、培训的推断字段先做明确产品定义。
3. 定义档案/重复记录语义、排序、revision、完成度算法和资料级缺失与本次网页缺失的区别。
4. 定义表单协议 v1：请求/响应模型、版本、请求幂等、`resolved/missing/ambiguous/unsupported` 与执行态 `success/skipped/failed/stale` 的区别、大小限制和过期表单规则。
5. 准备合成简历、脱敏表单夹具，并确定首个真实常用投递页面；北森/Moka/大易/国聘不能在没有目标页面时默认选定。
6. 产出：
   - `docs/implementation-plan.md`（本文件，可在 P0 完成后更新）
   - `docs/architecture.md`
   - `docs/form-protocol.md`
   - `docs/adapter-guide.md`

P0 验收：字段 key 唯一；字段与重复模板可程序统计；枚举/单位/空值/敏感性/派生规则明确；协议样例能被 Pydantic 验证；未验证内容有显式标记。

## P1：三端骨架与资料中心

建立 pnpm workspace、Python uv 锁定依赖、lint/typecheck/pytest/基础 CI。实现 MySQL/Alembic、用户隔离、资料档案、多条记录、声明式字段目录、schema 表单、JSON 导入导出。管理站覆盖 16 分区；建议首版账号密码、关闭公开注册。PDF/Word 自动解析后置。

推荐实体：`users`、`auth_sessions`、`extension_authorizations`、`resume_profiles`、`resume_records`、`field_definitions`、`field_aliases`、`fill_sessions`。关系字段存归属/排序/revision，受字段目录校验的资料载荷存 JSON。不要做一张几百列大表。

验收：资料保存/重载、档案复制、重复记录排序、revision 冲突、跨用户隔离、全量合成数据覆盖 16 分区。

## P2：通用插件最小闭环

实现 WXT MV3 的 background/content/panel。内容脚本解析 label、ARIA、name、placeholder、分组标题；后台负责授权和 API；Vue 面板展示“解析 → 规则匹配预览 → 确认填充 → 回读报告”。支持整页/选区；默认跳过非空字段；覆盖逐项确认。

首版支持文本、多行、原生下拉/单选/多选、日期和已有重复组。resolver 处理标准 key、受控别名、类型转换、重复记录绑定、缺失/歧义/不支持。控件操作必须更新 React/Vue 受控状态并回读验证，不返回可执行脚本。

验收：本地合成表单端到端运行，不触发 submit；已有值保护、缺失不编造、错误不计成功、重复经历不串组。

## P3：全量资料体验

补齐 16 分区体验：完成度、适用性和缺失清单、自定义字段/别名、示例档案、现场补字段（仅本次/保存到资料）、JSON 导入导出确认、搜索/级联/动态选项/重复组确认。无法处理的 iframe/closed Shadow DOM/验证码/附件等如实报告。

## P4：首个平台适配（已定：智联招聘·校园网申）

目标平台 `xiaoyuan.zhaopin.com/scrd/resume2`，调研结论见 `docs/adapter-zhaopin-campus.md`：分区切换+两态卡片（只读⇄编辑）结构、全自定义控件（下拉/日期/级联均为 textbox 弹面板，无原生控件）、只读卡 `--` 可作缺失/验证信号、混合经历分区需按类型分流。实现 `detect / parse / resolveTarget / fill / verify`，建立支持矩阵与登录态脱敏夹具。「保 存」由 saveForm() 在填充全部成功后自动点击（用户决策 2026-11-02）；「立即投递」「预览」永不点击。

### P4.5：流水线 2.1 解析闭环（规范见 docs/pipeline-spec.md，2026-11-02 用户定义）

| 任务 | 内容 | 状态 |
| --- | --- | --- |
| T1 | 可视化标记：成功解析控件加框/底色/角标，面板开关+自动清除 | ✅ 2026-11-02（真站 24/25 标记实测） |
| T2 | 下拉选项枚举：解析时打开 el-select 弹层→全量选项→关闭（只读探查） | ✅ 2026-11-02（真站 11 个下拉零失败） |
| T3 | 地址框能力：s-cascader 打开→首层省清单→关闭，逐级交互配方 | ✅ 2026-11-02（籍贯/现居住城市 region 识别+探查） |
| T4 | 日期能力收口：确认全部日期字段键入式配方 | ✅ 核查完成（全部 date_panel，fillZhaopinDate 键入式配方已有且实测过） |
| T5 | YAML 导出：面板「导出解析结果」→ .yaml 下载 | ✅ 2026-11-02（夹具实测下载成功） |
| T6 | 思考侧放行（API+部署）：SUPPORTED_CONTROL_TYPES 放行 panel 系类型 | ✅ 2026-11-03（真站 不支持 16→0） |
| T7 | 逐大项串联：大项完成提示切换（不自动点导航） | 下一批 |
| T8 | 页面选项映射（探针 options 并入别名层） | ✅ 2026-11-03 |
| T9 | 值等价匹配（归一化+同义词表）+ 目录别名 1.1.2 | ✅ 2026-11-03（政治面貌/学历/生育/证件类型/现居住城市全命中） |
| T10 | locator 脆弱性：无 id/name 字段落 positionalPath，填写中校验红字显隐使 nth-of-type 错位（机关事业单位字段实测）→ 行标签锚定回退（findRowInputByLabel 二次定位） | 待开发 |
| T11 | 日期变体：`.apply-form-date-now`（mask+month 选择器，合同起止时间）——只接受 YYYY-MM，直填全日期被回滚 | 待开发 |
| T12 | 条件字段级联：选「签订劳动合同=是」后动态出现 3 必填（起止时间/企业全称）——需「保存失败→重新解析→补录」闭环或解析时预判 | 待开发 |
| T13 | 学习经历字段对齐（2026-11-03 真站实测）：别名缺口 学制时间→education.schooling_years（值 4→「4年」选项映射）、受教育类型→education.education_mode（全日制+统招→「全日制统分统招」组合值）、是否有补考情况→education.failed_courses_count（0→否）、专业名称长 label（「请填写专业名称，所填专业须与…」→education.major）、是否为留学经历（含港澳台…）→education 适配；毕业时间歧义（end_date vs degree_cert_date 同值二选一） | 待开发 |
| T14 | 固定槽位字段映射（2026-11-07 监控中心模板实测）：「教育背景」不是重复组而是固定两槽——第一学历/最高学历各 5 字段（开始/毕业时间、学历、学校、专业），label 前缀即槽位语义。需匹配层新概念：前缀槽位（第一学历→按教育记录取最早非高中/本科起始记录；最高学历→最高水平记录）绑定后按 education.* 字段取值。另：监控中心模板新字段别名批次（参加工作时间→work.start_date、婚育情况、计算机水平、通讯地址→basics.home_address 别名、英语水平文本型）| 待开发 |

验收 = pipeline-spec.md §4.5（个人信息+学习经历两大项：全标记、下拉 options 非空、地址有省清单、YAML 可导出、枚举不改值）。

2.2 思考真站首通（2026-11-03）：可填 8→20、缺失 10→5、不支持 16→0；填充 8/8 成功（籍贯三级级联 s-dialog 模态驱动修复后命中）；4 个申请级必填现场补录（统招=是/落款 2021-06-30/劳动合同=是/机关事业单位=否——最后 1 个因 T10 locator 错位手动补）；条件级联 3 字段手动补（T12）；保存成功，只读卡片回读「籍贯 河南-周口-川汇区 民族 汉族 政治面貌 中共党员（含预备党员）…」确认落库。

## P5：部署交付

建立 `docker/compose.yml`、`Dockerfile.api`、`Dockerfile.web`、`nginx.conf`、`.env.example`。只部署 `web/api/mysql`；不使用固定 `container_name`，数据库只在内部网络，迁移先于 API，镜像/依赖锁版本，健康检查、非 root API、日志轮转。a6000 端口/HTTPS 先实查，不照搬参考 RAGFlow 的公开数据库端口、特权容器或明文凭据。完成备份并在临时库恢复验证。插件独立打包。

## 授权与安全

网页登录使用 HttpOnly Cookie，生产 Secure；扩展授权使用 state + PKCE + 一次性短时授权码与已登记回调，换可撤销令牌，服务端只存摘要。不要把长期 token 放 URL。后台保管 token，content script 只接收本次必要字段。真实资料、备份、token、下载的 `.crx` 不入库/版本库。

## 完成定义

全部 16 分区可维护；通用控件和一个真实平台在声明支持范围内可靠填写；每个未填项有解释；没有自动提交、无依据事实、串经历；服务可部署、备份和恢复。

## 执行顺序

先执行 P0 并产出四份设计文档，用户审阅后进入 P1。不要直接创建 400 列表、不要先接大模型、不要先部署服务器、不要把竞品内部实现当作事实。每阶段用可运行产物和验收结果结束。
