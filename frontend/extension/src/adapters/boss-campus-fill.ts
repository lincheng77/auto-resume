import { fillNative } from '../drivers/native';
import { splitValueCandidates, valueToInputString, verifyReadBack } from '../fill/executor';
import type { FillCommand, FillValue, ReportItem } from '../messaging';
import type { ParsedField } from '../parser/types';
import {
  approvedWorkSection, bossControlValue, bossEnabled, bossVisible, consumeBossFill, formSnapshot, readBossForm, type BossControl,
} from './boss-campus';
import { bossCanOverwrite, bossLabel, bossMonth, bossMonths, bossOptionWord, bossRegionParts, bossRegionWord, uniqueBossOption } from './boss-campus-rules';

const SELECT = 'body > .ui-select-dropdown.ui-select-dropdown-transfer.resume-field-select';
const MONTH = 'body > .ui-picker-panel.ui-date-picker.ui-popper';
const REGION = 'body > .ui-popper.ui-cascader2__dropdown';
const POPUPS = [SELECT, MONTH, REGION].join(',');
const TRANSITION = '[class*="leave-active"],[class*="leave-to"]';
const MONTHS = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];
const PAUSE = 65;
// 站点会在失焦后异步校验，不能把 setter 的即时回显当作最终回读。
const SETTLE_MS = 600;
const executing = new WeakSet<Document>();

type Guard = () => boolean;
const pause = (ms = PAUSE) => new Promise<void>(resolve => setTimeout(resolve, ms));

function assertCurrent(current: Guard): void {
  if (!current()) throw new Error('网页编辑区已变化或收到人工操作，请重新解析。');
}

function available(el: Element): boolean {
  return bossEnabled(el) && !el.closest('.ui-select-item-disabled,.ui-cascader2-node.is-disabled,.is-disabled,.disabled,[aria-disabled=true]');
}

function popups(doc: Document): HTMLElement[] {
  return [...doc.querySelectorAll<HTMLElement>(POPUPS)].filter(bossVisible);
}

async function waitFor<T>(read: () => T | undefined, current: Guard, reason: string): Promise<T> {
  for (let i = 0; i < 24; i++) {
    assertCurrent(current);
    const answer = read();
    if (answer !== undefined) return answer;
    await pause();
  }
  throw new Error(reason);
}

async function closePopup(doc: Document, popup: HTMLElement, close: HTMLElement, current: Guard): Promise<void> {
  if (!bossVisible(popup)) return;
  if (!popup.matches(TRANSITION)) {
    assertCurrent(current);
    if (popups(doc).length !== 1 || !bossEnabled(close) ||
      close.closest('button,a,label,[role=button],.edit-part,[type=submit],[type=reset]')) {
      throw new Error('网页选择器仍打开，请在网页核对。');
    }
    close.click();
  }
  await waitFor(() => popups(doc).length === 0 ? true : undefined, current, '网页选择器尚未收起。');
}

// 窗口不在前台时，Chromium 可能改变 activeElement 却不派发 focus / blur。
// 只接受浏览器实际送达控件的事件，不伪造失焦，也不切换用户的标签页。
function changeFocus(node: HTMLElement, operation: 'focus' | 'blur'): void {
  const doc = node.ownerDocument;
  const active = doc.activeElement === node;
  if (operation === 'focus' ? active && doc.hasFocus() : !active) return;
  let delivered = false;
  const observe = (event: Event) => { if (event.target === node) delivered = true; };
  node.addEventListener(operation, observe, true);
  try {
    if (operation === 'focus') node.focus({ preventScroll: true });
    else node.blur();
  } finally {
    node.removeEventListener(operation, observe, true);
  }
  if (!delivered) throw new Error(operation === 'focus'
    ? '网页未收到聚焦事件，未写入此项。请切回简历页后重新解析。'
    : '未能确认失焦，当前值可能未生效。请回到网页手动核对该栏。');
}

async function withPopup<T>(
  doc: Document, selector: string, trigger: HTMLElement, close: HTMLElement, current: Guard,
  action: (popup: HTMLElement) => Promise<T>,
): Promise<T> {
  await waitFor(() => popups(doc).length === 0 ? true : undefined,
    current, '请先关闭网页上已经打开的选择器。');
  assertCurrent(current);
  if (!bossEnabled(trigger)) throw new Error('网页控件不可用。');
  trigger.scrollIntoView({ block: 'center', behavior: 'instant' });
  await pause(140);
  assertCurrent(current);
  if (!bossEnabled(trigger) || popups(doc).length) throw new Error('选择器已变化。');
  if (trigger instanceof HTMLInputElement || trigger.tabIndex >= 0) {
    changeFocus(trigger, 'focus');
    await pause(0);
    assertCurrent(current);
  }
  if (!bossEnabled(trigger)) throw new Error('聚焦后网页控件不可用。');
  if (!popups(doc).length) trigger.click();
  const popup = await waitFor(() => {
    const opened = popups(doc);
    return opened.length === 1 && opened[0].matches(selector) && !opened[0].matches(TRANSITION) ? opened[0] : undefined;
  }, current, '找不到唯一打开的网页选择器。');
  try {
    return await action(popup);
  } finally {
    if (current()) await closePopup(doc, popup, close, current);
    // click() 不像鼠标点选那样移动焦点。菜单收起后只释放本次控件的焦点。
    if (current() && doc.activeElement === trigger) changeFocus(trigger, 'blur');
  }
}

function activePopup(doc: Document, popup: HTMLElement): boolean {
  const opened = popups(doc);
  return opened.length === 1 && opened[0] === popup && !popup.matches(TRANSITION);
}

function clickOption(el: HTMLElement, doc: Document, popup: HTMLElement, current: Guard): void {
  assertCurrent(current);
  if (!activePopup(doc, popup) || !available(el) || !popup.contains(el) ||
      el.closest('a[href],button[type=submit],button[type=reset]')) throw new Error('候选项已经变化或不可用。');
  el.click();
}

// 只有尚未点选的教育类型缺项可单独跳过。重名、禁用、回读不符仍走失败保护。
class NoEducationModeOption extends Error {}

async function fillChoice(
  doc: Document, field: ParsedField, control: BossControl, value: FillValue, close: HTMLElement, current: Guard,
): Promise<string> {
  const input = valueToInputString(value);
  const key = field.keyCandidates[0];
  const proposed = splitValueCandidates(input);
  const names = [...new Set([...proposed, ...(control.kind === 'search' ? value.schoolNames ?? [] : [])])];
  return withPopup(doc, SELECT, control.nodes[0], close, current, async popup => {
    const selectActive = () => {
      assertCurrent(current);
      if (!activePopup(doc, popup) || !control.widget.classList.contains('ui-select-visible')) {
        throw new Error('网页下拉已关闭或不属于所选字段。');
      }
    };
    const options = () => {
      selectActive();
      return [...popup.querySelectorAll<HTMLElement>(':scope > ul.ui-dropdown-list > li.ui-select-item')].filter(bossVisible);
    };
    if (control.kind === 'select') {
      const list = await waitFor(() => options().length ? options() : undefined, current, '网页下拉暂无可用选项。');
      const pick = uniqueBossOption(key, names, list.map(el => el.textContent ?? ''));
      if (pick === undefined && key === 'education.education_mode') {
        throw new NoEducationModeOption('未找到可确认的受教育类型，未改动。请核对该条教育经历的教育方式、招生类别和是否统招。');
      }
      if (pick === undefined) throw new Error('网页下拉没有资料中的对应选项。');
      const text = list[pick].textContent?.trim() ?? '';
      if (bossControlValue(control) !== field.current_value) throw new Error('下拉当前值已变化，请重新解析。');
      clickOption(list[pick], doc, popup, current);
      return text;
    }
    const search = [...control.widget.querySelectorAll<HTMLInputElement>('input.ui-select-input')].filter(el =>
      bossEnabled(el) && !el.readOnly && el.type === 'text');
    if (search.length !== 1 || names.length > 8) throw new Error('网页搜索控件或备选项需手工核对。');
    for (const name of names) {
      selectActive();
      if (!bossEnabled(search[0]) || !control.widget.contains(search[0]) || !name.trim()) break;
      await fillNative({ type: 'text', required: false }, field.locator, name, search[0]);
      for (let n = 0; n < 12; n++) {
        await pause();
        const list = options();
        const pick = uniqueBossOption(key, [name], list.map(el => el.textContent ?? ''));
        if (pick === undefined || n < 3) continue;
        const text = list[pick].textContent?.trim() ?? '';
        const option = list[pick];
        clickOption(option, doc, popup, current);
        await waitFor(() => option.classList.contains('ui-select-item-selected') ? true : undefined,
          current, '网页未确认搜索选项，请核对所选名称。');
        return text;
      }
    }
    throw new Error('没有找到唯一的完整名称。');
  });
}

function popupYear(popup: HTMLElement): number | undefined {
  const labels = [...popup.querySelectorAll('.ui-date-picker-header-label')].filter(bossVisible);
  const years = labels.flatMap(el => /^\s*(\d{4})\s*年\s*$/.exec(el.textContent ?? '')?.[1] ?? []);
  return years.length === 1 ? Number(years[0]) : undefined;
}

async function fillMonth(
  doc: Document, trigger: HTMLElement, expected: string, close: HTMLElement, current: Guard,
): Promise<void> {
  const [year, month] = expected.split('-').map(Number);
  await withPopup(doc, MONTH, trigger, close, current, async popup => {
    let shown = await waitFor(() => popupYear(popup), current, '网页日历年份无法识别。');
    if (Math.abs(shown - year) > 110) throw new Error('资料日期超出可核对年份。');
    while (shown !== year) {
      const step = shown > year ? -1 : 1;
      const selector = step < 0 ? 'button.ui-date-picker-prev-btn.ui-icon-d-arrow-left' : 'button.ui-date-picker-next-btn.ui-icon-d-arrow-right';
      const buttons = [...popup.querySelectorAll<HTMLElement>(selector)].filter(available);
      if (buttons.length !== 1) throw new Error('网页日历不能到达目标年份。');
      clickOption(buttons[0], doc, popup, current);
      const next = shown + step;
      shown = await waitFor(() => popupYear(popup) === next ? next : undefined, current, '网页日历年份未按预期变化。');
    }
    const candidates = [...popup.querySelectorAll<HTMLElement>('.ui-month-table td div a.cell')]
      .filter(el => bossVisible(el) && bossLabel(el.textContent ?? '') === MONTHS[month - 1]);
    if (candidates.length !== 1) throw new Error('网页目标月份不可用或同名。');
    clickOption(candidates[0], doc, popup, current);
  });
  await waitFor(() => bossMonth((trigger as HTMLInputElement).value) === expected ? true : undefined,
    current, '选月后网页回读不一致。');
}

async function fillRegion(
  doc: Document, control: BossControl, input: string, close: HTMLElement, current: Guard,
): Promise<string> {
  const wanted = bossRegionParts(input);
  if (!wanted) throw new Error('资料中的地区需包含完整路径，请在网页核对。');
  const selected: string[] = [];
  await withPopup(doc, REGION, control.nodes[0], close, current, async popup => {
    for (const [level, term] of wanted.entries()) {
      const menu = await waitFor(() => {
        if (!activePopup(doc, popup)) throw new Error('地区菜单已变化。');
        const menus = [...popup.querySelectorAll('.ui-cascader2-panel .ui-cascader2-menu')].filter(bossVisible);
        return menus[level];
      }, current, '地区层级未展开。');
      const nodes = [...menu.querySelectorAll<HTMLElement>('ul.ui-cascader2-menu__list > .ui-cascader2-node')].filter(bossVisible);
      const matches = nodes.flatMap(node => {
        const labels = [...node.querySelectorAll('.ui-cascader2-node__label')].filter(bossVisible);
        return labels.length === 1 && bossRegionWord(labels[0].textContent ?? '') === bossRegionWord(term)
          ? [{ node, label: labels[0].textContent?.trim() ?? '' }] : [];
      });
      if (matches.length !== 1) throw new Error('地区层级不存在或有多个同名项。');
      const { node, label } = matches[0];
      const hasChildren = !!node.querySelector('.ui-cascader2-node__postfix');
      if (hasChildren === (level === wanted.length - 1)) throw new Error('资料地区与网页的末级不一致。');
      clickOption(node, doc, popup, current);
      selected.push(label);
      if (hasChildren) await waitFor(() => node.classList.contains('in-active-path') ? true : undefined,
        current, '地区上一级未确认。');
    }
  });
  return selected.join('/');
}

function assertAccepted(control: BossControl): void {
  const row = control.widget.closest('.form-item');
  const error = row?.matches('.form-item-error,.is-error,.has-error,[aria-invalid=true]') ||
    [...(row?.querySelectorAll('[aria-invalid=true],.form-item-error-tip,.form-item-error-message,.ui-form-item-error,[role=alert]') ?? [])]
      .some(el => bossVisible(el) && (el.matches('[aria-invalid=true]') || !!el.textContent?.trim()));
  if (error || control.nodes.some(node =>
    (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) && !node.validity.valid)) {
    throw new Error('网页校验未通过，请在该栏重新输入或选择后移开焦点。');
  }
}

async function writeField(
  doc: Document, field: ParsedField, control: BossControl, value: FillValue, close: HTMLElement, current: Guard,
): Promise<void> {
  let expected = valueToInputString(value);
  if (control.kind === 'region' && Array.isArray(value.value)) {
    if (value.value.some(part => typeof part !== 'string' || !part.trim() || /[/／>→]/.test(part))) {
      throw new Error('地区路径层级不明确，请核对资料。');
    }
    expected = value.value.join('/');
  }
  if (control.kind === 'native' && field.control.type === 'textarea') {
    expected = expected.replace(/\r\n?/g, '\n').trim();
  }
  if (!expected.trim()) throw new Error('资料值为空。');
  if (control.kind === 'range' || control.kind === 'month') {
    const months = bossMonths(expected, control.nodes.length);
    if (!months) throw new Error('日期格式、时间顺序或至今选项需在网页核对。');
    for (const [i, node] of control.nodes.entries()) {
      const before = (node as HTMLInputElement).value.trim() || null;
      if (before !== (control.kind === 'range' ? null : field.current_value)) throw new Error('日期已变化，请重新解析。');
      await fillMonth(doc, node, months[i], close, current);
    }
    expected = months.join(' ~ ');
  } else if (control.kind === 'select' || control.kind === 'search') {
    expected = await fillChoice(doc, field, control, value, close, current);
  } else if (control.kind === 'region') {
    expected = await fillRegion(doc, control, expected, close, current);
  } else {
    const target = control.nodes[0] as HTMLInputElement | HTMLTextAreaElement;
    assertCurrent(current);
    if (!bossEnabled(target) || target.readOnly || bossControlValue(control) !== field.current_value || popups(doc).length) {
      throw new Error('网页控件或原值已变化，请重新解析。');
    }
    expected = field.control.type === 'textarea' ? expected : splitValueCandidates(expected)[0];
    if (field.keyCandidates[0] === 'basics.phone' && !/^1\d{10}$/.test(expected)) {
      throw new Error('网页无地区码栏，请在网页核对该电话号码。');
    }
    const max = field.control.constraints?.maxlength;
    if (typeof max === 'number' && expected.length > max) throw new Error('资料值超过网页长度限制。');
    changeFocus(target, 'focus');
    await pause(0);
    assertCurrent(current);
    if (doc.activeElement !== target || !bossEnabled(target) || target.readOnly ||
        bossControlValue(control) !== field.current_value || popups(doc).length) {
      throw new Error('聚焦后输入框或原值已变化，请重新解析。');
    }
    if (!await fillNative(field.control, field.locator, expected, target)) throw new Error('原生输入框写入失败。');
    // 等待受控输入框处理 input 和本轮渲染，再触发浏览器的 blur / focusout。
    await pause(0);
    assertCurrent(current);
    changeFocus(target, 'blur');
  }
  await pause(PAUSE);
  assertCurrent(current);
  assertReadBack(field, control, expected);
  await pause(SETTLE_MS - PAUSE);
  assertCurrent(current);
  assertAccepted(control);
  assertReadBack(field, control, expected);
}

function assertReadBack(field: ParsedField, control: BossControl, expected: string): void {
  const actual = bossControlValue(control);
  let matches: boolean;
  if (control.kind === 'range' || control.kind === 'month') {
    matches = control.nodes.map(node => bossMonth((node as HTMLInputElement).value)).join(' ~ ') === expected;
  } else if (control.kind === 'region') {
    matches = actual?.split('/').map(bossRegionWord).join('/') === expected.split('/').map(bossRegionWord).join('/');
  } else if (control.kind === 'search' || control.kind === 'select') {
    matches = !!actual && !control.widget.classList.contains('ui-select-visible') &&
      bossOptionWord(field.keyCandidates[0], actual) === bossOptionWord(field.keyCandidates[0], expected);
  } else {
    matches = verifyReadBack(field.control, expected, actual);
  }
  if (!matches) throw new Error('失焦后网页回读不一致，请在该栏重新输入或选择。');
}

/** 每次操作前复核原条目和同一控件。网页变化时保留执行报告，停止后续字段。 */
export async function executeBossFill(doc: Document, formId: number, payload: FillCommand): Promise<ReportItem[]> {
  if (executing.has(doc) || payload.run_id || Object.keys(payload.adhoc ?? {}).length) {
    throw new Error('请在 BOSS 面板核对并确认字段。');
  }
  const workHint = approvedWorkSection(doc, payload);
  const form = readBossForm(doc, formId, workHint);
  const selected = [...new Set(payload.selected)];
  const overrides = new Set(payload.overrides);
  if (payload.form_revision !== form.summary.formRevision || !selected.length ||
      selected.length !== Object.keys(payload.values).length ||
      selected.some(id => !form.controls.has(id) || !Object.hasOwn(payload.values, id)) ||
      !consumeBossFill(doc, payload, form) ||
      payload.overrides.some(id => !form.summary.fields.some(f => f.fieldId === id && bossCanOverwrite(f)))) throw new Error('填写方案已变化，请在 BOSS 面板再次预览。');
  let interrupted = false;
  const detectInput = (event: Event) => { if (event.isTrusted) interrupted = true; };
  const current = () => {
    if (interrupted) return false;
    try { return form.summary.formRevision === readBossForm(doc, formId, workHint).summary.formRevision; }
    catch { return false; }
  };
  executing.add(doc);
  doc.addEventListener('pointerdown', detectInput, true);
  doc.addEventListener('keydown', detectInput, true);
  try {
    const items: ReportItem[] = [];
    const verified = new Map<ReportItem, { control: BossControl; value: string | null }>();
    for (const id of selected) {
      if (!current() || items.some(item => item.status === 'failed' || item.status === 'stale')) {
        items.push({ field_id: id, status: 'stale', reason: '任务已停止，未继续填写' });
        continue;
      }
      const fresh = readBossForm(doc, formId, workHint);
      const field = fresh.summary.fields.find(field => field.fieldId === id)!;
      const control = fresh.controls.get(id)!;
      // 上一项可能触发站点联动。不能用用户对旧值的确认去覆盖联动产生的新值。
      if (overrides.has(id) && field.current_value !== form.summary.fields.find(f => f.fieldId === id)?.current_value) {
        items.push({ field_id: id, status: 'stale', reason: '待覆盖的网页原值已变化，请重新预览。' });
        continue;
      }
      if (field.current_value !== null && !overrides.has(id)) {
        items.push({ field_id: id, status: 'skipped', reason: '网页已有值，已保留' });
        continue;
      }
      const beforeChoice = field.keyCandidates[0] === 'education.education_mode' ? formSnapshot(fresh) : undefined;
      try {
        await writeField(doc, field, control, payload.values[id], fresh.module.titleLabel, current);
        assertCurrent(current);
        const item: ReportItem = { field_id: id, status: 'filled', verified: true };
        items.push(item);
        verified.set(item, { control, value: bossControlValue(control) });
      } catch (error) {
        if (error instanceof NoEducationModeOption) {
          // 等菜单关闭后重新核对整条表单，防止把打开菜单触发的联动误当成安全跳过。
          const untouched = current() && !popups(doc).length && !control.widget.classList.contains('ui-select-visible') &&
            beforeChoice === formSnapshot(readBossForm(doc, formId, workHint));
          items.push({ field_id: id, status: untouched ? 'skipped' : 'stale', verified: false,
            reason: untouched ? error.message : '受教育类型菜单或网页内容已变化，请重新预览。' });
          continue;
        }
        items.push({ field_id: id, status: current() ? 'failed' : 'stale', verified: false,
          reason: error instanceof Error ? error.message : '控件写入失败', error_code: 'fill_failed' });
      }
      // 站点联动可能在填写下一栏后撤销先前的值。只复查同一条目，绝不重放写入。
      if (verified.size > 1 && current()) {
        for (const [item, { control: previous, value }] of verified) {
          try {
            assertAccepted(previous);
            if (bossControlValue(previous) !== value) throw new Error('后续填写使网页原有结果变化，请核对该栏。');
          } catch (error) {
            item.status = 'failed';
            item.verified = false;
            item.error_code = 'fill_failed';
            item.reason = error instanceof Error ? error.message : '网页已变更';
          }
        }
      }
    }
    return items;
  } finally {
    doc.removeEventListener('pointerdown', detectInput, true);
    doc.removeEventListener('keydown', detectInput, true);
    executing.delete(doc);
  }
}
