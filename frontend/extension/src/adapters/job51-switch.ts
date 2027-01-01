import {
  job51Blocked, job51Form, job51Opened, job51StillCurrent, job51Target, job51Visible as visible, visitJob51,
  type Job51Edit, type Job51Module,
} from './job51';
import { certLabel, dateLabel, otherLabel, savedCertificate } from './job51-certificate-rules';
import type { ParseSummary } from '../parser/types';

export type Destination = '添加' | Job51Edit;
export type SwitchTarget = Destination | { formId: number };
type Area = ReturnType<typeof job51Target>;
type Values = [string, string][];
export interface Job51Opening {
  source: Job51Module;
  // 从已展开表单进入时，原卡已不可见，快照只包含其余卡片。
  action?: Destination;
  formId: number;
  cards: Values[];
}

const sent = new WeakSet<HTMLElement>();
const clean = (s?: string | null) => s?.trim().replace(/\s+/g, ' ') ?? '';
const label = (s?: string | null) => clean(s).replace(/^[*＊\s]+|[：:\s]+$/g, '');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const pause = () => new Promise(resolve => setTimeout(resolve, 75));

// 网页卡片只在当前模块内核对，不写存储、不进入匹配请求。
function cards(area: Area): Values[] {
  return [...area.el.querySelectorAll(':scope > .common-item > .field-list-box > .field-list')].filter(visible)
    .map(card => [...card.querySelectorAll('.field-item')].filter(visible).flatMap<Values[number]>(row => {
      const name = row.querySelector('.field-item-label');
      const value = row.querySelector<HTMLElement>(':scope > .field-item-value, :scope > .multi-line > .multi-line-text');
      if (!name || !value || !visible(name) || !visible(value)) return [];
      const key = label(name.textContent);
      if (!key || /密码|验证码|校验码|动态码|captcha|password/i.test(key)) return [];
      // 只读正文。外层还包含展开按钮和一份用于测量高度的副本。
      return [[key, clean(value.innerText ?? value.textContent)]];
    }));
}

export function certificatePage(doc: Document, mod: Job51Module) {
  const area = job51Target(doc, mod);
  if (area.info.section !== 'certificates') throw new Error('请重新选择证书模块。');
  return cards(area).map(savedCertificate);
}

function readForm(form: HTMLElement): Values {
  const fields: Values = [];
  // 列表证书与自由输入是二选一。只在同时存在这两个专用栏且另一栏有值时略过可选空栏。
  const rows = [...form.querySelectorAll('.el-form-item')].filter(visible);
  const byLabel = (re: RegExp) => rows.filter(r => re.test(label(r.querySelector(':scope > .el-form-item__label')?.textContent)));
  const names = byLabel(certLabel);
  const other = byLabel(otherLabel);
  const pair = names.length === 1 && other.length === 1 && byLabel(dateLabel).length === 1 &&
    !!names[0].querySelector('.jbs_three_layers_input') ? [names[0], other[0]] : [];
  for (const row of form.querySelectorAll('.el-form-item')) {
    if (!visible(row) || row.closest('.jbs_select_panel')) continue;
    const key = label(row.querySelector(':scope > .el-form-item__label')?.textContent);
    const inputs = [...row.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      'input:not([type=hidden]):not([type=password]):not([type=file]):not(:disabled),textarea:not(:disabled)',
    )].filter(el => visible(el) && el.closest('.el-form-item') === row &&
      !el.closest('.is-disabled,[aria-disabled=true],.jbs_select_panel'));
    if (!key || /密码|验证码|校验码|动态码|captcha|password/i.test(key) || inputs.length !== 1 ||
        /^(checkbox|radio|button|submit|reset|image)$/.test(inputs[0].type) ||
        row.querySelector('input[type=file],input[type=password],.el-upload,[contenteditable=true]')) {
      throw new Error('有需要核对的控件，请在网页手动处理。');
    }
    const value = clean(inputs[0].value);
    if (!value && pair.includes(row) && !row.matches('.is-required,.is-error,.is-validating') &&
        !row.querySelector(':required,[aria-required=true],[aria-invalid=true]')) {
      const alternate = pair.find(r => r !== row)?.querySelector<HTMLInputElement>('input[type=text]:enabled,input:not([type]):enabled');
      if (alternate && visible(alternate) && clean(alternate.value)) continue;
    }
    if (!value || /^(请选择|请输入|选择时间)$/.test(value)) throw new Error('「' + key + '」还没填，请手动补齐并保存。');
    if (!inputs[0].validity.valid || row.matches('.is-error,.is-validating') || row.querySelector('[aria-invalid=true]')) {
      throw new Error('「' + key + '」未通过网页校验，请手动处理。');
    }
    fields.push([key, value]);
  }
  if (!fields.length || new Set(fields.map(([k]) => k)).size !== fields.length) throw new Error('字段不明确，请手动保存。');
  return fields;
}

// 面板先说明阻断原因。操作时仍用新的 DOM 和本轮的完整回读结果重新检查。
export function job51SwitchHint(doc: Document, formId: number): string {
  try {
    const form = job51Form(doc, formId);
    if (!form) return '网页表单已变化，请重新选择。';
    readForm(form);
    return '需先确认填充并通过回读。手动改过的内容请在网页保存。';
  } catch (err) {
    return err instanceof Error ? err.message : '请在网页核对表单。';
  }
}

// 只有本轮已核验写入的表单才生成凭据。后续操作必须重新检查版本、有效期与每个可见值。
export function job51SaveCheck(doc: Document, summary: ParseSummary, expires: number) {
  const scope = summary.job51;
  if (!scope || scope.manual.length || scope.section === 'skills') return;
  try {
    const current = job51Form(doc, scope.formId);
    if (!current || !job51StillCurrent(doc, summary)) return;
    const fields = readForm(current);
    if (fields.length !== summary.fields.length &&
        !(scope.section === 'certificates' && fields.length + 1 === summary.fields.length &&
          summary.fields.some(f => otherLabel.test(f.label)))) return;
    return (form: HTMLElement) => current === form && expires > Date.now() &&
      job51StillCurrent(doc, summary) && same(fields, readForm(form));
  } catch { return; }
}

function checkedArea(doc: Document, mod: Job51Module, signal: AbortSignal) {
  if (signal.aborted || doc.hidden || job51Blocked(doc)) throw new Error('页面已切换或存在弹窗，请先在网页核对。');
  return job51Target(doc, mod);
}

export function resumeJob51(doc: Document, mod: Job51Module, formId: number): Job51Opening {
  const area = job51Target(doc, mod);
  const form = area.info.forms.find(f => f.id === formId);
  if (!form?.kind || form.kind !== mod.forms.find(f => f.id === formId)?.kind) {
    throw new Error('表单已变化，请重新选择。');
  }
  return { source: area.info, formId, cards: cards(area) };
}

export async function openJob51(doc: Document, source: Job51Module, action: Destination, signal: AbortSignal): Promise<Job51Opening> {
  const area = checkedArea(doc, source, signal);
  const before = cards(area);
  visitJob51(doc, source, action);
  for (let i = 0; i < 40; i++) {
    const now = checkedArea(doc, source, signal);
    if (now.forms.length > 1) throw new Error('网页展开了多张表单，请手动选择。');
    if (now.forms.length === 1 && [...now.forms[0].querySelectorAll('.el-form-item')].some(visible)) {
      job51Opened(now.el);
      return { source: area.info, action, formId: now.info.forms[0].id, cards: before };
    }
    await pause();
  }
  throw new Error('网页尚未展开可识别的表单，请检查后重试。');
}

function resultMatches(opened: Job51Opening, fields: Values, after: Values[]) {
  const index = typeof opened.action === 'object' ? opened.action.position : -1;
  const unchanged = opened.cards.filter((_, i) => i !== index);
  if (after.length !== unchanged.length + 1 || unchanged.some(row => !row.length)) return false;
  const hits = after.filter(row => fields.every(pair =>
    row.some(item => same(item, pair)) || (opened.source.section === 'certificates' &&
      otherLabel.test(pair[0]) && savedCertificate(row) === pair[1])));
  if (hits.length !== 1) return false;
  return same(unchanged, after.filter(row => row !== hits[0]));
}

// 只有本人点「保存并…」才会发起一次保存。没有确认原卡片和新增/变更内容前，不得点击下一入口。
export async function saveAndSwitchJob51(
  doc: Document, opened: Job51Opening, next: SwitchTarget | null, verified: ReturnType<typeof job51SaveCheck>, signal: AbortSignal,
) {
  const area = checkedArea(doc, opened.source, signal);
  const peers = (info: Job51Module) => info.forms.filter(f => f.id !== opened.formId).map(f => [f.id, f.kind]);
  const expected = peers(opened.source);
  const index = area.info.forms.findIndex(f => f.id === opened.formId);
  const resume = next && typeof next === 'object' && 'formId' in next ? next : null;
  if (index < 0 || !same(peers(area.info), expected) ||
      (resume ? !expected.some(([id, kind]) => id === resume.formId && kind) : expected.length)) {
    throw new Error('编辑区已变化，请手动核对。');
  }
  const form = area.forms[index];
  const fields = readForm(form);
  if (area.forms.some(other => other !== form && [...other.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    'input:not([type=hidden]):not([type=password]):not([type=file]):enabled,textarea:enabled',
  )].some(input => visible(input) && !input.closest('.is-disabled,[aria-disabled=true],.jbs_select_panel') &&
    (/密码|验证码|校验码|动态码|captcha|password/i.test(input.closest('.el-form-item')?.querySelector('.el-form-item__label')?.textContent ?? '') ||
      !!clean(input.value))))) {
    throw new Error('另一张表单也有内容，请先在网页核对，避免丢失草稿。');
  }
  if (!verified?.(form)) throw new Error('未核验全部填写结果或内容已变化，请在网页手动保存。');
  const others = opened.cards.filter((_, i) => typeof opened.action !== 'object' || opened.action.position !== i);
  if (!same(cards(area), others)) throw new Error('网页记录已变化，请核对后再保存。');
  if (sent.has(form)) throw new Error('已请求保存，请手动确认结果，勿重复操作。');
  const buttons = [...form.querySelectorAll<HTMLButtonElement>(':scope > .btn-wrapper button[type="button"]:enabled')].filter(b =>
    visible(b) && b.closest('form') === form && !b.closest('a,.el-form-item,.is-loading,.is-disabled,[aria-disabled=true],[aria-busy=true]') &&
    b.textContent?.trim() === '保存');
  if (buttons.length !== 1 || form.querySelector('.is-error,.is-validating,[aria-invalid=true],:invalid') ||
      form.matches('[aria-busy=true],.is-loading')) throw new Error('保存按钮不可用或网页校验未完成，请手动处理。');
  const edit = next && typeof next === 'object' && 'position' in next ? next : null;
  const original = edit ? opened.cards[edit.position] : undefined;
  if (edit && (!original?.length || opened.cards.filter(row => same(row, original)).length !== 1)) {
    throw new Error('下一条记录无法唯一识别，请手动选择。');
  }
  sent.add(form);
  buttons[0].click();
  const uncertain = '已请求保存，但结果未核验。请手动检查，勿重复保存。';
  try {
    for (let i = 0; i < 44; i++) {
      await pause();
      const now = checkedArea(doc, opened.source, signal);
      if (!same(peers(now.info), expected)) break;
      if (now.forms.includes(form)) {
        if (form.querySelector('.is-error,[aria-invalid=true]')) break;
        continue;
      }
      const after = cards(now);
      if (!resultMatches(opened, fields, after)) continue;
      await pause();
      const stable = checkedArea(doc, opened.source, signal);
      if (stable.forms.includes(form) || !same(peers(stable.info), expected) || !same(after, cards(stable))) break;
      if (!next) return { source: stable.info, action: null } as const;
      if (resume) return { source: stable.info, action: resume } as const;
      const matches = stable.info.edits.filter(edit => same(after[edit.position], original));
      const action = next === '添加' ? (stable.info.addKey ? '添加' : null) : (matches.length === 1 ? matches[0] : null);
      return { source: stable.info, action } as const;
    }
  } catch { /* 已发送，不能将停止等同于撤销。 */ }
  throw new Error(uncertain);
}
