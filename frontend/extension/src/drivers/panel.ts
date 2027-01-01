// 智联自定义控件驱动（docs/pipeline-spec.md §4）。
// 按目标行定位、关闭旧弹层、等待所属弹层可见，操作后回读目标行。
// 浮层可能固定定位并挂在 body，需检查尺寸与计算样式。placeholder 可能用于展示已选值。
// 所有等待都有超时，失败时保留原因。

import { certificateOption } from '../adapters/job51-certificate-rules';
import type { ControlInfo, FieldLocator, LabelSource } from '../parser/types';
import { describeRowAnchor, findByRowAnchor, resolveWithRowAnchor, type RowAnchor } from './rowAnchor';

// ---------------------------------------------------------------------------
// 纯函数：文本归一化与匹配（单测覆盖）
// ---------------------------------------------------------------------------

/** 归一化：NFKC（全半角）→ 去所有空白（含全角空格，如「取 消」→「取消」）→ 小写 */
export function normalizeOptionText(s: string): string {
  return (s ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

/** 归一化文本精确匹配（选项匹配第一优先） */
export function matchOptionText(optionText: string, candidate: string): boolean {
  const t = normalizeOptionText(optionText);
  const c = normalizeOptionText(candidate);
  if (!t || !c) return false;
  return t === c;
}

/** 归一化文本宽松匹配（精确无命中时的兜底）：相等或互相包含 */
export function matchOptionTextLoose(optionText: string, candidate: string): boolean {
  const t = normalizeOptionText(optionText);
  const c = normalizeOptionText(candidate);
  if (!t || !c) return false;
  return t === c || c.includes(t) || t.includes(c);
}

/**
 * 任务书签名：在候选选项数组中按归一化文本匹配目标文本，返回命中的选项原文（无命中 null）。
 * 两轮匹配：先精确（归一化相等），再宽松（互相包含）；同轮内按数组序取第一个命中。
 */
export function matchOption(text: string, options: string[]): string | null {
  for (const option of options) {
    if (matchOptionText(text, option)) return option;
  }
  for (const option of options) {
    if (matchOptionTextLoose(text, option)) return option;
  }
  return null;
}

/**
 * 联想框按归一化全等、前缀、包含的优先级检索建议。
 * 同级保持网站顺序。无匹配时由调用方提示人工选择。
 */
export function bestSuggestion(target: string, items: string[]): string | null {
  const t = normalizeOptionText(target);
  if (!t || !items.length) return null;
  for (const item of items) {
    if (normalizeOptionText(item) === t) return item;
  }
  for (const item of items) {
    const n = normalizeOptionText(item);
    if (!n) continue;
    if (n.startsWith(t) || t.startsWith(n)) return item;
  }
  for (const item of items) {
    const n = normalizeOptionText(item);
    if (!n) continue;
    if (n.includes(t) || t.includes(n)) return item;
  }
  return null;
}

/**
 * 地区路径拆段：资料值两种格式都接受——
 * 「省/市/区」（全名斜杠）与「省-市-区」（简称横杠）。
 * 含斜杠按斜杠拆（优先），否则按横杠类字符拆；段内去首尾空白，空段丢弃。
 */
export function splitRegionPath(regionPath: string): string[] {
  const raw = (regionPath ?? '').trim();
  if (!raw) return [];
  const parts = raw.includes('/') || raw.includes('／') ? raw.split(/[/／]/) : raw.split(/[-－—–]/);
  return parts.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** needle 是否为 haystack 的子序列（不要求连续） */
function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i += 1;
    if (i >= needle.length) return true;
  }
  return false;
}

/** 单段等价：归一化相等 / 互相包含 / 短段（≥2 字）是长段的子序列（适用于开发区等常见缩写）。
 *  单字段不参与包含/子序列等价（避免「区」命中一切）；这是 P4.1 的务实启发，
 *  平台别名表（后置）落地后由别名优先。 */
export function regionSegmentEquivalent(a: string, b: string): boolean {
  const na = normalizeOptionText(a);
  const nb = normalizeOptionText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = shorter === na ? nb : na;
  if (shorter.length < 2) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  return isSubsequence(shorter, longer);
}

/** 允许控件收起后只显示已选路径的前缀。每个可见层级仍需逐段匹配。 */
export function regionEquivalent(a: string, b: string): boolean {
  const sa = splitRegionPath(a);
  const sb = splitRegionPath(b);
  if (!sa.length || !sb.length) return false;
  const [shorter, longer] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
  return shorter.every((seg, i) => regionSegmentEquivalent(seg, longer[i] as string));
}

/**
 * 日期数值等价（任务书 FIX-A 导出）：两串日期各解析为年月日后按「年月日数值」比较，
 * 容忍分隔符（-/./年月日）与补零差异——「1998-07-15」≈「1998/7/15」≈「1998年7月15日」；
 * 任一侧解析失败（含月 1-12 / 日 1-31 越界）返回 false。
 * executor.verifyReadBack（date/date_panel 回读）与 fillZhaopinDate 直填/面板回读共用
 * （解析入口 parseDateText 为函数声明，模块内提升可用）。
 */
export function dateEquivalent(a: string, b: string): boolean {
  const pa = parseDateText(a);
  const pb = parseDateText(b);
  if (!pa || !pb) return false;
  return pa.year === pb.year && pa.month === pb.month && pa.day === pb.day;
}

interface MonthYM {
  year: number;
  month: number;
}

/** 解析「年月」文本：YYYY-MM / YYYY-M / YYYY/MM / YYYY.M / YYYY年M月（日段可有可无，忽略） */
function parseMonthText(value: string): MonthYM | null {
  const m = (value ?? '').trim().match(/^(\d{4})\s*[年/\-.]\s*(\d{1,2})(?:\s*月)?.*$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!(year >= 1 && month >= 1 && month <= 12)) return null;
  return { year, month };
}

/**
 * T11 月份值归一（任务书导出纯函数，drivers-unit 单测覆盖）：月份选择器（T29 判据：
 * .el-date-editor 带 --month 修饰 / 无修饰类 + .apply-form-date-now 包裹兼容）只收 YYYY-MM——
 * - YYYY-MM-DD → 截断为前 7 位语义的 YYYY-MM（容忍单位数月补零：2019-9-1 → 2019-09）；
 * - 已是 YYYY-MM → 原样返回；
 * - 其余（无法解析）原样返回，不伪造值（诚实交给回读判定）。
 * fillZhaopinMonthDate（month_only 字段直填）使用。
 */
export function toMonthValue(value: string): string {
  const v = (value ?? '').trim();
  if (/^\d{4}-\d{2}$/.test(v)) return v; // 已是 YYYY-MM：原样
  const m = v.match(/^(\d{4})-(\d{1,2})(?:\D|$)/);
  if (m) {
    const month = Number(m[2]);
    if (month >= 1 && month <= 12) return `${m[1]}-${String(month).padStart(2, '0')}`;
  }
  return v.slice(0, 7); // 任务书兜底：按前 7 位截断
}

/**
 * T11 月份等价（任务书导出纯函数）：两串各解析「年月」后按年月数值比较，日忽略——
 * 「2021-07-01」≈「2021-07」；任一侧解析失败（含月 1-12 越界）返回 false。
 * fillZhaopinMonthDate 直填回读与 executor.verifyReadBack（month_only 字段）共用
 * （executor→panel 单向依赖，与 dateEquivalent 同模式）。
 */
export function monthEquivalent(a: string, b: string): boolean {
  const pa = parseMonthText(a);
  const pb = parseMonthText(b);
  if (!pa || !pb) return false;
  return pa.year === pb.year && pa.month === pb.month;
}

// ---------------------------------------------------------------------------
// DOM 基础设施：等待 / 可见性 / 定位 / 点击手势
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 100;
/** 所有等待的默认超时（任务书：轮询 ≤3s，禁无限等待） */
const PANEL_TIMEOUT_MS = 3000;
/** 日期直填后的回读稳定窗口（受控框架异步回滚需要时间） */
const DATE_DIRECT_FILL_MS = 300;
/** closeAllPoppers 后留出弹层关闭动画/DOM 移除的时间 */
const CLOSE_SETTLE_MS = 50;
/** 日期面板翻页的最大点击次数（护栏，正常远小于此值） */
const PICKER_PAGE_GUARD = 120;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询直到 probe 返回真值或超时（返回 null 表示超时） */
async function pollUntil<T>(probe: () => T | null | undefined, timeoutMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = probe();
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await sleep(POLL_INTERVAL_MS);
  }
}

/**
 * 可见性判定（笔记 §2.1 fixed 陷阱）：getBoundingClientRect>0 + computedStyle
 * （display/visibility/opacity）。禁用 offsetParent——fixed 弹层 offsetParent 恒为 null。
 */
function isDomVisible(el: Element): boolean {
  try {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const view = el.ownerDocument?.defaultView;
    const style = view?.getComputedStyle?.(el);
    if (!style) return true; // 无 computed style 环境退化到 BCR
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const opacity = Number.parseFloat(style.opacity ?? '1');
    if (Number.isFinite(opacity) && opacity <= 0) return false;
    return true;
  } catch {
    return false;
  }
}

function visibleEls(selector: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(isDomVisible);
}

function firstVisible(selector: string): HTMLElement | null {
  return visibleEls(selector)[0] ?? null;
}

// ---------------------------------------------------------------------------
// T10 执行期定位加固：行标签锚定重定位（locateInputAnchored）
// ---------------------------------------------------------------------------

/** 执行期定位入参（任务书 T10）：locator 为主定位；label/labelSource 为行标签回退锚。
 *  ParsedField 结构兼容（fill/executor 直接传整个字段）；裸 FieldLocator 亦可（此时无锚，
 *  行为 = 原定位失败即抛错，entrypoints/content.ts 的 __AR_DEBUG__ 旧调用不受影响）。
 *  T11：control 为可选——date_panel 字段的 constraints.month_only 决定月份直填路径
 *  （fillZhaopinDate）；executor 传整个 ParsedField 时自动带上，裸锚入参退回日填路径。 */
export interface PanelLocateAnchor {
  locator: FieldLocator;
  /** 行标签文本（解析期 label），锚定回退的匹配目标 */
  label?: string;
  /** 标签来源（解析期 labelSource），仅用于失败上下文展示 */
  labelSource?: LabelSource;
  /** 字段 control（T11：date_panel + constraints.month_only → 月份 YYYY-MM 直填） */
  control?: ControlInfo;
  /** T46：填充开始时记录的行锚（drivers/rowAnchor）。有值时路径命中须仍在锚行，漂移按行锚找回；
   *  找不回如实抛错——上游选择后插入条件字段令旧路径指到别的字段时，绝不操作别的字段 */
  rowAnchor?: RowAnchor | null;
}

/** 行标签归一化（对齐 adapters/zhaopin-campus findRowInputByLabel 的 normalizeFormLabelText：
 *  NFKC → 去红星 *＊✱ → 去全部空白，「籍 贯 *」≈「籍贯」） */
function normalizeRowLabelText(text: string): string {
  return (text ?? '').normalize('NFKC').replace(/[*＊✱]/g, '').replace(/\s+/g, '');
}

/** 纯占位文案的 label 无锚定价值（如 el-select placeholder「请选择」被解析为 label 的字段）：
 *  按任务书抛原错误（诚实失败），不进入锚定扫描 */
const ANCHOR_PLACEHOLDER_LABEL_RE = /^(请选择|请输入|请填写|请按照要求填写)$/;

/** 锚定行内不可作为填写目标的 input 类型（对齐 findRowInputByLabel 的 ROW_INPUT_EXCLUDED_TYPES） */
const ANCHOR_INPUT_EXCLUDED_TYPES = new Set([
  'hidden',
  'password',
  'submit',
  'button',
  'reset',
  'image',
  'checkbox',
  'radio',
  'file',
]);
const ANCHOR_CAPTCHA_RE = /(captcha|verif?y[-_]?code|验证码)/i;

/** 原 locateInput 失败文案（锚定回退各失败点沿用，保持 [panel] 风格） */
function inputNotFound(locator: FieldLocator): Error {
  return new Error(`[panel] 输入框未找到或不是 input（selector=${locator.selector}）`);
}

/** 按 locator 在指定 Document 内定位 input；未命中/命中非 input 返回 null（原判据不变） */
function queryInput(locator: FieldLocator, doc: Document): HTMLInputElement | null {
  let el: Element | null = null;
  try {
    el = doc.querySelector(locator.selector);
  } catch {
    el = null;
  }
  return el instanceof HTMLInputElement ? el : null;
}

/** 行内第一个可用 input：跳过 disabled / 按钮选择红线类 / 疑似验证码，取第一个可见的 */
function fillableRowInput(row: HTMLElement): HTMLInputElement | null {
  for (const input of Array.from(row.querySelectorAll<HTMLInputElement>('input'))) {
    if (input.hasAttribute('disabled')) continue;
    const type = (input.getAttribute('type') ?? 'text').toLowerCase();
    if (ANCHOR_INPUT_EXCLUDED_TYPES.has(type)) continue;
    // 红线：疑似验证码字段不读不写
    if (ANCHOR_CAPTCHA_RE.test(`${input.getAttribute('name') ?? ''} ${input.id ?? ''}`)) continue;
    if (!isDomVisible(input)) continue; // 行内第一个「可见」input（任务书）
    return input;
  }
  return null;
}

function anchorRowLabel(row: HTMLElement): string {
  return normalizeRowLabelText(row.querySelector('.el-form-item__label')?.textContent ?? '');
}

/**
 * 行标签锚定扫描（文档序）：第一轮归一化精确匹配（对齐 findRowInputByLabel）；无命中再
 * 第二轮归一化包含匹配——页面 label 常带 * 与全角括注（如「是否…落实机关事业单位（如已落实
 * 请选择）＊」⊃ 解析期干净 label）；短侧 <2 字不参与包含（防「区」类短标签误命中，护栏对齐
 * regionSegmentEquivalent）。标签命中的行内无可填 input 时继续尝试后续命中行；全部落空返回 null。
 */
function findRowInputByLabelText(doc: Document, labelText: string): HTMLInputElement | null {
  const wanted = normalizeRowLabelText(labelText);
  if (!wanted) return null;
  const rows = Array.from(doc.querySelectorAll<HTMLElement>('.el-form-item'));
  for (const row of rows) {
    if (!isDomVisible(row)) continue;
    if (anchorRowLabel(row) !== wanted) continue;
    const input = fillableRowInput(row);
    if (input) return input;
  }
  for (const row of rows) {
    if (!isDomVisible(row)) continue;
    const label = anchorRowLabel(row);
    if (!label || label === wanted) continue;
    const shorter = label.length <= wanted.length ? label : wanted;
    if (shorter.length < 2) continue;
    if (!label.includes(wanted) && !wanted.includes(label)) continue;
    const input = fillableRowInput(row);
    if (input) return input;
  }
  return null;
}

/**
 * T10 执行期定位（任务书导出签名）：先按 locator 定位（现行为，命中 input 直接返回）；
 * 失败/命中非 input 时回退行标签锚定——按 field.label 匹配可见 .el-form-item__label 行
 * （归一化含匹配），命中行取行内第一个可见 input。label 为空或纯占位文案（如「请选择」）
 * 时无法锚定，抛原错误（诚实失败）；行未命中或行内无可用 input 抛「行标签锚定回退失败」
 * （沿用 locateInput 错误文案风格）。执行期所有定位点（写入/断言/回读）统一走本函数：
 * 行锚不随兄弟节点增删漂移，保证同字段「填与读」解析到同一行 input（避免填 A 读 B）。
 */
export function locateInputAnchored(field: PanelLocateAnchor, doc: Document): HTMLInputElement {
  let hit: HTMLInputElement | null = null;
  let originalError: Error | null = null;
  try {
    hit = queryInput(field.locator, doc);
    if (!hit) originalError = inputNotFound(field.locator);
  } catch (e) {
    originalError = e instanceof Error ? e : inputNotFound(field.locator);
  }
  if (hit) {
    if (field.rowAnchor) {
      // T46：路径命中须仍在锚行——上游选择后站点插入条件字段（如选学历后多出院系/专业/专业课程），
      // 其后字段的旧路径整体后移、指到别的字段。仍在锚行直接用；漂移按行锚找回；找不回如实失败。
      const resolved = resolveWithRowAnchor(hit, field.rowAnchor, doc);
      if (!resolved) {
        throw new Error(
          `[panel] 字段位置路径已漂移：路径命中不在${describeRowAnchor(field.rowAnchor)}，且按行锚未能找回（页面结构已变化，多为上游选择后插入/移除了条件字段）；为避免写到别的字段已停止，请重新解析（selector=${field.locator.selector}）`,
        );
      }
      return resolved as HTMLInputElement;
    }
    return hit;
  }
  // 语言组件可能重建 input 并重置 id。保留原同名行的序号，不能回退到整页第一个英语栏。
  if (field.rowAnchor && field.control?.constraints?.job51Category === 'language') {
    const next = findByRowAnchor(field.rowAnchor, doc);
    if (next instanceof HTMLInputElement && next.closest('.jsb_three_layer_container .jbs_three_layers_input') &&
        !next.matches(':disabled') && !ANCHOR_INPUT_EXCLUDED_TYPES.has(next.type) &&
        !next.closest('.jbs_select_panel,.is-disabled,[aria-disabled=true]') && isDomVisible(next)) return next;
    throw inputNotFound(field.locator);
  }
  const label = (field.label ?? '').trim();
  const wanted = normalizeRowLabelText(label);
  if (!wanted || ANCHOR_PLACEHOLDER_LABEL_RE.test(wanted)) {
    throw originalError; // 无有效锚定文本（label 空/纯占位）：诚实失败抛原错误
  }
  const input = findRowInputByLabelText(doc, label);
  if (input) return input;
  throw new Error(
    `[panel] 输入框未找到或不是 input（selector=${field.locator.selector}）；行标签锚定回退失败（label「${label}」labelSource=${field.labelSource ?? 'none'} 未命中可见 .el-form-item__label 行或行内无可用 input）`,
  );
}

/**
 * 底层点击手势（唯一实现，笔记 §3 值绑定疑点的切换实验只改这里）：
 * 优先真实 pointerdown/pointerup + mousedown/mouseup + click 组合，兼容只监听 click 的框架。
 */
function pointerTap(el: HTMLElement): void {
  const view = el.ownerDocument?.defaultView ?? undefined;
  const opts: MouseEventInit = { bubbles: true, cancelable: true, view };
  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
  } else {
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
  }
  el.click();
}

/**
 * 弹层选项与日格的统一点击入口（任务书指定导出）。
 * 红线：本函数只允许作用于弹层选项（el-select 选项 / s-cascader 选项与第三级选择按钮）与
 * 日期面板日格——行 input、翻页箭头、body 空白等「非选项」点击直接调 pointerTap，不走这里。
 */
export function dispatchPointer(el: HTMLElement): void {
  pointerTap(el);
}

/** 原型 setter 赋值 + input/change（受控组件正确性，docs/pipeline-spec.md §4；日期直填路径用） */
function setNativeValue(el: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (descriptor && descriptor.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/** 对目标 input 派发 Enter keydown（仅日期直填确认用；不触发表单提交——表单红线） */
function dispatchEnter(el: HTMLElement): void {
  try {
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }),
    );
  } catch {
    // KeyboardEvent 不可用时跳过（直填回读仍由 blur + 轮询兜底）
  }
}

// ---------------------------------------------------------------------------
// 防串面板（笔记 §3）：打开任何面板前先关全部已开弹层
// ---------------------------------------------------------------------------

/**
 * 关闭全部已开弹层：Escape 于 document（Element Plus 弹层默认监听 Esc）+ 点 body 空白
 * （clickoutside 关闭自研 s-cascader 等不响应 Esc 的弹层）。
 * 只派发事件、不改站点 DOM；返回前留出关闭动画/移除的稳定窗口。
 */
export async function closeAllPoppers(): Promise<void> {
  try {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }),
    );
  } catch {
    // KeyboardEvent 不可用时跳过（body 空白点击仍会关闭 clickoutside 类弹层）
  }
  const body = document.body;
  if (body) pointerTap(body); // 点 body 空白（非选项点击，不经 dispatchPointer——红线调用点约束）
  await sleep(CLOSE_SETTLE_MS);
}

// ---------------------------------------------------------------------------
// el-select（笔记 §2.1）：body 级 .el-select-dropdown.el-popper + fixed 可见性判定
// ---------------------------------------------------------------------------

const EL_SELECT_DROPDOWN_SELECTOR = '.el-select-dropdown';
const EL_SELECT_ITEM_SELECTOR = '.el-select-dropdown__item';

function enabledSelectOptions(menu: HTMLElement) {
  return [...menu.querySelectorAll<HTMLElement>(EL_SELECT_ITEM_SELECTOR)].filter(item =>
    isDomVisible(item) && !item.closest('[disabled],.is-disabled,[aria-disabled=true],[hidden],[aria-hidden=true]'));
}

/** 按档案顺序选第一个存在的候选。该项重名时不能自动改选更低优先级。 */
export function preferredOption(choices: readonly string[], labels: readonly string[]) {
  const keys = labels.map(normalizeOptionText);
  for (const choice of choices) {
    const key = normalizeOptionText(choice);
    if (!key) continue;
    const index = keys.indexOf(key);
    if (index < 0) continue;
    if (keys.lastIndexOf(key) !== index) return { status: 'ambiguous' as const };
    return { status: 'matched' as const, index, choice, label: labels[index] };
  }
  return { status: 'missing' as const };
}

/** 已确认填写的单选下拉框。等待真实关闭，不依赖新旧弹层的 DOM 对象是否相同。
 *  同一份选项按资料候选顺序精确匹配，找不到时交给用户，不重复展开或点击相似项。 */
export async function selectFromSinglePopup(
  input: PanelLocateAnchor,
  choices: readonly string[],
  shouldStop?: () => boolean,
): Promise<string> {
  const candidates = choices.filter(s => normalizeOptionText(s));
  if (!candidates.length) throw new Error('下拉候选值为空');
  const ensureReady = () => {
    if (shouldStop?.()) throw new Error('表单已变化或填写已停止，请重新解析');
    if (document.hidden) throw new Error('页面已切到后台，请返回简历页后再试');
  };
  const menus = () => visibleEls(EL_SELECT_DROPDOWN_SELECTOR);
  const leaving = (el: HTMLElement) => [...el.classList].some(c => c.endsWith('-leave-active'));
  ensureReady();
  if (menus().length) {
    await closeAllPoppers();
    const closed = await pollUntil(() => !menus().length, PANEL_TIMEOUT_MS);
    if (!closed) throw new Error('上一个下拉列表尚未收起，请手动关闭后再试');
  }
  ensureReady();
  const trigger = locateInputAnchored(input, document);
  if (!isDomVisible(trigger) || trigger.matches(':disabled,[aria-disabled=true]')) throw new Error('下拉框当前不可用');
  const before = { value: trigger.value, placeholder: trigger.getAttribute('placeholder') ?? '' };
  let menu: HTMLElement | undefined;
  let clicked = false;
  try {
    pointerTap(trigger);
    let signature = '';
    let stableSince = 0;
    const hit = await pollUntil(() => {
      const visible = menus();
      if (visible.length > 1) throw new Error('同时出现多个下拉列表，请手动确认');
      const current = visible[0];
      if (!current || leaving(current)) return null;
      if (menu && menu !== current) throw new Error('下拉列表已切换，请重新确认');
      menu = current;
      if (current.matches('[aria-busy=true]') || [...current.querySelectorAll('.el-loading-mask')].some(isDomVisible)) return null;
      const available = enabledSelectOptions(current);
      const labels = available.map(item => normalizeOptionText(item.textContent ?? ''));
      const next = JSON.stringify(labels);
      if (next !== signature) {
        signature = next;
        stableSince = Date.now();
        return null;
      }
      if (!available.length) return null;
      const preferred = preferredOption(candidates, labels);
      if (preferred.status === 'ambiguous') throw new Error('下拉列表有多个同名选项，请手动选择');
      if (preferred.status === 'matched') {
        // 异步列表中先到达的低优先级项要等一次稳定窗口。
        if (preferred.choice !== candidates[0] && Date.now() - stableSince < 300) return null;
        return { option: available[preferred.index], choice: preferred.choice };
      }
      if (Date.now() - stableSince >= 600) throw new Error('下拉列表中没有匹配的可用选项，请手动选择');
      return null;
    }, PANEL_TIMEOUT_MS);
    if (!hit) throw new Error(menu ? '下拉列表没有可用选项，请手动选择' : '下拉列表未展开，请手动选择');
    ensureReady();
    if (!trigger.isConnected || locateInputAnchored(input, document) !== trigger ||
        !hit.option.isConnected || !isDomVisible(hit.option)) throw new Error('下拉框已变化，请重新解析');
    dispatchPointer(hit.option);
    clicked = true;
    try {
      await waitForElSelectUpdate(input, before, hit.choice);
    } catch {
      throw new Error('已点击选项，但未能确认回读结果，请手动核对');
    }
    return hit.choice;
  } finally {
    if (!clicked && menu && menus().length === 1 && isDomVisible(menu)) await closeAllPoppers();
  }
}

/** 弹层内按归一化文本找可见选项：先精确后宽松；跳过 disabled/.is-disabled */
function findElSelectItem(dropdown: HTMLElement, optionText: string): HTMLElement | null {
  const items = Array.from(dropdown.querySelectorAll<HTMLElement>(EL_SELECT_ITEM_SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled') || el.classList.contains('is-disabled')) return false;
    return isDomVisible(el);
  });
  for (const el of items) {
    if (matchOptionText(optionText, el.textContent ?? '')) return el;
  }
  for (const el of items) {
    if (matchOptionTextLoose(optionText, el.textContent ?? '')) return el;
  }
  return null;
}

/**
 * el-select 选择：closeAllPoppers → 点击行 input → 轮询「本次新弹出」的可见
 * .el-select-dropdown（旧面板残留一律不计入，笔记 §3）→ .el-select-dropdown__item 归一化匹配
 * → dispatchPointer 点击 → 断言目标行 input「值或 placeholder」变为选项文本。
 * 断言对目标行回读：串面板（写入别的字段）时会在此显式超时失败。
 */
export async function openElSelect(input: PanelLocateAnchor, optionText: string): Promise<boolean> {
  if (!normalizeOptionText(optionText)) {
    throw new Error(`[panel] 选项文本为空（input ${input.locator.selector}）`);
  }
  await closeAllPoppers(); // 防串面板（笔记 §3）
  const inputEl = locateInputAnchored(input, document);
  const before = {
    value: inputEl.value ?? '',
    placeholder: inputEl.getAttribute('placeholder') ?? '',
  };
  // 快照必须在「打开面板」之前：夹具/站点的 click 处理常同步建面板，先拍才不会把新面板当残留
  const preExisting = new Set(visibleEls(EL_SELECT_DROPDOWN_SELECTOR)); // 关闭动画中的残留弹层
  const findOption = () =>
    pollUntil(() => {
      for (const dropdown of visibleEls(EL_SELECT_DROPDOWN_SELECTOR)) {
        if (preExisting.has(dropdown)) continue; // 只认本次新弹出的面板
        const item = findElSelectItem(dropdown, optionText);
        if (item) return item;
      }
      return null;
    }, PANEL_TIMEOUT_MS);
  // T18d（2026-11-10 真站实测）：EP select 内部 expanded 标志可能卡死——首次点击被当作
  // 「关闭」吞掉、弹层永不出现（实验：连点两下=开+关净零；body 空白点击可复位该状态，
  // 复位后点 input/wrapper 均可正常弹出）。逐级重试：①复位后再点行 input ②focus+点 input
  // ③点外层 .el-select wrapper。全部失败才报错（真实缺选项时仍如实报缺，只是多等几轮）。
  pointerTap(inputEl); // 点击行 input（非选项点击，不经 dispatchPointer——红线调用点约束）
  let option = await findOption();
  const reopenStrategies: Array<() => void> = [
    () => pointerTap(inputEl),
    () => {
      inputEl.focus();
      pointerTap(inputEl);
    },
    () => {
      const wrapper = (inputEl.closest('.el-select') as HTMLElement | null) ?? inputEl.parentElement;
      if (wrapper) pointerTap(wrapper);
      else pointerTap(inputEl);
    },
  ];
  for (const reopen of reopenStrategies) {
    if (option) break;
    await closeAllPoppers(); // 重置卡死的 expanded 状态
    reopen();
    option = await findOption();
  }
  if (!option) {
    throw new Error(
      `[panel] 等待 el-select 弹层选项「${optionText}」超时（${PANEL_TIMEOUT_MS}ms×${reopenStrategies.length + 1} 次尝试均无新弹层，可见 ${EL_SELECT_DROPDOWN_SELECTOR} 中无命中，input ${input.locator.selector}）`,
    );
  }
  dispatchPointer(option); // 选项点击（红线允许的调用点）
  await waitForElSelectUpdate(input, before, optionText);
  return true;
}

/**
 * el-select 断言：目标行 input 的「值或 placeholder」变为选项文本（任务书）。
 * - 值命中：EP 选中后 input.value = 选项文本；
 * - placeholder 命中：仅当 placeholder「发生变化」才计数（真站陷阱：已选值 select 的
 *   placeholder=当前值，笔记 §2.1——未变化的旧 placeholder 不得作为成功信号）。
 */
async function waitForElSelectUpdate(
  input: PanelLocateAnchor,
  before: { value: string; placeholder: string },
  optionText: string,
): Promise<string> {
  const target = normalizeOptionText(optionText);
  const beforePlaceholder = normalizeOptionText(before.placeholder);
  const probe = (): string | null => {
    let el: HTMLInputElement;
    try {
      el = locateInputAnchored(input, document);
    } catch {
      return null; // 重绘间隙暂时定位不到 → 继续轮询，由超时兜底
    }
    const value = el.value ?? '';
    if (normalizeOptionText(value) === target) return value;
    const placeholder = el.getAttribute('placeholder') ?? '';
    if (normalizeOptionText(placeholder) === target && normalizeOptionText(placeholder) !== beforePlaceholder) {
      return placeholder;
    }
    return null;
  };
  const hit = await pollUntil(probe, PANEL_TIMEOUT_MS);
  if (hit === null) {
    let nowValue = '';
    let nowPlaceholder = '';
    try {
      const el = locateInputAnchored(input, document);
      nowValue = el.value ?? '';
      nowPlaceholder = el.getAttribute('placeholder') ?? '';
    } catch {
      // 保持空串用于报错上下文
    }
    throw new Error(
      `[panel] el-select 选项「${optionText}」点击后目标行未更新（等待 ${PANEL_TIMEOUT_MS}ms；更新前 value「${before.value}」/placeholder「${before.placeholder}」，当前 value「${nowValue}」/placeholder「${nowPlaceholder}」，input ${input.locator.selector}）——若非本行被写入，多为弹层串面板或值绑定失败（笔记 §3）`,
    );
  }
  return hit;
}

// ---------------------------------------------------------------------------
// autocomplete（笔记 §6，P4.3）：Element Plus autocomplete 搜索下拉（search_select）
// ---------------------------------------------------------------------------

const AUTOCOMPLETE_POPPER_SELECTOR = '.el-autocomplete-suggestion';
/** 建议项选择器（笔记 §6：建议项 li/[class*=item]）：li 优先，无 li 再回退 [class*=item] */
const AUTOCOMPLETE_ITEM_SELECTORS = ['li', '[class*="item"]'] as const;

/** 建议面板内收集可用建议项：li 优先、回退 [class*=item]；跳过 disabled 与不可见项 */
function collectAutocompleteItems(popper: HTMLElement): HTMLElement[] {
  for (const selector of AUTOCOMPLETE_ITEM_SELECTORS) {
    const items = Array.from(popper.querySelectorAll<HTMLElement>(selector)).filter((el) => {
      if (el.hasAttribute('disabled') || el.classList.contains('is-disabled')) return false;
      return isDomVisible(el);
    });
    if (items.length) return items;
  }
  return [];
}

class SchoolNotFound extends Error {}

/** 未找到学校才能换词。重名、页面变化、点击失败、回读失败都不能触发第二次写入。 */
export async function fillSchoolAutocomplete(
  input: PanelLocateAnchor, names: readonly string[], shouldStop?: () => boolean,
): Promise<string> {
  const trigger = locateInputAnchored(input, document);
  const original = trigger.value;
  for (const name of names) {
    const ready = () => !document.hidden && !shouldStop?.() && trigger.isConnected &&
      !trigger.matches(':disabled,[readonly],[aria-disabled=true]') && isDomVisible(trigger) &&
      locateInputAnchored(input, document) === trigger;
    if (!ready() || trigger.value !== original) throw new Error('学校输入框已变化，请重新确认');
    try {
      await fillAutocomplete(input, name, true);
      return name;
    } catch (error) {
      if (!(error instanceof SchoolNotFound) || !ready() || trigger.value !== name) throw error;
      setNativeValue(trigger, original);
      trigger.blur();
    }
  }
  throw new Error('没有匹配的学校，请在网页手动选择');
}

/**
 * autocomplete（search_select）驱动（笔记 §6 实测序列）：
 * closeAllPoppers（防串面板）→ focus + 原生 setter 键入目标文本（触发 input 事件，EP 由此
 * fetch-suggestions）→ 轮询「本次新弹出」的可见 .el-autocomplete-suggestion（≤3s，远程数据
 * 延迟计入轮询窗口，真站实测 ~1.2s；旧面板残留一律不计入，笔记 §3）→ 取其 li/[class*=item]
 * 文本列表 → bestSuggestion（精确>前缀>包含）定位建议项 → dispatchPointer 点击 →
 * 断言目标行 input 值=所选建议。
 * 红线：dispatchPointer 只作用于建议项（本函数内唯一调用点）；无匹配建议时报错并列出全部
 * 建议，不静默取近似值。
 */
export async function fillAutocomplete(input: PanelLocateAnchor, text: string, exactOnly = false): Promise<boolean> {
  if (!normalizeOptionText(text)) {
    throw new Error(`[panel] autocomplete 目标文本为空（input ${input.locator.selector}）`);
  }
  await closeAllPoppers(); // 防串面板（笔记 §3）
  const inputEl = locateInputAnchored(input, document);
  // 快照必须在「键入」之前：建议面板由 input 事件异步弹出（远程延迟），先拍才不会把新面板当残留
  const preExisting = new Set(visibleEls(AUTOCOMPLETE_POPPER_SELECTOR));
  inputEl.focus();
  setNativeValue(inputEl, text); // 原生 setter 键入 + input/change 事件（受控组件正确性）
  const popper = await pollUntil(() => {
    const poppers = visibleEls(AUTOCOMPLETE_POPPER_SELECTOR);
    return poppers.find((p) => !preExisting.has(p)) ?? null; // 只认本次键入弹出的面板
  }, PANEL_TIMEOUT_MS);
  if (!popper) {
    if (exactOnly) throw new SchoolNotFound('没有匹配的学校');
    throw new Error(
      `[panel] 等待 autocomplete 建议面板超时（${PANEL_TIMEOUT_MS}ms，键入「${text}」后 ${AUTOCOMPLETE_POPPER_SELECTOR} 未新弹出——若真站偶发，多为远程检索超时，input ${input.locator.selector}）`,
    );
  }
  const newPopper = (): HTMLElement | null => {
    const poppers = visibleEls(AUTOCOMPLETE_POPPER_SELECTOR);
    return poppers.find((p) => !preExisting.has(p)) ?? null; // 只认本次键入弹出的面板
  };
  let best = '';
  let wanted = '';
  try {
    // 建议项可能晚于面板出现（EP 远程检索：loading 态先弹面板，列表约 1s 后才渲染）——轮询到有可用
    // 建议项再匹配，超时才报错。此前面板一出现就取项，列表未渲染即误报「无可用建议项」并留下敞开的面板
    //（2026-12-01 银联模板「专业」实测）。每轮重新定位面板：列表渲染可能换节点。
    const itemEls = await pollUntil(() => {
      const current = newPopper();
      return current && collectAutocompleteItems(current).length ? collectAutocompleteItems(current) : null;
    }, PANEL_TIMEOUT_MS);
    if (!itemEls) {
      if (exactOnly) throw new SchoolNotFound('没有匹配的学校');
      throw new Error(
        `[panel] autocomplete 建议面板内无可用建议项（等待 ${PANEL_TIMEOUT_MS}ms，li / [class*=item] 均为空或不可见，input ${input.locator.selector}）`,
      );
    }
    const texts = itemEls.map((el) => (el.textContent ?? '').trim());
    if (exactOnly) {
      const exact = texts.filter(option => matchOptionText(option, text));
      if (exact.length > 1) throw new Error('有多个同名学校，请手动核对');
      best = exact[0] ?? '';
    } else best = bestSuggestion(text, texts) ?? '';
    if (!best) {
      if (exactOnly) throw new SchoolNotFound('没有匹配的学校');
      throw new Error(
        `[panel] 建议项与目标「${text}」无归一化匹配（精确/前缀/包含均未命中；建议=[${texts.join(' | ')}]，input ${input.locator.selector}）`,
      );
    }
    wanted = normalizeOptionText(best);
    const locateTarget = (): HTMLElement | null => {
      const current = newPopper();
      if (!current) return null;
      const matches = collectAutocompleteItems(current).filter(el => normalizeOptionText(el.textContent ?? '') === wanted);
      if (exactOnly && matches.length > 1) throw new Error('有多个同名学校，请手动核对');
      return matches[0] ?? null;
    };
    const target = locateTarget();
    if (!target) {
      throw new Error(
        `[panel] 已匹配建议「${best}」但未能在建议面板中重新定位对应建议项（input ${input.locator.selector}）`,
      );
    }
    dispatchPointer(target); // 建议项点击（红线允许的调用点）
    // 选中后组件应收起建议面板；仍在 = 点击未被接受（受控值未落）→ 重新定位重点一次，仍不收起则如实报错。
    // 不以「键入文本恰好等于目标」冒充选中（回读只看得到 input 文本）。
    const waitClosed = (ms: number) => pollUntil(() => (newPopper() ? null : true), ms);
    if ((await waitClosed(800)) !== true) {
      const again = locateTarget();
      if (again) dispatchPointer(again); // 建议项点击（红线允许的调用点）
      if ((await waitClosed(PANEL_TIMEOUT_MS)) !== true) {
        throw new Error(
          `[panel] autocomplete 建议项「${best}」点击后建议面板未收起（组件未接受选择），input ${input.locator.selector}`,
        );
      }
    }
  } catch (e) {
    await closeAllPoppers(); // 失败不留敞开的建议面板遮挡页面按钮
    throw e;
  }
  const hit = await pollUntil(() => {
    let el: HTMLInputElement;
    try {
      el = locateInputAnchored(input, document);
    } catch {
      return null; // 重绘间隙暂时定位不到 → 继续轮询，由超时兜底
    }
    const value = el.value ?? '';
    return normalizeOptionText(value) === wanted ? value : null;
  }, PANEL_TIMEOUT_MS);
  if (hit === null) {
    let now = '';
    try {
      now = locateInputAnchored(input, document).value ?? '';
    } catch {
      // 保持空串用于报错上下文
    }
    throw new Error(
      `[panel] autocomplete 建议项「${best}」点击后目标行值未更新（等待 ${PANEL_TIMEOUT_MS}ms，当前「${now}」，input ${input.locator.selector}）——若其他字段被写入，多为弹层串面板（笔记 §3）`,
    );
  }
  return true;
}

// ---------------------------------------------------------------------------
// 日期（笔记 §2.2）：fill-first 直填 + 面板翻页兜底
// ---------------------------------------------------------------------------

const DATE_PANEL_SELECTOR = '.el-picker-panel.el-date-picker';
const PICKER_HEADER_LABEL_SELECTOR = '.el-date-picker__header-label';
const PICKER_ICON_BTN_SELECTOR = '.el-picker-panel__icon-btn';
/** EP 翻页按钮子类：双箭头=年、单箭头=月（笔记 §2.2） */
const PICKER_YEAR_BTN = {
  prev: `${PICKER_ICON_BTN_SELECTOR}.d-arrow-left`,
  next: `${PICKER_ICON_BTN_SELECTOR}.d-arrow-right`,
};
const PICKER_MONTH_BTN = {
  prev: `${PICKER_ICON_BTN_SELECTOR}.arrow-left`,
  next: `${PICKER_ICON_BTN_SELECTOR}.arrow-right`,
};
const DAY_CELL_SELECTOR = '.el-date-table td.available';
const DAY_CELL_TEXT_SELECTOR = '.el-date-table-cell__text';

interface DateYMD {
  year: number;
  month: number;
  day: number;
}

/** 解析日期文本：YYYY-MM-DD / YYYY/M/D / YYYY年M月D日（统一入口，直填与面板共用） */
function parseDateText(value: string): DateYMD | null {
  const m = (value ?? '').trim().match(/^(\d{4})\s*[年/\-.]\s*(\d{1,2})\s*[月/\-.]\s*(\d{1,2})\s*日?$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!(year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  return { year, month, day };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDateText(t: DateYMD): string {
  return `${t.year}-${pad2(t.month)}-${pad2(t.day)}`;
}

/** 51job 的学校、专业联想框按 combobox 的 aria-owns 关联列表，列表可以挂在 body。
 *  只允许唯一的完整名称，不能将键入的搜索词或另一行的同名建议算成选中。 */
export async function fillJob51Suggestion(
  input: PanelLocateAnchor, choices: readonly string[], shouldStop?: () => boolean, retryNames = false,
): Promise<string> {
  const trigger = locateInputAnchored(input, document);
  const box = trigger.closest('.jbs_suggest .el-autocomplete[role="combobox"]');
  const owner = box?.getAttribute('aria-owns')?.trim();
  const terms = choices.filter(s => normalizeOptionText(s));
  if (!owner || !terms.length) throw new Error('联想框缺少列表标识或查询词');
  const ensureReady = () => {
    if (document.hidden || shouldStop?.() || !trigger.isConnected || trigger.readOnly ||
        trigger.matches(':disabled,[aria-disabled=true]') || !isDomVisible(trigger) ||
        locateInputAnchored(input, document) !== trigger || box?.getAttribute('aria-owns')?.trim() !== owner) {
      throw new Error('搜索控件已变化或页面不在前台，请重新确认');
    }
  };
  const listForRow = () => {
    const list = document.getElementById(owner);
    if (!list || list.tagName !== 'UL' || !isDomVisible(list)) return null;
    const boxes = [...document.querySelectorAll('.el-autocomplete[aria-owns]')]
      .filter(el => el.getAttribute('aria-owns')?.trim() === owner);
    if (boxes.length !== 1 || boxes[0] !== box ||
        [...document.querySelectorAll('ul[id]')].filter(el => el.id === owner).length !== 1) {
      throw new Error('联想列表归属不唯一，请手动处理');
    }
    return list;
  };
  ensureReady();
  if (listForRow()) throw new Error('该行建议列表已经打开，请先核对');
  const original = trigger.value;
  let query = terms[0];
  let clicked = false;
  try {
    trigger.focus();
    const search = async (term: string) => {
      ensureReady();
      if (trigger.value !== (term === terms[0] ? original : query)) throw new Error('搜索内容已变化，请重新确认');
      query = term;
      setNativeValue(trigger, query);
      let lastOption: HTMLElement | undefined;
      let since = 0;
      return pollUntil(() => {
        ensureReady();
        if (trigger.value !== query) throw new Error('查询词已改变，请重新确认');
        const list = listForRow();
        if (!list || list.closest('[aria-busy=true],.is-loading,.is-leaving')) {
          lastOption = undefined;
          return null;
        }
        const options = [...list.querySelectorAll<HTMLElement>(':scope > li')]
          .filter(li => isDomVisible(li) && !li.matches('.is-disabled,[aria-disabled=true],.is-loading,[hidden]'));
        for (const term of terms) {
          const hits = options.filter(li => matchOptionText(li.textContent ?? '', term));
          if (hits.length > 1) throw new Error('有多个同名建议，请手动核对');
          if (hits.length === 1) {
            if (hits[0] !== lastOption) {
              lastOption = hits[0];
              since = Date.now();
            }
            return Date.now() - since >= 150 ? lastOption : null;
          }
        }
        lastOption = undefined;
        return null;
      }, PANEL_TIMEOUT_MS);
    };
    let match: HTMLElement | null = null;
    for (const term of new Set(retryNames ? terms : terms.slice(0, 1))) {
      match = await search(term);
      if (match) break;
    }
    if (!match) throw new Error('没有唯一匹配的搜索建议，请在网页手动选择');
    ensureReady();
    const selected = match.textContent?.trim() ?? '';
    if (!match.isConnected || match.parentElement !== listForRow() || !terms.some(v => matchOptionText(v, selected))) {
      throw new Error('建议列表已变化，请重新确认');
    }
    clicked = true;
    dispatchPointer(match);
    const closed = await pollUntil(() => {
      ensureReady();
      return (!listForRow() && matchOptionText(trigger.value, selected)) || null;
    }, PANEL_TIMEOUT_MS);
    if (!closed) throw new Error('未确认网页接受了搜索建议，请手动核对');
    trigger.blur();
    await sleep(DATE_DIRECT_FILL_MS);
    ensureReady();
    if (listForRow() || !matchOptionText(trigger.value, selected) || trigger.closest('.el-form-item.is-error')) {
      throw new Error('联想框选中后回读失败，请手动核对');
    }
    return trigger.value;
  } catch (error) {
    // 只撤回本次未选中的搜索词，不覆盖用户手动输入或重新渲染后的控件。
    if (!clicked && trigger.isConnected && trigger.value === query && !document.hidden && !shouldStop?.() &&
        !trigger.matches(':disabled,[readonly],[aria-disabled=true]') && isDomVisible(trigger) &&
        locateInputAnchored(input, document) === trigger) {
      setNativeValue(trigger, original);
      trigger.blur();
    }
    throw error;
  }
}


// 51job 的日期输入框允许暂存文本。只点选日历中的可用日期，不向输入框写字符串。
export async function fillJob51Date(
  input: PanelLocateAnchor, value: string, shouldStop?: () => boolean,
): Promise<boolean> {
  const trigger = locateInputAnchored(input, document);
  const target = parseDateText(value);
  const row = trigger.closest('.el-form-item');
  if (!target || new Date(Date.UTC(target.year, target.month, 0)).getUTCDate() < target.day ||
      !row || !trigger.closest('.el-date-editor--date') || trigger.readOnly) {
    throw new Error('请在网页核对完整日期');
  }
  const ensureCurrent = () => {
    if (document.hidden || !trigger.isConnected || !isDomVisible(trigger) || !row.contains(trigger) ||
        trigger.matches(':disabled,[aria-disabled=true]') || shouldStop?.() ||
        locateInputAnchored(input, document) !== trigger) {
      throw new Error('页面或日期控件已变化，已停止选择');
    }
  };
  const panels = () => visibleEls(DATE_PANEL_SELECTOR);
  ensureCurrent();
  if (panels().length) throw new Error('已有日历展开，请先收起后再试');
  const alreadyShown = dateEquivalent(trigger.value, value);
  trigger.focus();
  const picker = await pollUntil(() => {
    const visible = panels();
    if (visible.length > 1) throw new Error('同时出现多个日历，请手动选择');
    return visible[0] ?? null;
  }, PANEL_TIMEOUT_MS);
  if (!picker) throw new Error('日期控件没有打开日历，请手动选择');
  const checkPicker = () => {
    ensureCurrent();
    const visible = panels();
    if (visible.length !== 1 || visible[0] !== picker || document.activeElement !== trigger) {
      throw new Error('日历或焦点已切换，请重新确认');
    }
  };
  try {
    // Element UI 的双箭头翻年，单箭头翻月。每次等待对应年月变化，不能对旧面板连点。
    for (let n = 0; ; n++) {
      checkPicker();
      const shown = readPickerHeader(picker);
      if (!shown || shown.month < 1 || shown.month > 12) throw new Error('无法确认日历年月');
      if (shown.year === target.year && shown.month === target.month) break;
      if (n >= PICKER_PAGE_GUARD) throw new Error('日期超出可切换范围，请手动选择');
      const byYear = shown.year !== target.year;
      const step = (byYear ? target.year - shown.year : target.month - shown.month) > 0 ? 1 : -1;
      const icon = (byYear ? 'd-arrow-' : 'arrow-') + (step > 0 ? 'right' : 'left');
      const buttons = [...picker.querySelectorAll<HTMLButtonElement>(
        'button.el-picker-panel__icon-btn.el-icon-' + icon,
      )].filter(b => isDomVisible(b) && !b.matches(':disabled,[aria-disabled=true],.disabled,.is-disabled') &&
        (!b.form || b.type === 'button'));
      if (buttons.length !== 1) throw new Error('日历翻页按钮不可用，请手动选择');
      pointerTap(buttons[0]);
      await sleep(0);
      const updated = await pollUntil(() => {
        const next = readPickerHeader(picker);
        if (!next || (next.year === shown.year && next.month === shown.month)) return null;
        if (next.year !== shown.year + (byYear ? step : 0) || next.month !== shown.month + (byYear ? 0 : step)) {
          throw new Error('日历翻页结果不符，请重新确认');
        }
        return true;
      }, PANEL_TIMEOUT_MS);
      if (!updated) throw new Error('日历未切换到预期年月');
    }
    const hits = [...picker.querySelectorAll<HTMLElement>(DAY_CELL_SELECTOR)].filter(td =>
      isDomVisible(td) && !td.matches('.prev-month,.next-month,.disabled,.is-disabled,[aria-disabled=true]') &&
      Number(td.textContent?.trim()) === target.day);
    if (hits.length !== 1) throw new Error('日期不可选或日格不唯一，请手动核对');
    checkPicker();
    dispatchPointer(hits[0].querySelector<HTMLElement>('span') ?? hits[0]);
    const closed = await pollUntil(() => !panels().length || null, PANEL_TIMEOUT_MS);
    if (!closed) throw new Error('日期选择未被日历接受，请手动核对');
    ensureCurrent();
    trigger.blur();
    await sleep(DATE_DIRECT_FILL_MS);
    ensureCurrent();
    // 旧版本可能已留下相同的暂存文本。此时需要表单的成功标记，不能把旧文本算作选中。
    if (panels().length || !dateEquivalent(trigger.value, value) ||
        row.matches('.is-error,.is-validating') || (alreadyShown && !row.classList.contains('is-success'))) {
      throw new Error('日期尚未确认，请在日历中重新点选并检查网页校验');
    }
    return true;
  } finally {
    if (!document.hidden && trigger.isConnected && document.activeElement === trigger &&
        panels().length === 1 && panels()[0] === picker && !shouldStop?.()) {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    }
  }
}

// 考试的分段由当前网页选项给出。边界命中多个选项时由调用方拒绝选择。
function examToken(s: string): string {
  return normalizeOptionText(s).replace(/cet-([46])/g, 'cet$1').replace(/专业四级/g, '专业4级').replace(/专业八级/g, '专业8级');
}

function examBranch(name: string, exam: string, language: string): boolean {
  const branch = examToken(name);
  const key = examToken(exam);
  if (!key || key === '其他') return false;
  if (language !== '英语') return matchOptionText(name, language);
  return branch === key || branch === '英语' + key || branch.endsWith('(' + key + ')');
}

function examLeaf(value: string, exam: string, score: string): boolean {
  const key = examToken(exam);
  let label = examToken(value);
  if (label === key) return true;
  if (label.startsWith(key)) label = label.slice(key.length);
  if (!/^\d+(?:\.\d+)?分$/.test(score)) return false;
  const n = Number(score.slice(0, -1));
  const range = /^(\d+(?:\.\d+)?)分?[-~至—](\d+(?:\.\d+)?)分?$/.exec(label);
  if (range) return +range[1] <= n && n <= +range[2];
  const limit = /^(\d+(?:\.\d+)?)分?(以上|以下|及以上|及以下)$/.exec(label);
  if (limit) return limit[2].endsWith('以上') ? n >= +limit[1] : n <= +limit[1];
  return false;
}

// 检测与填写共用分类遍历。检测只取可见末级文本，保留重名，不会进入选中逻辑。
export async function fillJob51Category(input: PanelLocateAnchor, kind: string, value: string, shouldStop?: () => boolean): Promise<string> {
  return visitCategory(input, kind, value, shouldStop);
}

async function visitCategory(input: PanelLocateAnchor, kind: string, value: string, shouldStop?: () => boolean,
  inventory?: string[]): Promise<string> {
  let trigger = locateInputAnchored(input, document);
  const root = trigger.closest<HTMLElement>('.jsb_three_layer_container');
  if (!root || !isDomVisible(trigger)) throw new Error('无法定位当前行的分类菜单');
  const guard = () => {
    if (document.hidden || !root.isConnected || shouldStop?.()) throw new Error('编辑区已变化，已停止选择');
    if (kind === 'language' || kind === 'certificates') {
      const candidates = [...root.querySelectorAll<HTMLInputElement>('.jbs_three_layers_input input')]
        .filter(el => el.closest('.jsb_three_layer_container') === root && isDomVisible(el) &&
          !el.closest('.jbs_select_panel,.is-disabled,[aria-disabled=true]') &&
          !el.matches(':disabled,[type=hidden],[type=file],[type=password]'));
      if (candidates.length !== 1) throw new Error('分类输入框不唯一或已不可用');
      trigger = candidates[0];
    } else if (!trigger.isConnected || !root.contains(trigger) ||
        trigger.matches(':disabled,[aria-disabled=true]') || locateInputAnchored(input, document) !== trigger) {
      throw new Error('编辑区已变化，已停止选择');
    }
  };
  const menus = () => [...root.querySelectorAll<HTMLElement>('.jbs_select_panel .cascader_panel_menu')].filter(isDomVisible);
  const entries = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(':scope > .cascader_panel_item')]
    .filter(li => isDomVisible(li) && !li.matches('[disabled],[aria-disabled=true],.disabled,.is-disabled'));
  const text = (li: HTMLElement) => li.querySelector('.cascader_item_label')?.textContent?.trim() || '';
  const target = (li: HTMLElement) => li.querySelector<HTMLElement>(':scope > .func-item') ?? li;
  const [language, exam = '', score = ''] = value.split(' / ');
  const branchFor = (name: string) => {
    const top = menus()[0];
    const found = top ? entries(top).filter(li => !li.classList.contains('leaf') && matchOptionText(text(li), name)) : [];
    if (found.length !== 1) throw new Error('分类已变更或重名，请手动选择');
    return found[0];
  };
  // 站点可能先渲染部分选项再补全。预检不能用加载中的列表排除档案记录。
  const readColumn = async (index: number, parent?: string) => {
    let previous = '';
    let since = 0;
    return pollUntil(() => {
      guard();
      const cols = menus();
      const column = cols[index];
      if (!column || (parent && (cols.length !== 2 || !branchFor(parent).classList.contains('active'))) ||
          column.closest('[aria-busy=true]') ||
          [...root.querySelectorAll('.jbs_select_panel .el-loading-mask')].some(isDomVisible)) {
        previous = '';
        return null;
      }
      const items = entries(column);
      if (inventory || kind === 'language' || kind === 'certificates') {
        const signature = JSON.stringify(items.map(text));
        if (signature !== previous) {
          previous = signature;
          since = Date.now();
        }
        if (Date.now() - since < 180 || items.some(item => !text(item))) return null;
      }
      return items.length ? items : null;
    }, PANEL_TIMEOUT_MS);
  };
  const open = async (name: string) => {
    guard();
    const item = branchFor(name);
    if (!item.classList.contains('active')) {
      dispatchPointer(target(item));
      await sleep(POLL_INTERVAL_MS);
    }
    const leaves = await readColumn(1, name);
    if (!leaves) throw new Error('分类未展开或选项未加载完整，请手动核对');
    if (leaves.some(li => !li.classList.contains('leaf'))) throw new Error('分类还有下级，请手动选择');
    return leaves;
  };
  guard();
  if (!menus().length) pointerTap(trigger);
  try {
    const roots = await readColumn(0);
    if (!roots) throw new Error('分类菜单未打开或未加载完整');
    if ((kind === 'skills' || kind === 'certificates') && roots.some(li => li.classList.contains('leaf'))) {
      throw new Error('菜单的分类层级已变化，请在网页核对');
    }
    const branches = roots.filter(li => !li.classList.contains('leaf')).map(text).filter(name =>
      kind === 'skills' || kind === 'certificates' || (kind === 'language' && examBranch(name, exam, language)));
    if (!branches.length || branches.length > 24 || (kind === 'language' && branches.length !== 1)) {
      throw new Error('无唯一可用分类，请手动选择');
    }
    const matches: { parent: string; leaf: string }[] = [];
    for (const parent of branches) {
      for (const li of await open(parent)) {
        const leaf = text(li);
        if (inventory) {
          if (!leaf) throw new Error('菜单存在未显示名称的选项');
          inventory.push(kind === 'certificates' && leaf === '-' ? parent : leaf);
          continue;
        }
        const match = kind === 'skills' ? matchOptionText(leaf, value)
          : kind === 'certificates' ? certificateOption(parent, leaf, value)
          : examLeaf(leaf, exam, score);
        if (match) matches.push({ parent, leaf });
      }
    }
    if (inventory) {
      const top = menus()[0];
      if (!top || JSON.stringify(entries(top).map(text)) !== JSON.stringify(branches)) {
        throw new Error('检测期间分类已变化，请重新检测');
      }
      return '';
    }
    if (kind === 'skills' && matches.length !== 1) {
      throw new Error(matches.length ? '不同分类存在同名技能，请手动核对' : '网页菜单没有同名技能');
    }
    if (kind === 'certificates') {
      const top = menus()[0];
      if (!top || JSON.stringify(entries(top).map(text)) !== JSON.stringify(branches)) throw new Error('证书分类已变化，请重新检测');
      if (!matches.length) throw new Error('网页没有同名证书，请核对其他证书栏');
      if (matches.length > 1) throw new Error('多项同名证书，请手动选择');
    }
    if (matches.length !== 1) throw new Error(matches.length ? '多个选项符合，请手动核对' : '没有完整匹配的选项，请手动选择');
    const { parent, leaf } = matches[0];
    const hits = (await open(parent)).filter(li => matchOptionText(text(li), leaf));
    if (hits.length !== 1 || !hits[0].isConnected) throw new Error('选项已变化，请重新选择');
    guard();
    dispatchPointer(target(hits[0]));
    const display = leaf === '-' ? [parent] : [leaf];
    for (const sep of ['/', '-', ' ']) display.push(parent + sep + leaf);
    const read = await pollUntil(() => {
      guard();
      return !menus().length && display.some(s => matchOptionText(s, trigger.value)) ? trigger.value.trim() : null;
    }, PANEL_TIMEOUT_MS);
    if (!read || trigger.closest('.el-form-item.is-error')) throw new Error('选择结果未通过回读，请核对页面');
    return read;
  } finally {
    if (!document.hidden && trigger.isConnected && menus().length && !shouldStop?.()) await closeAllPoppers();
  }
}

// 复用实际选择的分支遍历，但只返回叶子名称。检测分支在任何末级点击前返回。
export async function inspectCertificateNames(input: PanelLocateAnchor, stopped: () => boolean) {
  const leaves: string[] = [];
  await visitCategory(input, 'certificates', '', stopped, leaves);
  return leaves;
}

/** 手动检测和批量预检共用。只打开技能分类和等级列表，不选择末级、不写值、不保存。 */
export async function inspectJob51SkillMenus(name: PanelLocateAnchor, level: PanelLocateAnchor, stopped: () => boolean) {
  const skill = locateInputAnchored(name, document);
  const grade = locateInputAnchored(level, document);
  const root = skill.closest('.jsb_three_layer_container');
  const menus = () => visibleEls(EL_SELECT_DROPDOWN_SELECTOR);
  const categoryOpen = () => !!root && [...root.querySelectorAll('.jbs_select_panel .cascader_panel_menu')].some(isDomVisible);
  const guard = () => {
    if (document.hidden || stopped() || !skill.isConnected || !grade.isConnected ||
        !isDomVisible(skill) || !isDomVisible(grade) || skill.matches(':disabled,[aria-disabled=true]') ||
        grade.matches(':disabled,[aria-disabled=true]') || skill.value.trim() || grade.value.trim() ||
        locateInputAnchored(name, document) !== skill || locateInputAnchored(level, document) !== grade) {
      throw new Error('技能表单已变化或检测已停止');
    }
  };
  guard();
  if (categoryOpen() || menus().length) throw new Error('请先关闭已展开的选项菜单');
  const names: string[] = [];
  await visitCategory(name, 'skills', '', stopped, names);
  if (!names.length || !await pollUntil(() => { guard(); return !categoryOpen() || null; }, PANEL_TIMEOUT_MS)) {
    throw new Error('技能列表未读完或没有收起，请先核对页面');
  }
  guard();
  return { names, levels: await inspectJob51SkillLevels(level, stopped) };
}

/** 编辑已有记录时只读等级列表，不触发技能分类菜单。 */
export async function inspectJob51SkillLevels(level: PanelLocateAnchor, stopped: () => boolean) {
  const grade = locateInputAnchored(level, document);
  const menus = () => visibleEls(EL_SELECT_DROPDOWN_SELECTOR);
  const guard = () => {
    if (document.hidden || stopped() || !grade.isConnected || !isDomVisible(grade) ||
        grade.matches(':disabled,[aria-disabled=true]') || locateInputAnchored(level, document) !== grade) {
      throw new Error('技能等级控件已变化或检测已停止');
    }
  };
  guard();
  if (menus().length) throw new Error('检测期间出现其他下拉框');
  let menu: HTMLElement | undefined;
  let levels: string[] | null;
  try {
    pointerTap(grade);
    let previous = '';
    let since = 0;
    levels = await pollUntil(() => {
      guard();
      const popups = menus();
      if (popups.length > 1 || (menu && popups[0] !== menu)) throw new Error('等级列表已切换，请重试');
      menu = popups[0];
      if (!menu || menu.matches('[aria-busy=true]') || [...menu.querySelectorAll('.el-loading-mask')].some(isDomVisible)) {
        previous = '';
        return null;
      }
      const labels = enabledSelectOptions(menu).map(el => el.textContent?.trim() ?? '');
      if (labels.some(label => !label)) return null;
      const signature = JSON.stringify(labels);
      if (signature !== previous) {
        previous = signature;
        since = Date.now();
      }
      return labels.length && Date.now() - since >= 250 ? labels : null;
    }, PANEL_TIMEOUT_MS);
    if (!levels) throw new Error('掌握程度选项未加载，请在网页核对');
  } finally {
    if (!document.hidden && !stopped() && menu && menus().length === 1 && isDomVisible(menu)) await closeAllPoppers();
  }
  if (!await pollUntil(() => { guard(); return !menus().length || null; }, PANEL_TIMEOUT_MS)) {
    throw new Error('等级列表没有收起，已停止检测');
  }
  return levels;
}

function job51Parts(value: string): string[] {
  return value.normalize('NFKC').split(/[/,、>—–-]/).map(s => s.trim()).filter(Boolean);
}

// 省、市可省略后缀。行政区末级保留“县/区”等差别，不能用子串或前缀冒充完整路径。
function sameJob51Part(left: string, right: string, index: number): boolean {
  const a = normalizeOptionText(left);
  const b = normalizeOptionText(right);
  if (a === b) return !!a;
  const suffix = index === 0 ? /[省市]$/ : index === 1 ? /市$/ : null;
  if (!suffix || suffix.test(a) === suffix.test(b)) return false;
  return a.replace(suffix, '') === b.replace(suffix, '');
}

export function sameJob51Path(wanted: string, actual: string): boolean {
  const a = job51Parts(wanted);
  const b = job51Parts(actual);
  return a.length >= 2 && a.length === b.length && a.every((s, i) => sameJob51Part(s, b[i], i));
}

/** 仅在驱动已验证省份并选中城市叶节点后，才接受仅显示市名的回读。 */
export function verifyJob51Region(selected: string, actual: string): boolean {
  if (sameJob51Path(selected, actual)) return true;
  const path = job51Parts(selected);
  const shown = job51Parts(actual);
  if (path.length !== 2 || shown.length !== 1) return false;
  return sameJob51Part(path[1], shown[0], 1) ||
    normalizeOptionText(path.join('')) === normalizeOptionText(shown[0]);
}

/** 各行地区选择器可能止于市，也可能要求区县。根据实际叶节点返回本次已核对的路径。 */
export async function fillJob51Region(input: PanelLocateAnchor, value: string, shouldStop?: () => boolean): Promise<string> {
  const parts = job51Parts(value);
  if (parts.length < 2 || parts.length > 3) throw new Error('地区需要完整的省市或省市区路径');
  const trigger = locateInputAnchored(input, document);
  const root = trigger.closest<HTMLElement>('.jsb_three_layer_container');
  if (!root || !isDomVisible(trigger)) throw new Error('无法定位当前行的地区选择器');
  const ensureCurrent = () => {
    if (document.hidden || !trigger.isConnected || !root.contains(trigger) || shouldStop?.() ||
        trigger.matches(':disabled,[aria-disabled=true]') || locateInputAnchored(input, document) !== trigger) {
      throw new Error('页面已切换或编辑区已变化，已停止地区选择');
    }
  };
  const columns = () => [...root.querySelectorAll<HTMLElement>('.jbs_select_panel .cascader_panel_menu')].filter(isDomVisible);
  const label = (li: HTMLElement) => li.querySelector('.cascader_item_label')?.textContent?.trim() ?? '';
  const path: string[] = [];
  ensureCurrent();
  if (!columns().length) pointerTap(trigger);
  try {
    for (const [index, part] of parts.entries()) {
      const item = await pollUntil(() => {
        ensureCurrent();
        const menus = columns();
        const col = menus[index];
        if (!col) return null;
        // 异步切换省份时，不能从旧分支中选择同名城市。
        for (let level = 0; level < index; level++) {
          const active = menus[level].querySelector<HTMLElement>(':scope > .cascader_panel_item.active');
          if (active && !matchOptionText(label(active), path[level])) return null;
        }
        const options = [...col.querySelectorAll<HTMLElement>(':scope > .cascader_panel_item')].filter(li =>
          isDomVisible(li) && !li.matches('[disabled],[aria-disabled=true],.disabled,.is-disabled'));
        const exact = options.filter(li => matchOptionText(label(li), part));
        const hits = exact.length ? exact : options.filter(li => sameJob51Part(label(li), part, index));
        if (hits.length > 1) throw new Error('同级地区名称有歧义，请手动选择');
        return hits[0] ?? null;
      }, PANEL_TIMEOUT_MS);
      ensureCurrent();
      if (!item || !item.isConnected) throw new Error('当前地区列表没有匹配的选项，请手动选择');
      const leaf = item.classList.contains('leaf');
      if (leaf && index === 0) throw new Error('仅匹配到省份，请核对地区');
      if (!leaf && index === parts.length - 1) throw new Error('网页需要更详细的地区，请补充下一级');
      path.push(label(item));
      const target = item.querySelector<HTMLElement>(':scope > .func-item') ?? item;
      if (leaf) {
        dispatchPointer(target);
        const selected = path.join('/');
        const verified = await pollUntil(() => {
          ensureCurrent();
          return (!columns().length && verifyJob51Region(selected, trigger.value)) || null;
        }, PANEL_TIMEOUT_MS);
        if (!verified || trigger.closest('.el-form-item.is-error')) throw new Error('所选地区未通过网页回读，请手动核对');
        return selected;
      }
      // 省份支持悬停切换。已经激活的分支不再重复点开。
      if (!item.classList.contains('active')) {
        item.dispatchEvent(new MouseEvent('mouseenter', { view: window }));
        target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, view: window }));
        await sleep(POLL_INTERVAL_MS);
        ensureCurrent();
        if (!item.isConnected) throw new Error('地区选项已重绘，请重新确认');
        if (!item.classList.contains('active')) dispatchPointer(target);
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error('未找到可选的末级地区');
  } finally {
    if (!document.hidden && trigger.isConnected && columns().length && !shouldStop?.()) await closeAllPoppers();
  }
}

// 回读比较按「年月日数值」等价：统一走导出纯函数 dateEquivalent（FIX-A，供 executor 共用），
// target 以标准 YYYY-MM-DD 文本参与比较（容忍补零/分隔符差异；年份格式以 YYYY-MM-DD 为准）。

/** 读面板头部展示年月：拼接 .el-date-picker__header-label 文本取前两个数字（年、月） */
function readPickerHeader(panel: HTMLElement): DateYMD | null {
  const labels = Array.from(panel.querySelectorAll<HTMLElement>(PICKER_HEADER_LABEL_SELECTOR));
  const text = labels.map((l) => l.textContent ?? '').join(' ');
  const nums = (text.match(/\d+/g) ?? []).map(Number);
  const year = nums[0];
  const month = nums[1];
  if (!Number.isFinite(year) || !Number.isFinite(month)) return null;
  return { year, month, day: 1 };
}

/**
 * 日期（date_panel）：先直接 fill(YYYY-MM-DD) + Enter + blur 回读（el-date-editor 默认可输入，
 * 笔记 §2.2）；受控框架拒绝直填（回读不一致/被回滚）再走面板路径——
 * 计算目标年月与 .el-date-picker__header 展示年月的差值 → 点 .el-picker-panel__icon-btn
 * （双箭头=年、单箭头=月）翻页 → 点日格（.el-date-table td.available）→ 断言行 input 值。
 */
export async function fillZhaopinDate(input: PanelLocateAnchor, value: string): Promise<boolean> {
  // T11 月份变体（pipeline-spec §5.2 month 变体行）：month_only 字段只收 YYYY-MM，
  // 走月份直填路径（无日格面板兜底，见 fillZhaopinMonthDate 注释）
  if (input.control?.constraints?.month_only === true) {
    return fillZhaopinMonthDate(input, value);
  }
  const target = parseDateText(value);
  if (!target) {
    throw new Error(`[panel] 日期无法解析为年月日（期望 YYYY-MM-DD，收到「${value ?? ''}」，input ${input.locator.selector}）`);
  }
  // 1) 直填：fill(YYYY-MM-DD) + Enter + blur，短窗口回读确认稳定（防受控框架异步回滚假阳性）
  try {
    const inputEl = locateInputAnchored(input, document);
    setNativeValue(inputEl, formatDateText(target));
    dispatchEnter(inputEl);
    inputEl.blur();
    const stable = await pollUntil(() => {
      try {
        const v = locateInputAnchored(input, document).value ?? '';
        return dateEquivalent(v, formatDateText(target)) || null;
      } catch {
        return null;
      }
    }, DATE_DIRECT_FILL_MS);
    if (stable) return true;
  } catch (e) {
    console.warn?.('[auto-resume] 日期直填失败，转面板路径：', e);
  }
  // 2) 面板路径：清场 → 打开面板 → 翻页 → 点日格 → 断言
  await closeAllPoppers(); // 防串面板（笔记 §3）
  // 快照必须在「打开面板」之前：面板常同步建立，先拍才不会把新面板当残留
  const preExisting = new Set(visibleEls(DATE_PANEL_SELECTOR));
  pointerTap(locateInputAnchored(input, document)); // 点击行 input 打开面板（非选项点击）
  const panel = await pollUntil(() => {
    const panels = visibleEls(DATE_PANEL_SELECTOR);
    return panels.find((p) => !preExisting.has(p)) ?? null; // 只认本次新弹出的面板
  }, PANEL_TIMEOUT_MS);
  if (!panel) {
    throw new Error(
      `[panel] 等待日期面板超时（${PANEL_TIMEOUT_MS}ms，${DATE_PANEL_SELECTOR} 未新弹出，input ${input.locator.selector}）`,
    );
  }
  await pagePickerPanelTo(target);
  await clickPickerDay(target.day);
  await waitForDateValue(input, target);
  return true;
}

/**
 * T11 月份日期变体直填（pipeline-spec §5.2「month 变体」行：T29 判据 .el-date-editor 带
 * --month 修饰 / 无修饰类 + .apply-form-date-now 包裹兼容，只收 YYYY-MM，直填 YYYY-MM-DD 被页面回滚）：
 * 值归一为 YYYY-MM（toMonthValue）→ 原型 setter 键入 + Enter + blur → 短窗口回读按「年月相等」
 * （monthEquivalent，日忽略）确认稳定。
 * month 变体无日格面板兜底路径（月面板 .el-month-table 月格与日格结构不同，T11 范围仅直填）；
 * 直填被回滚/未稳定时诚实 throw，executor catch 转 failed（reason 透传）。
 */
async function fillZhaopinMonthDate(input: PanelLocateAnchor, value: string): Promise<boolean> {
  const monthValue = toMonthValue(value);
  const inputEl = locateInputAnchored(input, document);
  setNativeValue(inputEl, monthValue);
  dispatchEnter(inputEl); // 组件内确认（非表单提交，同日填路径红线约束）
  inputEl.blur();
  const stable = await pollUntil(() => {
    try {
      const v = locateInputAnchored(input, document).value ?? '';
      return monthEquivalent(v, monthValue) || null;
    } catch {
      return null;
    }
  }, DATE_DIRECT_FILL_MS);
  if (stable) return true;
  let now = '';
  try {
    now = locateInputAnchored(input, document).value ?? '';
  } catch {
    // 保持空串用于报错上下文
  }
  throw new Error(
    `[panel] 月份直填后目标行值未保持 YYYY-MM（期望「${monthValue}」，等待 ${DATE_DIRECT_FILL_MS}ms，当前「${now}」；month 变体无面板兜底路径，input ${input.locator.selector}）`,
  );
}

/** 翻页到目标年月：每轮重读头部（DOM 重绘旧引用作废）→ 点年/月箭头各按差值次数 */
async function pagePickerPanelTo(target: { year: number; month: number }): Promise<void> {
  for (let guard = 0; guard < PICKER_PAGE_GUARD; guard += 1) {
    const panel = firstVisible(DATE_PANEL_SELECTOR);
    if (!panel) {
      throw new Error(`[panel] 翻页过程中日期面板消失（${DATE_PANEL_SELECTOR}）`);
    }
    const shown = readPickerHeader(panel);
    if (!shown) {
      throw new Error(
        `[panel] 无法解析日期面板头部年月（${PICKER_HEADER_LABEL_SELECTOR}，面板文本「${panel.textContent ?? ''}」）`,
      );
    }
    if (shown.year === target.year && shown.month === target.month) return;
    const selector =
      shown.year !== target.year
        ? shown.year > target.year
          ? PICKER_YEAR_BTN.prev
          : PICKER_YEAR_BTN.next
        : shown.month > target.month
          ? PICKER_MONTH_BTN.prev
          : PICKER_MONTH_BTN.next;
    const btn = Array.from(panel.querySelectorAll<HTMLElement>(selector)).find((el) => isDomVisible(el));
    if (!btn) {
      throw new Error(
        `[panel] 未找到日期面板翻页按钮（${selector}，需从 ${shown.year}-${shown.month} 翻到 ${target.year}-${target.month}）`,
      );
    }
    pointerTap(btn); // 面板翻页箭头（非选项点击，不经 dispatchPointer——红线调用点约束）
    await sleep(POLL_INTERVAL_MS); // 等头部重绘（Vue 响应式微任务刷新）
  }
  throw new Error(`[panel] 日期面板翻页超时（${PICKER_PAGE_GUARD} 次内未到达 ${target.year}-${target.month}）`);
}

/** 点日格：当前月视图（.el-date-table td.available）中文本等于目标「日」的可见格 */
async function clickPickerDay(day: number): Promise<void> {
  const cell = await pollUntil(() => {
    const panel = firstVisible(DATE_PANEL_SELECTOR);
    if (!panel) return null;
    for (const td of panel.querySelectorAll<HTMLElement>(DAY_CELL_SELECTOR)) {
      const text = (td.querySelector(DAY_CELL_TEXT_SELECTOR)?.textContent ?? td.textContent ?? '').trim();
      if (Number.parseInt(text, 10) === day && isDomVisible(td)) return td;
    }
    return null;
  }, PANEL_TIMEOUT_MS);
  if (!cell) {
    throw new Error(`[panel] 日格未找到或不可见（${DAY_CELL_SELECTOR} 文本=${day}）`);
  }
  dispatchPointer(cell); // 日格点击（红线允许的调用点）
}

/** 面板点选后断言：目标行 input 值与目标日期「年月日等价」 */
async function waitForDateValue(input: PanelLocateAnchor, target: DateYMD): Promise<string> {
  const probe = (): string | null => {
    let el: HTMLInputElement;
    try {
      el = locateInputAnchored(input, document);
    } catch {
      return null;
    }
    const value = el.value ?? '';
    return dateEquivalent(value, formatDateText(target)) ? value : null;
  };
  const hit = await pollUntil(probe, PANEL_TIMEOUT_MS);
  if (hit === null) {
    let now = '';
    try {
      now = locateInputAnchored(input, document).value ?? '';
    } catch {
      // 保持空串用于报错上下文
    }
    throw new Error(
      `[panel] 日格点击后目标行值未变为 ${formatDateText(target)}（等待 ${PANEL_TIMEOUT_MS}ms，当前「${now}」，input ${input.locator.selector}）`,
    );
  }
  return hit;
}

// ---------------------------------------------------------------------------
// s-cascader 地区级联（笔记 §2.3）：三级容器逐级点选
// ---------------------------------------------------------------------------

/** 三级容器选择器（笔记 §2.3：.s-cascader__first/second/third-level，各含 .s-scrollbar__wrap） */
/** 级联分级容器选择器：兼容两种站点模板——
 *  旧（监控中心/CC120896810）：__first/second/third-level 纵向三级；
 *  新（CC424774210 2026-11-11 实测）：首级 s-cascader__first-level + 后续级 .s-cascader-horizontal-list
 *  横向列表（点「河南省」后市级列横向展开）。findOptionAtLevel 每轮重查容器，
 *  水平列表内的选项仍是 .s-cascader__option，findSCascaderOption 无需改动。 */
const SCASCADER_LEVEL_SELECTORS = [
  '.s-cascader__first-level',
  '.s-cascader__second-level, .s-cascader-horizontal-list',
  '.s-cascader__third-level, .s-cascader-horizontal-list',
] as const;

/**
 * 级联容器内找与段名等价的可见选项：.s-cascader__option 优先（文本取
 * .s-cascader__option-content），第三级按钮列表 .s-cascader__select-button-wrapper 兜底（笔记 §2.3）。
 * 匹配用 regionSegmentEquivalent（「高新区」↔「郑州高新技术产业开发区」段等价）。
 * 第三级命中 wrapper 时点击目标改为内部 li.s-checkbutton__item——真站监听绑在 li 上，
 * 打在 wrapper 上不触发（2026-11-03 智联 s-dialog 模态实测：籍贯三级选完输入框不更新的根因）。
 */
function findSCascaderOption(container: HTMLElement, segment: string): HTMLElement | null {
  const textOf = (el: Element): string =>
    (el.querySelector('.s-cascader__option-content')?.textContent ?? el.textContent ?? '').trim();
  const clickTarget = (el: HTMLElement): HTMLElement =>
    (el.querySelector<HTMLElement>('li.s-checkbutton__item') && el.classList.contains('s-cascader__select-button-wrapper')
      ? (el.querySelector('li.s-checkbutton__item') as HTMLElement)
      : el);
  const scopes: HTMLElement[][] = [
    Array.from(container.querySelectorAll<HTMLElement>('.s-cascader__option')),
    Array.from(container.querySelectorAll<HTMLElement>('.s-cascader__select-button-wrapper')),
  ];
  for (const scope of scopes) {
    for (const el of scope) {
      if (el.hasAttribute('disabled') || !isDomVisible(el)) continue;
      if (regionSegmentEquivalent(segment, textOf(el))) return clickTarget(el);
    }
  }
  return null;
}

/** 在「当前可见的第 levelIndex 级容器」里找选项（每轮重新查容器，防面板重绘旧引用作废） */
function findOptionAtLevel(levelIndex: number, segment: string): HTMLElement | null {
  const container = firstVisible(SCASCADER_LEVEL_SELECTORS[levelIndex] as string);
  if (!container) return null;
  return findSCascaderOption(container, segment);
}

/**
 * 三级级联（region_cascade）：closeAllPoppers → 点击行 input → 逐级在可见的
 * .s-cascader__first/second/third-level 容器内找段名等价选项 → dispatchPointer 点击
 * → 每级断言下一级容器出现；满三级最后断言输入框值与路径「段等价」
 * （站点回填简称组合「河南-郑州-高新区」，笔记 §2.3）。
 * 段数 <3 时逐级填到缺省即停（无最终值断言，如实交给 executor 回读判定）。
 */
export async function fillSCascader(input: PanelLocateAnchor, regionPath: string): Promise<boolean> {
  const segments = splitRegionPath(regionPath);
  if (!segments.length) {
    throw new Error(`[panel] 地区路径无法拆段：「${regionPath ?? ''}」（input ${input.locator.selector}）`);
  }
  await closeAllPoppers(); // 防串面板（笔记 §3）
  const inputEl = locateInputAnchored(input, document);
  const before = inputEl.value ?? '';
  pointerTap(inputEl); // 打开级联面板（一次打开逐级点选；不重复点行 input——再点可能收起面板）
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const levelSelector = SCASCADER_LEVEL_SELECTORS[i];
    if (!levelSelector) {
      throw new Error(`[panel] 地区路径超过三级，无法继续逐级选择：「${regionPath}」（input ${input.locator.selector}）`);
    }
    const option = await pollUntil(() => findOptionAtLevel(i, segment), PANEL_TIMEOUT_MS);
    if (!option) {
      const containerThere = firstVisible(levelSelector);
      throw new Error(
        `[panel] 第 ${i + 1} 级${containerThere ? '未找到与' : '容器未出现，无法匹配'}「${segment}」等价的选项（${levelSelector} 内 .s-cascader__option / .s-cascader__select-button-wrapper，input ${input.locator.selector}）`,
      );
    }
    dispatchPointer(option); // 选项/第三级选择按钮点击（红线允许的调用点）
    if (i < segments.length - 1) {
      const nextSelector = SCASCADER_LEVEL_SELECTORS[i + 1] as string;
      const cur = firstVisible(SCASCADER_LEVEL_SELECTORS[i] as string);
      const valueSettled = (): string | null => {
        try {
          const el = locateInputAnchored(input, document);
          return regionEquivalent(regionPath, el.value ?? '') ? (el.value ?? '') : null;
        } catch {
          return null;
        }
      };
      // T23e（2026-11-11 CC424774210 实测重构）：横向模板里二/三级共用 .s-cascader-horizontal-list——
      // 「下一级容器」找到的可能是**当前级自身**（层级已尽的信号，籍贯仅省-市两级）。判定：
      // ①新容器出现且 ≠ 当前级 → 正常进入下一级；②值已回填且与目标前缀等价 → 层级已尽，成功；
      // ③都未发生 → 轮询窗口内继续等；超时后收面板触发回填再等值（T23d），仍无 → 原错误抛出。
      const deadline = Date.now() + PANEL_TIMEOUT_MS;
      let next: HTMLElement | null = null;
      while (Date.now() < deadline) {
        const cand = firstVisible(nextSelector);
        if (cand && cand !== cur) {
          next = cand;
          break;
        }
        if (valueSettled() !== null) break;
        await sleep(300);
      }
      if (!next || next === cur) {
        await closeAllPoppers(); // 收面板触发站点回填（点完市不立即写入，收起才落值）
        const settled = await pollUntil(valueSettled, 4000);
        if (settled !== null) return true;
        throw new Error(
          `[panel] 点击第 ${i + 1} 级「${segment}」后下一级容器未出现（${nextSelector}，input ${input.locator.selector}）`,
        );
      }
    }
  }
  if (segments.length >= 3) {
    await waitForRegionUpdate(input, before, regionPath);
  }
  return true;
}

/**
 * 级联最终断言：输入框值更新，且与目标地区路径「段等价」（覆盖站点简称组合格式，
 * 如选项全名「郑州高新技术产业开发区」选中后输入框显示「河南-郑州-高新区」）。
 */
async function waitForRegionUpdate(input: PanelLocateAnchor, before: string, regionPath: string): Promise<string> {
  const beforeNorm = normalizeOptionText(before);
  const probe = (): string | null => {
    let el: HTMLInputElement;
    try {
      el = locateInputAnchored(input, document);
    } catch {
      return null;
    }
    const value = el.value ?? '';
    if (normalizeOptionText(value) === beforeNorm) return null; // 未变化
    return regionEquivalent(regionPath, value) ? value : null;
  };
  const value = await pollUntil(probe, PANEL_TIMEOUT_MS);
  if (value === null) {
    let now = '';
    try {
      now = locateInputAnchored(input, document).value ?? '';
    } catch {
      // 保持空串用于报错上下文
    }
    throw new Error(
      `[panel] 级联选择后输入框值与地区路径「${regionPath}」不等价（等待 ${PANEL_TIMEOUT_MS}ms，更新前「${before}」/ 当前「${now}」，input ${input.locator.selector}）——若其他字段被写入，多为弹层串面板（笔记 §3）`,
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// P4.1 旧名兼容别名：entrypoints/content.ts 的 __AR_DEBUG__ 验证钩子仍按旧名导入，
// 该文件不在 P4.2 改造清单内——以别名保持其 import 可用（行为 = 新驱动实现）。
// ---------------------------------------------------------------------------
export const openPanelSelect = openElSelect;
export const fillDateInput = fillZhaopinDate;
export const fillRegionCascade = fillSCascader;
