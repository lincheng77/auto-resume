# auto-resume 项目记忆

> ZCode 每次会话自动加载本文件（工作区指令）。它是一个不断积累的项目记忆：每解决一个问题，就把可复用的结论并进来——
> 新增条目、合并重复、就地改写被推翻的旧结论（不追加互相矛盾的备注）。认识逐轮上升，下一轮直接站在这一轮的结论上。
> 保持精简：能合并就合并，过时的当场删改。详细过程不写在这里：任务台账在 `docs/implementation-plan.md`（T 编号），
> 流程契约在 `docs/pipeline-spec.md`，开发边界／发布纪律／安全红线在 `docs/dev-workflow.md`。
> 截至 2026-12-13：任务做到 T51，字段目录 1.3.22（279 个字段），扩展 0.1.5。

## 1. 与用户的协作约定

- **少看、少推演**（用户 2026-12-13 反馈原话：「不要每次都看看看看看，也不要每次都雷霆大思考」）。动手前先在本文件按现象查结论；
  已有结论直接用，不为「保险」重复确认；只为当前改动缺不了的事实做一次定向查看。
  回复直接给结论、改了什么、验证到哪一步，少播报探查过程（这一句是我对原话的理解）。
- **每次的解法和好的做法都要沉淀到这里**（用户 2026-12-13 要求，包括这条要求本身）。
- **收尾动作**（每个问题固定走一遍）：回归 → 需要时部署并核验 → 写 `implementation-plan.md` 的 T 行（契约有变再改 `pipeline-spec.md`）
  → 更新本文件第 4–7 节 → 如实汇报哪些验证了、哪些没验证。
- 用 9211 调试 Edge，不用内置浏览器；不用子智能体。
- 真实招聘页上的解析、填充、保存、切换大项由用户本人操作，助手只读诊断；刷新用户标签页前先只读确认没有未保存的编辑表单。
- 只在用户要求时 commit／push；服务器部署按当次授权进行；不擅自删除记录或覆盖运行库。
- 「自动化开始」按钮保留，最后才开发。
- 安全红线全文见 `docs/dev-workflow.md` §6：永不点「立即投递」「预览」；不读密码框／验证码／隐藏域；`.playwright-mcp/` 绝不读写；
  秘密只在 `docker/.env`（不读值不打印）；令牌不进 content script、不读取不打印（只看有无与过期时间）；不上传整页 HTML 或带 token 的 URL。

## 2. 项目地图

| 位置 | 是什么 |
|---|---|
| `apps/extension` | MV3 扩展（WXT + Vue3 + TS）：解析页面表单 → 后端匹配 → 填写并回读。面板与 content script 同 bundle（Shadow DOM，host `auto-resume-panel-host`）；令牌只存 background 的 `chrome.storage.local` |
| `apps/api` | FastAPI + MySQL：字段目录、档案、别名、匹配（`app/services/resolver/{matching,pipeline,converting,deriving}.py`） |
| `apps/admin` | 管理端（Vue3 + ant-design-vue 4）：简历维护 `views/ProfileDetail.vue` + `components/SchemaForm.vue`、字段目录、别名 |
| `docker/compose.yml` | compose 项目 `auto-resume`：`api`／`migrate`／`web`(nginx)／`mysql` |
| `docs/` | `pipeline-spec.md` 流程契约（权威）、`implementation-plan.md` 任务台账、`dev-workflow.md` 约定与红线、`form-protocol.md` 协议 |

## 3. 环境与命令速查

- **调试 Edge**：`--remote-debugging-port=9211`；扩展 ID `ccbomcinddhlkfabnhpeiachgadblmok`，以「加载解压缩的扩展」登记在
  `apps/extension/.output/chrome-mv3`；资料目录 `C:\Users\14980\AppData\Local\ar-edge-profile`；启动脚本 `C:\Users\14980\AppData\Local\ar-cdp\open-debug-edge.ps1`。
- **运维脚本**：都在 `C:\Users\14980\AppData\Local\ar-cdp\`。`.mjs` 用 playwright-core `connectOverCDP('http://127.0.0.1:9211')` 只读看页面与面板
  （`list-tabs`、`tabs-form-state`、`read-panel-rows <标签…>`、`ext-auth-state`）；服务器端 Python 用
  `ssh a6000 'docker exec -i auto-resume-api-1 python -' < 脚本.py`；`verify-t50.py` 用真实档案跑解析看取值。
- **后端地址**：扩展请求 `http://127.0.0.1:8321/api/v1`，来自隧道
  `ssh -N -L 8321:127.0.0.1:8320 -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ConnectTimeout=10 -o BatchMode=yes a6000`
  （后台任务；本机可能另有别人的 8320 隧道，勿动）。
- **服务器 a6000**：地址 `10.117.5.2`，SSH 端口 `23121`，经 `192.168.68.3:10093` 转发进来（`ssh a6000` 已配好）；源码 `/opt/dmd/code/auto-resume-source-0.1.4`
  （不是 git，靠拷贝源码再构建）；容器 `auto-resume-{api,web,mysql}-1`，web 只绑 `127.0.0.1:8320`。默认档案 ID `75f8e935fbe74486a40566340427f506`。
- **发布步骤**（`docs/dev-workflow.md` §4）：① `diff-md5.py` 比对本地与服务器源码，确认只有本次文件不同 → ② 服务器备份到
  `/opt/dmd/code/backup-<事由>-<时间戳>` → ③ scp 同步并核对 md5 → ④ API 改动：`docker compose build api migrate && docker compose run --rm migrate && docker compose up -d api`；
  管理端改动：`docker compose build web && docker compose up -d web` → ⑤ 核验 `/api/v1/health/ready`、容器内代码或目录版本，并用真实数据跑一遍。
- **回归命令**：扩展（`apps/extension`）`npm run -s test:panel-startup`、`test:drivers`、`test:identity`、`test:cancel-dialog`、`test:routing`、
  `test:autonomous`、`test:yaml`、`test:parser`、`typecheck`、`build`，目录变更后 `gen:catalog-lite`；后端离线单测（无数据库）
  `python apps/api/scripts_offline/{resolver_scope_unit,aliases_unit,resolver_release_unit}.py`；管理端（`apps/admin`）`npm run -s test:candidates`、`npm run build`。

## 4. 关键机制（已定的结论，直接用）

- **目录**：`apps/api/data/field-catalog.json`，镜像 `docs/field-catalog-v1.json` 必须与它逐字节一致；`counts` 由装载器校验，增删字段要同步；
  `load_catalog()` 带 `lru_cache`（容器内换目录＝重新部署）。
- **别名**：多对多。目录别名改目录（版本号 +1，部署后生效）；用户别名在 `field_aliases`（scope=user，`POST /api/v1/field-aliases`），每次请求查库、即时生效。
- **匹配**：归一化后全等，不做模糊；对外 `match_method` 对目录 label 命中也是 `alias`；同名标签跨区段且无 scope 时如实 `ambiguous`；
  面板可传 `key_candidates` 指定字段；basics／intention 区段不受记录区段 scope 约束。
- **取值**（`converting.convert_value`，枚举类）：逐个候选 → 精确 → 归一化 → 值同义词表 `_VALUE_SYNONYMS`（全局、双向、显式登记、不做模糊）→ 带单位数字。
- **候选链（T43）**：值内半角 `|` 分隔多个候选，从左到右是优先级，所有字段通用；填写时取页面上有的第一个，只选一项，不是多选；
  页面选项没探测到时整条交给插件逐个尝试。
- **简历维护（T51）**：枚举／字典字段是候选值列表（添加／调序／删除），存库仍是候选链字符串，全删存 null；普通文本字段可直接在输入框里用 `|` 写多个。
- **后端校验**：`profiles._clean_payload` 只拦未知键和数字／布尔类型错误，枚举值不校验。

## 5. 解法库（按现象查）

| 现象 | 根因 | 解法 | 台账 |
|---|---|---|---|
| 面板「已停止：扩展令牌已失效，请重新连接」 | 多为管理端网页登录（7 天）过期——列档案／列记录接口只认 Cookie，不认扩展令牌；文案误导 | 已做自动重连并重试只读步骤（T49）；根治（这些接口认扩展令牌）未做 | T49 |
| 面板某行「缺失／未匹配」 | 页面标签不在字段目录 | ① 用户别名（即时生效，不用部署）② 目录加别名或新字段（版本 +1，部署）③ 当场用「指定对应的简历字段」下拉 | T48、T48b |
| 面板「资料值「X」不在控件选项中」 | 字段匹配上了，值对不上 | ① 同一个意思、写法不同 → 登记值同义词（改 API，需部署）② 几个值都能接受 → 简历值改成候选链 `A\|B`（不用部署）③ 都不行 → 当场补 | T43、T50、T51 |
| 同一标签在两个区段都有（企业名称、职位名称、经历类别） | work 与 internship 有同名字段 | 无 scope 时如实 ambiguous；解析前绑定记录后按区段唯一命中，值取自绑定的记录 | T27c、T38–T40、T48b |
| 部署后页面没变化 | 面板留的是上一次解析结果 | 点「再次解析」；扩展代码改动还要重载扩展并刷新页面 | — |
| 确认填充后冒出新字段 | 上游选择触发条件字段 | 自动接续：再解析 → 只填新冒出的空字段 → 才保存，最多 3 轮（T47） | T47 |
| 确认填充后没保存就停了 | 新字段并入已处理后误判「没有新字段」 | 分开「用户确认方案时的字段」与「已处理过的字段」两个集合（T47） | T47 |
| 日期字段被当成只填月份 | `el-date-editor` 修饰类误判 | `month_only` 判定收窄，`--date` 明确排除（T29） | T29 |
| 经历卡里的「证明人」三项 | 由闸门字段控制显隐，且跨区段 | `work.has_referee` 闸门 + 证明人三键跨区段映射（T28） | T28 |

## 6. 踩过的坑

- **脚本落盘**：含反斜杠转义或中文的 Python／JS 不要用 heredoc 或 `node -e`（反斜杠被吃、中文被错误解码、多行报 Permission denied）
  → 用写文件工具落到 `C:\Users\14980\AppData\Local\ar-cdp\` 再执行。
- **查目录 JSON 里的中文**：别用 grep（曾因此漏掉「专业技术职级」）→ 用 Python `json` 读。
- **管理端 antd 4**：两个汉字的按钮会渲染成「保 存」（定位用 `/保\s*存/`）；主按钮禁用后没有 `.ant-btn-primary` 类；
  `a-auto-complete` 无匹配项时回车会清空输入并抛 `select(undefined)`（T51 的编辑器已拦截）。
- **管理端界面验证**（没有组件测试框架）：照 `ar-cdp\harness-candidates.mjs` 的套路——本地静态托管 `apps/admin/dist` + `page.route` 模拟 `/api/v1`
  + 独立无头 Edge（临时资料目录，不碰 9211 的调试 Edge 和真实数据）。
- **MV3 后台**：浏览器级 CDP 会话不能 `ServiceWorker.enable`（要唤醒后台就往临时标签页注入 content script）；`enable-ext.mjs` 调完会挂起（动作其实成功）。
- **未打包扩展**：调试 Edge 的资料目录必须开「开发人员模式」，否则扩展被禁用（`unsupportedDeveloperExtension`）。
- **隧道断开**（后台任务报 `Connection reset by peer` 或 `closed by remote host`，随后 `192.168.68.3:10093` 拒绝连接，6–8 分钟后自行恢复；
  2026-12-14 至 12-21 共 4 次，机器没重启、容器和数据不受影响；其中 3 次始于 05:32–05:37、都在 05:42–05:43 恢复——疑似 `192.168.68.3` 上 05:30 左右的定时任务，
  另 1 次是 12-20 12:36）。已查明不在 a6000：它的地址是 `10.117.5.2`、sshd 端口 `23121`，
  SSH／网络／防火墙／Docker 自 2026-09-27 起都没重启过；`192.168.68.3:10093` 是前面的一层端口转发，中断来自这一层（哪台设备、为何重启未查）。
  处置：不用排查 a6000，挂后台循环每 20 秒 `ssh a6000 -T true` 探一次，恢复后重新起隧道（第 3 节的命令），
  核对经隧道的 `/api/v1/health/ready` 为 200 即可；根治要查 `192.168.68.3` 上做转发的服务。

## 7. 已知限制（未做，等用户决定；做完就删）

- 复选框组（如智联「专业资格」8 个复选框）不支持自动勾选。
- 页面一个输入框对应简历两个字段（「紧急联系人及与本人关系」＝姓名＋关系）不支持拼合。
- 「技术职称」（填名称的文本框）和「固定电话」在目录里没有对应字段（目录里只有「专业技术职级」）。
- 页面选项没探测到时，面板原样显示候选链（如「优秀|健康」），实际仍只填一个。
- 列档案／列记录接口不接受扩展令牌（7 天一过期，由 T49 自动重连兜底）。
- 未匹配标签的多对多面板改造（下拉多选＋记住）待用户确认。
