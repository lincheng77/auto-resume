// MV3 service worker 空壳：只做面板↔content 的消息转发，不做任何网络请求。
// P2.2+ 预留：授权流程、API 调用都放在这里（令牌不进 content script）。

import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { MSG_PREFIX, type ContentResponse } from '../src/messaging';

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
    if (!isPluginMessage(msg)) return; // 非本插件消息：不接管

    forwardToActiveTab(msg)
      .then((res) => sendResponse(res))
      .catch((e: unknown) => {
        sendResponse({
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        } satisfies ContentResponse);
      });
    return true; // 异步 sendResponse
  });
});

function isPluginMessage(msg: unknown): msg is { type: string } {
  return (
    !!msg &&
    typeof msg === 'object' &&
    typeof (msg as { type?: unknown }).type === 'string' &&
    (msg as { type: string }).type.startsWith(MSG_PREFIX)
  );
}

async function forwardToActiveTab(msg: { type: string }): Promise<ContentResponse> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== 'number') {
    return { ok: false, error: 'NO_ACTIVE_TAB' };
  }
  try {
    const res = await browser.tabs.sendMessage(tab.id, msg);
    if (res && typeof res === 'object' && 'ok' in res) {
      return res as ContentResponse;
    }
    return { ok: false, error: 'EMPTY_RESPONSE' };
  } catch {
    return {
      ok: false,
      error:
        'NO_CONTENT_SCRIPT：当前页面未注入解析脚本（P2.1 仅匹配 localhost/127.0.0.1）',
    };
  }
}
