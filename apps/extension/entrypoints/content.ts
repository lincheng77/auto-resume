// content script：页面 load 后调用通用解析器，结果存内存并通过消息暴露给面板；
// P2.2 起还承接 AR_FILL：执行受控驱动填写 + 回读，返回执行态 items。
// 红线：本脚本不做任何网络请求、拿不到令牌，只收到本次确认字段的值；
//       表单协议 staleness：执行前重解析并比对 form_revision，变化即拒绝执行。

import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { parseGenericForm } from '../src/parser/generic';
import type { ParseSummary } from '../src/parser/types';
import { MSG_PREFIX, type ContentRequest, type ContentResponse, type FillValue, type ReportItem } from '../src/messaging';
import { executeFill } from '../src/fill/executor';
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

    const handleFill = async (payload: {
      session_id: string;
      form_revision: string;
      selected: string[];
      overrides: string[];
      values: Record<string, FillValue>;
      adhoc?: Record<string, string>; // P2.3：现场补录「仅本次」
    }): Promise<ContentResponse> => {
      const fresh = parseNow(); // 执行前校验页面版本（协议 §4：任一变化 → 拒绝执行）
      if (payload.form_revision && fresh.formRevision !== payload.form_revision) {
        return { ok: false, error: '页面已变化（form_revision 不一致），请重新解析后再填充' };
      }
      const summary = cached ?? fresh;
      const selected = new Set(payload.selected ?? []);
      const overrides = new Set(payload.overrides ?? []);
      const results = Object.entries(payload.values ?? {}).map(([field_id, value]) => ({
        field_id,
        status: 'resolved' as const,
        value,
      }));
      const items: ReportItem[] = await executeFill(summary.fields, results, {
        skipNonEmpty: true,
        selected,
        overrides,
        adhocValues: new Map(Object.entries(payload.adhoc ?? {})),
      });
      return { ok: true, items };
    };

    const respond = async (req: ContentRequest): Promise<ContentResponse> => {
      try {
        switch (req.type) {
          case 'AR_PARSE_GET':
            return { ok: true, summary: cached ?? parseNow() };
          case 'AR_PARSE_RUN':
            return { ok: true, summary: parseNow() };
          case 'AR_FILL':
            return await handleFill(req.payload);
          default:
            return { ok: false, error: `未知消息类型：${(req as { type: string }).type}` };
        }
      } catch (e) {
        return { ok: false, error: `处理失败：${e instanceof Error ? e.message : String(e)}` };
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
      respond(req as ContentRequest)
        .then(sendResponse)
        .catch((e: unknown) => {
          sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
        });
      return true; // 异步 sendResponse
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
