// 智联校园（xiaoyuan.zhaopin.com）平台适配器（P4.1，docs/adapter-zhaopin-campus.md）。
// 页面结构：右侧分区列表 + 左侧两态卡片（只读⇄编辑）；填写流程 = 选分区 → 点「编辑」→
// 编辑态表单（全是自定义控件，驱动见 ../drivers/panel）→ 用户手动「保 存」。
//
// 红线（adapter-zhaopin-campus.md §2/§6 + architecture.md 安全边界）：
// - 本适配器绝不点击「保 存」「预览」「立即投递」——保存由用户确认，投递/预览永不点击；
// - readCardMissing 只读只读卡片的标签/值文本，不读取隐藏域/密码/验证码；
// - detect 必须有结构证据（路径前缀 + 分区列表），不可仅凭域名判定（§1）。
//
// 纯函数（SECTION_MAP/lookupSection/normalizeSectionName）导出供 scripts/drivers-unit.mjs 单测；
// DOM 交互部分为薄壳，由主会话在 tests/fixtures/forms/zhaopin-like/ 夹具上浏览器验证。

import { parseGenericForm } from '../parser/generic';
import type { ParseSummary } from '../parser/types';
import type { Adapter } from './index';

// ---------------------------------------------------------------------------
// 分区映射（纯函数，单测覆盖）
// ---------------------------------------------------------------------------

/** 分区映射结果：sections=我们的 section 候选；applicationLevel=同时涉及 application 级标记 */
export interface SectionMapping {
  sections: string[];
  applicationLevel?: boolean;
}

/**
 * 智联分区名 → 我们的 section 候选（docs/adapter-zhaopin-campus.md §3 + P4.1 任务书）：
 * - null = 不支持/不代填：附件（文件上传转人工）、应聘者申明（声明勾选不由插件代勾，application 级提示用户手动确认）；
 * - 本行内亲属 = family 记录 + application 级标记（银行/国企特色，适配器层面组合处理）。
 */
export const SECTION_MAP: Record<string, SectionMapping | null> = {
  个人信息: { sections: ['basics', 'intention'] },
  学习经历: { sections: ['education'] },
  '学生团体、社会实践或工作经历': {
    sections: ['campus', 'social_practice', 'internship', 'work'],
  },
  奖励荣誉: { sections: ['awards'] },
  语言能力: { sections: ['language'] },
  家庭成员: { sections: ['family'] },
  本行内亲属: { sections: ['family'], applicationLevel: true },
  附件: null, // 文件上传，转人工（不支持）
  应聘者申明: null, // application 级声明，不由插件代勾（不支持）
};

/** 分区名归一化：NFKC → 去空白/顿号/逗号/间隔号（「学生团体社会实践或工作经历」≈「学生团体、社会实践或工作经历」）→ 小写 */
export function normalizeSectionName(name: string): string {
  return (name ?? '').normalize('NFKC').replace(/[\s、，,·]/g, '').toLowerCase();
}

/** 查分区映射：返回 null 表示已知但不支持；未知分区返回 undefined。
 *  键与输入都过 normalizeSectionName（分区名顿号/空白差异可命中），再做包含容错。 */
export function lookupSection(name: string): SectionMapping | null | undefined {
  const key = normalizeSectionName(name);
  if (!key) return undefined;
  for (const [rawKey, mapping] of Object.entries(SECTION_MAP)) {
    const nk = normalizeSectionName(rawKey);
    if (key === nk || key.includes(nk) || nk.includes(key)) return mapping;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// DOM 薄壳（浏览器路径，主会话夹具验证；不做 DOM 单测）
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 100;
const PANEL_TIMEOUT_MS = 3000;
/** 智联表单页路径前缀（docs §1：/scrd/resume 前缀，resume2 等变体同命中） */
const PATH_PREFIX_RE = /^\/scrd\/resume/;
/** 只读卡片缺失值信号：一个或两个横线类字符（"--"） */
const MISSING_VALUE_RE = /^[-—–－]{1,2}$/;
const STAR_RE = /[*＊✱]/;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

const SECTION_ITEM_SELECTOR =
  'nav li, nav a, ul li, aside li, [data-role="section-item"], [data-role="section-nav"] li, [data-role="section-nav"] a';

/** 已知分区名的单段等价比较（用于把页面分区项文本对回 SECTION_MAP 键） */
function matchesSectionName(text: string, sectionName: string): boolean {
  const t = normalizeSectionName(text);
  const n = normalizeSectionName(sectionName);
  if (!t || !n) return false;
  return t === n || t.includes(n) || n.includes(t);
}

/** detect 的结构证据：分区列表里能同时看到「个人信息」「学习经历」（docs §1）。
 *  TODO(P4.1 真站)：真站选择器（分区列表容器/项 class）待主会话真站验证后固化，当前用
 *  nav/ul/aside 的 li/a 文本启发，并要求同时命中两个分区名降低误判。 */
export function hasSectionListEvidence(doc: Document): boolean {
  const required = ['个人信息', '学习经历'];
  const seen = new Set<string>();
  doc.querySelectorAll(SECTION_ITEM_SELECTOR).forEach((raw) => {
    if (!isVisible(raw)) return;
    const text = raw.textContent ?? '';
    for (const name of required) {
      if (matchesSectionName(text, name)) seen.add(name);
    }
  });
  return required.every((name) => seen.has(name));
}

/** detect：路径前缀 + 分区列表结构证据（不可仅凭域名，docs §1） */
export function detect(): boolean {
  try {
    if (!PATH_PREFIX_RE.test(window.location.pathname)) return false;
  } catch {
    return false;
  }
  try {
    return hasSectionListEvidence(document);
  } catch {
    return false;
  }
}

/** 右侧分区项（按文档序；data-section 属性优先，其次项文本包含已知分区名） */
export function findSectionItems(doc: Document): HTMLElement[] {
  const out: HTMLElement[] = [];
  const keys = Object.keys(SECTION_MAP);
  doc.querySelectorAll(SECTION_ITEM_SELECTOR).forEach((raw) => {
    const el = raw as HTMLElement;
    if (!isVisible(el)) return;
    const dataSection = el.getAttribute('data-section') ?? '';
    const text = el.textContent ?? '';
    const hit = keys.some(
      (k) =>
        (dataSection && matchesSectionName(dataSection, k)) || matchesSectionName(text, k),
    );
    if (hit) out.push(el);
  });
  return out;
}

/** 点右侧第 index 个分区项（0 起）。分区切换完成信号待真站验证后补等待（夹具为同步切换）。 */
export async function enterSection(index: number): Promise<void> {
  const items = findSectionItems(document);
  if (index < 0 || index >= items.length) {
    throw new Error(`[zhaopin] 分区序号越界：index=${index}，页面识别到 ${items.length} 个分区项`);
  }
  (items[index] as HTMLElement).click();
}

/** 页面可见的按钮类元素（按钮/a/[role=button]；文本精确归一化匹配） */
function findClickableByText(doc: Document, text: string): HTMLElement | null {
  const nodes = doc.querySelectorAll<HTMLElement>(
    'button, a, [role="button"], input[type="button"], input[type="submit"], [data-role="edit"], [data-role="cancel"]',
  );
  for (const el of Array.from(nodes)) {
    if (!isVisible(el)) continue;
    if (el.hasAttribute('disabled')) continue;
    const normalized = (el.textContent ?? el.getAttribute('value') ?? '')
      .normalize('NFKC')
      .replace(/\s+/g, '');
    if (normalized === text) return el;
  }
  return null;
}

function hasVisibleFormControl(doc: Document): boolean {
  for (const el of Array.from(doc.querySelectorAll('input, select, textarea'))) {
    if (isVisible(el)) return true;
  }
  return false;
}

/** 是否已在编辑态：无「编辑」按钮且有可见表单控件（编辑表单已渲染） */
export function isEditing(doc: Document): boolean {
  return !findClickableByText(doc, '编辑') && hasVisibleFormControl(doc);
}

/** 点当前分区卡片「编辑」按钮（文本精确「编辑」）；已在编辑态则直接返回。 */
export async function enterEdit(): Promise<void> {
  if (isEditing(document)) return; // 已在编辑态（content 已在编辑态时 parse 直接复用）
  const btn = findClickableByText(document, '编辑');
  if (!btn) {
    throw new Error('[zhaopin] 未找到「编辑」按钮且当前无可见表单控件，无法进入编辑态');
  }
  btn.click(); // 编辑=进入编辑态，非提交类按钮（红线只禁保存/投递/预览）
  const appeared = await pollUntil(() => (hasVisibleFormControl(document) ? true : null), PANEL_TIMEOUT_MS);
  if (!appeared) {
    throw new Error(`[zhaopin] 点击「编辑」后编辑表单未出现（等待 ${PANEL_TIMEOUT_MS}ms）`);
  }
}

/** 点「取 消」退出编辑态。仅供主会话验证异常时回退使用；正常流程保存由用户手动点（红线）。 */
export async function exitEditCancel(): Promise<void> {
  const btn = findClickableByText(document, '取消'); // 归一化后「取 消」=「取消」
  if (!btn) {
    throw new Error('[zhaopin] 未找到「取 消」按钮');
  }
  btn.click();
  const closed = await pollUntil(() => (hasVisibleFormControl(document) ? null : true), PANEL_TIMEOUT_MS);
  if (!closed) {
    throw new Error(`[zhaopin] 点击「取 消」后编辑态未退出（等待 ${PANEL_TIMEOUT_MS}ms）`);
  }
}

interface CardRow {
  label: string;
  value: string;
}

/** 读只读卡片的「标签+值」行：优先 data-role="card-row" 约定（夹具），回退 dl>dt/dd（真站结构待验证后固化） */
function readCardRows(doc: Document): CardRow[] {
  const out: CardRow[] = [];
  const clean = (s: string): string => (s ?? '').replace(/[*＊✱]/g, '').replace(/\s+/g, '').trim();
  const rows = doc.querySelectorAll('[data-role="card-row"]');
  if (rows.length) {
    rows.forEach((row) => {
      const labelEl = row.querySelector('[data-role="card-label"]');
      const valueEl = row.querySelector('[data-role="card-value"]');
      const label = clean(labelEl?.textContent ?? '');
      if (!label) return;
      out.push({ label, value: clean(valueEl?.textContent ?? '') });
    });
    return out;
  }
  doc.querySelectorAll('dl').forEach((dl) => {
    const dts = Array.from(dl.querySelectorAll('dt'));
    const dds = Array.from(dl.querySelectorAll('dd'));
    const n = Math.min(dts.length, dds.length);
    for (let i = 0; i < n; i += 1) {
      const label = clean(dts[i]?.textContent ?? '');
      if (!label) continue;
      out.push({ label, value: clean(dds[i]?.textContent ?? '') });
    }
  });
  return out;
}

/** 读只读卡片值为「--」的标签集合（缺失信号；填充后回到只读态对比 -- 是否消失可作分区级 verify 依据） */
export async function readCardMissing(): Promise<Set<string>> {
  const missing = new Set<string>();
  for (const row of readCardRows(document)) {
    if (MISSING_VALUE_RE.test(row.value)) missing.add(row.label);
  }
  return missing;
}

/** 解析当前分区编辑态表单：content 已在编辑态时复用 generic 解析（任务书），本适配器不做结构例外 */
export function parse(ctx?: Document): ParseSummary {
  return parseGenericForm(ctx ?? document, { visibilityCheck: true });
}

export const zhaopinAdapter: Adapter = {
  id: 'zhaopin-campus',
  detect,
  parse,
  enterSection,
  enterEdit,
  exitEditCancel,
  readCardMissing,
};
