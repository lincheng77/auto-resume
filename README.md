# auto-resume

自动填写求职简历表单系统：浏览器插件自主执行“解析 → 思考 → 执行”，管理网站维护资料，FastAPI 后端按字段目录和规则取值，MySQL 保存资料。当前思考使用确定性规则，后续在思考层接入大模型；智联适配负责大项切换、添加、编辑、确认和保存。

**从 `docs/implementation-plan.md` 开始阅读。** 按步骤开始与自主流水线规范见 `docs/pipeline-spec.md`；设计文档与字段目录见 `docs/`。当前完整自主闭环尚未完成，局部填写成功不等于整份简历自主完成。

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
