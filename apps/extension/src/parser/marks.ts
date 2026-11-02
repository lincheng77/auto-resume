// 可视化标记（P4.5 T1，docs/pipeline-spec.md §4.3「可视化标记」）：
// 交互式解析成功后，把「成功解析（有填写配方）」的字段在页面 DOM 上加可视化标记，
// 让用户肉眼看到插件理解了哪些控件；解析不到/无配方的控件不标记（§4.1：无配方不算解析成功，
// 诚实报告不谎报能力——unsupported 只在面板清单里可见原因）。
//
// 职责边界（与 probe.ts 同级：都是解析结果驱动的页面 DOM 操作）：
// - applyFieldMarks(fields, doc)：按解析期 locator 重新查 DOM（解析/探针后旧元素引用一律作废），
//   标记目标 = 命中 input 的 closest('.el-form-item')（Element Plus 行容器）；
//   无 .el-form-item 时直接标 input 本身（只有 outline，无角标定位需求）。
// - clearFieldMarks(doc)：移除全部标记类 + data-* 属性 + 注入的 <style>，页面零残留。
// - marksVisible(doc) / setMarks(visible, fields, doc)：面板「显示/隐藏标记」开关统一入口。
//
// 「有配方」判定 = control.type ∈ 驱动支持集，与 fill/executor.ts fillByControlType 分派一致：
//   panel 系 4 类型（panel_select/region_cascade/date_panel/search_select）走 panel 驱动，
//   其余走 native 驱动支持的原生类型；select-multiple/url/time/month/datetime-local/checkbox/
//   file 等无确定配方（native 未分派或语义不完整），未知自定义类型一律不标记。
//
// 标记形态（§4.3）：类 ar-mark-ok + data-ar-field=fieldId + data-ar-type=类型短名；
// 样式注入 document.head 一个 <style id="ar-marks-style">（不进 Shadow DOM——标记的是页面
// 元素本身）：半透明蓝底 + 2px 实线 outline + 右上角角标（::after，CSS counter 序号 +
// attr(data-ar-type) 短名）；.el-form-item 已是 position:relative（Element Plus 错误提示依赖），
// 角标绝对定位右上角，z-index 5、pointer-events:none，不遮挡交互。
//
// 红线（任务书/pipeline-spec §4.3）：标记只改视觉——只加类/注入 style/设 data-* 属性，
// 不触发任何事件、不改表单值、不动 shadow 面板内部；清除后页面无任何残留。

import type { ParsedField } from './types';

// ---------------------------------------------------------------------------
// 常量与纯函数（导出供 scripts/drivers-unit.mjs 单测）
// ---------------------------------------------------------------------------

const MARK_CLASS = 'ar-mark-ok';
const STYLE_ID = 'ar-marks-style';
const FORM_ITEM_SELECTOR = '.el-form-item';
const FIELD_ATTR = 'data-ar-field';
const TYPE_ATTR = 'data-ar-type';

/** 驱动支持集（有填写配方）——与 fill/executor.ts 分派一致：panel 系 4 类型 + native 支持的原生类型 */
const RECIPE_TYPES: ReadonlySet<string> = new Set([
  'text',
  'textarea',
  'select',
  'radio',
  'checkbox-group',
  'date',
  'number',
  'tel',
  'email',
  'date_panel',
  'panel_select',
  'region_cascade',
  'search_select',
]);

/** 控件类型 → 角标短名（长类型名缩短，避免角标过宽；其余用原名） */
const TYPE_SHORT_NAMES: Readonly<Record<string, string>> = {
  region_cascade: 'region',
  panel_select: 'select',
  date_panel: 'date',
  search_select: 'search',
  'checkbox-group': 'check',
};

/** 「有配方」判定：type ∈ 驱动支持集（与 executor 分派一致；未知/其他类型 false） */
export function hasRecipe(type: string): boolean {
  return RECIPE_TYPES.has(type);
}

/** 角标短名映射：panel 系/复数类缩短，其余用原名（未知类型原样透传） */
export function typeShortName(type: string): string {
  return TYPE_SHORT_NAMES[type] ?? type;
}

// ---------------------------------------------------------------------------
// 注入样式（只在页面 <head> 存在一份，clear 时整体移除）
// ---------------------------------------------------------------------------

const MARKS_CSS = [
  `body { counter-reset: ar-mark 0; }`,
  `.${MARK_CLASS} {`,
  `  counter-increment: ar-mark;`,
  `  outline: 2px solid #2f66f6;`,
  `  outline-offset: -1px;`,
  `  background-color: rgba(47, 102, 246, 0.08);`,
  `  position: relative;`,
  `}`,
  `.${MARK_CLASS}::after {`,
  `  content: counter(ar-mark) " " attr(${TYPE_ATTR});`,
  `  position: absolute;`,
  `  top: -9px;`,
  `  right: -2px;`,
  `  z-index: 5;`,
  `  pointer-events: none;`,
  `  padding: 0 5px;`,
  `  border-radius: 7px;`,
  `  background: #2f66f6;`,
  `  color: #fff;`,
  `  font: 600 10px/14px system-ui, sans-serif;`,
  `  white-space: nowrap;`,
  `}`,
].join('\n');

function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = MARKS_CSS;
  (doc.head ?? doc.documentElement).appendChild(style);
}

// ---------------------------------------------------------------------------
// DOM 操作
// ---------------------------------------------------------------------------

/** 按解析期 locator 重新查 DOM（返回元素节点；选择器非法/未命中/非元素 → null）。
 *  元素判定用 nodeType===1（不依赖 instanceof——jsdom/Node 测试环境无 HTMLElement 全局，
 *  probe.ts 的 instanceof 写法仅限浏览器 content script 使用） */
function locate(selector: string | undefined, doc: Document): HTMLElement | null {
  if (!selector) return null;
  try {
    const el = doc.querySelector(selector);
    return el && el.nodeType === 1 ? (el as HTMLElement) : null;
  } catch {
    return null;
  }
}

/**
 * 给「有配方且能在当前 DOM 定位到」的字段加标记（任务书签名），返回标记数（去重后的目标元素数）。
 * 先清上一轮标记再重加（重新解析不残留旧标记）；无配方（§4.1）或 locator 未命中（元素已不在
 * 页面）的字段跳过——不标记即「解析不到/不可填」的页面语义。
 */
export function applyFieldMarks(fields: ParsedField[], doc: Document): number {
  clearFieldMarks(doc);
  ensureStyle(doc);
  const targets = new Set<Element>();
  for (const field of fields ?? []) {
    const type = field?.control?.type;
    if (!type || !hasRecipe(type)) continue; // 无配方不标记（§4.1 诚实报告）
    const hit = locate(field.locator?.selector, doc);
    if (!hit) continue; // 元素不在当前 DOM（页面变化/执行态复查）——不标记
    const target = hit.closest(FORM_ITEM_SELECTOR) ?? hit; // 行容器优先，无则标 input 本身
    target.classList.add(MARK_CLASS);
    target.setAttribute(FIELD_ATTR, field.fieldId);
    target.setAttribute(TYPE_ATTR, typeShortName(type));
    targets.add(target);
  }
  return targets.size;
}

/** 移除全部标记类 + data-* 属性 + 注入的 <style>（页面零残留；幂等，可重复调用） */
export function clearFieldMarks(doc: Document): void {
  let marked: NodeListOf<Element>;
  try {
    marked = doc.querySelectorAll(`.${MARK_CLASS}`);
  } catch {
    return;
  }
  for (const el of Array.from(marked)) {
    el.classList.remove(MARK_CLASS);
    el.removeAttribute(FIELD_ATTR);
    el.removeAttribute(TYPE_ATTR);
  }
  doc.getElementById(STYLE_ID)?.remove();
}

/** 当前页面是否带标记（标记类仍在 DOM 上即视为可见；清除与可见判断同一事实来源） */
export function marksVisible(doc: Document): boolean {
  try {
    return !!doc.querySelector(`.${MARK_CLASS}`);
  } catch {
    return false;
  }
}

/**
 * 面板开关统一入口（任务书签名）：返回开关后的实际显示态。
 * - visible=false：清除全部标记，返回 false；
 * - visible=true 且 fields 为空/null：no-op 返回 false（无可标记字段，不误清已有标记）；
 * - visible=true 且有 fields：重新加标记，返回是否确有标记上（locator 全部未命中 → false）。
 */
export function setMarks(visible: boolean, fields: ParsedField[] | null, doc: Document): boolean {
  if (!visible) {
    clearFieldMarks(doc);
    return false;
  }
  if (!fields || fields.length === 0) return false; // no-op：没有可标记字段
  return applyFieldMarks(fields, doc) > 0;
}
