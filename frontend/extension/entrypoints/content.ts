// content script：页面 load 后经适配器注册表（getAdapter）解析，结果存内存并通过消息暴露给面板；
// P2.2 起还承接 AR_FILL：执行受控驱动填写 + 回读，返回执行态 items。
// P4.1：智联模式下「解析」动作 = enterEdit() → parse()（只读卡片无表单控件可解析；面板展示后
//       插件在回读及必填门槛通过后保存，投递／预览永不点击；解析摘要附 readCardMissing 结果。
//       （summary.missingOnPage，面板标注「页面显示未填」）。
// 红线：本脚本不做任何网络请求、拿不到令牌，只收到本次确认字段的值；
//       表单协议 staleness：执行前重解析并比对 form_revision，变化即拒绝执行。

import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { job51StillCurrent } from '../src/adapters/job51';
import { getAdapter } from '../src/adapters';
import { BOSS_ADAPTER_ID, bossFormId } from '../src/adapters/boss-campus-rules';
import { executeBossFill } from '../src/adapters/boss-campus-fill';
import { fillDateInput, fillRegionCascade, openPanelSelect } from '../src/drivers/panel';
import { applyFieldMarks, clearFieldMarks } from '../src/parser/marks';
import { probeFieldCapabilities } from '../src/parser/probe';
import type { ParseSummary } from '../src/parser/types';
import { MSG_PREFIX, type ContentRequest, type ContentResponse, type FillValue, type ReportItem } from '../src/messaging';
import { executeFill } from '../src/fill/executor';
import { mountPanel } from '../src/panel/mount';
import { isRunActive } from '../src/panel/autonomous';
import { beginStep, failStep, finishStep, pipeline, resetPipeline } from '../src/panel/progress';

export default defineContentScript({
  // 顶层网页只挂一个入口，平台专用动作另由适配器判定。
  matches: ['http://*/*', 'https://*/*'],
  allFrames: false,
  runAt: 'document_idle',
  main() {
    let cached: ParseSummary | null = null;

    /**
     * 解析当前页面（走适配器注册表）。
     * - interactive=true（用户点「解析/重新解析」或面板打开自动推进）：平台适配器先进编辑态再解析；
     *   解析后追加能力探针（probeFieldCapabilities：只读枚举下拉/地址首层选项清单）；
     *   并按 pipeline-spec §0 顺序上报流水线进度（面板与 content 同 bundle，直接更新 progress store）
     * - interactive=false（load 自启 / AR_FILL 前的 staleness 复查）：只解析当前 DOM，
     *   不主动改页面状态（智联只读卡片上解析出 0 字段属预期，用户点「重新解析」即进编辑态），
     *   绝不做能力探针（填充即将执行，不能开弹层干扰），也不动进度 store
     */
    const parseNow = async (opts: { interactive?: boolean; formId?: number } = {}): Promise<ParseSummary> => {
      const adapter = getAdapter();
      const interactive = !!opts.interactive;
      if (interactive) {
        // 流水线进度（pipeline-spec §0）：第0步站点识别 → 第1步大项识别 → 第2步进入编辑 → 2.1 解析/探查/标记
        resetPipeline();
        beginStep('site', adapter.id);
        finishStep('site');
        beginStep('sections'); // 分区名详情需适配器暴露分区清单接口，暂无，按任务书省略 detail
      }
      if (interactive && adapter.enterEdit) {
        // 智联模式：「解析」动作 = 进入编辑态 → 解析编辑表单（docs/pipeline-spec.md §4）
        finishStep('sections');
        beginStep('enter-edit', '点击「编辑」进入编辑态…');
        const visInputs = () =>
          [...document.querySelectorAll('.el-form')]
            .filter((f) => f.getBoundingClientRect().height > 0)
            .reduce((a, f) => a + f.querySelectorAll('input,select,textarea').length, 0);
        console.info(`[auto-resume][diag] enterEdit 前：可见 form 控件数=${visInputs()}`);
        try {
          await adapter.enterEdit();
          console.info(`[auto-resume][diag] enterEdit 后：可见 form 控件数=${visInputs()}`);
        } catch (e) {
          failStep('enter-edit', e instanceof Error ? e.message : String(e));
          console.warn(`[auto-resume][diag] enterEdit 失败：控件数=${visInputs()}`, e);
          throw e;
        }
        finishStep('enter-edit');
      } else if (interactive) {
        finishStep('sections'); // 适配器无 enterEdit：大项识别后直接进解析
      }
      let summary: ParseSummary;
      if (interactive) {
        beginStep('parse');
        try {
          summary = adapter.parse(document, opts.formId);
          console.info(
            `[auto-resume][diag] parse 完成：fields=${summary.fields.length} adapter=${adapter.id}`,
          );
        } catch (e) {
          failStep('parse', e instanceof Error ? e.message : String(e));
          throw e;
        }
        finishStep('parse');
      } else {
        summary = adapter.parse(document, opts.formId);
      }
      if (adapter.readCardMissing) {
        try {
          // 页面侧缺失信号（只读卡片值为 -- 的标签），面板标注「页面显示未填」
          summary.missingOnPage = [...(await adapter.readCardMissing())];
        } catch {
          // 缺失信号读取失败不阻塞解析主流程
        }
      }
      if (interactive) {
        // P4.5 能力探针（pipeline-spec §4.2）：仅交互式解析（用户点「解析/重新解析」）后
        // 对 panel_select / region_cascade 只读枚举选项清单（打开→读取→关闭，不改表单值）。
        // auto-parse/staleness 复查（interactive:false）绝不探查——填充即将执行，不能开弹层干扰。
        // onProgress → 进度 detail「选项探查 done/total」（探查约 10s，让用户看到在动）
        beginStep('probe', '选项探查中…');
        try {
          await probeFieldCapabilities(summary.fields, document, (done, total) => {
            pipeline.detail = `选项探查 ${done}/${total}`;
          });
          finishStep('probe');
        } catch (e) {
          // 探针整体异常不阻塞解析主流程（单字段失败已在探针内部降级标记）
          failStep('probe', '选项探查异常（已跳过，不影响解析）');
          console.warn('[auto-resume] 能力探针异常（不阻塞解析）：', e);
        }
        // P4.5 可视化标记（pipeline-spec §4.3）：探针之后执行（探针开关弹层不影响已加的标记类），
        // 只给「有配方」字段加类/注入 style/设 data-*（红线：不触发事件、不改表单值）；失败不阻塞解析。
        beginStep('marks');
        try {
          const marked = applyFieldMarks(summary.fields, document);
          finishStep('marks', `标记 ${marked} 项`);
          console.info(`[auto-resume] 可视化标记：${marked}/${summary.fields.length} 个字段（ar-mark-ok）`);
        } catch (e) {
          failStep('marks', '标记失败（不阻塞解析）');
          console.warn('[auto-resume] 可视化标记失败（不阻塞解析）：', e);
        }
      }
      cached = summary;
      logSummary(summary, adapter.id);
      return summary;
    };

    const handleFill = async (payload: {
      session_id: string;
      run_id?: string;
      form_revision: string;
      selected: string[];
      overrides: string[];
      values: Record<string, FillValue>;
      adhoc?: Record<string, string>; // P2.3：现场补录「仅本次」
    }): Promise<ContentResponse> => {
      const stopped = () => !!payload.run_id && !isRunActive(payload.run_id);
      if (stopped()) return { ok: false, error: '自动任务已停止' };
      const adapterId = getAdapter().id;
      if (adapterId === BOSS_ADAPTER_ID || payload.form_revision.startsWith('boss:')) {
        const formId = bossFormId(payload.form_revision);
        if (adapterId !== BOSS_ADAPTER_ID || !formId) return { ok: false, error: 'BOSS 校园简历条目已变化，请重新预览' };
        return { ok: true, items: await executeBossFill(document, formId, payload) };
      }
      const target = /^j51:(\d+):/.exec(payload.form_revision);
      if (target && getAdapter().id !== '51job-campus') return { ok: false, error: '已离开 51job 简历页，请重新解析' };
      const fresh = await parseNow({ interactive: false, formId: target ? Number(target[1]) : undefined });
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
      // 证书先核验名称，再填写日期。无匹配时不留下只有日期的半条记录。
      const certificate = fresh.job51?.section === 'certificates';
      if (certificate) {
        const dateIds = new Set(fresh.fields.filter(f => /^(获证|取证|获得)(日期|时间)$/.test(f.label)).map(f => f.fieldId));
        results.sort((a, b) => Number(dateIds.has(a.field_id)) - Number(dateIds.has(b.field_id)));
      }
      // P4.5 可视化标记生命周期（pipeline-spec §4.3）：填充执行前自动清除页面标记
      clearFieldMarks(document);
      const items: ReportItem[] = await executeFill(summary.fields, results, {
        skipNonEmpty: true,
        selected,
        overrides,
        adhocValues: new Map(Object.entries(payload.adhoc ?? {})),
        job51: !!fresh.job51,
        stopOnFailure: certificate || (!!payload.run_id && fresh.job51?.section === 'skills'),
        shouldStop: () => stopped() || (!!fresh.job51 && !job51StillCurrent(document, fresh)),
      });
      if (fresh.job51 && !job51StillCurrent(document, fresh)) {
        return { ok: false, error: '编辑区或控件已变化，已停止。请核对已写内容并重新解析。' };
      }
      return { ok: true, items };
    };

    const respond = async (req: ContentRequest): Promise<ContentResponse> => {
      try {
        switch (req.type) {
          case 'AR_PARSE_GET':
            return { ok: true, summary: cached ?? (await parseNow({ interactive: true })) };
          case 'AR_PARSE_SNAPSHOT':
            return { ok: true, summary: await parseNow({ interactive: false }) };
          case 'AR_PARSE_RUN':
            return { ok: true, summary: await parseNow({ interactive: true }) };
          case 'AR_FILL':
            return await handleFill(req.payload);
          case 'AR_SAVE_PAGE': {
            if (req.run_id && !isRunActive(req.run_id)) return { ok: false, error: '自动任务已停止，未保存' };
            // P4.4：自动点页面「保 存」（面板已确认填充全部成功才发；投递/预览仍绝不点击）
            const adapter = getAdapter();
            if (!adapter.saveForm) {
              return { ok: false, error: '该站点暂不支持自动保存，请手动点保存' };
            }
            await adapter.saveForm(() => !!req.run_id && !isRunActive(req.run_id));
            return { ok: true, saved: true };
          }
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
      if ((req as { type: string }).type === 'AR_PANEL_PING') {
        sendResponse({ alive: !!document.getElementById('auto-resume-panel-host') });
        return;
      }
      respond(req as ContentRequest)
        .then(sendResponse)
        .catch((e: unknown) => {
          sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
        });
      return true; // 异步 sendResponse
    });

    // document_idle 时 DOM 已可用，无需等待广告、图片等子资源完成。
    try {
      mountPanel();
    } catch (e) {
      console.warn('[auto-resume] 面板挂载失败：', e);
    }

    // 驱动验证钩子只供本机夹具使用。
    if (location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
    // （openPanelSelect/fillDateInput/fillRegionCascade/适配器导航；均不含保存/投递动作）。
    // 无新增权限、无网络行为；如后续认为多余可直接移除本段。
    try {
      (window as unknown as Record<string, unknown>).__AR_DEBUG__ = {
        openPanelSelect,
        fillDateInput,
        fillRegionCascade,
        getAdapter,
      };
    } catch {
      // 赋值失败不影响主流程
    }
  },
});

function logSummary(summary: ParseSummary, adapterId: string): void {
  try {
    console.groupCollapsed(
      `[auto-resume] 解析摘要（adapter=${adapterId}）：${summary.stats.fieldCount} 字段 / ${summary.stats.groupCount} 重复组 · formRevision=${summary.formRevision}`,
    );
    if (summary.missingOnPage?.length) {
      console.log(`页面显示未填：${summary.missingOnPage.join('、')}`);
    }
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
        valueState: f.current_value ? 'non_empty' : 'empty',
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
