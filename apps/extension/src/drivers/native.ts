// 原生控件驱动（docs/adapter-guide.md §3.2/§3.3）：
// - 必须通过页面框架能感知的路径改值：原型 setter 赋值 + input/change 事件（Bubbles），
//   React/Vue 受控状态才会更新；只改 element.value 或只触发 change 都可能"界面变了、提交值为空"。
// - 每次填写后 blur + 回读，回读做规范化比较（去空白/全半角/枚举等价）。
// 红线：不碰 submit/按钮类控件；不触发 form.submit；不模拟 Enter；不读密码/验证码/隐藏域
// （解析器已排除，驱动侧同样只操作传入的 locator）。

import type { ControlInfo, FieldLocator } from '../parser/types';

// 红线：password/hidden/按钮类不在支持矩阵，也不会进入本驱动（解析器已排除）
const TEXT_LIKE = new Set(['text', 'textarea', 'number', 'tel', 'email', 'url', 'search']);

function locate(locator: FieldLocator): HTMLElement | null {
  try {
    return document.querySelector(locator.selector);
  } catch {
    return null;
  }
}

function fireEvent(el: HTMLElement, type: string): void {
  el.dispatchEvent(new Event(type, { bubbles: true, cancelable: false }));
}

/** 原型 setter 赋值（受控组件正确性关键，§3.2 规则 1） */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor && descriptor.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
  fireEvent(el, 'input');
  fireEvent(el, 'change');
}

/** 选项等价：option.value 或 option.label 任一命中即视为同一选项 */
function optionOf(control: ControlInfo, wanted: string): { value: string; label: string } | null {
  const w = wanted.trim();
  for (const o of control.options ?? []) {
    if (o.value.trim() === w || o.label.trim() === w) return o;
  }
  return null;
}

/** 单选项的等价字符串集合（回读比较用） */
export function optionEquivalents(control: ControlInfo, wanted: string): string[] {
  const o = optionOf(control, wanted);
  return o ? [o.value.trim(), o.label.trim()] : [wanted.trim()];
}

function radioMembers(el: HTMLElement): HTMLInputElement[] {
  const input = el as HTMLInputElement;
  const name = input.name || '';
  if (!name) return [input];
  return Array.from(document.querySelectorAll(`input[type="radio"][name="${cssEscape(name)}"]`));
}

function groupMembers(el: HTMLElement, type: 'checkbox' | 'radio'): HTMLInputElement[] {
  const input = el as HTMLInputElement;
  const name = input.name || '';
  if (!name) return [input];
  return Array.from(
    document.querySelectorAll(`input[type="${type}"][name="${cssEscape(name)}"]`),
  );
}

function cssEscape(v: string): string {
  const api = typeof CSS !== 'undefined' ? CSS : undefined;
  if (api && typeof api.escape === 'function') return api.escape(v);
  return v.replace(/["\\]/g, '\\$&');
}

function memberLabel(control: ControlInfo, member: HTMLInputElement): string {
  const o = (control.options ?? []).find((opt) => opt.value === member.value);
  return o?.label ?? member.value;
}

/** 填写控件。返回 false 表示定位失败/写入失败（执行器据此报 failed）。
 *  target（T46，可选）：执行器按行锚核对/找回后的目标控件——省略时按 locator 定位（原行为）；
 *  显式传 null 表示行锚核对后确认目标不存在（不再按 locator 误落到别的字段）。 */
export async function fillNative(
  control: ControlInfo,
  locator: FieldLocator,
  value: string,
  target?: HTMLElement | null,
): Promise<boolean> {
  const el = target === undefined ? locate(locator) : target;
  if (!el) return false;
  const type = control.type;
  try {
    if (el instanceof HTMLTextAreaElement && type === 'textarea') {
      setNativeValue(el, value);
      return true;
    }
    if (el instanceof HTMLSelectElement && (type === 'select' || type === 'select-multiple')) {
      const option = optionOf(control, value);
      if (!option) {
        // 无等价选项：尝试直接按 value 设置
        const has = Array.from(el.options).some((o) => o.value === value);
        if (!has) return false;
        el.value = value;
      } else {
        el.value = option.value;
      }
      fireEvent(el, 'input');
      fireEvent(el, 'change');
      return true;
    }
    if (el instanceof HTMLInputElement) {
      const inputType = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (type === 'radio') {
        const members = radioMembers(el);
        const option = optionOf(control, value);
        const target =
          members.find((m) => m.value === value) ??
          (option ? members.find((m) => m.value === option.value) : undefined) ??
          (option ? members.find((m) => memberLabel(control, m) === option.label) : undefined);
        if (!target) return false;
        if (!target.checked) target.click(); // 单选点击是选项操作，不是提交
        fireEvent(target, 'change');
        return true;
      }
      if (type === 'checkbox-group') {
        // value 形如 "A、B"；目标集合之外的成员取消勾选
        const wanted = value.split(/[、,，]/).map((s) => s.trim()).filter(Boolean);
        const members = groupMembers(el, 'checkbox');
        if (!members.length) return false;
        for (const m of members) {
          const label = memberLabel(control, m);
          const should = wanted.includes(m.value) || wanted.includes(label);
          if (should !== m.checked) m.click();
        }
        return true;
      }
      if (type === 'checkbox') {
        const should = value === '已勾选' || value === 'true' || value === '是';
        if (el.checked !== should) el.click();
        return true;
      }
      if (TEXT_LIKE.has(type) || TEXT_LIKE.has(inputType) || type === 'date' || type === 'time' || type === 'month') {
        setNativeValue(el, value);
        return true;
      }
      return false; // search_select/cascader/file 等不支持（如实报 failed）
    }
    return false;
  } catch {
    return false;
  }
}

/** 回读控件当前值（§3.3：真实回读，verified 必须来自这里）。target 语义同 fillNative（T46）。 */
export async function readBackNative(
  control: ControlInfo,
  locator: FieldLocator,
  target?: HTMLElement | null,
): Promise<string | null> {
  const el = target === undefined ? locate(locator) : target;
  if (!el) return null;
  const type = control.type;
  try {
    if (el instanceof HTMLTextAreaElement) return el.value;
    if (el instanceof HTMLSelectElement) {
      const selected = Array.from(el.selectedOptions ?? []);
      if (!selected.length) return null;
      return selected
        .filter((o) => o.value !== '')
        .map((o) => (o.text ?? '').trim() || o.value)
        .join('、') || null;
    }
    if (el instanceof HTMLInputElement) {
      if (type === 'radio') {
        const checked = radioMembers(el).find((m) => m.checked);
        if (!checked) return null;
        return memberLabel(control, checked);
      }
      if (type === 'checkbox-group') {
        const checked = groupMembers(el, 'checkbox').filter((m) => m.checked);
        if (!checked.length) return null;
        return checked.map((m) => memberLabel(control, m)).join('、');
      }
      if (type === 'checkbox') return el.checked ? '已勾选' : null;
      const v = el.value ?? '';
      return v.trim() === '' ? null : v;
    }
    return null;
  } catch {
    return null;
  }
}

/** blur（§3.2 规则 2：每次填写后 blur 再回读）。target 语义同 fillNative（T46）。 */
export async function blurControl(locator: FieldLocator, target?: HTMLElement | null): Promise<void> {
  const el = target === undefined ? locate(locator) : target;
  try {
    (el as HTMLElement | null)?.blur?.();
  } catch {
    // blur 失败不影响回读
  }
}
