// 通用解析器（generic parser）—— docs/pipeline-spec.md §2。
// P2.1：仅解析，不做任何网络请求；只操作传入的 Document，DOM-only，便于 jsdom 冒烟测试。
//
// 规则优先级（§2，从高到低）：
// 1. label 关联：label[for=id] > 包裹式 label > aria-labelledby / aria-label
// 2. 表格分组：表格行首 th 作为字段名；fieldset legend 作为分组/section 候选
// 3. 属性回退：name / id（驼峰/下划线还原）> placeholder > title
// 4. 选项枚举：select 的 option 列表；radio/checkbox 组的公用祖先文本作为组标签
// 5. 必填判定：required / aria-required（高置信）；红星 / required 类名（低置信）
// 6. 分组发现：同结构兄弟容器（相似字段块）→ 重复组
// 7. T15 表单即组：可见 .el-form 一个组（g-form-N，文档序 1 起）；重复组（规则 6，条目级）优先，
//    form 外字段不归组；groupId 不参与 form_revision 哈希（只含 locator/label/type）
// 8. T30 日期重复去重：.apply-form-date-now 同一日期包装内裸 input（__ipt 废节点）与可用
//    .el-date-editor input 同存时只收 editor input；无可用 editor 时保留裸 input（兼容）。
//    行内控件计数（重复组 / form-item label）同口径去重，唯一真实控件获得行 label
//
// 红线（AGENTS.md 第 1 节）：
// - 不读取 password / hidden / 按钮类控件；不读取 disabled；不读取疑似验证码字段
// - locator 只留在本地返回值里，本解析器不做任何上传

import type {
  ControlInfo,
  ControlType,
  FieldLocator,
  LabelSource,
  ParsedField,
  ParseStats,
  ParseSummary,
  RequiredConfidence,
  SelectOption,
} from './types';

const PARSER_VERSION = 'generic-v1';

/** 红线：这些 input 类型一律不解析（hidden/password/按钮类） */
const EXCLUDED_INPUT_TYPES = new Set(['hidden', 'password', 'submit', 'button', 'reset', 'image']);
const CAPTCHA_RE = /(captcha|verif?y[-_]?code|验证码)/i;
const STAR_RE = /[*＊✱]/;
const REQUIRED_CLASS_RE = /(?:^|\s)(?:is-)?required(?:\s|$)/;
const GENERIC_PLACEHOLDER_LABEL_RE = /^(?:请选择|请输入|请填写|请按照要求填写)$/;

const DOC_POSITION_FOLLOWING = 4;
const DOC_POSITION_PRECEDING = 2;

/** P4.1 自定义控件 data-role 约定 → 控件类型（P4.2 起 Element Plus 结构特征优先于本表，见 detectCustomControlType）；
 *  P4.3 增 autocomplete → search_select（真站 el-input--suffix 变体无 .el-autocomplete 包裹时的夹具约定） */
const PANEL_DATA_ROLE_MAP: Record<string, ControlType> = {
  'panel-select': 'panel_select',
  cascader: 'region_cascade',
  'date-panel': 'date_panel',
  autocomplete: 'search_select',
};

interface ControlUnit {
  kind: 'control' | 'group';
  type: ControlType;
  /** 组字段时为第一个成员；单控件时为控件本身 */
  el: HTMLElement;
  /** 组成员（radio / checkbox-group），单控件为空 */
  members?: HTMLInputElement[];
  /** 组成员 → 选项文案 */
  memberLabels?: Map<HTMLInputElement, string>;
  name: string;
  /** 组标签来源（fieldset legend / 公用祖先标题），用于 source 标记 */
  groupLabelSource?: LabelSource;
  /** 组标签原始元素（红星/类名必填启发式用） */
  groupLabelEl?: Element | null;
}

interface RepeatMatch {
  parent: Element;
  items: Element[];
}

export interface ParseOptions {
  /**
   * 是否做可见性过滤（getClientRects）。真实浏览器默认开；
   * jsdom 无布局实现恒返回空，冒烟测试需显式关掉。
   */
  visibilityCheck?: boolean;
}

/** 单个编辑区已核对的行。只读取目标控件，定位器仍以完整文档为基准。 */
export function parseFormRows(
  doc: Document, rows: Map<HTMLElement, { label: string; required: boolean; region?: boolean; category?: string; selector?: string }>, section: string, groupId?: string,
): ParseSummary {
  const controls = [...rows.keys()].filter((el) => isEligibleControl(el) && el.isConnected && el.ownerDocument === doc);
  const fields = buildUnits(controls).map((unit, i) => {
    const row = rows.get(unit.el)!;
    if (row.region) unit.type = 'region_cascade';
    if (row.category) unit.type = 'panel_select';
    const field = buildField(doc, unit, i, new Map(), new Map(), row.label);
    field.section = section;
    if (row.category) {
      field.control.constraints = { ...field.control.constraints, job51Category: row.category };
    }
    if (groupId) field.groupId = groupId;
    if (row.required && !field.control.required) {
      field.control.required = true;
      field.control.requiredConfidence = 'low';
    }
    if (row.selector) field.locator.selector = row.selector;
    if (!isUniqueSelector(doc, field.locator.selector, unit.el)) {
      throw new Error('字段定位不唯一，请重新解析');
    }
    return field;
  });
  return {
    url: safeUrl(doc), title: doc.title, parsedAt: Date.now(), parserVersion: PARSER_VERSION,
    formRevision: computeFormRevision(fields), fields, stats: computeStats(fields),
  };
}

export function parseGenericForm(doc: Document, options: ParseOptions = {}): ParseSummary {
  const visibilityCheck = options.visibilityCheck ?? true;

  const controls = collectControls(doc, visibilityCheck);
  const units = buildUnits(controls);
  const repeatMap = findRepeatGroups(doc);
  const formGroups = buildFormGroups(doc, visibilityCheck); // T15：可见 .el-form 即组
  const fields = filterGenericPlaceholderFields(units.map((unit, index) => buildField(doc, unit, index, repeatMap, formGroups)));
  const stats = computeStats(fields);
  const formRevision = computeFormRevision(fields);

  return {
    url: safeUrl(doc),
    title: doc.title ?? '',
    parsedAt: Date.now(),
    parserVersion: PARSER_VERSION,
    formRevision,
    stats,
    fields,
  };
}

function filterGenericPlaceholderFields(fields: ParsedField[]): ParsedField[] {
  return fields
    .filter((field) => !(field.labelSource === 'placeholder' && GENERIC_PLACEHOLDER_LABEL_RE.test(field.label)))
    .map((field, index) => ({ ...field, fieldId: `f_${String(index + 1).padStart(4, '0')}` }));
}

function safeUrl(doc: Document): string {
  try {
    return doc.location?.href ?? '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// 控件收集
// ---------------------------------------------------------------------------

function isEligibleControl(el: Element): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    const type = (input.getAttribute('type') ?? 'text').toLowerCase();
    if (EXCLUDED_INPUT_TYPES.has(type)) return false; // 红线：hidden/password/按钮类
  }
  if (el.hasAttribute('disabled')) return false; // 红线：disabled 不读
  const captchaKey = `${el.getAttribute('name') ?? ''} ${el.getAttribute('id') ?? ''} ${el.getAttribute('aria-label') ?? ''}`;
  if (CAPTCHA_RE.test(captchaKey)) return false; // 红线：疑似验证码不读
  return true;
}

/** 资格过滤后的候选控件（input/select/textarea 过 isEligibleControl；visibilityCheck 开启时再滤不可见）。
 *  T30 去重在本清单之上进行——「可用 editor input」由本清单成员资格定义。 */
function eligibleControls(root: Element | Document, visibilityCheck: boolean): HTMLElement[] {
  const out: HTMLElement[] = [];
  root.querySelectorAll('input, select, textarea').forEach((raw) => {
    if (!isEligibleControl(raw)) return;
    const el = raw as HTMLElement;
    if (visibilityCheck && typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return;
    out.push(el);
  });
  return out;
}

function collectControls(doc: Document, visibilityCheck: boolean): HTMLElement[] {
  const candidates = eligibleControls(doc, visibilityCheck);
  // T30：.apply-form-date-now 裸 input 与真实 editor input 同存时只收 editor input（重复去重）；
  // 去重在可见性过滤之后——可见裸 input 不被「不可见的 editor input」抑制
  return candidates.filter((el) => !isDuplicateDateNowBareInput(el, candidates));
}

/**
 * T30 日期重复去重：站点「带至今快捷」的通用日期控件（.apply-form-date-now，T29 校准）
 * 同一 form-item 会渲染两个可见 input——外层 .apply-form-date-now__ipt 的裸 input（废节点）
 * 与 .el-date-editor 内真实编辑器 input。裸 input（在 .apply-form-date-now 包装内、但不在
 * .el-date-editor 内）与可用 editor input 同存时是重复废节点 → 抑制；同一日期包装内确无
 * 可用 editor input（无 editor / editor input 被 disabled 等资格过滤）时保留裸 input
 * （T29 兼容：input0 变体无 editor 祖先，裸控件即唯一可用目标）。
 * 入参 candidates 已过 isEligibleControl（collectControls 语义下还过了可见性过滤），
 * 「可用」由该前置过滤保证。editor input 的 .apply-form-date-now 包装必须与裸 input 的
 * 是同一个（other.closest === wrapper），防嵌套日期包装（内层包装的 editor）误抑制外层裸 input。
 */
function isDuplicateDateNowBareInput(el: HTMLElement, candidates: HTMLElement[]): boolean {
  try {
    if (closestMatches(el, '.el-date-editor')) return false; // 真实 editor input 不抑制
    const wrapper = el.closest('.apply-form-date-now');
    if (!wrapper) return false; // 不在日期包装内，与本规则无关
    // 同一日期包装内存在真实 editor input → 裸 input 重复
    return candidates.some((other) => {
      if (other === el) return false;
      if (other.closest('.apply-form-date-now') !== wrapper) return false; // 防嵌套包装误抑制
      const editor = other.closest('.el-date-editor');
      return editor !== null && wrapper.contains(editor);
    });
  } catch {
    return false;
  }
}

/** T30：资格过滤 + 日期重复去重后的控件计数（不做可见性判定——jsdom 无布局，语义同旧实现）。
 *  重复组发现（§2.6）与 resolveLabel 规则 2b 的「行内控件数」共用此口径：
 *  .apply-form-date-now 双 input 行只数真实 editor input，唯一真实控件获得行 label
 *  （否则 label 退化为 placeholder，真站场景在工作卡误匹配 internship.end_date）。 */
function countEligibleControls(container: Element): number {
  const candidates = eligibleControls(container, false);
  return candidates.filter((el) => !isDuplicateDateNowBareInput(el, candidates)).length;
}

// ---------------------------------------------------------------------------
// 逻辑字段单元：radio/checkbox 同名成员归并为一组，其余单控件一个单元
// ---------------------------------------------------------------------------

/** closest 选择器命中（选择器非法时视为未命中） */
function closestMatches(el: Element, selector: string): boolean {
  try {
    return el.closest(selector) !== null;
  } catch {
    return false;
  }
}

/**
 * 自定义控件类型识别。
 * 识别序（fill/executor 的映射以此为准，control.type 分派 panel 驱动）：
 * 1. P4.2 Element Plus 结构特征（真站校准，docs/pipeline-spec.md §4；优先级高于 data-role）：
 *    input 上溯 .el-select → panel_select；上溯 .el-date-editor → date_panel；
 *    T29：上溯 .apply-form-date-now → date_panel（站点「带至今快捷」的通用日期控件——
 *    其 input0 变体无 .el-date-editor 祖先，防 readonly 回退误判 panel_select）；
 *    上溯 .s-cascader（或行 .el-form-item 内含 .s-cascader）→ region_cascade；
 *    P4.3（笔记 §6/§7）：input 上溯 .el-autocomplete → search_select（Element Plus autocomplete，
 *    如学习经历「学校名称」——键入后弹出 .el-autocomplete-suggestion 建议面板）；
 * 2. data-role 属性（P4.1 夹具约定）：panel-select→panel_select、cascader→region_cascade、
 *    date-panel→date_panel、autocomplete→search_select（P4.3：真站为 el-input--suffix 变体、
 *    无 .el-autocomplete 包裹时由夹具/站点在 input 上显式标注）；
 * 3. 回退启发：input[readonly] 或 aria-readonly="true" —— 日期类输入→date_panel，
 *    文本类输入→panel_select（智联下拉/级联外观一致，级联无法凭外观识别，必须显式特征）。
 * 以上均未命中的其他 data-role 值不属于本约定，返回 null 走原生识别。
 */
export function detectCustomControlType(input: HTMLInputElement): ControlType | null {
  // 1) Element Plus 结构特征（真站校准，优先级高于 data-role）
  if (closestMatches(input, '.el-select')) return 'panel_select';
  if (closestMatches(input, '.apply-form-date-now')) return 'date_panel'; // T29：站点带至今快捷的日期控件（input0 无 editor 祖先也命中，防 panel_select 误判）
  if (closestMatches(input, '.el-date-editor')) return 'date_panel';
  if (closestMatches(input, '.el-autocomplete')) return 'search_select'; // P4.3 autocomplete（学校名称等）
  if (closestMatches(input, '.s-cascader')) return 'region_cascade';
  const row = input.closest('.el-form-item');
  // 行含级联组件（触发器未被包裹 / 真站智联变体：readonly input + 空 .s-region 挂载点，
  // s-cascader 弹层 teleport 到 body——2026-11-02 真站籍贯/现居住城市实测）
  if (row && (row.querySelector('.s-cascader') || row.querySelector('.s-region'))) return 'region_cascade';
  // 2) data-role 约定（P4.1 夹具兼容）
  const role = (input.getAttribute('data-role') ?? '').trim().toLowerCase();
  if (role) {
    return PANEL_DATA_ROLE_MAP[role] ?? null;
  }
  const readonlyLike = input.hasAttribute('readonly') || input.getAttribute('aria-readonly') === 'true';
  if (!readonlyLike) return null;
  const t = (input.getAttribute('type') ?? 'text').toLowerCase();
  if (t === 'date' || t === 'time' || t === 'month' || t === 'datetime-local') return 'date_panel';
  if (t === 'text' || t === '') return 'panel_select';
  return null; // radio/checkbox/file 等不走自定义控件启发
}

/**
 * T11 月份日期变体判定（docs/pipeline-spec.md §4；T29 收窄判据，
 * 细节见函数体内注释）。命中时 control.type 仍为 date_panel，仅新增
 * control.constraints.month_only = true（fill/回读按年月等价处理，
 * drivers/panel.ts fillZhaopinMonthDate/monthEquivalent）。
 */
function isMonthOnlyDate(el: Element): boolean {
  // T29（2026-11-11 中国航空集团站实测）：.apply-form-date-now 前缀是站点「带至今快捷
  // 的通用日期控件」名（完整日期面板 job_date_end 实证，站点校验拒绝缺日值），不再单独
  // 构成 month 变体证据。判定以 Element Plus 编辑器修饰类为准：
  // - .el-date-editor 带 --month → month 变体（T11 原证据 2）；
  // - 带 --date → 完整日期变体（T29 新证据，明确排除）；
  // - editor 无变体修饰类时维持 T11 旧证据（apply-form-date-now 包裹——CC120896810
  //   合同起止时间实测场景，防回归）；
  // - 无 .el-date-editor 祖先的裸 input 不判 month（本站 input0 废节点场景）。
  try {
    const editor = el.closest('.el-date-editor');
    if (!editor) return false;
    const cls = typeof (editor as HTMLElement).className === 'string' ? (editor as HTMLElement).className : '';
    if (/(?:^|\s)\S*--month(?:\s|$)/.test(cls)) return true;
    if (/(?:^|\s)\S*--date(?:\s|$)/.test(cls)) return false;
    return closestMatches(el, '.apply-form-date-now');
  } catch {
    return false;
  }
}

function inputControlType(input: HTMLInputElement): ControlType {
  // P4.1：自定义控件识别放在现有识别最前（任务书），命中即不落入原生 type 推断
  const custom = detectCustomControlType(input);
  if (custom) return custom;
  const t = (input.getAttribute('type') ?? 'text').toLowerCase();
  switch (t) {
    case 'text':
    case 'email':
    case 'tel':
    case 'url':
    case 'number':
    case 'date':
    case 'time':
    case 'month':
    case 'datetime-local':
    case 'file':
    case 'checkbox':
    case 'radio':
      return t;
    default:
      return 'text'; // search/range/color 等 → text 兜底
  }
}

function buildUnits(controls: HTMLElement[]): ControlUnit[] {
  const radioGroups = new Map<string, HTMLInputElement[]>();
  const checkboxGroups = new Map<string, HTMLInputElement[]>();
  const singles: ControlUnit[] = [];

  for (const el of controls) {
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const input = el as HTMLInputElement;
      const type = inputControlType(input);
      if (type === 'radio') {
        if (input.name) {
          pushToMap(radioGroups, input.name, input);
        } else {
          singles.push(makeGroupUnit('radio', [input]));
        }
        continue;
      }
      if (type === 'checkbox') {
        if (input.name) {
          pushToMap(checkboxGroups, input.name, input);
        } else {
          singles.push(makeSingleUnit('checkbox', input));
        }
        continue;
      }
      singles.push(makeSingleUnit(type, input));
      continue;
    }
    if (tag === 'SELECT') {
      const select = el as HTMLSelectElement;
      const type: ControlType = select.hasAttribute('multiple') ? 'select-multiple' : 'select';
      singles.push(makeSingleUnit(type, el));
      continue;
    }
    singles.push(makeSingleUnit('textarea', el));
  }

  const units: ControlUnit[] = [...singles];
  for (const members of radioGroups.values()) {
    units.push(makeGroupUnit('radio', members));
  }
  for (const members of checkboxGroups.values()) {
    if (members.length >= 2) {
      units.push(makeGroupUnit('checkbox-group', members));
    } else {
      // 单个有名 checkbox → 独立勾选框
      units.push(makeSingleUnit('checkbox', members[0]));
    }
  }

  units.sort((a, b) => docCompare(a.el, b.el));
  return units;
}

function pushToMap(map: Map<string, HTMLInputElement[]>, key: string, el: HTMLInputElement): void {
  const list = map.get(key);
  if (list) list.push(el);
  else map.set(key, [el]);
}

function makeSingleUnit(type: ControlType, el: HTMLElement): ControlUnit {
  return { kind: 'control', type, el, name: (el as HTMLInputElement).name || '' };
}

function makeGroupUnit(type: ControlType, members: HTMLInputElement[]): ControlUnit {
  const sorted = [...members].sort(docCompare);
  return {
    kind: 'group',
    type,
    el: sorted[0],
    members: sorted,
    memberLabels: new Map(),
    name: sorted[0].name || '',
  };
}

function docCompare(a: Element, b: Element): number {
  const pos = a.compareDocumentPosition(b);
  if (pos & DOC_POSITION_FOLLOWING) return -1;
  if (pos & DOC_POSITION_PRECEDING) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// 标签解析（§2 规则 1/2/3）
// ---------------------------------------------------------------------------

function cleanLabel(text: string): string {
  return text
    .replace(STAR_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function humanize(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/[_\-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

interface LabelResult {
  text: string;
  source: LabelSource;
  el: Element | null;
}

function resolveLabel(doc: Document, el: HTMLElement): LabelResult {
  // 1a. label[for=id] 精确关联
  if (el.id) {
    const lbl = doc.querySelector(`label[for="${attrEscape(el.id)}"]`);
    const text = lbl ? cleanLabel(lbl.textContent ?? '') : '';
    if (text) return { text, source: 'label-for', el: lbl };
  }
  // 1b. 包裹式 label
  const wrap = el.closest('label');
  if (wrap) {
    const text = cleanLabel(wrap.textContent ?? '');
    if (text) return { text, source: 'label-wrap', el: wrap };
  }
  // 1c. aria-labelledby / aria-label
  const labelledby = el.getAttribute('aria-labelledby');
  if (labelledby) {
    const text = cleanLabel(
      labelledby
        .split(/\s+/)
        .map((id) => doc.getElementById(id)?.textContent ?? '')
        .join(' '),
    );
    if (text) return { text, source: 'aria-labelledby', el: null };
  }
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) {
    const text = cleanLabel(ariaLabel);
    if (text) return { text, source: 'aria-label', el: null };
  }
  // 2a. 表格行首 th
  const th = tableThLabel(el);
  if (th) return th;
  // 2b. Element Plus 表单项标签（真站校准 2026-11-02：智联 label[for] 带 id 但 input 无 id，
  //     label-for 断链退化到 placeholder「请按照要求填写」；行内只有一个控件时才启用，避免单标签多控件误归。
  //     T30：控件数走 countEligibleControls 口径（资格过滤 + 日期重复去重，无可见性语义）——
  //     .apply-form-date-now 双 input 行只数真实 editor input，唯一真实控件获得行 label；
  //     否则 label 退化为 placeholder「请选择您实习单位的离职时间」，在工作卡误匹配 internship.end_date）
  const formItem = el.closest('.el-form-item');
  if (formItem && countEligibleControls(formItem) === 1) {
    const itemLabel = formItem.querySelector('.el-form-item__label');
    const text = itemLabel ? cleanLabel(itemLabel.textContent ?? '') : '';
    if (text) return { text, source: 'form-item-label', el: itemLabel };
  }
  // 3. name / id / placeholder / title 回退
  const name = (el as HTMLInputElement).name || '';
  if (name) return { text: humanize(name), source: 'name', el: null };
  if (el.id) return { text: humanize(el.id), source: 'id', el: null };
  const placeholder = el.getAttribute('placeholder');
  if (placeholder) {
    const text = cleanLabel(placeholder);
    if (text) return { text, source: 'placeholder', el: null };
  }
  const title = el.getAttribute('title');
  if (title) {
    const text = cleanLabel(title);
    if (text) return { text, source: 'title', el: null };
  }
  return { text: '', source: 'none', el: null };
}

function tableThLabel(el: HTMLElement): LabelResult | null {
  const cell = el.closest('td');
  if (!cell) return null;
  const row = cell.parentElement;
  if (!row || row.tagName !== 'TR') return null;
  const th = row.querySelector('th');
  if (!th) return null;
  const text = cleanLabel(th.textContent ?? '');
  if (!text) return null;
  return { text, source: 'table-th', el: th };
}

/** §2.4：radio/checkbox 组的公用祖先文本（legend / 组标题 / 标题标签） */
function findGroupLabel(
  members: HTMLInputElement[],
  optionTexts: string[],
): { text: string; source: LabelSource; el: Element } | null {
  let ancestor: Element | null = commonAncestor(members[0], members[members.length - 1]);
  for (let hop = 0; ancestor && hop < 4; hop += 1) {
    if (ancestor.tagName === 'FIELDSET') {
      for (const child of Array.from(ancestor.children)) {
        if (child.tagName === 'LEGEND') {
          const text = cleanLabel(child.textContent ?? '');
          if (text) return { text, source: 'fieldset-legend', el: child };
        }
      }
    }
    for (const child of Array.from(ancestor.children)) {
      const cls = typeof (child as HTMLElement).className === 'string' ? (child as HTMLElement).className : '';
      const isTitle =
        cls.includes('group-title') ||
        cls.includes('group-label') ||
        child.hasAttribute('data-group-title') ||
        /^H[1-6]$/.test(child.tagName);
      if (!isTitle) continue;
      const text = cleanLabel(child.textContent ?? '');
      if (text && text.length <= 40 && !optionTexts.some((o) => o && (o === text || text.includes(o)))) {
        return { text, source: 'group-ancestor', el: child };
      }
    }
    ancestor = ancestor.parentElement;
  }
  return null;
}

function commonAncestor(a: Element, b: Element): Element | null {
  const ancestors = new Set<Element>();
  let cur: Element | null = a;
  while (cur) {
    ancestors.add(cur);
    cur = cur.parentElement;
  }
  cur = b;
  while (cur) {
    if (ancestors.has(cur)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

/** 组成员的选项文案：包裹 label > label[for] > 相邻文本 > value */
function memberOptionLabel(doc: Document, input: HTMLInputElement): string {
  const wrap = input.closest('label');
  if (wrap) {
    const text = cleanLabel(wrap.textContent ?? '');
    if (text) return text;
  }
  if (input.id) {
    const lbl = doc.querySelector(`label[for="${attrEscape(input.id)}"]`);
    const text = lbl ? cleanLabel(lbl.textContent ?? '') : '';
    if (text) return text;
  }
  const adjacent = adjacentText(input);
  if (adjacent) return adjacent;
  return cleanLabel(input.value);
}

function adjacentText(input: HTMLInputElement): string {
  const parts: string[] = [];
  let node: Node | null = input.previousSibling;
  while (node && node.nodeType === 3) {
    parts.unshift(node.textContent ?? '');
    node = node.previousSibling;
  }
  if (parts.join('').trim() === '') {
    parts.length = 0;
    node = input.nextSibling;
    while (node && node.nodeType === 3) {
      parts.push(node.textContent ?? '');
      node = node.nextSibling;
    }
  }
  return cleanLabel(parts.join(' '));
}

// ---------------------------------------------------------------------------
// 必填判定（§2.5）
// ---------------------------------------------------------------------------

interface RequiredResult {
  required: boolean;
  confidence?: RequiredConfidence;
}

function resolveRequired(unit: ControlUnit, labelEl: Element | null, groupEl: Element | null): RequiredResult {
  const elements: HTMLInputElement[] =
    unit.kind === 'group' ? (unit.members ?? []) : [unit.el as HTMLInputElement];

  // 高置信：required / aria-required
  const attrRequired = elements.some(
    (el) => el.required === true || el.getAttribute('aria-required') === 'true',
  );
  if (attrRequired) return { required: true, confidence: 'high' };

  // 低置信：label / 组标题里的红星
  const rawTexts: string[] = [];
  if (labelEl) rawTexts.push(labelEl.textContent ?? '');
  if (groupEl) rawTexts.push(groupEl.textContent ?? '');
  if (rawTexts.some((t) => STAR_RE.test(t))) return { required: true, confidence: 'low' };

  // 低置信：required 类名启发式（label / 组标题 / 控件最近行容器）
  const classCandidates: Element[] = [];
  if (labelEl) classCandidates.push(labelEl);
  if (groupEl) classCandidates.push(groupEl);
  classCandidates.push(unit.el);
  const row = unit.el.closest('.form-row, .field, .form-group, .form-item');
  if (row) classCandidates.push(row);
  for (const cand of classCandidates) {
    const cls = typeof (cand as HTMLElement).className === 'string' ? (cand as HTMLElement).className : '';
    if (REQUIRED_CLASS_RE.test(cls)) return { required: true, confidence: 'low' };
  }

  return { required: false };
}

// ---------------------------------------------------------------------------
// 当前值（已有值识别，默认只填空字段的保护基础）
// ---------------------------------------------------------------------------

function currentValue(unit: ControlUnit): string | null {
  if (unit.kind === 'group') {
    const checked = (unit.members ?? []).filter((m) => m.checked);
    if (!checked.length) return null;
    return checked.map((m) => unit.memberLabels?.get(m) ?? m.value).join('、');
  }
  const el = unit.el;
  if (unit.type === 'select' || unit.type === 'select-multiple') {
    const select = el as HTMLSelectElement;
    const selected = Array.from(select.options).filter((o) => o.selected);
    if (!selected.length) return null;
    if (unit.type === 'select') {
      const opt = selected[0];
      if (opt.value === '') return null; // 占位 option（请选择）不算已有值
      return (opt.text ?? '').trim();
    }
    const labels = selected.filter((o) => o.value !== '').map((o) => (o.text ?? '').trim());
    return labels.length ? labels.join('、') : null;
  }
  if (unit.type === 'checkbox') {
    return (el as HTMLInputElement).checked ? '已勾选' : null;
  }
  const value = (el as HTMLInputElement | HTMLTextAreaElement).value ?? '';
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

// ---------------------------------------------------------------------------
// 选项枚举（§2.4）
// ---------------------------------------------------------------------------

function selectOptions(select: HTMLSelectElement): SelectOption[] {
  return Array.from(select.options).map((o) => ({ value: o.value, label: (o.text ?? '').trim() }));
}

// ---------------------------------------------------------------------------
// locator（§1：稳定性优先 data-* > id > aria > 结构路径；只留本地）
// ---------------------------------------------------------------------------

function attrEscape(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function idSelector(id: string): string {
  const cssApi = typeof CSS !== 'undefined' ? CSS : undefined;
  if (cssApi && typeof cssApi.escape === 'function') return `#${cssApi.escape(id)}`;
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id)) return `#${id}`;
  return `[id="${attrEscape(id)}"]`;
}

function isUniqueSelector(doc: Document, selector: string, el: Element): boolean {
  try {
    const list = doc.querySelectorAll(selector);
    return list.length === 1 && list[0] === el;
  } catch {
    return false;
  }
}

function buildLocator(doc: Document, el: HTMLElement): FieldLocator {
  const tag = el.tagName.toLowerCase();
  const done = (selector: string): FieldLocator => ({
    strategy: 'css',
    selector,
    framePath: [],
    shadowHosts: [],
  });

  // data-* 优先
  const preferred = ['data-testid', 'data-field', 'data-name', 'data-qa', 'data-test'];
  const dataAttrs = el
    .getAttributeNames()
    .filter((n) => n.startsWith('data-') && n !== 'data-wxt')
    .sort((a, b) => {
      const ia = preferred.indexOf(a);
      const ib = preferred.indexOf(b);
      return (ia === -1 ? preferred.length : ia) - (ib === -1 ? preferred.length : ib);
    });
  for (const attr of dataAttrs) {
    const selector = `${tag}[${attr}="${attrEscape(el.getAttribute(attr) ?? '')}"]`;
    if (isUniqueSelector(doc, selector, el)) return done(selector);
  }

  // id
  if (el.id && isUniqueSelector(doc, idSelector(el.id), el)) return done(idSelector(el.id));

  // name（组内成员补 value 保证唯一）
  const name = (el as HTMLInputElement).name || '';
  if (name) {
    const byName = `${tag}[name="${attrEscape(name)}"]`;
    if (isUniqueSelector(doc, byName, el)) return done(byName);
    const value = (el as HTMLInputElement).value ?? '';
    if (value) {
      const byValue = `${tag}[name="${attrEscape(name)}"][value="${attrEscape(value)}"]`;
      if (isUniqueSelector(doc, byValue, el)) return done(byValue);
    }
  }

  // aria-label
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) {
    const selector = `${tag}[aria-label="${attrEscape(ariaLabel)}"]`;
    if (isUniqueSelector(doc, selector, el)) return done(selector);
  }

  // 结构路径兜底
  return done(positionalPath(el));
}

function positionalPath(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur.tagName !== 'BODY' && cur.tagName !== 'HTML' && parts.length < 8) {
    const node: Element = cur;
    const parent: Element | null = node.parentElement;
    if (!parent) break;
    const sameTag = Array.from(parent.children).filter((c: Element) => c.tagName === node.tagName);
    const idx = sameTag.indexOf(node) + 1;
    parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${idx})`);
    cur = parent;
  }
  return parts.length ? parts.join(' > ') : el.tagName.toLowerCase();
}

// ---------------------------------------------------------------------------
// 重复组发现（§2.6）：同结构兄弟容器，外层优先
// ---------------------------------------------------------------------------

function controlSignature(container: Element): string {
  const parts: string[] = [];
  container.querySelectorAll('input, select, textarea').forEach((raw) => {
    if (!isEligibleControl(raw)) return;
    const tag = raw.tagName.toLowerCase();
    let type: string;
    if (tag === 'input') {
      type = ((raw as HTMLInputElement).getAttribute('type') ?? 'text').toLowerCase();
    } else if (tag === 'select') {
      type = raw.hasAttribute('multiple') ? 'select-multiple' : 'select';
    } else {
      type = tag;
    }
    const token = ((raw as HTMLInputElement).name || raw.id || '').replace(/\d+/g, '#');
    parts.push(`${tag}:${type}:${token}`);
  });
  return parts.join('|');
}

function containerTitle(container: Element): string | null {
  for (const child of Array.from(container.children)) {
    const cls = typeof (child as HTMLElement).className === 'string' ? (child as HTMLElement).className : '';
    const isTitle =
      child.tagName === 'LEGEND' ||
      /^H[1-6]$/.test(child.tagName) ||
      cls.includes('group-title') ||
      child.hasAttribute('data-group-title');
    if (!isTitle) continue;
    const text = cleanLabel(child.textContent ?? '');
    if (text && text.length <= 40) return text;
  }
  return null;
}

function findRepeatGroups(doc: Document): Map<Element, { groupId: string; section?: string }> {
  const result = new Map<Element, { groupId: string; section?: string }>();
  const matches: RepeatMatch[] = [];

  doc.querySelectorAll('body *').forEach((parent) => {
    const children = Array.from(parent.children);
    if (children.length < 2) return;
    const items = children.filter((c) => countEligibleControls(c) >= 2);
    if (items.length < 2) return;
    const first = controlSignature(items[0]);
    if (!first) return;
    for (let i = 1; i < items.length; i += 1) {
      if (controlSignature(items[i]) !== first) return;
    }
    matches.push({ parent, items });
  });

  // 外层优先：若某个匹配的容器本身是另一匹配的 item，则丢弃内层匹配
  const kept = matches.filter((m) => !matches.some((other) => other !== m && other.items.includes(m.parent)));

  kept.forEach((match, n) => {
    match.items.forEach((item, i) => {
      const title = containerTitle(item) ?? containerTitle(match.parent);
      result.set(item, { groupId: `g${n + 1}-${i + 1}`, section: title ?? undefined });
    });
  });
  return result;
}

function ancestorRepeatInfo(
  el: Element,
  repeatMap: Map<Element, { groupId: string; section?: string }>,
): { groupId?: string; section?: string } {
  let cur: Element | null = el.parentElement;
  while (cur) {
    const hit = repeatMap.get(cur);
    if (hit) return hit;
    cur = cur.parentElement;
  }
  return {};
}

// ---------------------------------------------------------------------------
// T15 表单即组（docs/pipeline-spec.md：智联「添加/编辑」打开的多张 .el-form 做记录绑定）：
// 每个可见 .el-form 一个组（groupId = g-form-{序号}，文档序从 1 开始），同一 form 内的字段共享；
// 不属于任何 .el-form 的字段（原生页面）不归组（groupId 缺省）。
// 优先级：同构条目的重复组（g{n}-{i}，条目级绑定粒度）优先于表单组——条目组语义更细，
// 已有条目组的字段不再叠加表单组（zhaopin-like 夹具「添加」后仍为 g1-1/g1-2）。
// groupId 不参与 form_revision 哈希（computeFormRevision 只取 locator/label/type）。
// ---------------------------------------------------------------------------

/** 可见 .el-form → g-form-N（visibilityCheck 开启时不可见表单不占序号） */
function buildFormGroups(doc: Document, visibilityCheck: boolean): Map<Element, string> {
  const map = new Map<Element, string>();
  let n = 0;
  doc.querySelectorAll('.el-form').forEach((form) => {
    if (visibilityCheck && typeof form.getClientRects === 'function' && form.getClientRects().length === 0) return;
    n += 1;
    map.set(form, `g-form-${n}`);
  });
  return map;
}

/** 字段所属可见 .el-form 的组 id；不在任何（可见）.el-form 内 → undefined（不归组） */
function ancestorFormGroup(el: Element, formGroups: Map<Element, string>): string | undefined {
  try {
    const form = el.closest('.el-form');
    return form ? formGroups.get(form) : undefined;
  } catch {
    return undefined;
  }
}

/** fieldset legend → section 候选（§2.2） */
function fieldsetSection(el: Element, label: string): string | undefined {
  let cur: Element | null = el.parentElement;
  while (cur) {
    if (cur.tagName === 'FIELDSET') {
      for (const child of Array.from(cur.children)) {
        if (child.tagName === 'LEGEND') {
          const text = cleanLabel(child.textContent ?? '');
          // legend 已被用作该字段自己的 label（如 radio 组）时不再重复当 section
          if (text && text !== label) return text;
        }
      }
    }
    cur = cur.parentElement;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 组装字段
// ---------------------------------------------------------------------------

function buildField(
  doc: Document,
  unit: ControlUnit,
  index: number,
  repeatMap: Map<Element, { groupId: string; section?: string }>,
  formGroups: Map<Element, string>,
  rowLabel?: string,
): ParsedField {
  let label = '';
  let labelSource: LabelSource = 'none';
  let labelEl: Element | null = null;
  let groupLabelEl: Element | null = null;

  if (unit.kind === 'group') {
    const members = unit.members ?? [];
    unit.memberLabels = new Map(members.map((m) => [m, memberOptionLabel(doc, m)]));
    const optionTexts = Array.from(unit.memberLabels.values());
    const found = findGroupLabel(members, optionTexts);
    if (found) {
      label = found.text;
      labelSource = found.source;
      groupLabelEl = found.el;
    } else if (unit.name) {
      label = humanize(unit.name);
      labelSource = 'name';
    }
  } else {
    const resolved: LabelResult = rowLabel
      ? { text: rowLabel, source: 'form-item-label', el: null }
      : resolveLabel(doc, unit.el);
    label = resolved.text;
    labelSource = resolved.source;
    labelEl = resolved.el;
  }

  const requiredInfo = resolveRequired(unit, labelEl, groupLabelEl);

  const control: ControlInfo = {
    type: unit.type,
    required: requiredInfo.required,
    ...(requiredInfo.confidence ? { requiredConfidence: requiredInfo.confidence } : {}),
    ...(unit.kind === 'group'
      ? {
          options: (unit.members ?? []).map((m) => ({
            value: m.value,
            label: unit.memberLabels?.get(m) ?? m.value,
          })),
        }
      : {}),
  };
  if (unit.type === 'select' || unit.type === 'select-multiple') {
    control.options = selectOptions(unit.el as HTMLSelectElement);
  }
  const constraints = extractConstraints(unit.el);
  if (constraints) control.constraints = constraints;
  // T11：月份日期变体（date_panel 类型不变，仅加 month_only 约束标记，form_revision 不受影响——
  // 哈希口径只有 locator/label/type）
  if (unit.type === 'date_panel' && isMonthOnlyDate(unit.el)) {
    control.constraints = { ...(control.constraints ?? {}), month_only: true };
  }

  const repeat = ancestorRepeatInfo(unit.el, repeatMap);
  const section = repeat.section ?? fieldsetSection(unit.el, label);
  // T15 表单即组：重复组（同构条目，条目级绑定）优先；无重复组的字段归入所属可见 .el-form
  const groupId = repeat.groupId ?? ancestorFormGroup(unit.el, formGroups);

  return {
    fieldId: `f_${String(index + 1).padStart(4, '0')}`,
    ...(groupId ? { groupId } : {}),
    label,
    keyCandidates: [], // P2.1 暂空；P2.2 由本地别名表 + 规则打分填充
    control,
    locator: buildLocator(doc, unit.el),
    current_value: currentValue(unit),
    labelSource,
    ...(section ? { section } : {}),
  };
}

function extractConstraints(el: Element): Record<string, string | number | boolean | null> | undefined {
  const c: Record<string, string | number | boolean | null> = {};
  const numAttr = (name: string) => {
    const v = el.getAttribute(name);
    if (v !== null && v !== '') {
      const parsed = Number(v);
      c[name] = Number.isFinite(parsed) ? parsed : v;
    }
  };
  numAttr('maxlength');
  numAttr('min');
  numAttr('max');
  numAttr('step');
  const pattern = el.getAttribute('pattern');
  if (pattern) c.pattern = pattern;
  if (el.hasAttribute('readonly')) c.readonly = true;
  if (el.hasAttribute('multiple')) c.multiple = true;
  return Object.keys(c).length ? c : undefined;
}

// ---------------------------------------------------------------------------
// 统计 + form_revision（§1：locator 签名+label+type 排序后哈希）
// ---------------------------------------------------------------------------

export function computeStats(fields: ParsedField[]): ParseStats {
  const typeCounts: Record<string, number> = {};
  let requiredCount = 0;
  let prefilledCount = 0;
  const groupIds = new Set<string>();
  for (const f of fields) {
    typeCounts[f.control.type] = (typeCounts[f.control.type] ?? 0) + 1;
    if (f.control.required) requiredCount += 1;
    if (f.current_value !== null && f.current_value !== '') prefilledCount += 1;
    if (f.groupId) groupIds.add(f.groupId);
  }
  return {
    fieldCount: fields.length,
    groupCount: groupIds.size,
    requiredCount,
    prefilledCount,
    typeCounts,
  };
}

/** 双 32 位 FNV-1a，输出 16 位 hex；同步、无依赖，浏览器与 jsdom 均可用 */
function fnv1a64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + 1), 0x0193eded) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function computeFormRevision(fields: ParsedField[], anchors?: readonly (string | number)[]): string {
  // 组件内部重绘时可由站点提供稳定锚点。默认仍取 locator 签名 + label + type，不含 groupId——
  // 表单即组（g-form-N）的出现/变化不改变 form_revision（协议 staleness 判定不受 T15 影响）
  const tokens = fields.map(
    (f, i) => `${f.locator.strategy}::${anchors?.[i] ?? f.locator.selector}::${f.label}::${f.control.type}`,
  );
  tokens.sort();
  return fnv1a64(tokens.join('\n'));
}
