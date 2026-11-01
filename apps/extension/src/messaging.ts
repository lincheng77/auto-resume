// 插件内部消息通道（与 docs/form-protocol.md 的"插件↔后端协议"无关，纯本地）。
// 链路：面板（页面 Shadow DOM）→ chrome.runtime.sendMessage
//      → background（授权 / 调 API / 转发到当前活动标签页）→ chrome.tabs.sendMessage
//      → content script（解析器宿主 / 填写执行）→ 原路返回。
// 红线：令牌只留在 background；AR_FILL 下发给 content 的只有本次确认字段的值。

import { browser } from 'wxt/browser';
import type { ParseSummary } from './parser/types';

export const MSG_PREFIX = 'AR_';

// ---------------------------------------------------------------------------
// 协议 TS 镜像（docs/form-protocol.md §2/§3；与 apps/api/app/schemas/fill.py 对应）
// ---------------------------------------------------------------------------

export type MatchStatus = 'resolved' | 'missing' | 'ambiguous' | 'unsupported';
export type FillStatus = 'filled' | 'skipped' | 'failed' | 'stale';

export interface FillValue {
  type: 'string' | 'number' | 'boolean' | 'date' | 'region' | 'multi';
  value: unknown;
}

export interface ResolveSource {
  field_key: string;
  record_id: string | null;
  match_method: 'platform_alias' | 'exact_key' | 'alias' | 'semantic';
  reason: string;
}

export interface ResolveCandidate {
  field_key: string;
  value: FillValue | null;
}

export interface ResolveResultItem {
  field_id: string;
  status: MatchStatus;
  value?: FillValue | null;
  source?: ResolveSource | null;
  reason?: string | null;
  confidence?: 'high' | 'medium' | 'low' | null;
  requires_confirmation?: boolean;
  missing_field_key?: string | null;
  prompt_to_profile?: boolean;
  candidates?: ResolveCandidate[] | null;
}

export interface FillResolveResponse {
  schema_version: number;
  request_id: string;
  profile_revision: number;
  session_id: string;
  expires_at: string;
  results: ResolveResultItem[];
  group_bindings: unknown[];
  warnings: string[];
}

export interface ReportItem {
  field_id: string;
  status: FillStatus;
  verified?: boolean;
  reason?: string | null;
  error_code?: string | null;
}

export interface ReportAck {
  session_id: string;
  stats: Record<string, number>;
}

// ---------------------------------------------------------------------------
// 消息载荷
// ---------------------------------------------------------------------------

/** AR_FILL 下发到 content script 的执行命令：只含本次确认字段的值 */
export interface FillCommand {
  session_id: string;
  form_revision: string;
  /** 用户勾选（确认填写）的 field_id */
  selected: string[];
  /** 用户确认覆盖的 field_id（仅对已有值字段有意义） */
  overrides: string[];
  /** field_id → 协议值（只含 selected 字段） */
  values: Record<string, FillValue>;
}

export interface ExtAuthState {
  connected: boolean;
  /** 令牌过期时间戳（ms），未连接为 null */
  exp: number | null;
}

export type ContentRequest =
  | { type: 'AR_PARSE_GET' } // 取缓存解析结果（无则现场解析）
  | { type: 'AR_PARSE_RUN' } // 强制重新解析
  | { type: 'AR_FILL'; payload: FillCommand }; // 执行填写（受控驱动 + 回读）

export type BackgroundRequest =
  | ContentRequest // 经 background 转发到 content
  | { type: 'AR_CONNECT' } // 发起扩展授权
  | { type: 'AR_GET_STATE' } // 查询授权/档案状态
  | { type: 'AR_RESOLVE'; summary: ParseSummary }; // 组 resolve 请求并调后端

export type BackgroundResponse =
  | { ok: true; summary: ParseSummary; items?: ReportItem[] } // AR_PARSE_*
  | { ok: true; state: ExtAuthState; profileId?: string | null } // AR_CONNECT / AR_GET_STATE
  | { ok: true; resolve: FillResolveResponse; profileId: string } // AR_RESOLVE
  | { ok: true; items: ReportItem[]; report?: ReportAck } // AR_FILL
  | { ok: false; error: string; code?: string };

export type ContentResponse =
  | { ok: true; summary: ParseSummary }
  | { ok: true; items: ReportItem[] }
  | { ok: false; error: string };

/** 面板侧调用：经 background 转发/处理（AR_CONNECT / AR_RESOLVE / AR_FILL / AR_GET_STATE / AR_PARSE_*） */
export function requestBackground(msg: BackgroundRequest): Promise<BackgroundResponse> {
  return new Promise((resolve) => {
    try {
      browser.runtime.sendMessage(msg, (res: unknown) => {
        const err = browser.runtime.lastError;
        if (err) {
          resolve({ ok: false, error: err.message ?? String(err) });
          return;
        }
        resolve(normalizeResponse(res));
      });
    } catch (e) {
      resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
}

/** 面板侧调用：请求解析（原有便捷封装，等价 requestBackground(AR_PARSE_*)） */
export function requestParse(run: boolean): Promise<ContentResponse> {
  return new Promise((resolve) => {
    const message: ContentRequest = run ? { type: 'AR_PARSE_RUN' } : { type: 'AR_PARSE_GET' };
    try {
      browser.runtime.sendMessage(message, (res: unknown) => {
        const err = browser.runtime.lastError;
        if (err) {
          resolve({ ok: false, error: err.message ?? String(err) });
          return;
        }
        resolve(normalizeResponse(res) as ContentResponse);
      });
    } catch (e) {
      resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
}

function normalizeResponse(res: unknown): BackgroundResponse {
  if (res && typeof res === 'object' && 'ok' in res) {
    if ((res as { ok: unknown }).ok === true) return res as BackgroundResponse;
    const code = (res as { code?: unknown }).code;
    return {
      ok: false,
      error: String((res as { error?: unknown }).error ?? '未知错误'),
      ...(typeof code === 'string' ? { code } : {}),
    };
  }
  return { ok: false, error: '响应格式不正确' };
}
