// 插件内部消息通道（与 docs/form-protocol.md 的"插件↔后端协议"无关，纯本地）。
// 链路：面板（页面 Shadow DOM）→ chrome.runtime.sendMessage
//      → background（转发到当前活动标签页）→ chrome.tabs.sendMessage
//      → content script（解析器宿主）→ 原路返回。
// P2.1 全链路不产生任何网络请求。

import { browser } from 'wxt/browser';
import type { ParseSummary } from './parser/types';

export const MSG_PREFIX = 'AR_';

export type ContentRequest =
  | { type: 'AR_PARSE_GET' } // 取缓存解析结果（无则现场解析）
  | { type: 'AR_PARSE_RUN' }; // 强制重新解析

export type ContentResponse =
  | { ok: true; summary: ParseSummary }
  | { ok: false; error: string };

/** 面板侧调用：经 background 转发给 content script */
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
        resolve(normalizeResponse(res));
      });
    } catch (e) {
      resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
}

function normalizeResponse(res: unknown): ContentResponse {
  if (
    res &&
    typeof res === 'object' &&
    'ok' in res &&
    (res as { ok: unknown }).ok === true &&
    'summary' in res
  ) {
    return { ok: true, summary: (res as { summary: ParseSummary }).summary };
  }
  if (res && typeof res === 'object' && 'ok' in res && (res as { ok: unknown }).ok === false) {
    return { ok: false, error: String((res as { error?: unknown }).error ?? '未知错误') };
  }
  return { ok: false, error: '响应格式不正确' };
}
