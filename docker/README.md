# Docker 服务统一管理

在 `docker/` 下用 Docker Compose 管理 `auto-resume`。管理端和插件共用本机入口 <http://127.0.0.1:8321>。MySQL 数据保存在 Docker 命名卷 `auto-resume_auto_resume_mysql`。

## 目录结构

```text
docker/
├── docker-compose.yml    # 项目名、服务、依赖、网络和卷
├── .env.example          # 新环境的配置模板
├── .env                  # 本机凭据、MySQL 镜像标签和端口，Git 忽略
├── api/
│   └── Dockerfile        # API 与 Alembic 共用，读取 backend/uv.lock
└── web/
    ├── Dockerfile        # 按 frontend/pnpm-lock.yaml 构建管理端并打包测试样例
    └── nginx.conf        # 提供静态文件，将 /api/ 转发给 API
```

两个构建上下文都是仓库根目录，入口由 [Compose](docker-compose.yml) 指定。[构建白名单](../.dockerignore)排除本机虚拟环境、依赖目录、凭据和生成物。API 镜像只复制已同步的虚拟环境与运行代码。管理端从 [frontend](../frontend/) 读取 pnpm 工作区配置，只安装 [web](../frontend/web/) 所需依赖。测试夹具不进入镜像，本机调试方法见[开发说明](../README.md)。

## 常用命令

当前 Ubuntu 使用 Windows Docker Desktop，在 WSL 终端执行以下命令。

```bash
cd /home/jy/code/auto-resume/docker
docker.exe compose ps -a
docker.exe compose up -d --no-build --pull never   # 使用已导入的镜像
docker.exe compose logs --tail 50 api
docker.exe compose stop                            # 停止并保留数据
```

已配置 Linux Docker CLI 或 Docker Desktop WSL 集成的环境可用 `docker compose`。从源码更新时，在本目录执行以下命令。

```bash
docker compose build api migrate && docker compose up -d api
docker compose build web && docker compose up -d web
```

Compose 会等待 migrate 成功后再启动 API。只修改依赖或源码时也要重新构建，使用 `--no-build` 会继续运行先前的镜像。

## 服务与端口

| 服务 | 用途 | 端口和启动条件 |
|---|---|---|
| mysql | 存储账号、简历、经历和填写记录 | 仅容器网络 3306，使用 `MYSQL_IMAGE` 指定版本 |
| migrate | 执行 `alembic upgrade head` | 等待 MySQL 健康，执行成功后退出，退出码为 0 |
| api | FastAPI 后端 | 仅容器网络 8000，等待迁移成功 |
| web | Nginx 管理端和 API 入口 | 等待 API 健康，绑定 `127.0.0.1:${WEB_PORT}` |

用 [就绪检查](http://127.0.0.1:8321/api/v1/health/ready) 验证数据库连接，用 [字段目录摘要](http://127.0.0.1:8321/api/v1/field-catalog/summary) 验证业务接口。

## 数据与配置

- 本机已从服务器恢复独立快照。两端之后各自写入，登录使用快照中的应用账号。本机数据库使用独立凭据。
- 新环境首次部署时，复制 `.env.example` 为 `.env` 并填入凭据。保持 `DATABASE_URL` 与 MySQL 应用用户、密码及库名一致。空库可通过 `APP_ADMIN_INITIAL_PASSWORD` 创建首个管理员。首次从源码启动用 `docker compose up -d --build`。
- 本机 `WEB_PORT=8321`，服务器原有入口为 8320。切回服务器前应先停止本机 Web 服务，释放隧道使用的 8321 端口。
- `docker compose down` 保留命名卷。加上 `-v` 会删除卷及其中的数据库。

## 可选的 AI 服务

字段映射和社团分类使用 DeepSeek。BOSS 超长草稿可选择已接入的内网服务。通过本地 `docker/.env` 设置 `APP_LOCAL_AI_HOST`、`APP_LOCAL_AI_PORT`、`APP_LOCAL_AI_MODEL`，需要认证时使用独立的 `APP_LOCAL_AI_API_KEY`。当前兼容可信隔离网络内的 HTTP 接口。先从 API 容器核对 `/v1/models` 和鉴权，再用合成材料验证 `/v1/chat/completions` 返回的结构、长度及事实。更换地址时一起核对模型名与凭据归属，避免将旧服务凭据发给新服务。更新本地配置后须重建 API 容器，仅重启不会重新加载 Compose 环境变量。

从项目根目录执行 `bash docker/configure-deepseek.sh`，按终端提示静默输入新的密钥。脚本只替换本地 `docker/.env` 中相应配置，并重建 API 容器。先完成进行中的填写任务。密钥不传给浏览器、Web 容器和迁移任务。详见 [AI 辅助设计与运行说明](../docs/ai-assist.md)。
