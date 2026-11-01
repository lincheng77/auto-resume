// content script：页面 load 后调用通用解析器，结果存内存并通过消息暴露给面板。
// P2.1 仅匹配 localhost/127.0.0.1（夹具联调），不申请 <all_urls>；
// 不做任何网络请求；解析摘要打到 console 供人工核对。

import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { parseGenericForm } from '../src/parser/generic';
import type { ParseSummary } from '../src/parser/types';
import { MSG_PREFIX, type ContentRequest, type ContentResponse } from '../src/messaging';
import { mountPanel } from '../src/panel/mount';

export default defineContentScript({
  matches: ['http://localhost/*', 'http://127.0.0.1/*'],
  runAt: 'document_idle',
  main() {
    let cached: ParseSummary | null = null;

    const parseNow = (): ParseSummary => {
      const summary = parseGenericForm(document, { visibilityCheck: true });
      cached = summary;
      logSummary(summary);
      return summary;
    };

    const respond = (req: ContentRequest): ContentResponse => {
      try {
        const type: string = req.type;
        switch (type) {
          case 'AR_PARSE_GET':
            return { ok: true, summary: cached ?? parseNow() };
          case 'AR_PARSE_RUN':
            return { ok: true, summary: parseNow() };
          default:
            return { ok: false, error: `未知消息类型：${type}` };
        }
      } catch (e) {
        return { ok: false, error: `解析失败：${e instanceof Error ? e.message : String(e)}` };
      }
    };

    // 只监听本插件前缀的消息（面板经 background 转发而来）
    browser.runtime.onMessage.addListener((req: unknown, _sender, sendResponse) => {
      if (
        !req ||
        typeof req !== 'object' ||
        typeof (req as { type?: unknown }).type !== 'string' ||
        !(req as { type: string }).type.startsWith(MSG_PREFIX)
      ) {
        return;
      }
      sendResponse(respond(req as ContentRequest));
    });

    const boot = () => {
      try {
        parseNow();
      } catch (e) {
        console.warn('[auto-resume] 页面解析失败：', e);
      }
      try {
        mountPanel();
      } catch (e) {
        console.warn('[auto-resume] 面板挂载失败：', e);
      }
    };

    if (document.readyState === 'complete') {
      boot();
    } else {
      window.addEventListener('load', boot, { once: true });
    }
  },
});

function logSummary(summary: ParseSummary): void {
  try {
    console.groupCollapsed(
      `[auto-resume] 解析摘要：${summary.stats.fieldCount} 字段 / ${summary.stats.groupCount} 重复组 · formRevision=${summary.formRevision}`,
    );
    console.table(
      summary.fields.map((f) => ({
        fieldId: f.fieldId,
        label: f.label,
        type: f.control.type,
        required: f.control.required
          ? f.control.requiredConfidence === 'low'
            ? '必填(低置信)'
            : '必填'
          : '',
        value: f.current_value ?? '',
        group: f.groupId ?? '',
        section: f.section ?? '',
        source: f.labelSource,
        locator: f.locator.selector,
      })),
    );
    console.log('统计：', summary.stats);
    console.groupEnd();
  } catch {
    // 日志失败不影响功能
  }
}
