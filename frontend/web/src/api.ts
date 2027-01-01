import axios from 'axios'
import { message } from 'ant-design-vue'

export const http = axios.create({ baseURL: '/api/v1', withCredentials: true })

http.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401 && location.pathname !== '/login') {
      // 授权页在路由守卫之外。预检和批准期间的 401 都要保留同一请求，
      // 整段作为单个站内回跳参数编码，避免嵌套的回调地址或 & 被再次拆分。
      const campusLink = /^\/profiles\/[A-Za-z0-9_-]+$/.test(location.pathname) && location.search === '?section=campus'
      if (location.pathname === '/extension-auth' || campusLink) {
        const redirect = location.pathname + location.search
        location.replace('/login?redirect=' + encodeURIComponent(redirect))
      } else {
        location.href = '/login'
      }
    }
    return Promise.reject(err)
  },
)

export function errText(err: unknown): string {
  const e = err as { response?: { data?: { detail?: unknown } }; message?: string }
  const detail = e.response?.data?.detail
  if (typeof detail === 'string') return detail
  if (detail && typeof detail === 'object' && 'message' in (detail as Record<string, unknown>)) {
    return String((detail as Record<string, unknown>).message)
  }
  return e.message || '请求失败'
}

// ---------- P3.1 档案导入/导出/缺失清单/示例档案 ----------
export const profileIoApi = {
  // 导出档案 JSON（blob 下载用）
  export: (id: string) => http.get(`/profiles/${id}/export`, { responseType: 'blob' }),
  // 导入（dry_run=true 只校验返回差异报告；false 正式写库）
  importDryRun: (data: object, mode: 'create_new' | 'merge', target_profile_id?: string) =>
    http.post('/profiles/import', { data, mode, target_profile_id, dry_run: true }),
  importApply: (data: object, mode: 'create_new' | 'merge', target_profile_id?: string) =>
    http.post('/profiles/import', { data, mode, target_profile_id, dry_run: false }),
  // 缺失清单（必填未填，按分区分组）
  missing: (id: string) => http.get(`/profiles/${id}/missing`),
  // 用合成示例数据创建档案
  fromSample: () => http.post('/profiles/from-sample'),
}

export { message }
