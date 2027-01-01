#!/usr/bin/env bash
# 从 Ubuntu 终端运行。密钥不经参数、命令历史、扩展或构建上下文。
set +x
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077
[[ -f .env && ! -L .env ]] || { printf '%s\n' '请先准备 docker/.env 普通文件。' >&2; exit 1; }
IFS= read -r -s -p '输入新的 DeepSeek API Key（不回显，回车确认） ' key </dev/tty
printf '\n'
[[ $key =~ ^sk-[[:alnum:]_-]{16,160}$ ]] || { printf '%s\n' '密钥格式无效，未改变配置。' >&2; exit 1; }
# 只替换指定变量，保留其他配置，不在终端输出任何配置内容。
exec 9< .
flock -n 9 || { printf '%s\n' '另一个配置进程正在运行。' >&2; exit 1; }
tmp=$(mktemp .env.tmp.XXXXXXXX)
trap 'rm -f -- "$tmp"' EXIT
awk '!/^[[:space:]]*(export[[:space:]]+)?DEEPSEEK_API_KEY[[:space:]]*=/' .env > "$tmp"
printf 'DEEPSEEK_API_KEY=%s\n' "$key" >> "$tmp"
unset key
mv -f -- "$tmp" .env
trap - EXIT
printf '%s\n' '已更新 docker/.env。正在仅重建 API 容器。'
docker compose up -d --no-deps --force-recreate --wait api
