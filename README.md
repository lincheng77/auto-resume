# auto-resume

自动填写求职简历表单系统：浏览器插件（解析/填充）+ 管理网站（资料维护）+ FastAPI 后端 + MySQL。

**从 `docs/implementation-plan.md` 开始阅读。** 设计文档与字段目录见 `docs/`。

## 本地开发

```bash
# 管理端
pnpm install && pnpm dev:admin
# API（需要本地/远端 MySQL，见 docker/.env.example）
pnpm dev:api
```

## 部署（a6000，SSH 隧道访问）

```bash
cd docker && cp .env.example .env  # 填好秘密
docker compose up -d --build
# 本机访问：ssh -N -L 8320:127.0.0.1:8320 a6000 → http://127.0.0.1:8320
```
