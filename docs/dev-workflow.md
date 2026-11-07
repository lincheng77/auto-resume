# 开发工作流与监督协议（规划者 GLM-5.3 × 执行者 GLM-5.3-Flash）

> 本文约束本项目的人机分工：主会话（大模型）负责规划/审查/裁定；dev-flash 子智能体（.zcode/agents/dev-flash.md，跑 Start Plan 免费额度）负责按任务书实现。Flash 输出默认**不可信**，必须经过本文的监督流程才算交付。

## 1. 角色边界

| 角色 | 负责 | 绝不做 |
|---|---|---|
| 主会话（规划者） | 阶段规划、目录/文件/接口签名级任务书、契约裁定与文档回写、独立复核、紧急 bug 热修 | 大批量写实现代码 |
| dev-flash（执行者） | 任务书范围内的实现、构建、部署、按验收脚本自测、如实报告 | 任务书外的新文件/新结构/接口变更（只能报告申请） |

## 2. 任务书必含（主会话下发前自查）

1. 完整文件清单 + 每文件职责/关键签名（铁律 0 的依据）
2. 明确"不做"清单
3. 验收标准 + 验证命令
4. 红线重申（不点提交/不读密码验证码/不上传整页/令牌不进 content/不动 .playwright-mcp）

## 3. 监督流程（主会话对每次交付执行，缺一不可）

1. **Diff 审查**：`git show --stat <commit>` 核对实际改动面 = 任务书清单；多出的改动必须逐一追认或打回。
2. **红旗扫描**：grep `TODO|FIXME|mock|fake|placeholder`；检查回读/校验是否真实实现（找 verify/compare 逻辑）；grep console 日志是否泄露 token/字段值。
3. **安全抽查**：鉴权路径读源码（比较函数是否常量时间、一次性码、白名单、限流）；不依赖报告转述。
4. **独立线上复核**：**不复用执行者的验证脚本**，自构请求（新账号/新 request_id/自造边界数据）打真实部署。注意自构数据也要合规（PKCE state≥8、verifier≥43 之类规范长度——2026-11-01 我自己就栽过）。
5. **三面对账**：任务书交付物 ↔ git 实际文件 ↔ 报告声称，三者一致才算过。
6. 裁定与回写：契约空白裁定进 docs/；事故记入本文 §4。

## 4. 已发生事故记录（给未来的监督提个醒）

| # | 时间 | 事故 | 根因 | 整改 |
|---|---|---|---|---|
| 1 | P2.1 | 执行者自行改 Dockerfile 构建上下文、引入 jsdom 冒烟测试等清单外结构 | 任务书未定死文件清单 → 铁律 0 出台 | 任务书必须给全文件清单 |
| 2 | P2.2 | **resolver 存储约定 bug**：resolver 用去前缀 key（`full_name`）取值，编辑器存全 key（`basics.full_name`），真实用户数据永远 missing；执行者自测却 PASS | 执行者验收用自造 API 数据（去前缀格式），没走真实编辑器路径，两个组件各自"通过"但集成断裂 | ① 修复 pipeline._raw_value 按全 key 取值（commit "fix(supervision)"）；② **新规则：涉及 A 写 B 读的数据约定，验收数据必须由真实前端路径产生，或主会话提供样例数据** |
| 3 | P2.2 | 协议边界三处无定义（枚举不匹配/目录外标签/report 冲突），执行者按最小合理实现但已造成事实分叉 | 任务书引用的协议文档未覆盖 | 已裁定回写 form-protocol.md；任务书下发前主会话先扫契约空白 |
| 2b | P2.3 | **deriving.py 同类残留**：P2.2 监督热修只改了 pipeline._raw_value，deriving 仍按去前缀 key 读 age/date_range/highest_*，真实数据永不命中；执行者验收时自查发现并独立提交修复（78de43a） | 事故#2 修复不彻底：同类读取点没有全仓排查 | 整改：修"存储约定"类 bug 必须 `grep -rn "\.get(" services/` 全仓扫同类模式；执行者本轮主动上报+自修，监督有效性得到验证 |
| 4 | P2.3 | 监督者本人两次复核脚本失误：①PKCE state 太短 ②bash 变量把 HTTP 状态码和档案 ID 拼接 | 复核脚本同样要"合规+自检" | 复核前先跑无害 echo 自检变量长度/取值；错误数据导致的失败先怀疑自己的脚本再怀疑系统 |
| 5 | P3.1 | 监督者任务书两处瑕疵：①文件路径写错（app/api/v1/ 实为 app/routers/）②条款自相矛盾（sensitive 不列入 vs 验收要求 phone/family 必填出现） | 任务书凭记忆写，未对照仓库现状 | 整改：任务书下发前 grep 确认路径与文件名；互斥条款先自查。裁定落定：**缺失清单=必填优先（必填必列，可选敏感不催填）**；merge 二级口径=无名称值记录按 sort_order 顺序一对一配对（每条至多一次），已实现于 1132aab |
| 6 | P3.2/P4.1 并行部署 | 监督者部署两连错：①`build api web` 漏了 **migrate**（同 Dockerfile 但独立镜像，旧镜像无 0003 脚本，alembic 显示 0002(head) 却无报错）②迁移与启动用 `;` 串联，迁移失败照样启动 → api 崩溃循环 | 对 compose "同上下文=同镜像" 的误判 | 整改：**部署命令模板固定为 `docker compose build api migrate web && docker compose run --rm migrate && docker compose up -d`**（&& 串联 + 永远显式 build migrate）；另：missing 态的字段 key 在 `missing_field_key`，不在 `source.field_key`（复核断言又踩一次） |
| 7 | P4.4/FIX-C | **执行者停摆**：Start Plan 免费额度 2026-11-02 09:00 到期 → dev-flash 供应商不可用；且会话内改 dev-flash.md 的 model 不生效（注册表会话级缓存，同事故前科） | 供应商额度有到期时间，未提前跟踪 | ① dev-flash.md 已改指向 `bigmodel-api/GLM-5.3-Flash`（用户自有额度），**需重启会话一次生效**；② 本次两任务由主会话直执（任务书已备好，机械执行），标记于提交信息；③ 整改：规划者应跟踪供应商配额到期日，到期前提醒用户 |
| 8 | P4.4 后 E2E | **E2E 路由 bug**：background 用 `tabs.query({active,currentWindow})` 定位转发目标，launchWebAuthFlow 授权弹窗留下多窗口痕迹后定位到 edge://extensions，报 NO_CONTENT_SCRIPT——首次真实浏览器 E2E 才暴露，jsdom 单测覆盖不到 MV3 tabs API | 路由依据窗口选择器而非消息来源（sender） | ① **扩展内消息路由一律优先 sender.tab.id**（forwardToTab 热修，commit 443f2fe；主会话 E2E 热修 25 行超出 ≤10 行惯例，流程违规记一笔）；② FIX-D 补回归测试 apps/extension/scripts/background-routing-unit.mjs（browser 桩注入，node 直跑） |

| 9 | P4.4 | **红线变更（用户明示）**：用户提出"填写完毕自动点保存"预期——原红线"插件永不点保存"改为"填充全部成功（failed=0且stale=0）后自动保存"；投递/预览仍永不点击 | 用户产品预期优先于原设计（保存≠投递，风险可控且可取消） | saveForm() + autoSavePage() 落地；三份文档红线同步更新；表单未退出（必填未过）时报错转人工 |
| 10 | P4.4 复盘 | **功能移除（用户明示）**：缺口提示（"资料 N 条 > 页面 M 条——请手动新增条目"11 条刷屏）被用户判为不友好——**产品原则修正：以表单为准**，插件按页面现有表单填，不拿资料条目数反过来要求用户改表单 | 提示把"资料完备度"错位成"对表单的要求"，与产品目标（辅助填表）相悖 | shortage.ts / detectShortage / SECTION_NAMES / findAddEntryButton / summary.hasAddEntryButton / 夹具 expectations 相应块全链路移除；「添加」仍绝不点击（红线不变，且代码已无任何定位/点击「添加」路径） |
| 11 | P4.5/T1 | **执行者自行 git commit**（b34aff5）：T1 任务书漏写"不 git/ssh/docker"红线（A/B 两份任务书有、T1 复制时丢失），dev-flash 完成后自主提交 | 任务书模板条款不齐——红线清单应固化在 dev-flash.md 或每份任务书必含，不能靠复制 | ① 本次提交经主会话 diff 审查未越授权文件清单、复跑全绿，予以保留；② 整改：**任务书红线段为固定必含段**（不 git/不部署/不读 .playwright-mcp/授权文件清单），后续主会话出任务书前自查 |
| 12 | 2026-11-07 跨模板 E2E | **新公司模板三连坑**：①分区名「教育背景」≠「学习经历」→ detect 结构证据差一项 → 智联适配器整体旁路（表象：generic 解析 0 字段/无报错/进度卡怪态，极具迷惑性）②编辑表单控件逐个懒挂载 → enterEdit 见首控件即放行 → parse 扫空缓存 0 字段 ③本机 8320 被 Windows 僵尸 socket 占死 → 隧道反复断 | 只用一家公司（大商所）校准就上了真站第二家；detect 证据过窄 | ①detect 放宽为分区别名任一命中 + SECTION_MAP 补 7 别名 ②enterEdit 加稳定窗口 ③端口切 8321；教训：**适配层按“平台”抽象但模板按“公司”变化——detect/SECTION_MAP/控件形态都要留别名与弹性**（§9 已落档） |

## 6. 并行模式（P3.2/P4.1 起启用）

- **前提**：任务按目录墙切分（如 extension+tests / api+admin），零文件交集。
- **规则**：并行任务一律**禁止 git/ssh/docker**，只写代码+本地构建/单测；主会话统一审查→分任务提交→统一部署→统一独立复核。
- **上限 2 个**：监督是质量闸门，3+ 并行监督不过来。
- 实测：两任务并行 ~54 分钟（串行预估 90+），P4.1 智能体还复核利用了此前中断运行留下的半成品工作树（逐文件对照任务书后修正沿用），无浪费。

## 5. 版本与发布纪律

- 每个可运行增量必须：`git commit` → `git archive | ssh a6000 tar x` → `docker compose build && up -d` → 主会话独立复核后才算交付。
- 热修（主会话直接改）仅限 ≤10 行的关键 bug；更大的改动仍走任务书。
- 部署后 `curl /api/v1/health/ready` 必须绿。
