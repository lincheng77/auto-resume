// 唯一硬编码配置点。其余模块一律从这里导入，禁止散落写死地址。
// 默认访问本机 Docker 的 8321，nginx 将 /api 反代至 API。远程模式通过同一端口转发。

/** 后端 API 基址（扩展后台专用） */
export const API_BASE = 'http://127.0.0.1:8321/api/v1';

/** 管理站来源（扩展授权页 /extension-auth 所在站点，与 API_BASE 同源） */
export const WEB_ORIGIN = 'http://127.0.0.1:8321';
