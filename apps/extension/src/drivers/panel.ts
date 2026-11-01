// 自定义控件面板驱动（P4.1，docs/adapter-zhaopin-campus.md §4 + docs/adapter-guide.md §3.1/§3.2）：
// 智联校园编辑态全是自定义控件（ARIA 角色全是 textbox）——下拉=点击弹面板、日期=点击弹日历、
// 城市=三级级联面板。本驱动只做「点击输入框 → 等弹层 → 点选项 → 断言输入框值更新」。
//
// 弹层定位约定（P4.1 夹具与真站共用）：`[data-role="popup"]` 为可见选项面板（body 级或控件同级）；
// 选项元素优先 `[data-role="option"]`，其次 `[role="option"]`，再退 li/button/a。真实站点专用选择器
// 由主会话真站验证后在适配器/此处补齐（见各 TODO）。
//
// 正确性规则（§3.2）：
// - 所有等待一律「轮询 + 超时」（默认 ≤3s），禁用无限等待；
// - 每次选项点击后重新按 locator 定位输入框回读（DOM 重绘导致旧引用一律作废）；
// - 级联逐级填写：下一级面板出现（含目标选项）作为继续条件；
// - 红线：面板内只点击「选项列表内」的元素；绝不点击保存/投递/提交类按钮；不模拟 Enter。
//
// 失败语义：函数返回 Promise<boolean>（true=完成）；失败一律 throw Error，
// message 携带 data-role 上下文与 selector，调用方（fill/executor）catch 后转为 failed(reason)。
// 纯函数（normalizeOptionText/matchOption/matchOptionText/splitRegionPath/regionEquivalent 等）导出供
// scripts/drivers-unit.mjs 做 node 直跑单测；DOM 部分为薄壳，由主会话在
// tests/fixtures/forms/zhaopin-like/ 夹具上浏览器验证。

import type { FieldLocator } from '../parser/types';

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
 *  平台别名表（P4.2 后置）落地后由别名优先。 */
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

/** 地区路径等价：段数相同且逐段等价（回读比较用，如「河南省/郑州市/郑州高新技术产业开发区」≈「河南-郑州-高新区」） */
export function regionEquivalent(a: string, b: string): boolean {
  const sa = splitRegionPath(a);
  const sb = splitRegionPath(b);
  if (!sa.length || sa.length !== sb.length) return false;
  return sa.every((seg, i) => regionSegmentEquivalent(seg, sb[i] as string));
}

// ---------------------------------------------------------------------------
// DOM 薄壳（浏览器路径，主会话夹具验证；不做 DOM 单测）
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 100;
/** 所有等待的默认超时（任务书：轮询 ≤3s，禁无限等待） */
const PANEL_TIMEOUT_MS = 3000;

export interface OpenPanelOptions {
  /** 选中后是否断言输入框值更新（默认 true）；级联逐级选择时输入框不变，传 false 关闭 */
  assertUpdate?: boolean;
  /** 级联选项匹配：额外允许「段名 ⊂ 选项全名」的等价（如「高新区」↔「郑州高新技术产业开发区」），仅 fillRegionCascade 传 true */
  regionMatch?: boolean;
}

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

function isVisible(el: Element): boolean {
  try {
    return el.getClientRects().length > 0;
  } catch {
    return false;
  }
}

function locateInput(locator: FieldLocator): HTMLInputElement {
  let el: Element | null = null;
  try {
    el = document.querySelector(locator.selector);
  } catch {
    el = null;
  }
  if (!(el instanceof HTMLInputElement)) {
    throw new Error(`[panel] 输入框未找到或不是 input（selector=${locator.selector}）`);
  }
  return el;
}

/** 以尽量接近真实用户的序列点击（pointerdown/up + mousedown/up + click），兼容只听 click 的框架 */
function clickLikeUser(el: HTMLElement): void {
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

/** 原型 setter 赋值 + input/change（受控组件正确性，§3.2 规则 1；date 直填路径用） */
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

/** 当前可见的选项面板（约定 data-role="popup"；真站专用容器待主会话验证后补） */
function visiblePopups(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-role="popup"]')).filter(isVisible);
}

/** 选项匹配器：默认精确→宽松（互相包含）；级联额外允许段名子序列等价 */
type OptionMatcher = (optionText: string, candidate: string) => boolean;

const defaultMatcher: OptionMatcher = (t, c) => matchOptionText(t, c) || matchOptionTextLoose(t, c);
const regionMatcher: OptionMatcher = (t, c) => defaultMatcher(t, c) || regionSegmentEquivalent(t, c);

/** 面板内按归一化文本找选项：data-role="option" > role="option" > li/button/a；先精确后宽松（→段等价） */
function findOptionInPopup(
  popup: HTMLElement,
  optionText: string,
  matcher: OptionMatcher,
): HTMLElement | null {
  const scopes = (): HTMLElement[][] => [
    Array.from(popup.querySelectorAll<HTMLElement>('[data-role="option"]')),
    Array.from(popup.querySelectorAll<HTMLElement>('[role="option"]')),
    Array.from(popup.querySelectorAll<HTMLElement>('li, button, a')),
  ];
  const passes: Array<(t: string, c: string) => boolean> = [matchOptionText, matcher];
  for (const pass of passes) {
    for (const scope of scopes()) {
      for (const el of scope) {
        if (el.hasAttribute('disabled')) continue;
        if (pass(optionText, el.textContent ?? '')) return el;
      }
    }
  }
  return null;
}

interface PanelHit {
  popup: HTMLElement;
  option: HTMLElement;
}

/** 等待「含目标选项」的可见弹层出现：先找本次新弹出的（避免命中上次遗留旧弹层），再容忍级联复用面板 */
async function waitForPanelOption(
  preExisting: Set<HTMLElement>,
  optionText: string,
  inputSelector: string,
  matcher: OptionMatcher,
  timeoutMs = PANEL_TIMEOUT_MS,
): Promise<PanelHit> {
  const probe = (): PanelHit | null => {
    for (const popup of visiblePopups()) {
      if (preExisting.has(popup)) continue;
      const option = findOptionInPopup(popup, optionText, matcher);
      if (option) return { popup, option };
    }
    for (const popup of visiblePopups()) {
      if (!preExisting.has(popup)) continue;
      const option = findOptionInPopup(popup, optionText, matcher);
      if (option) return { popup, option };
    }
    return null;
  };
  const hit = await pollUntil(probe, timeoutMs);
  if (!hit) {
    throw new Error(
      `[panel] 等待弹层超时（${timeoutMs}ms）：未出现含选项「${optionText}」的可见 [data-role="popup"]（input ${inputSelector}）`,
    );
  }
  return hit;
}

/** 断言输入框值更新：每次轮询重新按 locator 定位（旧引用作废），值变化且与目标选项（按 matcher）匹配才算命中 */
async function waitForValueUpdate(
  input: FieldLocator,
  before: string,
  optionText: string,
  matcher: OptionMatcher = defaultMatcher,
): Promise<string> {
  const beforeNorm = normalizeOptionText(before);
  const probe = (): string | null => {
    let el: HTMLInputElement;
    try {
      el = locateInput(input);
    } catch {
      return null; // 重绘间隙暂时定位不到 → 继续轮询，由超时兜底
    }
    const value = el.value ?? '';
    if (normalizeOptionText(value) === beforeNorm) return null; // 未变化
    return matcher(optionText, value) ? value : null;
  };
  const value = await pollUntil(probe, PANEL_TIMEOUT_MS);
  if (value === null) {
    let now = '';
    try {
      now = locateInput(input).value ?? '';
    } catch {
      // 保持空串用于报错上下文
    }
    throw new Error(
      `[panel] 选项「${optionText}」点击后输入框值未更新（等待 ${PANEL_TIMEOUT_MS}ms，更新前「${before}」/ 当前「${now}」，input ${input.selector}）`,
    );
  }
  return value;
}

/**
 * 级联最终断言：输入框值更新，且与目标地区路径「段等价」（覆盖站点简称组合格式，
 * 如选项全名「郑州高新技术产业开发区」选中后输入框显示「河南-郑州-高新区」）。
 */
async function waitForRegionUpdate(input: FieldLocator, before: string, regionPath: string): Promise<string> {
  const beforeNorm = normalizeOptionText(before);
  const probe = (): string | null => {
    let el: HTMLInputElement;
    try {
      el = locateInput(input);
    } catch {
      return null;
    }
    const value = el.value ?? '';
    if (normalizeOptionText(value) === beforeNorm) return null;
    return regionEquivalent(regionPath, value) ? value : null;
  };
  const value = await pollUntil(probe, PANEL_TIMEOUT_MS);
  if (value === null) {
    let now = '';
    try {
      now = locateInput(input).value ?? '';
    } catch {
      // 保持空串用于报错上下文
    }
    throw new Error(
      `[panel] 级联选择后输入框值与地区路径「${regionPath}」不等价（等待 ${PANEL_TIMEOUT_MS}ms，更新前「${before}」/ 当前「${now}」，input ${input.selector}）`,
    );
  }
  return value;
}

/**
 * 自定义下拉（panel_select）：点击输入框 → 等弹层 → 按归一化文本匹配 option → click → 断言值更新。
 * 成功返回 true；任一步失败 throw Error（含 data-role/selector 上下文）。
 */
export async function openPanelSelect(
  input: FieldLocator,
  optionText: string,
  options: OpenPanelOptions = {},
): Promise<boolean> {
  if (!normalizeOptionText(optionText)) {
    throw new Error(`[panel] 选项文本为空（input ${input.selector}）`);
  }
  const matcher = options.regionMatch ? regionMatcher : defaultMatcher;
  const inputEl = locateInput(input);
  const before = inputEl.value;
  const preExisting = new Set(visiblePopups());
  clickLikeUser(inputEl); // 打开面板；红线：随后只点击选项列表内的元素
  const { option } = await waitForPanelOption(preExisting, optionText, input.selector, matcher);
  clickLikeUser(option);
  if (options.assertUpdate !== false) {
    await waitForValueUpdate(input, before, optionText, matcher);
  }
  return true;
}

/**
 * 自定义日期（date_panel）：先尝试直接 fill（YYYY-MM-DD）+ blur 回读；受控框架拒绝直填（回读不一致）
 * 再走面板路径（点击弹层中与目标日期文本匹配的按钮）。
 * TODO(P4.1 真站)：智联真实日历面板结构待主会话真站验证后补专用选择器——当前走 data-role="popup"
 * 通用约定（夹具面板含「今天」「2026-01-01」按钮）；「今天」等相对按钮与目标日期的映射也待真站确认。
 */
export async function fillDateInput(input: FieldLocator, value: string): Promise<boolean> {
  const target = (value ?? '').trim();
  if (!target) {
    throw new Error(`[panel] 目标日期为空（input ${input.selector}）`);
  }
  // 1) 直接 fill + blur 回读（夹具中受控框架会回滚程序化直填 → 回读不一致转面板）；
  //    短轮询 300ms 确认值稳定（防框架异步回滚造成假阳性）
  try {
    const inputEl = locateInput(input);
    setNativeValue(inputEl, target);
    inputEl.blur();
    const targetNorm = normalizeOptionText(target);
    const stable = await pollUntil(() => {
      try {
        return normalizeOptionText(locateInput(input).value ?? '') === targetNorm || null;
      } catch {
        return null;
      }
    }, 300);
    if (stable) return true;
  } catch (e) {
    console.warn?.('[auto-resume] date 直填失败，转面板路径：', e);
  }
  // 2) 面板路径
  const before = locateInput(input).value;
  const preExisting = new Set(visiblePopups());
  clickLikeUser(locateInput(input));
  const { option } = await waitForPanelOption(preExisting, target, input.selector, defaultMatcher);
  clickLikeUser(option);
  await waitForValueUpdate(input, before, target, defaultMatcher);
  return true;
}

/**
 * 三级级联（region_cascade）：地区路径拆段（「河南省/郑州市/…」全名斜杠与「河南-郑州-高新区」
 * 简称横杠两种格式都接受）→ 逐级 openPanelSelect。
 * - 每级重新定位弹层与选项（旧引用一律作废），下一级面板出现（含下一段选项）由轮询保证；
 * - 级联开启 regionMatch：短段名可与选项全名段等价（「高新区」↔「郑州高新技术产业开发区」）；
 * - 逐级选择期间输入框值不变（assertUpdate:false）；最后若满三级，断言输入框值与路径段等价
 *   （waitForRegionUpdate，兼容站点简称组合「河南-郑州-高新区」）；
 * - 段数 <3 时逐级填到缺省即停（级联未提交，无最终值断言——如实交给 executor 回读判定）。
 */
export async function fillRegionCascade(input: FieldLocator, regionPath: string): Promise<boolean> {
  const segments = splitRegionPath(regionPath);
  if (!segments.length) {
    throw new Error(`[panel] 地区路径无法拆段：「${regionPath}」（input ${input.selector}）`);
  }
  const before = locateInput(input).value;
  for (const segment of segments) {
    await openPanelSelect(input, segment, { assertUpdate: false, regionMatch: true });
  }
  if (segments.length >= 3) {
    await waitForRegionUpdate(input, before, regionPath);
  }
  return true;
}
