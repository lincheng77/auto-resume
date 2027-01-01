FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY frontend/package.json frontend/pnpm-workspace.yaml frontend/pnpm-lock.yaml ./
COPY frontend/web/package.json ./web/
RUN corepack enable && pnpm --filter web install --frozen-lockfile
COPY frontend/web/ ./web/
RUN pnpm build:web

FROM nginx:1.27-alpine
COPY docker/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 80
