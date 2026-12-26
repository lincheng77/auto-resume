// 自定义控件面板驱动（P4.2 按真站校准重构、P4.3 补 autocomplete，docs/adapter-zhaopin-dom-notes.md
// 为唯一事实来源）：智联编辑态 = Element Plus（el-select / el-date-editor / el-autocomplete / el-form）
// + 自研 s-cascader（笔记 §1）。本驱动只做「清场 → 操作行 input → 等可见弹层 → 点选项/建议项/日格
// → 断言行 input 值更新」。
//
// 真站校准要点（笔记 §2/§3/§6，全部落入实现）：
// - 弹层 body 级挂载、position:fixed —— 可见性判定用 getBoundingClientRect>0 + computedStyle
//   （display/visibility/opacity），禁用 offsetParent（fixed 元素 offsetParent 恒为 null，§2.1）；
// - placeholder 不可作定位器（性别 placeholder=当前值、籍贯=「请按照要求填写」，§2.1/§2.3）——
//   行定位由解析器 locator 给出，所有断言一律对「目标行的 input」回读；
// - 防串面板（§3）：打开目标面板前先 closeAllPoppers()（Escape 于 document + 点 body 空白），
//   且每次点选后断言目标行 input 值更新——旧面板残留导致写入错面板时在此显式失败；
// - 值绑定疑点（§3）：点击统一走 pointerTap 手势（pointerdown/pointerup + click 组合），
//   切换实验只改 pointerTap 一处；导出 dispatchPointer 供「弹层选项、建议项与日格」使用（红线约束调用点）。
// - P4.3 autocomplete（§6）：学校名称 = Element Plus autocomplete——focus + 原生 setter 键入 +
//   input 事件 → 远程建议（真站 ~1.2s）弹出 .el-autocomplete-suggestion.el-popper，建议项 li/[class*=item]；
//   驱动 fillAutocomplete：键入 → 轮询「本次新弹出」的建议面板（远程延迟计入轮询窗口）→ bestSuggestion
//   归一化匹配 → dispatchPointer 点建议项 → 断言行值=所选建议。
//
// 正确性规则（docs/adapter-guide.md §3.2）：等待一律「轮询 + 超时」（默认 ≤3s，禁无限等待）；
// 每次断言重新按 locator 定位输入框（DOM 重绘旧引用一律作废；T10 起定位失败回退行标签锚定，
// 见 locateInputAnchored——执行期其他字段校验红字动态增删兄弟节点导致 nth-of-type 位置路径
// 错位时，按 .el-form-item__label 行标签找回同一行 input，避免「填 A 读 B」）；
// 级联逐级以下级容器出现为继续条件。
// 红线：绝不点击保存/投递/提交类按钮；dispatchPointer 只作用于弹层选项、autocomplete 建议项与日格；
//       Enter 仅在日期直填路径对目标 input 派发（组件内确认，非表单提交，任务书明确要求）。
//
// 失败语义：函数返回 Promise<boolean>（true=完成）；失败一律 throw Error（message 带 selector 与
// 上下文），调用方（fill/executor）catch 后转 failed(reason)。
// 纯函数（normalizeOptionText/matchOption/matchOptionText/bestSuggestion/splitRegionPath/
// regionEquivalent/dateEquivalent 等）导出供 scripts/drivers-unit.mjs 做 node 直跑单测；DOM 部分由主
// 会话在 tests/fixtures/forms/zhaopin-like/（Element Plus / s-cascader 真实类名夹具）上验证。

import type { ControlInfo, FieldLocator, LabelSource } from '../parser/types';
import { describeRowAnchor, resolveWithRowAnchor, type RowAnchor } from './rowAnchor';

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
 * 任务书签名（P4.3）：autocomplete 建议定位（fillAutocomplete 的纯函数内核，导出供单测）。
 * 目标与建议文本均先 normalizeOptionText 归一化，再按三轮优先级取第一个命中（同轮按数组序）：
 * 1. 精确：归一化相等（真站建议含目标全称的场景，如键入「郑州轻工业大学」→ 同名建议）；
 * 2. 前缀：一方以另一方开头（键入前缀出全称「郑州」→「郑州大学」；站点带后缀变体
 *    「郑州轻工业大学」→「郑州轻工业大学（科学校区）」；双向以同时覆盖两类）；
 * 3. 包含：互相包含的宽松兜底（如目标带校区括注「郑州轻工业大学（郑州）」而建议为简称）。
 * 无命中返回 null（调用方报错并列出全部建议，不静默取近似值）。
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
 * 「河南省/郑州市/郑州高新技术产业开发区」（全名斜杠）与「河南-郑州-高新区」（简称横杠）。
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

/** 单段等价：归一化相等 / 互相包含 / 短段（≥2 字）是长段的子序列（「高新区」⊂「郑州高新技术产业开发区」）。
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

/** 地区路径等价（回读比较，T23 2026-11-11 放宽为前缀等价）：
 *  逐段 regionSegmentEquivalent（含「河南省≈河南、郑州市≈周口市」类后缀差异），
 *  且允许**短路径是长路径的前缀**——站点控件会把三级路径收敛显示为两级
 *  （实测 CC424774210：目标「河南省/周口市/淮阳区」、控件值「河南-周口」），
 *  值已写入且已写段全等价即算成功，不再因段数不同误报失败（cc 424774210 现居 3 段全对仍被误判的同源问题）。 */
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

/** 原型 setter 赋值 + input/change（受控组件正确性，adapter-guide.md §3.2 规则 1；日期直填路径用） */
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
export async function fillAutocomplete(input: PanelLocateAnchor, text: string): Promise<boolean> {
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
      throw new Error(
        `[panel] autocomplete 建议面板内无可用建议项（等待 ${PANEL_TIMEOUT_MS}ms，li / [class*=item] 均为空或不可见，input ${input.locator.selector}）`,
      );
    }
    const texts = itemEls.map((el) => (el.textContent ?? '').trim());
    best = bestSuggestion(text, texts) ?? '';
    if (!best) {
      throw new Error(
        `[panel] 建议项与目标「${text}」无归一化匹配（精确/前缀/包含均未命中；建议=[${texts.join(' | ')}]，input ${input.locator.selector}）`,
      );
    }
    wanted = normalizeOptionText(best);
    const locateTarget = (): HTMLElement | null => {
      const current = newPopper();
      if (!current) return null;
      return collectAutocompleteItems(current).find((el) => normalizeOptionText(el.textContent ?? '') === wanted) ?? null;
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
