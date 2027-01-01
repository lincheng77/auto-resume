# auto-resume

在管理端维护简历，用浏览器扩展填写招聘表单。默认使用本地规则。51job 和 BOSS 支持主动请求字段映射建议，资料中心支持单条社团分类建议，BOSS 没有足够字数时可先本机摘选，再选择模型精简。见 [AI 辅助设计](docs/ai-assist.md) 和 [多用户架构审查](docs/multi-user-architecture.md)。

**日常使用走分步模式。** 进入目标大项，点「按步骤开始」，选择记录并解析。核对方案后点「确认填充」。填写后插件回读结果，检查新出现的字段，再尝试保存。自动化入口目前只处理当前表单，跨记录和跨大项仍待开发。

## 多用户使用

[多用户架构审查与发布条件](docs/multi-user-architecture.md)记录了权限边界、版本要求、风险和回归方法。当前默认入口只监听本机。每人独立开户、维护档案并授权自己的浏览器扩展。升级到扩展 0.1.20 时请一起更新 API 与管理端，重新授权并重新解析旧方案。

已更新 API 的私有部署中，维护者可在项目根目录执行 `docker compose -f docker/docker-compose.yml exec api python -m app.create_user 新用户名`，按提示在终端中输入密码。没有公开注册入口，普通用户不能借此读取其他人的资料。

## 在本机运行

已有本机镜像和配置时，在 Ubuntu 项目根目录执行以下命令。首次配置、源码构建和数据卷说明见 [Docker 运维](docker/README.md)。

```bash
docker.exe compose -f docker/docker-compose.yml up -d --no-build --pull never
docker.exe compose -f docker/docker-compose.yml ps -a
```

打开 [管理端](http://127.0.0.1:8321) 或检查 [API 就绪状态](http://127.0.0.1:8321/api/v1/health/ready)。本机使用独立数据卷，无需连接远端。

## 从源码开发

[backend/](backend/) 用 uv 管理 Python 3.12 和后端依赖。[frontend/](frontend/) 是 pnpm 工作区，包含 [web/](frontend/web/) 和 [extension/](frontend/extension/)。前端使用 Node.js 22.12 或更高版本，pnpm 版本由 [frontend/package.json](frontend/package.json) 指定。

在 Ubuntu 的仓库根目录安装依赖并运行完整检查。

```bash
uv sync --directory backend --locked
pnpm -C frontend install --frozen-lockfile
uv run --directory backend --locked python scripts_offline/run_all.py
pnpm -C frontend check
```

### 开发管理端和扩展

以下命令在 `frontend/` 内运行。留在仓库根目录时，可用 `pnpm -C frontend <命令>`。

| 任务 | 命令 |
|---|---|
| 启动管理端 | `pnpm dev:web` |
| 启动扩展开发模式 | `pnpm dev:extension` |
| 构建管理端或扩展 | `pnpm build:web` 或 `pnpm build:extension` |
| 单独运行测试 | `pnpm test:web` 或 `pnpm test:extension` |
| 测试、类型检查和构建两个前端 | `pnpm check` |
| 根据后端字段目录更新扩展 | `pnpm gen:catalog` |

Vite 默认将 `/api` 转发到本机 Docker 的 8321。单独启动后端时可用 `API_PROXY=http://127.0.0.1:8000 pnpm dev:web`。扩展默认连接 8321，测试样例不打入部署镜像。需要手工调试时从项目根目录运行 `python3 -m http.server 8088 --bind 127.0.0.1 --directory tests`，打开[本机样例](http://127.0.0.1:8088/fixtures/forms/native-basic/)。

构建扩展后，在 Edge 开发人员模式下选择「加载解压缩的扩展」，从仓库根目录进入 `frontend/extension/.output/chrome-mv3`。旧路径登记的扩展需要改用新目录并核对授权状态。要让右下角「简」在普通 HTTP(S) 网页自动出现，在 Edge 的扩展详情中将「站点访问权限」设为「在所有站点上」。重载扩展后可先新开网页验证，已打开的页面请保存编辑后再刷新。智联分步填写仅在智联校园简历页提供。

首次点「连接资料中心」后，请在插件打开的标签页登录。页面会自动回到「浏览器扩展连接请求」，核对账号后点「批准连接」。若旧标签页已进入「我的资料」且插件一直等待，关闭此次连接打开的资料中心标签页，回插件重新发起连接。无需刷新正在填写的招聘页。

在 [BOSS 直聘校园简历页](https://xiaoyuan.zhipin.com/volunteer/index) 打开「简」。点模块名定位，点「选择此表单」进入模块。核对网页条目及对应的档案记录后点「解析并匹配」，勾选空白项并确认填充。操作范围见 [BOSS 校园简历适配](docs/adapter-boss-campus.md)。

在 51job 校园简历页打开「简」，点模块名定位。先点「选择此表单」，再选要编辑的网页记录或「新增」。列表中已有展开的表单可选「继续编辑」或「继续新增」。教育、实习、工作和证书要先选对应的档案记录。自我评价直接取自我介绍。在校实践可选择一条校园经历、社会实践或项目经历。网页已有记录和本地档案是两次独立选择。点「解析并匹配」，核对勾选项后再确认填写。普通填写后在网站核对并保存。也可在同一模块用「保存并编辑」或「保存并新增」切换记录，只有本次填写回读通过且没有空项时才保存。遇到缺项或保存结果不明，请先在网页核对，避免重复保存。范围见[实施计划](docs/implementation-plan.md#51job-单页简历适配)。

在「获得证书」点「选择此表单」后，网页卡片和本地档案分开显示。普通证书默认选中，网页已有或同名不清的会跳过。获奖项只有勾选后才会按奖项名称和获奖日期填写到「其他证书」及时间栏。已展开证书表单时可先点「检测可填项」，只读菜单。批量新增由本人点击「逐条填写并保存」启动。手动删除网页记录不会删除本地档案。

Edge 更新扩展后，旧标签保留着上一版面板时，点击工具栏的 Auto Resume 图标即可在原 51job 或 BOSS 校园简历页面恢复插件。网页草稿保留，插件内的匹配方案需要重新获取。

**父母信息**展开后直接点「解析并匹配」，无需选择记录。预览里可核对父母两方的字段，再点「确认填充」。档案中某一方没有记录或有多条记录时会跳过这一方，需在网页核对后手动保存。

**其他家庭成员信息**也直接点「解析并匹配」。档案中有多位成员时，在网页补充称谓或姓名再匹配。插件只使用唯一符合的非父母成员。没有记录时可以跳过，已有信息不一致时请核对后再试。

**IT 技能**可直接点「批量填写」。默认全选可新增的技能，网页已显示同名记录时会跳过。请先核对缺少技能名的旧卡片，按需取消勾选。点「逐条填写并保存」后保持网页在前台，插件核对新增卡片后再处理下一条。中途可停止。遇到不匹配会保留现场，若已请求保存，请先查看网页再决定是否继续。只想预览时，先展开一张技能表单并只勾选一条，点「单条匹配（手动保存）」。

### 开发后端

在 `backend/` 内运行 `uv run --locked uvicorn app.main:app --reload --port 8000`。独立启动前，需在终端配置可访问开发库的 `DATABASE_URL`。首次使用空开发库先运行 `uv run --locked alembic upgrade head`。Compose 的 MySQL 仅对容器网络开放。

在各自目录中用 `uv add <包名>` 或 `pnpm --filter web add <包名>`、`pnpm --filter extension add <包名>` 修改依赖，并同步维护 [uv.lock](backend/uv.lock) 或 [pnpm-lock.yaml](frontend/pnpm-lock.yaml)。

## 开发文档

- [表单字段适配与排查手册](docs/field-mapping.md)按现象定位问题，说明字段别名、取值、单位转换和控件回读。
- [实施计划与验收](docs/implementation-plan.md)列出当前缺口、优先级和完成标准。
- [填写流程与站点适配](docs/pipeline-spec.md)说明绑定、写入和保存条件。
- [表单协议](docs/form-protocol.md)定义请求、响应、授权和数据边界。
- [维护约定](AGENTS.md)收录安全要求、回归命令和排错经验。
