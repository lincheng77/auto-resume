// API 客户端 —— background service worker 专用。
// 红线：content script 永远不 import 本模块；令牌只存在 background 的 chrome.storage。
// 不携带管理端 Cookie。批准由管理页单独完成。

import { API_BASE } from './config';

export class ApiError extends Error {
  status: number;
  detail: unknown;

  constructor(status: number, detail: unknown) {
    super(apiErrorText(status, detail));
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

function apiErrorText(status: number, detail: unknown): string {
  if (typeof detail === 'string' && detail) return detail;
  if (detail && typeof detail === 'object') {
    const d = detail as Record<string, unknown>;
    if (typeof d.message === 'string') return d.message;
    if (typeof d.detail === 'string') return d.detail;
  }
  return `HTTP ${status}`;
}

export interface RequestOptions {
  signal?: AbortSignal;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** 扩展令牌（Bearer）。仅授权发起与换码无需令牌。 */
  token?: string | null;
}

export async function request<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, token } = opts;
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      signal: opts.signal,
      credentials: 'omit',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new ApiError(0, `网络请求失败（API ${API_BASE} 不可达）：${e instanceof Error ? e.message : String(e)}`);
  }

  if (!res.ok) {
    let detail: unknown = null;
    try {
      detail = await res.json();
    } catch {
      detail = await res.text().catch(() => null);
    }
    throw new ApiError(res.status, (detail as { detail?: unknown })?.detail ?? detail ?? res.statusText);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
