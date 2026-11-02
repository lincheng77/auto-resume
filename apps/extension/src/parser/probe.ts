// 能力探针（P4.5，docs/pipeline-spec.md §4.2「选项/能力获取（解析时完成）」列 +
// §4.2 页面副作用控制：打开→读取→关闭，只读探查，失败降级为「选项未知」）。
//
// 职责：交互式解析（parseNow({interactive:true})，content.ts 接入）产出 summary 后，对
// control.type 为 panel_select（el-select）与 region_cascade（s-cascader，含 .apply-form-input
// + 空 .s-region 变体）且 options 为空的字段做只读能力探查，把选项清单写进 control.options：
// - panel_select：点击触发器 input → 等待本次新弹出的可见 .el-select-dropdown → 枚举全部
//   .el-select-dropdown__item 文本（跳过 disabled/空白项）→ 关闭弹层。
// - region_cascade：点击触发器 input → 等待本次新弹出的可见 .s-cascader__first-level →
//   枚举首层（省）选项文本 → 关闭。市级懒加载不枚举（§4.2：记录首层清单即可）。
//
// 红线（任务书）：
// - 探查过程不得改动任何表单值——不键入、不点选弹层选项，只读文本；
// - dispatchPointer 只作用于触发器 input 与关闭用 body 空白（closeAllPoppers 内部手势）；
// - 每个弹层用完必须关闭（closeAllPoppers：Escape 于 document + 点 body 空白），结束无残留。
//
// 实现风格对齐 src/drivers/panel.ts（真站校准，docs/adapter-zhaopin-dom-notes.md §2/§3）：
// - 弹层 body 级挂载 + position:fixed → 可见性判定用 getBoundingClientRect>0 + computedStyle，
//   禁用 offsetParent（fixed 元素 offsetParent 恒为 null，笔记 §2.1）；
// - 「只认本次新弹出的弹层」（打开前快照已可见弹层，笔记 §3 防残留/防串面板）；
// - 轮询 + 超时（≤3s，禁无限等待，adapter-guide.md §3.2）；
// - s-cascader 弹层按「级容器」在 document 级查找（真站变体触发器不在 .s-cascader 内，
//   面板 teleport 到 body——2026-11-02 籍贯/现居住城市实测，与 fillSCascader 同法）。
//
// 降级语义（§4.2：失败降级为「选项未知」，配方仍成立，匹配时后端以目录枚举兜底）：
// 探查失败（超时/结构不符/预算用尽）→ options 保持空数组，control.probe 标记失败 + 原因代码。
// search_select（键入探针会临时改值，违反只读）与 date_panel 不在本任务范围。

import type { ParsedField, SelectOption } from './types';
import { closeAllPoppers, dispatchPointer } from '../drivers/panel';

// ---------------------------------------------------------------------------
// 常量（对齐 panel.ts：轮询 100ms / 弹层超时 3s）
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 100;
/** 等待弹层出现的超时（对齐 panel.ts PANEL_TIMEOUT_MS：轮询 ≤3s，禁无限等待） */
const PROBE_TIMEOUT_MS = 3000;
/** 顺序探查时两个控件之间的间隔（限速防抖，§4.2 副作用控制） */
const PROBE_GAP_MS = 120;
/** 总预算 ~10s，超出的控件跳过（probe 标 failed + budget_exceeded） */
const PROBE_BUDGET_MS = 10000;
/** 最多探查 40 个控件，超出的跳过（probe 标 failed + budget_exceeded） */
const PROBE_MAX_FIELDS = 40;

const EL_SELECT_DROPDOWN_SELECTOR = '.el-select-dropdown';
const EL_SELECT_ITEM_SELECTOR = '.el-select-dropdown__item';
const CASCADE_FIRST_LEVEL_SELECTOR = '.s-cascader__first-level';
const CASCADE_OPTION_SELECTOR = '.s-cascader__option';
const CASCADE_OPTION_TEXT_SELECTOR = '.s-cascader__option-content';

/** 探查失败原因代码（machine-readable，写进 control.probe.error） */
type ProbeErrorCode = 'trigger_not_found' | 'popup_timeout' | 'empty_options' | 'budget_exceeded';

class ProbeFailure extends Error {
  readonly code: ProbeErrorCode;

  constructor(code: ProbeErrorCode, detail: string) {
    super(`[probe] ${code}: ${detail}`);
    this.name = 'ProbeFailure';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 纯提取函数（导出供 scripts/drivers-unit.mjs 做 jsdom 片段单测）：
// 只按结构过滤（disabled / 空白文本），不做可见性判定（jsdom 无布局；
// 调用方负责传入「本次新弹出的可见弹层」元素）。
// ---------------------------------------------------------------------------

/** 选项文本规整：去首尾空白 + 内部空白折叠为单格（匹配走 normalizeOptionText，不受影响） */
function cleanOptionText(raw: string): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

function isDisabledEl(el: HTMLElement): boolean {
  return el.hasAttribute('disabled') || el.classList.contains('is-disabled');
}

/** s-cascader 选项文本：优先 .s-cascader__option-content（笔记 §2.3）；
 *  无该结构时退化为自身文本，但剔除 .s-cascader__option-icon 图标（如「›」） */
function cascadeOptionText(el: HTMLElement): string {
  const content = el.querySelector(CASCADE_OPTION_TEXT_SELECTOR);
  if (content) return content.textContent ?? '';
  let text = '';
  el.childNodes.forEach((node) => {
    if (node.nodeType === 1 && (node as Element).classList.contains('s-cascader__option-icon')) return;
    text += node.textContent ?? '';
  });
  return text;
}

/**
 * el-select 弹层 → 选项清单（按页面顺序；value = label = 选项文本）。
 * 跳过 disabled（disabled 属性 / .is-disabled）与规整后为空白的项。
 */
export function extractSelectOptions(popper: Element): SelectOption[] {
  const out: SelectOption[] = [];
  if (!popper) return out;
  const items = popper.querySelectorAll<HTMLElement>(EL_SELECT_ITEM_SELECTOR);
  for (const el of Array.from(items)) {
    if (isDisabledEl(el)) continue;
    const text = cleanOptionText(el.textContent ?? '');
    if (!text) continue;
    out.push({ value: text, label: text });
  }
  return out;
}

/**
 * s-cascader 弹层 → 首层（省）选项清单（按页面顺序；市级懒加载不枚举）。
 * 入参可为整个弹层面板（内含 .s-cascader__first-level）或首层容器本身；
 * 无级容器结构时退化为在入参内直接找 .s-cascader__option（防御性兜底）。
 * 选项文本优先取 .s-cascader__option-content（笔记 §2.3），跳过 disabled 与空白项。
 */
export function extractCascadeFirstLevel(panel: Element): SelectOption[] {
  const out: SelectOption[] = [];
  if (!panel) return out;
  const level: Element =
    panel.classList.contains('s-cascader__first-level')
      ? panel
      : (panel.querySelector(CASCADE_FIRST_LEVEL_SELECTOR) ?? panel);
  const options = level.querySelectorAll<HTMLElement>(CASCADE_OPTION_SELECTOR);
  for (const el of Array.from(options)) {
    if (isDisabledEl(el)) continue;
    const text = cleanOptionText(cascadeOptionText(el));
    if (!text) continue;
    out.push({ value: text, label: text });
  }
  return out;
}

// ---------------------------------------------------------------------------
// DOM 基础设施（仿 panel.ts：fixed 可见性判定 + 轮询）
// ---------------------------------------------------------------------------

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

/** 可见性判定（笔记 §2.1 fixed 陷阱，同 panel.isDomVisible：BCR>0 + computedStyle，不用 offsetParent） */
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

function visibleEls(doc: Document, selector: string): HTMLElement[] {
  let list: NodeListOf<HTMLElement>;
  try {
    list = doc.querySelectorAll<HTMLElement>(selector);
  } catch {
    return [];
  }
  return Array.from(list).filter(isDomVisible);
}

/** 触发器定位：按解析期 locator 重新查 DOM（panel.ts 同法：DOM 重绘旧引用一律作废） */
function locateTrigger(field: ParsedField, doc: Document): HTMLInputElement {
  let el: Element | null = null;
  try {
    el = doc.querySelector(field.locator.selector);
  } catch {
    el = null;
  }
  if (!(el instanceof HTMLInputElement)) {
    throw new ProbeFailure('trigger_not_found', `selector=${field.locator.selector}（fieldId=${field.fieldId}）`);
  }
  return el;
}

/**
 * 打开单个弹层（只读）：清场 → 快照已可见弹层 → 点击触发器 input（dispatchPointer 的
 * 探针允许调用点）→ 轮询「本次新弹出」的可见弹层。拿不到返回 null（caller 标 popup_timeout）。
 * finally 保证清场（closeAllPoppers：Escape + 点 body 空白，探查结束无残留弹层）。
 */
async function openAndRead(
  field: ParsedField,
  doc: Document,
  popperSelector: string,
  read: (popper: HTMLElement) => SelectOption[],
): Promise<SelectOption[]> {
  const input = locateTrigger(field, doc);
  let popper: HTMLElement | null = null;
  try {
    await closeAllPoppers(); // 防串面板/防残留（笔记 §3）
    await closeRegionDialogs(doc); // 真站 s-dialog 模态清场（2026-11-02 实测，见函数注释）
    const preExisting = new Set(visibleEls(doc, popperSelector)); // 打开前快照：只认本次新弹出的
    dispatchPointer(input); // 触发器 input 点击（探针红线允许的调用点）
    popper = await pollUntil(() => {
      for (const el of visibleEls(doc, popperSelector)) {
        if (!preExisting.has(el)) return el;
      }
      return null;
    }, PROBE_TIMEOUT_MS);
    if (!popper) {
      throw new ProbeFailure(
        'popup_timeout',
        `等待 ${popperSelector} 新弹出超时（${PROBE_TIMEOUT_MS}ms，fieldId=${field.fieldId} label=「${field.label}」 selector=${field.locator.selector}）`,
      );
    }
    return read(popper);
  } finally {
    await closeAllPoppers(); // 弹层用完必须关闭（红线：无残留）
    await closeRegionDialogs(doc);
  }
}

/**
 * 真站变体关闭（2026-11-02 实测）：智联真站的地址选择不是 popper 而是 **s-dialog 模态**
 * （.s-dialog__overlay > .s-dialog[aria-label="请选择行政区"] > .s-dialog__body > .s-cascader），
 * closeAllPoppers 的 Escape + body 点击对模态无效——必须点其右上角 ×（.s-dialog__icon.s-icon-guanbi，
 * 合成 pointer+click 有效）。关闭有退出动画，同步检查会误判未关——轮询等待真正不可见。
 * 夹具无 s-dialog 结构，本函数自然空转（对夹具无影响）。
 */
const REGION_DIALOG_SELECTOR = '.s-dialog';
const REGION_DIALOG_CLOSE_SELECTOR = '.s-dialog__icon.s-icon-guanbi';

async function closeRegionDialogs(doc: Document): Promise<void> {
  for (let round = 0; round < 5; round++) {
    const dialogs = visibleEls(doc, REGION_DIALOG_SELECTOR).filter((d) => d.querySelector('.s-cascader'));
    if (!dialogs.length) return;
    for (const d of dialogs) {
      const x = d.querySelector<HTMLElement>(REGION_DIALOG_CLOSE_SELECTOR);
      if (!x) continue;
      dispatchPointer(x);
      x.click();
    }
    await sleep(200); // 等退出动画
  }
  // 5 轮仍有关闭失败的模态：交由上层失败路径报告（不抛错——探查数据已拿到，只是清场问题）
  console.warn?.('[auto-resume] 探针清场：仍有 s-dialog 模态未关闭（5 轮尝试后）');
}

/** 单字段探查入口：按控件类型分派，提取结果为空视为结构不符（empty_options） */
async function probeOne(field: ParsedField, doc: Document): Promise<SelectOption[]> {
  let options: SelectOption[];
  if (field.control.type === 'panel_select') {
    options = await openAndRead(field, doc, EL_SELECT_DROPDOWN_SELECTOR, extractSelectOptions);
  } else {
    // region_cascade：弹层按首层级容器在 document 级查找（真站 .s-region 变体触发器
    // 不在 .s-cascader 内、面板 teleport 到 body；面板整体含首层即可提取）
    options = await openAndRead(field, doc, CASCADE_FIRST_LEVEL_SELECTOR, extractCascadeFirstLevel);
  }
  if (!options.length) {
    throw new ProbeFailure(
      'empty_options',
      `弹层已打开但未提取到可用选项（结构不符/全部被过滤，fieldId=${field.fieldId} label=「${field.label}」）`,
    );
  }
  return options;
}

/**
 * 能力探针主入口（任务书签名）：就地更新 fields[i].control.options 与 control.probe。
 * 目标 = panel_select / region_cascade 且 options 为空的字段；顺序探查，每两个控件间
 * sleep ~120ms；总预算 ~10s 或最多 40 个控件，超出的跳过（probe 标 failed +
 * 'budget_exceeded'）。任何单字段失败不影响后续字段（失败降级 = 「选项未知」）。
 *
 * onProgress（任务书 目标1 新增，可选；保持既有两参调用兼容）：每完成一个控件
 * （无论成功/失败降级/预算跳过，都算「完成一个」）回调一次 (done, total)，
 * total = 目标控件数——content.ts 用它更新流水线进度 detail「选项探查 done/total」。
 */
export async function probeFieldCapabilities(
  fields: ParsedField[],
  doc: Document,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const targets = (fields ?? []).filter(
    (f) =>
      (f.control.type === 'panel_select' || f.control.type === 'region_cascade') &&
      !(f.control.options && f.control.options.length > 0),
  );
  const total = targets.length;
  const start = Date.now();
  let attempted = 0;
  let completed = 0;
  for (const field of targets) {
    if (attempted >= PROBE_MAX_FIELDS || Date.now() - start >= PROBE_BUDGET_MS) {
      // 预算/数量护栏：不再打开任何弹层，只标记（§4.2 降级：选项未知，后端目录枚举兜底）
      field.control.options = field.control.options ?? [];
      field.control.probe = { ok: false, error: 'budget_exceeded' };
      completed += 1;
      onProgress?.(completed, total);
      continue;
    }
    attempted += 1;
    try {
      field.control.options = await probeOne(field, doc);
      field.control.probe = { ok: true };
    } catch (e) {
      const code = e instanceof ProbeFailure ? e.code : 'unknown';
      field.control.options = field.control.options ?? []; // 失败：options 保持空数组
      field.control.probe = { ok: false, error: code };
      console.warn?.(
        `[auto-resume] 能力探查失败（fieldId=${field.fieldId} label=「${field.label}」 type=${field.control.type}）：`,
        e,
      );
    }
    completed += 1;
    onProgress?.(completed, total);
    if (attempted < targets.length) await sleep(PROBE_GAP_MS);
  }
  // 终场清场（belt & braces）：单字段 finally 已各自关闭，此处兜底确保页面零残留
  await closeRegionDialogs(doc);
}
