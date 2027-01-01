// 填写执行器（content script 侧）：
// 定位 → 跳过判定（用户取消 / 已有值保护）→ 按 control.type 分派驱动 → blur → readBack → 规范化比较。
// P4.2：panel_select/region_cascade/date_panel 分派 src/drivers/panel 的真站校准驱动
//       （openElSelect / fillSCascader / fillZhaopinDate，docs/pipeline-spec.md §4），
//       失败原因透传驱动 Error 上下文（selector/弹层状态）；其余仍走 native；
//       region_cascade 回读比较带地区段等价；FIX-A：date/date_panel 回读比较带日期数值等价
//       （dateEquivalent，executor→panel 单向依赖，无循环）。
// P4.3：search_select（Element Plus autocomplete，学习经历「学校名称」等）分派 fillAutocomplete
//       （键入→建议面板→bestSuggestion→点选→断言行值，笔记 §6）。
// T10：panel 型控件链路传整个字段（locator + label/labelSource 行标签锚）——panel 驱动内部
//       每次（重）定位统一走 locateInputAnchored（drivers/panel），执行期其他字段校验红字
//       动态增删兄弟节点导致 nth-of-type 位置路径错位时按行标签找回同一行 input；panel 型
//       字段的 blur+回读也用锚定定位后的同一行 input（native blurControl/readBackNative 只认
//       裸 locator，错位时会「填 A 读 B」）；其余类型仍走 native（drivers/native.ts 不在改动范围）。
// T11：date_panel 月份变体（constraints.month_only，T29 判据：.el-date-editor 带 --month 修饰 /
//       无修饰类 + .apply-form-date-now 包裹兼容）分派仍走 fillZhaopinDate，驱动内转月份直填
//       路径（只收 YYYY-MM，drivers/panel.ts fillZhaopinMonthDate）；回读按 monthEquivalent
//       「年月相等」判据（日忽略）。
// 执行态语义（协议 §3）：filled=已写入且回读一致（verified 来自真实回读）；
// skipped=策略性跳过；failed=尝试但失败；stale=执行时字段已从 DOM 消失。
// P2.3：opts.adhocValues 为 missing 现场补录「仅本次」的值，命中字段直接填充并同样回读，
//       report item 标 source='adhoc'；与 resolved 结果同字段时以 resolved 为准不重复填。
// 红线：不静默重试超过 1 次（P2.2 单次尝试）；绝不点击 submit/投递类按钮。

import { blurControl, fillNative, optionEquivalents, readBackNative } from '../drivers/native';
import {
  dateEquivalent,
  fillAutocomplete,
  fillSchoolAutocomplete,
  fillSCascader,
  fillZhaopinDate,
  fillJob51Date,
  fillJob51Category,
  fillJob51Region,
  fillJob51Suggestion,
  verifyJob51Region,
  locateInputAnchored,
  monthEquivalent,
  openElSelect,
  selectFromSinglePopup,
  regionEquivalent,
  type PanelLocateAnchor,
} from '../drivers/panel';
import { captureRowAnchor, describeRowAnchor, findByRowAnchor, resolveWithRowAnchor, type RowAnchor } from '../drivers/rowAnchor';
import type { FillValue, ReportItem, ResolveResultItem } from '../messaging';
import type { ControlInfo, ControlType, ParsedField } from '../parser/types';

export interface FillOptions {
  /** 默认 true：已有值字段不覆盖，除非同时出现在 overrides */
  skipNonEmpty: boolean;
  /** 确认填写的 field_id 集合 */
  selected: Set<string>;
  /** 确认覆盖的 field_id 集合（已有值字段） */
  overrides: Set<string>;
  /** P2.3：missing 现场补录「仅本次」的值（field_id → 输入文本） */
  adhocValues: Map<string, string>;
  shouldStop?: () => boolean;
  /** 51job 的表单内单选、日期及多级地区。 */
  job51?: boolean;
  stopOnFailure?: boolean;
}

/** 协议值 → 控件输入字符串 */
export function valueToInputString(value: FillValue): string {
  const v = value?.value;
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (Array.isArray(v)) return v.map((x) => String(x)).join('、');
  return String(v);
}

/** 回读规范化：去空白、全半角（NFKC）、小写（§3.3） */
function normText(s: string): string {
  return s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

/** 回读比较：文本相等，或枚举按 value/label 等价命中（如 bachelor == 本科）；
 *  P4.1 region_cascade 走地区段等价（逐段核对行政区全称和简称）；
 *  FIX-A date/date_panel 走日期数值等价（「1998-07-15」≈「1998/7/15」，容忍分隔符与补零差异，
 *  与 panel 驱动 fillZhaopinDate 的回读判定同一实现，避免真站显示 1998/7/15 时误报 verify_mismatch）；
 *  T11 month_only（月份选择器，constraints.month_only）走「年月相等」（monthEquivalent，日忽略）——
 *  期望 YYYY-MM-DD / 页面保持 YYYY-MM 时按年月判定，不再因日差异误报。 */
export function verifyReadBack(control: ControlInfo, expected: string, actual: string | null): boolean {
  if (actual === null || actual === undefined) return false;
  if (normText(expected) === normText(actual)) return true;
  if (control.type === 'date' || control.type === 'date_panel') {
    return control.constraints?.month_only === true
      ? monthEquivalent(expected, actual)
      : dateEquivalent(expected, actual);
  }
  if (control.type === 'region_cascade' && regionEquivalent(expected, actual)) return true;
  return optionEquivalents(control, expected).some((e) => normText(e) === normText(actual));
}

/** panel 驱动分派类型（与 fillByControlType 的 case 集一致）：blur/回读也走锚定定位后的行 input */
const PANEL_CONTROL_TYPES = new Set<ControlType>([
  'panel_select',
  'region_cascade',
  'date_panel',
  'search_select',
]);

/** P4.2/P4.3 控件类型 → 驱动分派：panel_select/region_cascade/date_panel/search_select 走 panel
 *  驱动的真站校准实现（失败 throw 带 selector/弹层上下文的 Error），其余走 native。识别依据：
 *  generic 解析器 detectCustomControlType（Element Plus 结构特征优先，回退 data-role 属性与
 *  readonly 启发）已写入 control.type。
 *  T10：panel 型传整个字段（locator + label/labelSource 锚），驱动内部每次（重）定位统一走
 *  locateInputAnchored，位置路径错位时按行标签找回同一行 input；其余类型仍按裸 locator 走 native。 */
/** 填充开始时为各字段记录的行锚（fieldId → 行锚；null = 该字段行结构不适合做锚，维持原定位） */
type RowAnchors = ReadonlyMap<string, RowAnchor | null>;

/** 面板驱动入参：字段定位信息 + 行锚（T46） */
function panelAnchor(field: ParsedField, rowAnchor: RowAnchor | null): PanelLocateAnchor {
  return { locator: field.locator, label: field.label, labelSource: field.labelSource, control: field.control, rowAnchor };
}

/** 原生控件执行期目标（T46）：
 *  无行锚 → undefined（驱动按 locator 定位，原行为）；
 *  有行锚 → 路径命中核对/找回后的元素；路径落空按行锚找回，找不回 null（驱动不再按 locator 误落别处）；
 *  路径命中漂移且按行锚找不回 → 抛错（不操作别的字段）。 */
function nativeTarget(field: ParsedField, rowAnchor: RowAnchor | null): HTMLElement | null | undefined {
  if (!rowAnchor) return undefined;
  let hit: HTMLElement | null = null;
  try {
    hit = document.querySelector<HTMLElement>(field.locator.selector);
  } catch {
    return undefined;
  }
  if (!hit) return findByRowAnchor(rowAnchor, document);
  const resolved = resolveWithRowAnchor(hit, rowAnchor, document);
  if (!resolved) {
    throw new Error(
      `字段位置路径已漂移：路径命中不在${describeRowAnchor(rowAnchor)}，且按行锚未能找回（页面结构已变化，多为上游选择后插入/移除了条件字段）；为避免写到别的字段已停止，请重新解析（selector=${field.locator.selector}）`,
    );
  }
  return resolved;
}

async function fillByControlType(control: ControlInfo, field: ParsedField, value: string, rowAnchor: RowAnchor | null): Promise<boolean> {
  switch (control.type) {
    case 'panel_select':
      return openElSelect(panelAnchor(field, rowAnchor), value);
    case 'region_cascade':
      return fillSCascader(panelAnchor(field, rowAnchor), value);
    case 'date_panel':
      return fillZhaopinDate(panelAnchor(field, rowAnchor), value);
    case 'search_select':
      return fillAutocomplete(panelAnchor(field, rowAnchor), value); // P4.3 autocomplete（学校名称等，笔记 §6）
    default:
      return fillNative(control, field.locator, value, nativeTarget(field, rowAnchor));
  }
}

/**
 * T43（2026-11-30 用户需求）：多候选值优先级——通用机制，字段值可用半角「|」携带候选链
 * （如「统招|非定向」，优先级从左到右）。选择类控件逐候选尝试：页面选项里有哪个就填哪个
 * （站点没有「统招」选项时自动落「非定向」）；回读与任一候选等价即算一致。
 * 单候选/无「|」的字段行为完全不变。
 */
export function splitValueCandidates(input: string): string[] {
  const parts = (input ?? '').split('|').map((s) => s.trim()).filter((s) => s !== '');
  return parts.length > 0 ? parts : [''];
}

/** 单字段执行：写入 → blur → 回读验证，产出 filled/failed 项（adhoc 字段标 source）。
 *  T43：值带「|」候选链时逐候选尝试填充+回读，任一候选成功即 filled；全部失败取末次原因。 */
async function fillAndVerify(
  field: ParsedField,
  input: string,
  fieldId: string,
  adhoc: boolean,
  anchors: RowAnchors,
  opts: FillOptions,
  schoolNames?: string[],
): Promise<ReportItem> {
  const source = adhoc ? { source: 'adhoc' as const } : {};
  if (schoolNames?.length && field.control.type === 'search_select') {
    return fillAndVerifyOnce(field, input, fieldId, adhoc, anchors,
      opts.job51 ? { candidates: schoolNames, shouldStop: opts.shouldStop } : undefined,
      { names: schoolNames, shouldStop: opts.shouldStop });
  }
  const candidates = opts.job51 && field.control.type === 'textarea' ? [input] : splitValueCandidates(input);
  if (opts.job51 && ['panel_select', 'date_panel', 'region_cascade', 'search_select'].includes(field.control.type)) {
    return fillAndVerifyOnce(field, input, fieldId, adhoc, anchors, { candidates, shouldStop: opts.shouldStop });
  }
  let last: ReportItem | null = null;
  for (const candidate of candidates) {
    const item = await fillAndVerifyOnce(field, candidate, fieldId, adhoc, anchors);
    if (item.status === 'filled' && item.verified) return item;
    last = item;
  }
  return last ?? {
    field_id: fieldId,
    status: 'failed',
    verified: false,
    ...source,
    reason: '控件定位或写入失败',
    error_code: 'fill_failed',
  };
}

/** 单候选一次尝试：写入 → blur → 回读验证 */
async function fillAndVerifyOnce(
  field: ParsedField,
  input: string,
  fieldId: string,
  adhoc: boolean,
  anchors: RowAnchors,
  job51?: { candidates: string[]; shouldStop?: () => boolean },
  school?: { names: string[]; shouldStop?: () => boolean },
): Promise<ReportItem> {
  const source = adhoc ? { source: 'adhoc' as const } : {};
  const rowAnchor = anchors.get(fieldId) ?? null;
  let ok = false;
  let failReason: string | null = null;
  try {
    if (job51 && field.control.type === 'panel_select') {
      const category = field.control.constraints?.job51Category;
      input = typeof category === 'string'
        ? await fillJob51Category(panelAnchor(field, rowAnchor), category, input, job51.shouldStop)
        : await selectFromSinglePopup(panelAnchor(field, rowAnchor), job51.candidates, job51.shouldStop);
      ok = true;
    } else if (job51 && field.control.type === 'search_select') {
      input = await fillJob51Suggestion(panelAnchor(field, rowAnchor), job51.candidates, job51.shouldStop, !!school);
      ok = true;
    } else if (school && field.control.type === 'search_select') {
      input = await fillSchoolAutocomplete(panelAnchor(field, rowAnchor), school.names, school.shouldStop);
      ok = true;
    } else if (job51 && field.control.type === 'date_panel') {
      ok = await fillJob51Date(panelAnchor(field, rowAnchor), input, job51.shouldStop);
    } else if (job51 && field.control.type === 'region_cascade') {
      input = await fillJob51Region(panelAnchor(field, rowAnchor), input, job51.shouldStop);
      ok = true;
    } else {
      ok = await fillByControlType(field.control, field, input, rowAnchor);
    }
  } catch (e) {
    // panel 驱动失败以 Error 抛出（含 data-role 上下文），转为 failed 并透传原因
    ok = false;
    failReason = e instanceof Error ? e.message : String(e);
  }
  if (!ok) {
    return {
      field_id: fieldId,
      status: 'failed',
      verified: false,
      ...source,
      reason: failReason ?? '控件定位或写入失败',
      error_code: 'fill_failed',
    };
  }
  // T10：panel 型字段 blur+回读用「锚定定位一次」的同一行 input——native blurControl/
  // readBackNative（drivers/native.ts，不在本次改动范围）只认裸 locator，位置路径错位时
  // 会按旧路径读回别的节点（填 A 读 B）。panel 型断言对象恒为行 input 的 value，回读行为
  // 与 readBackNative 的 input 分支一致（trim 后空 → null）；定位失败按回读为空处理（诚实 failed）。
  let readBack: string | null = null;
  if (PANEL_CONTROL_TYPES.has(field.control.type)) {
    try {
      const el = locateInputAnchored(panelAnchor(field, rowAnchor), document);
      try {
        el.blur?.();
      } catch {
        // blur 失败不影响回读（native blurControl 同语义）
      }
      const actual = (el.value ?? '').trim();
      readBack = actual === '' ? null : actual;
    } catch {
      readBack = null;
    }
  } else {
    // 回读阶段同款行锚核对；漂移且找不回时按回读为空处理（该字段如实 failed，不中断其余字段）
    let target: HTMLElement | null | undefined;
    try {
      target = nativeTarget(field, rowAnchor);
    } catch {
      target = null;
    }
    await blurControl(field.locator, target);
    readBack = await readBackNative(field.control, field.locator, target);
  }
  const verified = job51 && field.control.type === 'region_cascade'
    ? verifyJob51Region(input, readBack ?? '')
    : verifyReadBack(field.control, input, readBack);
  if (verified) {
    return { field_id: fieldId, status: 'filled', verified: true, ...source };
  }
  return {
    field_id: fieldId,
    status: 'failed',
    verified: false,
    ...source,
    reason: `回读值与目标不一致（目标「${input}」/ 回读「${readBack ?? '空'}」）`,
    error_code: 'verify_mismatch',
  };
}

/** 跳过判定（用户取消 / 已有值保护），返回 reason 或 null（不跳过） */
function skipReason(field: ParsedField | undefined, fieldId: string, opts: FillOptions): string | null {
  if (!field) return null; // 由调用方按 stale 处理
  if (!opts.selected.has(fieldId)) return '用户取消勾选';
  const hasValue = field.current_value !== null && field.current_value !== '';
  if (opts.skipNonEmpty && hasValue && !opts.overrides.has(fieldId)) return '已有值，默认不覆盖';
  return null;
}

export async function executeFill(
  descriptors: ParsedField[],
  results: ResolveResultItem[],
  opts: FillOptions,
): Promise<ReportItem[]> {
  const byId = new Map(descriptors.map((d) => [d.fieldId, d]));
  const items: ReportItem[] = [];
  // 本次执行中出现过的 field_id（resolved 或 adhoc），防止同一字段重复填
  const handled = new Set<string>();
  // T46：填充开始时（DOM 与刚解析的 locator 一致）为各字段记录行锚——上游选择让站点插入条件字段后，
  // 其后字段的旧位置路径会指到别的字段；执行期每一步定位据此核对/找回（见 drivers/rowAnchor）
  const anchors: RowAnchors = new Map(descriptors.map((d) => [d.fieldId, captureRowAnchor(d.locator, document)]));

  for (const result of results) {
    if (opts.shouldStop?.()) break;
    if (result.status !== 'resolved' || !result.value) continue; // 只有 resolved 字段参与执行
    const field = byId.get(result.field_id);
    handled.add(result.field_id);

    if (!field) {
      items.push({ field_id: result.field_id, status: 'stale', reason: '执行时字段已从 DOM 消失' });
      if (opts.stopOnFailure) return items;
      continue;
    }
    const skip = skipReason(field, result.field_id, opts);
    if (skip) {
      items.push({ field_id: result.field_id, status: 'skipped', reason: skip });
      if (opts.stopOnFailure) return items;
      continue;
    }
    const outcome = await fillAndVerify(field, valueToInputString(result.value), result.field_id, false, anchors, opts, result.value.schoolNames);
    items.push(outcome);
    if (opts.stopOnFailure && (outcome.status !== 'filled' || !outcome.verified)) return items;
  }

  // P2.3：现场补录「仅本次」字段——不走 resolve 结果，直接填充并同样回读验证
  for (const [fieldId, raw] of opts.adhocValues ?? []) {
    if (opts.shouldStop?.()) break;
    const value = (raw ?? '').toString();
    if (!value || handled.has(fieldId)) continue;
    handled.add(fieldId);
    const field = byId.get(fieldId);

    if (!field) {
      items.push({ field_id: fieldId, status: 'stale', reason: '执行时字段已从 DOM 消失' });
      continue;
    }
    const skip = skipReason(field, fieldId, opts);
    if (skip) {
      items.push({ field_id: fieldId, status: 'skipped', reason: skip });
      continue;
    }
    items.push(await fillAndVerify(field, value, fieldId, true, anchors, opts));
  }

  return items;
}
