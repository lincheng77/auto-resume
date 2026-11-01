import axios from 'axios'
import { message } from 'ant-design-vue'

export const http = axios.create({ baseURL: '/api/v1', withCredentials: true })

http.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401 && location.pathname !== '/login') {
      location.href = '/login'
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

export { message }
