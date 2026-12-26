// T46（2026-12-02 用户反馈「统招反复填」）：执行期行锚。
//
// 现象：银联模板教育经历表单选完「学历」后，站点插入「院系 / 专业 / 专业课程」三行；其后字段
//（培养方式 / 学习形式 / 学位 / 学位类别）的旧位置路径整体后移，指到别的字段。执行期定位「先按
// 路径找、找不到才按行标签找」——路径命中了别的字段的 input 就直接用：学位类别的旧路径落到
//「培养方式」，其下拉被反复打开约 25 秒（两个候选值 × 多轮重开）后放弃，真正的学位类别留空。
//
// 字段 locator 是结构位置路径（parser/generic.ts positionalPath：各级同标签兄弟的第 N 个），本身
// 不携带「这是哪一行」的信息。本模块在填充开始时（DOM 与刚解析出的路径一致）为每个字段记录行锚：
// 所在 .el-form-item 的行标签 + 同标签行序号 + 行内同标签控件序号。执行期每一步定位都核对：
//   路径命中仍在锚行 → 直接用（零额外开销）；
//   不在（漂移）      → 按行锚找回（标签 + 行序号 + 控件序号）；
//   找不回（行已移除/隐藏）→ 返回 null，调用方如实失败——绝不操作别的字段。
// 边界：无 .el-form-item 行、行无标签、命中不可见 → 不记录行锚，维持原定位行为（表格型重复组、
// 自定义结构不受影响）。已知局限：在同名行**之前**再插入同名行（如多成员表单头部插入）时，
// 行序号随之变化，锚会指到新行——常规「添加成员」均在末尾追加，不影响。
// 纯 DOM 读操作，不派发事件、不改站点 DOM。

import type { FieldLocator } from '../parser/types';

export interface RowAnchor {
  /** 归一化行标签（.el-form-item__label：NFKC → 去星号/空白，与 panel.ts anchorRowLabel 同口径） */
  label: string;
  /** 文档序中第几个「该标签的可见行」（1 起）——同名行（多成员表单）各自独立 */
  ordinal: number;
  /** 控件标签名：input / select / textarea */
  tag: string;
  /** 行内同标签可见控件的序号（1 起）——单选/复选组按选项位置区分 */
  index: number;
}

/** 可见性：与适配器 isVisible 同口径（getClientRects 有矩形即视为可见） */
function visible(el: Element): boolean {
  try {
    return el.getClientRects().length > 0;
  } catch {
    return false;
  }
}

/** 行标签归一化：NFKC → 去星号/空白 */
export function rowLabelText(row: Element): string {
  const label = row.querySelector('.el-form-item__label');
  return (label?.textContent ?? '').normalize('NFKC').replace(/[*＊✱]/g, '').replace(/\s+/g, '');
}

/** 文档序下全部「行标签恰为 label」的可见行 */
function labeledRows(doc: Document, label: string): HTMLElement[] {
  return Array.from(doc.querySelectorAll<HTMLElement>('.el-form-item')).filter(
    (row) => visible(row) && rowLabelText(row) === label,
  );
}

/** 行内可见、未禁用的同标签控件（文档序） */
function rowControls(row: HTMLElement, tag: string): HTMLElement[] {
  return Array.from(row.querySelectorAll<HTMLElement>(tag)).filter(
    (el) => visible(el) && !el.hasAttribute('disabled'),
  );
}

/** 填充开始时按字段 locator 记录行锚；行结构不适合做锚（无行/无标签/命中不可见）返回 null */
export function captureRowAnchor(locator: FieldLocator, doc: Document): RowAnchor | null {
  let hit: Element | null = null;
  try {
    hit = doc.querySelector(locator.selector);
  } catch {
    return null;
  }
  if (!hit) return null;
  const row = hit.closest<HTMLElement>('.el-form-item');
  if (!row) return null;
  const label = rowLabelText(row);
  if (!label) return null;
  const tag = hit.tagName.toLowerCase();
  const index = rowControls(row, tag).indexOf(hit as HTMLElement) + 1;
  const ordinal = labeledRows(doc, label).indexOf(row) + 1;
  if (!index || !ordinal) return null;
  return { label, ordinal, tag, index };
}

/** 路径命中的控件是否仍在锚行：行标签、同标签行序号、行内控件序号全部一致 */
export function matchesRowAnchor(hit: HTMLElement, anchor: RowAnchor, doc: Document): boolean {
  const row = hit.closest<HTMLElement>('.el-form-item');
  if (!row || rowLabelText(row) !== anchor.label) return false;
  if (labeledRows(doc, anchor.label).indexOf(row) + 1 !== anchor.ordinal) return false;
  return rowControls(row, anchor.tag).indexOf(hit) + 1 === anchor.index;
}

/** 按行锚找回控件：第 ordinal 个该标签的可见行的第 index 个同标签控件 */
export function findByRowAnchor(anchor: RowAnchor, doc: Document): HTMLElement | null {
  const row = labeledRows(doc, anchor.label)[anchor.ordinal - 1];
  if (!row) return null;
  return rowControls(row, anchor.tag)[anchor.index - 1] ?? null;
}

/** 执行期定位核对：路径命中仍在锚行 → 命中；漂移 → 按行锚找回；找不回返回 null（调用方如实失败） */
export function resolveWithRowAnchor(
  hit: HTMLElement,
  anchor: RowAnchor,
  doc: Document,
): HTMLElement | null {
  if (matchesRowAnchor(hit, anchor, doc)) return hit;
  return findByRowAnchor(anchor, doc);
}

/** 报错文案用的行锚描述 */
export function describeRowAnchor(anchor: RowAnchor): string {
  return `「${anchor.label}」行（第 ${anchor.ordinal} 个同名行）第 ${anchor.index} 个 ${anchor.tag}`;
}
