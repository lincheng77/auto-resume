// 唯一硬编码配置点。其余模块一律从这里导入，禁止散落写死地址。
// 说明：本机经 SSH 隧道访问 a6000（ssh -N -L 8321:127.0.0.1:8320 a6000），
// 管理站与 API 同源（nginx /api 反代），插件 content script 也只匹配 127.0.0.1/localhost。
// 端口说明：本地用 8321 转发到服务器 8320——2026-11-07 本机 8320 被 Windows 僵尸 socket
// 占死（进程已亡 socket 残留，通常需重启系统才释放），改走 8321 绕过。

/** 后端 API 基址（扩展后台专用） */
export const API_BASE = 'http://127.0.0.1:8321/api/v1';

/** 管理站来源（扩展授权页 /extension-auth 所在站点，与 API_BASE 同源） */
export const WEB_ORIGIN = 'http://127.0.0.1:8321';
