# 构建上下文为仓库根目录（见 docker/compose.yml 的 web.build），以便把
# tests/fixtures 打进镜像，供扩展在 /fixtures/ 下加载测试表单。
FROM node:20-alpine AS build
WORKDIR /app
COPY apps/admin/package.json ./apps/admin/
WORKDIR /app/apps/admin
RUN npm install --no-audit --no-fund --registry=https://registry.npmmirror.com
COPY apps/admin/ ./
RUN npm run build

FROM nginx:1.27-alpine
COPY apps/admin/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/admin/dist /usr/share/nginx/html
COPY tests/fixtures /usr/share/nginx/fixtures
EXPOSE 80
