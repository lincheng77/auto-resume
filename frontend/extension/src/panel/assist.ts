import { browser } from 'wxt/browser';
import type { AssistTarget, FillResolveResponse } from '../messaging';
import type { ParseSummary } from '../parser/types';
import { job51ResolveLabel } from '../adapters/job51-scope';
import catalog from './catalog-lite.json';

export interface Mapping {
  fieldId: string;
  key: string;
  memory: string;
  origin: 'AI 建议' | '已记住' | '手动指定';
  remember: boolean;
}

export const catalogName = (key: string) => catalog.fields.find(f => f.key === key)?.label ?? key;

// 只有明确确认过、同档案同模块同控件的映射才能复用。缓存中不存值、原始提示、记录编号。
export function memorySlot(profile: string, title: string, section: string, target: AssistTarget) {
  return 'assist:1:' + JSON.stringify([profile, location.hostname, section, title, target.control,
    target.label, catalog.catalog_version]);
}

export async function storeMapping(slot: string, key: string | null) {
  if (key) await browser.storage.local.set({ [slot]: key });
  else await browser.storage.local.remove(slot);
}

export function reviewable(form: ParseSummary | null, result: FillResolveResponse | null, drafts: Record<string,string>) {
  const plan = result?.assist;
  const scope = form?.job51 ?? form?.bossCampus;
  if (!form || !scope || !plan || form.formRevision !== plan.form_revision || plan.section !== scope.section) return [];
  return plan.fields.filter(t => {
    const field = form.fields.find(f => f.fieldId === t.field_id);
    const item = result.results.find(r => r.field_id === t.field_id);
    return !!field && !field.current_value && !drafts[t.field_id]?.trim() && field.control.type === t.control &&
      (!form.bossCampus || (!field.keyCandidates.length && ['text', 'textarea'].includes(t.control))) &&
      (form.job51 ? job51ResolveLabel(form.job51, field.label) : field.label).normalize('NFKC').trim() === t.label &&
      !!item && (item.status === 'ambiguous' || (item.status === 'missing' && !item.missing_field_key)) &&
      t.keys.length > 0 && t.keys.every(k => catalog.fields.some(f => f.key === k && f.section === plan.section));
  });
}
