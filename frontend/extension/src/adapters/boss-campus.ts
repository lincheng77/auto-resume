import type { FillCommand, FillValue, RecordSummary } from '../messaging';
import { computeFormRevision, computeStats, parseFormRows } from '../parser/generic';
import type { ControlType, ParsedField, ParseSummary } from '../parser/types';
import type { Adapter } from './index';
import {
  BOSS_ADAPTER_ID, BOSS_GROUP_ID, bossFieldKey, bossLabel, bossModuleDefinition, bossRecordIssue,
  isBossCampusUrl, workSection, type BossIdentity, type BossModuleId, type BossSection,
} from './boss-campus-rules';

const MODULE = '.resume-template .main-container form.ui-form .render-map-container > .group-part-container';
const ITEM = '.group-part-item';
const ROW = '.group-part-item-content .form-item';
const LABEL = '.item-label .label-text';
const WRAPPER = '.item-content .field-container .wrapper';
const SENSITIVE = /密码|验证码|校验码|动态码|captcha|password/i;
const BLOCKED = '[inert],[hidden],[aria-hidden=true],[aria-disabled=true],.ui-select-disabled,.ui-input-disabled,.ui-picker-disabled,.ui-cascader2-disabled';
const NON_RESUME_MODULE = /附件|隐私|协议|授权|声明|承诺|志愿|投递|问卷|岗位/;
const ADDABLE = new Set(['EDUCATION', 'WORK', 'FAMILY']);

export function isBossCampus(doc: Document = document) {
  return isBossCampusUrl(doc.location);
}

export function bossVisible(el: Element): boolean {
  return el.isConnected && !!el.getClientRects().length && !el.closest('[inert],[hidden],[aria-hidden=true]') &&
    el.ownerDocument.defaultView?.getComputedStyle(el).visibility === 'visible';
}

export function bossEnabled(el: Element): boolean {
  return bossVisible(el) && !el.closest(BLOCKED) && !el.closest('[disabled],:disabled');
}

export function bossBlocked(doc: Document): boolean {
  return [...doc.querySelectorAll('[role=dialog],.ui-modal-wrap,.ui-modal-mask')].some(bossVisible);
}

const ids = new WeakMap<Element, number>();
const routes = new WeakMap<Document, { href: string; id: number }>();
let counter = 0;
let runtimeId: string | undefined;
function nodeId(el: Element) {
  const old = ids.get(el);
  if (old !== undefined) return old;
  const id = ++counter;
  ids.set(el, id);
  return id;
}

function routeId(doc: Document) {
  const href = doc.location.href;
  const old = routes.get(doc);
  if (old?.href === href) return old.id;
  const id = ++counter;
  routes.set(doc, { href, id });
  return id;
}

export type BossControlKind = 'native' | 'select' | 'search' | 'month' | 'range' | 'region';
export interface BossControl {
  kind: BossControlKind;
  widget: HTMLElement;
  nodes: HTMLElement[];
}

type Row = { row: HTMLElement; label: string; wrapper?: HTMLElement; required: boolean };
interface Item {
  el: HTMLElement;
  id: number;
  position: number;
}
interface Module {
  el: HTMLElement;
  route: number;
  id: number;
  code: string;
  section?: BossSection;
  title: string;
  titleLabel: HTMLElement;
  add?: HTMLElement;
  items: Item[];
}

export interface BossEntry {
  /** 仅供当前页面的记录匹配，不进入匹配请求。 */
  identity?: BossIdentity;
  id: number;
  position: number;
  kind: '空白' | '已有';
  label: string;
  section?: BossSection;
}
export interface BossModule {
  id: number;
  route: number;
  title: string;
  section?: BossSection;
  entries: BossEntry[];
  addable: boolean;
}

function one<T extends Element>(root: ParentNode, selector: string, filter?: (el: T) => boolean): T | undefined {
  const matches = [...root.querySelectorAll<T>(selector)].filter(el => !filter || filter(el));
  return matches.length === 1 ? matches[0] : undefined;
}

function scan(doc: Document): Module[] {
  if (!isBossCampus(doc)) return [];
  return [...doc.querySelectorAll<HTMLElement>(MODULE)].filter(bossVisible).flatMap(el => {
    const titleLabel = one<HTMLElement>(el, ':scope > .group-part-title .label-text', bossVisible);
    const title = titleLabel && bossLabel(titleLabel.textContent ?? '');
    if (!title || !titleLabel) return [];
    const code = el.id;
    const def = bossModuleDefinition(code, title);
    const items = [...el.querySelectorAll<HTMLElement>(`:scope > ${ITEM}`)].filter(bossVisible)
      .map((el, i) => ({ el, id: nodeId(el), position: i + 1 }));
    const add = def && ADDABLE.has(code)
      ? one<HTMLElement>(el, ':scope > .group-part-title .op-text-wrapper div.edit-part', button =>
        bossEnabled(button) && button.textContent?.trim() === '添加' &&
        !button.closest('a,label,[role=dialog]') && !button.matches('[type=submit],[type=reset]'))
      : undefined;
    return [{ el, route: routeId(doc), id: nodeId(el), code, title, titleLabel, add, items, section: def?.section }];
  });
}

function rows(item: HTMLElement): Row[] {
  return [...item.querySelectorAll<HTMLElement>(ROW)].filter(row => bossVisible(row) && row.closest(ITEM) === item)
    .flatMap(row => {
      const labelEl = one<HTMLElement>(row, LABEL, bossVisible);
      const label = bossLabel(labelEl?.textContent ?? '');
      if (!label || SENSITIVE.test(label)) return [];
      const wrapper = one<HTMLElement>(row, WRAPPER, bossVisible);
      return [{ row, label, wrapper, required: row.classList.contains('form-item-required') || !!labelEl?.matches('.required') }];
    });
}

function rowControl(wrapper: HTMLElement): BossControl | undefined {
  const range = one<HTMLElement>(wrapper, '.date-picker-range-wrapper', bossEnabled);
  const months = [...wrapper.querySelectorAll<HTMLInputElement>('.ui-date-editor-month input.input')].filter(bossEnabled);
  if (range || months.length) {
    if (range && months.length === 2 && months.every(el => range.contains(el) && el.readOnly)) {
      return { kind: 'range', widget: range, nodes: months };
    }
    if (!range && months.length === 1) return { kind: 'month', widget: months[0], nodes: months };
    return undefined;
  }
  const cascader = one<HTMLElement>(wrapper, '.ui-cascader2', bossEnabled);
  if (cascader) {
    const trigger = one<HTMLElement>(cascader, 'input.input', bossEnabled);
    return trigger ? { kind: 'region', widget: cascader, nodes: [trigger] } : undefined;
  }
  const select = one<HTMLElement>(wrapper, '.ui-select.ui-select-single', bossEnabled);
  if (select) {
    const trigger = one<HTMLElement>(select, '.ui-select-selection', bossEnabled);
    const kind = select.querySelector('input.ui-select-input') ? 'search' : 'select';
    return trigger ? { kind, widget: select, nodes: [trigger] } : undefined;
  }
  // BOSS 日期、级联、学校和专业的输入除了渲染文本，还有独立的内部选择状态。
  // 只让经过核对的裸原生输入走原生写入。
  if (wrapper.querySelector('.ui-select,.ui-cascader2,[class*=ui-date],.combo-input-container,[role=combobox],input[type=file]')) return undefined;
  const input = one<HTMLInputElement | HTMLTextAreaElement>(wrapper, 'input.input,textarea.input', el =>
    bossEnabled(el) && !el.readOnly && el.getAttribute('aria-readonly') !== 'true' &&
    !el.closest('[contenteditable]') && !el.hasAttribute('list') &&
    !SENSITIVE.test(`${el.name} ${el.id} ${el.getAttribute('aria-label') ?? ''}`) &&
    (/^(text|tel|email|number|url|date|month)$/.test(el.type) || el.tagName === 'TEXTAREA'));
  return input ? { kind: 'native', widget: input, nodes: [input] } : undefined;
}

function valueOf(el: HTMLElement): string {
  return (el as HTMLInputElement | HTMLTextAreaElement).value?.trim() ?? '';
}

function ownText(wrapper: HTMLElement, selector: string): string {
  return [...wrapper.querySelectorAll(selector)].filter(bossVisible)
    .map(el => el.textContent?.trim() ?? '').filter(Boolean).join('、');
}

export function bossControlValue(control: BossControl): string | null {
  if (control.kind === 'select' || control.kind === 'search') {
    const display = ownText(control.widget, '.ui-select-selected-value');
    if (display) return display;
    if (control.kind === 'search' && !control.widget.classList.contains('ui-select-visible')) {
      const input = one<HTMLInputElement>(control.widget, 'input.ui-select-input', bossEnabled);
      if (input && !input.placeholder && !input.readOnly) return valueOf(input) || null;
    }
    return null;
  }
  return control.nodes.map(valueOf).filter(Boolean).join(control.kind === 'range' ? ' ~ ' : '') || null;
}

function occupiedRow(wrapper: HTMLElement): boolean {
  if (ownText(wrapper, '.ui-select-selected-value,.ui-tag-text')) return true;
  if ([...wrapper.querySelectorAll<HTMLInputElement>('input[type=checkbox],input[type=radio]')].some(el => bossEnabled(el) && el.checked)) return true;
  if (wrapper.querySelector('input[type=file]')) return true;
  return [...wrapper.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')].some(el =>
    bossEnabled(el) && !el.classList.contains('ui-select-input') &&
    /^(text|tel|email|number|url|date|month|textarea)$/.test(el.type) &&
    !SENSITIVE.test(`${el.name} ${el.id} ${el.getAttribute('aria-label') ?? ''}`) && !!valueOf(el));
}

function identity(module: Module, item: Item): BossIdentity {
  const map = new Map<string, BossControl>();
  const seen = new Set<string>();
  let occupied = false;
  for (const { label, wrapper } of rows(item.el)) {
    if (!wrapper) continue;
    if (seen.has(label)) { map.delete(label); occupied = true; continue; }
    seen.add(label);
    const control = rowControl(wrapper);
    if (!['工作类型', '证书类型'].includes(label) && ((control && bossControlValue(control)) ||
        (label !== '证书相关证明' && occupiedRow(wrapper)))) occupied = true;
    if (control) map.set(label, control);
  }
  const read = (name: string) => { const control = map.get(name); return control ? bossControlValue(control) ?? undefined : undefined; };
  const workType = module.code === 'WORK' ? read('工作类型') : undefined;
  const pendingWorkType = module.code === 'WORK' && !workType && map.get('工作类型')?.kind === 'select';
  const section = module.code === 'WORK' ? workSection(workType) : module.section;
  const name = read(module.code === 'EDUCATION' ? '学校名称' : module.code === 'WORK' ? '公司名称'
    : module.code === 'FAMILY' ? '家庭亲属姓名' : module.code === 'CERTIFICATE' ? '其他证书类型' : '项目名称');
  const category = module.code === 'CERTIFICATE' ? read('证书类型')?.split('/').at(-1)?.trim() : undefined;
  const range = map.get(module.code === 'WORK' ? '在职时间' : '时间段');
  return { occupied, name, section, category, workType, pendingWorkType, relation: read('家庭亲属关系'), level: read('学历'),
    start: range?.kind === 'range' ? valueOf(range.nodes[0]) : undefined,
    end: range?.kind === 'range' ? valueOf(range.nodes[1]) : undefined };
}

// 网页已有分类始终优先。只有真实空白单选框才允许沿用已核实的记录区段。
function entrySection(entry: BossIdentity, hint?: string) {
  if (entry.pendingWorkType && (hint === 'work' || hint === 'internship')) return hint;
  return entry.section;
}

export function bossModules(doc: Document): BossModule[] {
  return scan(doc).map(m => ({
    id: m.id, route: m.route, title: m.title,
    section: NON_RESUME_MODULE.test(m.title) ? undefined : m.section,
    addable: !!m.add,
    entries: m.section ? m.items.map(item => {
      const e = m.section === 'basics' ? { occupied: true, section: m.section } : identity(m, item);
      const label = m.section === 'basics' ? m.title : [`第 ${item.position} 条`, e.name, e.level, e.relation,
        [e.start, e.end].filter(Boolean).join(' 至 ')].filter(Boolean).join(' · ');
      return { id: item.id, position: item.position, label, kind: e.occupied ? '已有' : '空白',
        section: e.section, identity: m.section === 'basics' ? undefined : e };
    }) : [],
  }));
}

function findModule(doc: Document, module: BossModule): Module {
  const current = scan(doc).find(m => m.id === module.id && m.route === module.route && m.title === module.title);
  if (!current || !current.section) throw new Error('网页模块已变化，请重新选择。');
  return current;
}

export function checkBossRecord(doc: Document, formId: number, target: RecordSummary, records: readonly RecordSummary[]) {
  const module = scan(doc).find(m => m.items.some(item => item.id === formId));
  const item = module?.items.find(item => item.id === formId);
  if (!module || !item) throw new Error('网页条目已变化，请重新选择。');
  const current = identity(module, item);
  if (entrySection(current, target.section) !== target.section) throw new Error('请核对工作类型和档案记录区段。');
  const issue = bossRecordIssue(current, module.items.filter(other => other !== item).map(other => identity(module, other)), target, records);
  if (issue) throw new Error(issue);
}

export async function addBossEntry(doc: Document, target: BossModule, record: RecordSummary, records: readonly RecordSummary[]): Promise<number> {
  const module = findModule(doc, target);
  const section = module.code === 'WORK' && record.section === 'internship' ? 'internship' : module.section;
  if (!module.add || record.section !== section || bossBlocked(doc)) throw new Error('添加入口不可用，请核对网页。');
  const others = module.items.map(item => identity(module, item));
  if (others.some(item => !item.occupied)) throw new Error('本模块已有空白条目，请先选择那一条。');
  const issue = bossRecordIssue({ occupied: false, section }, others, record, records);
  if (issue) throw new Error(issue);
  module.add.click();
  for (let attempt = 0; attempt < 24; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 80));
    const changed = findModule(doc, target);
    if (bossBlocked(doc)) break;
    if (changed.items.length !== module.items.length + 1) continue;
    const retained = module.items.map(item => item.id);
    const newItems = changed.items.filter(item => !retained.includes(item.id));
    if (newItems.length !== 1 || identity(changed, newItems[0]).occupied) break;
    newItems[0].el.scrollIntoView({ block: 'center', behavior: 'instant' });
    return newItems[0].id;
  }
  throw new Error('无法确认新增条目。请先在网页核对，再重新选择。');
}

function controlType(control: BossControl, field: ParsedField): ControlType {
  switch (control.kind) {
    case 'month': case 'range': return 'date_panel';
    case 'select': return 'panel_select';
    case 'search': return 'search_select';
    case 'region': return 'region_cascade';
    default: return control.widget.closest('.inputnumber-wrap') ? 'number' : field.control.type;
  }
}

// 深层且重复的下拉触发器和年月输入通常没有 id。用完整位置路径保留精确定位，
// 执行仍以每次复核后的控件节点为目标。
function bossSelector(control: HTMLElement): string {
  const parts: string[] = [];
  for (let node: Element = control; node.parentElement; node = node.parentElement) {
    let position = 1;
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.localName === node.localName) position++;
    }
    parts.unshift(`${node.localName}:nth-of-type(${position})`);
  }
  return [':root', ...parts].join(' > ');
}

interface ReadForm {
  summary: ParseSummary;
  module: Module;
  item: Item;
  controls: Map<string, BossControl>;
  selectedTags: Map<string, string[]>;
}

// 依赖实际控件及同一条目的上下文，单凭标签不足以判断。
function basicContextKey(label: string, control: BossControl | undefined, status: string | null) {
  if (control?.kind === 'region') {
    if (label === '出生地') return 'basics.birth_region';
    if (/^高考前户[口籍]所在地$/.test(label)) return 'basics.pre_exam_hukou_region';
  }
  if (control?.kind === 'month' && /^入党\/(入)?团时间$/.test(label)) {
    if (status === '中共党员' || status === '中共预备党员') return 'basics.party_join_date';
    if (status === '共青团员') return 'basics.league_join_date';
  }
  if (['社团活动', '学生社团活动'].includes(label) && control?.kind === 'native' && control.widget.tagName === 'TEXTAREA') {
    return 'basics.club_activities_summary';
  }
}

function educationContextKey(label: string, control?: BossControl) {
  // 只接收两类经历合并的说明框。留学、院校所在地等布尔问题不能代替该段事实。
  if (control?.kind === 'native' && control.widget.tagName === 'TEXTAREA' &&
      /^(海外|境外)(工作(?:\/|或|及|和)学习|学习(?:\/|或|及|和)工作)经历$/.test(label)) {
    return 'education.overseas_work_study';
  }
}

function descriptiveField(code: string, label: string, control?: BossControl) {
  if (!['BASE_INFO', 'WORK', 'EDUCATION'].includes(code) || control?.kind !== 'native' ||
      !['text', 'textarea'].includes((control.widget as HTMLInputElement).type) ||
      control.widget.closest('.inputnumber-wrap,.phone-combine')) return false;
  if (/姓名|证件|证书|密码|邮箱|电话|联系|地址|海外|境外|政治|党|社团|入团|籍|家属|户口|出生|薪|健康|社会关系|授权|声明|承诺|志愿|隐私|附件/.test(label)) return false;
  return /^[\u4e00-\u9fffA-Za-z()、/]{2,32}$/.test(label) &&
    /优势|特长|专长|擅长|爱好|兴趣|规划|自我|能力|描述|内容|职责|任务|岗位|职务|部门|团队|职位|专业|课程|研究|排名|院系|学院|成果|介绍/.test(label);
}

// 多选组件的搜索输入仅代表查询。只认当前栏里已确认、可见的标签，不点击、不当作可写控件。
function confirmedTags(wrapper: HTMLElement): string[] {
  const widget = one<HTMLElement>(wrapper, '.ui-select.ui-select-multiple', bossEnabled);
  if (!widget) return [];
  return [...widget.querySelectorAll('.ui-select-selection .ui-tag.ui-tag-checked .ui-tag-text')]
    .filter(el => bossEnabled(el) && el.closest('.ui-select') === widget)
    .map(el => el.textContent?.trim() ?? '').filter(Boolean);
}

function hasDisplayedUpload(wrapper: HTMLElement) {
  return [...wrapper.querySelectorAll('.file-upload .preview-img-container .preview-img,.attachments-list-item')]
    .some(el => bossVisible(el) && (el.tagName !== 'IMG' || !!el.getAttribute('src')?.trim()));
}

export function readBossForm(doc: Document, formId?: number, workHint?: string): ReadForm {
  const module = scan(doc).find(m => m.items.some(item => item.id === formId));
  const item = module?.items.find(item => item.id === formId);
  if (!module || !item || !module.section || NON_RESUME_MODULE.test(module.title) || bossBlocked(doc)) {
    throw new Error('请在 BOSS 校园简历选择一个可填写条目，并关闭网页弹窗。');
  }
  const section = module.code === 'WORK' ? entrySection(identity(module, item), workHint) : module.section;
  if (!section) throw new Error('请先在该条目选择网页上的工作类型。');
  if (module.code === 'WORK' && workHint && section !== workHint) throw new Error('网页工作类型已变化，请重新匹配。');
  const allRows = rows(item.el);
  const labels = new Map<string, number>();
  for (const { label } of allRows) labels.set(label, (labels.get(label) ?? 0) + 1);
  const statusWrapper = labels.get('政治面貌') === 1 ? allRows.find(row => row.label === '政治面貌')?.wrapper : undefined;
  const statusControl = statusWrapper && rowControl(statusWrapper);
  const status = statusControl ? bossControlValue(statusControl) : null;
  const parserRows = new Map<HTMLElement, { label: string; required: boolean; selector: string }>();
  const byLabel = new Map<string, { control: BossControl; key: string }>();
  const manual: NonNullable<ParseSummary['bossCampus']>['manual'] = [];
  const selectedTags = new Map<string, string[]>();
  for (const { row, label, wrapper, required } of allRows) {
    const control = wrapper && rowControl(wrapper);
    const key = bossFieldKey(module.code as BossModuleId, section, label) ??
      (module.code === 'BASE_INFO' ? basicContextKey(label, control, status)
        : module.code === 'EDUCATION' ? educationContextKey(label, control) : undefined);
    if (!control && key && wrapper && labels.get(label) === 1) {
      const tags = confirmedTags(wrapper);
      if (tags.length) {
        selectedTags.set(label, tags);
        continue;
      }
    }
    const review = !key && descriptiveField(module.code, label, control);
    let reason = labels.get(label) !== 1 ? '同名栏位，请核对' : !key && !review ? '请在网页核对' : !control ? '控件需手填' : '';
    if (control?.kind === 'region' && !['basics.native_place', 'basics.residence_region', 'basics.birth_region', 'basics.pre_exam_hukou_region'].includes(key ?? '')) reason = '请核对级联选项';
    if (label === '本人手机号' && (!control?.widget.closest('.phone-combine > .phone-input') ||
        wrapper?.querySelector('.ui-dropmenu,.ui-select'))) reason = '请核对号码和地区码';
    if (module.code === 'CERTIFICATE' && label === '其他证书类型' &&
        !/^(其[他它](证书)?|其[他它]资格证书)$/.test(identity(module, item).category ?? '')) reason = '请先在网页核对证书类型';
    if (reason || !control) {
      if (labels.get(label) === 1 && (control && bossControlValue(control) || hasDisplayedUpload(row))) continue;
      if (!key && /^入党\/(入)?团时间$/.test(label) && control?.kind === 'month') reason = '请先核对政治面貌，再解析';
      manual.push({ label, reason: reason || '请在网页核对' });
      continue;
    }
    parserRows.set(control.nodes[0], { label, required, selector: bossSelector(control.nodes[0]) });
    byLabel.set(label, { control, key: key ?? '' });
  }
  const summary = parseFormRows(doc, parserRows, section, section === 'basics' ? undefined : BOSS_GROUP_ID);
  const controls = new Map<string, BossControl>();
  const anchors: string[] = [];
  for (const field of summary.fields) {
    const { control, key } = byLabel.get(field.label)!;
    field.keyCandidates = key ? [key] : [];
    field.control.type = controlType(control, field);
    if (control.kind === 'month' || control.kind === 'range') {
      field.control.constraints = { ...field.control.constraints, month_only: true };
    }
    field.current_value = bossControlValue(control);
    controls.set(field.fieldId, control);
    anchors.push([nodeId(control.widget), ...control.nodes.map(nodeId), control.kind, key, field.control.constraints?.maxlength].join('.'));
  }
  summary.stats = computeStats(summary.fields);
  summary.bossCampus = { formId: item.id, section, title: module.title, manual, selectedLabels: [...selectedTags.keys()] };
  // URL、实际条目顺序、当前表单、行、控件与规范键均须一致。版本只包含不透明身份和结构。
  runtimeId ??= crypto.randomUUID();
  summary.formRevision = ['boss', item.id, runtimeId, module.route, module.id, section,
    module.items.map(o => o.id).join('.'), allRows.map(row => nodeId(row.row)).join('.'),
    computeFormRevision(summary.fields, anchors)].join(':');
  summary.url = doc.location.origin + doc.location.pathname;
  summary.title = module.title;
  return { summary, module, item, controls, selectedTags };
}

export function parseBossCampus(doc: Document = document, formId?: number): ParseSummary {
  return readBossForm(doc, formId).summary;
}

// 点模块名只滚动定位，即使是手填模块也不触发网页操作。
export function locateBossModule(doc: Document, module: BossModule): void {
  const current = scan(doc).find(m => m.id === module.id && m.route === module.route && m.title === module.title);
  if (!current) throw new Error('网页模块已变化，请重新选择。');
  current.titleLabel.scrollIntoView({ block: 'center', behavior: 'instant' });
}

export function locateBossEntry(doc: Document, module: BossModule, formId: number): void {
  const item = findModule(doc, module).items.find(item => item.id === formId);
  if (!item) throw new Error('网页条目已变化，请重新选择。');
  item.el.scrollIntoView({ block: 'center', behavior: 'instant' });
}

const armed = new WeakMap<Document, {
  sessionId: string; revision: string; snapshot: string; overrides: Map<string, string>;
  work?: { section: 'work' | 'internship'; values: string };
}>();

export function formSnapshot(form: ReadForm): string {
  return JSON.stringify([
    form.summary.fields.map(field => field.current_value),
    [...form.selectedTags],
    form.module.items.map(item => identity(form.module, item)),
  ]);
}

export function bossSnapshot(doc: Document, formId: number, workHint?: string): { summary: ParseSummary; snapshot: string } {
  const form = readBossForm(doc, formId, workHint);
  return { summary: form.summary, snapshot: formSnapshot(form) };
}

export function armBossFill(
  doc: Document, sessionId: string, revision: string, snapshot: string,
  approved: Record<string, FillValue> = {},
  section?: string, values?: Record<string, FillValue>,
): void {
  const overrides = new Map(Object.entries(approved).map(([id, value]) => [id, JSON.stringify(value)]));
  // 工作类型为空时，执行端无法仅靠 DOM 还原区段。只接受原面板本次确认的区段和值。
  const work = (section === 'work' || section === 'internship') && values
    ? { section, values: JSON.stringify(values) } as const : undefined;
  armed.set(doc, { sessionId, revision, snapshot, overrides, work });
}

export function approvedWorkSection(doc: Document, payload: FillCommand) {
  const approval = armed.get(doc);
  if (approval?.sessionId === payload.session_id && approval.revision === payload.form_revision) {
    return approval.work?.section;
  }
}

export function consumeBossFill(doc: Document, payload: FillCommand, form: ReadForm): boolean {
  const approval = armed.get(doc);
  if (approval?.sessionId !== payload.session_id) return false;
  armed.delete(doc);
  if (approval.work && (approval.work.section !== form.summary.bossCampus?.section ||
      approval.work.values !== JSON.stringify(payload.values))) return false;
  return approval.revision === form.summary.formRevision && approval.snapshot === formSnapshot(form) &&
    approval.overrides.size === payload.overrides.length && new Set(payload.overrides).size === payload.overrides.length &&
    payload.overrides.every(id => payload.selected.includes(id) && approval.overrides.has(id) &&
      approval.overrides.get(id) === JSON.stringify(payload.values[id]));
}

export const bossCampusAdapter: Adapter = {
  id: BOSS_ADAPTER_ID,
  detect: () => isBossCampus(),
  parse: parseBossCampus,
};
