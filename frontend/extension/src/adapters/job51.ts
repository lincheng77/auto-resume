import { educationCompatible, educationIdentity } from '../education';
import type { RecordSummary } from '../messaging';
import { computeFormRevision, computeStats, parseFormRows } from '../parser/generic';
import type { ParseSummary } from '../parser/types';
import type { Adapter } from './index';
import { isAwardSummary, isEvaluationForm, isPracticeForm, isOtherForm, isParentForm, isUndergraduate, job51MemberIdentity, job51Slot, job51Slots, type Job51Slot } from './job51-scope';

// 只认校园简历页。企业模板决定哪些模块出现、以及出现顺序。
export function isJob51(doc: Document = document): boolean {
  const url = doc.location;
  return url?.origin === 'https://xyz.51job.com' && /^\/consumer\/pc\/resume\/index\/?$/.test(url.pathname);
}

// 模块决定资料范围。父母与语言表按字段再次分组，其他未知模块只提供定位。
function sectionFor(title: string): string | null {
  const name = title.replace(/\s+/g, '');
  if (/^(基本信息|个人信息|个人基本信息)$/.test(name)) return 'basics';
  if (isUndergraduate(name) || /^(最高学历|教育经历|教育背景|学习经历)$/.test(name)) return 'education';
  if (isPracticeForm(name)) return 'campus';
  if (/^实习(经历|经验)$/.test(name)) return 'internship';
  if (/^工作(经历|经验)$/.test(name)) return 'work';
  if (/^(语言能力|外语能力|外语水平)$/.test(name)) return 'language';
  if (/^(IT技能|计算机技能)$/i.test(name)) return 'skills';
  if (/^(资格证书(?:[\/、]职称)?|职称[\/、]资格证书|职业资格证书|获得证书|所获证书)$/.test(name)) return 'certificates';
  if (isParentForm(name) || /^其他家庭成员(信息|情况)?$/.test(name)) return 'family';
  if (isOtherForm(name) || isAwardSummary(name) || isEvaluationForm(name)) return 'basics';
  return null;
}

function visible(el: Element): boolean {
  return !!el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    el.ownerDocument.defaultView?.getComputedStyle(el).visibility === 'visible';
}

// DOM 身份只在当前标签有效。相同字段、相同选择器的新表单也必须重新确认。
const ids = new WeakMap<Element, number>();
let serial = 0;
function id(el: Element): number {
  if (!ids.has(el)) ids.set(el, ++serial);
  return ids.get(el)!;
}

// 同一页切换申请时，路由即使只改了查询参数，也不能沿用上个申请的方案。
// URL 仅在标签内比较，版本串不携带参数、账号或简历值。
const routes = new WeakMap<Document, { url: string; key: number }>();
function routeKey(doc: Document) {
  const url = doc.location.href;
  const last = routes.get(doc);
  if (last?.url === url) return last.key;
  const key = ++serial;
  routes.set(doc, { url, key });
  return key;
}

// 编辑入口绑定到具体网页记录。空串仅定位，添加只能由独立的标题按钮发起。
export interface Job51Edit { key: string; label: string; position: number }
export type Job51Action = '' | '添加' | Job51Edit;

export interface Job51Module {
  route: number;
  id: number;
  title: string;
  section: string | null;
  warning: boolean;
  addKey: string;
  edits: Job51Edit[];
  savedCount: number;
  hint: string;
  forms: { id: number; label: string; kind?: '新增' | '编辑'; slots: Job51Slot[]; certificateNote?: boolean }[];
}

function enabledAction(btn: HTMLElement): boolean {
  return !btn.closest('a,form,[role="dialog"],.el-dialog__wrapper,[disabled],.is-disabled,[aria-disabled="true"],[hidden],[inert],[aria-hidden="true"]');
}

// 已保存的记录把操作放在卡片内。站点用 :hover 控制整排按钮的显示，鼠标移到面板时它就会收起。
// 只允许可见单卡操作栏的直接子项「编辑」。不模拟鼠标，不放宽普通控件的可见性要求。
function recordEdit(card: HTMLElement): HTMLElement | null {
  const buttons = [...card.querySelectorAll<HTMLElement>(':scope > .buttons-box > span.custom-button')]
    .filter(btn => {
      if (!enabledAction(btn) || btn.textContent?.trim() !== '编辑') return false;
      const style = btn.ownerDocument.defaultView?.getComputedStyle(btn);
      return style?.visibility === 'visible' && style.display !== 'none' &&
        btn.parentElement?.style.display !== 'none';
    });
  return buttons.length === 1 ? buttons[0] : null;
}

function rowLabel(row: Element): string {
  return row.querySelector(':scope > .el-form-item__label')?.textContent?.replace(/^[*＊\s]+|[：:\s]+$/g, '').trim() ?? '';
}

// 摘要仅在本地选卡使用。只读可见的名称和时间，不把证件号、联系方式或长描述放进列表。
function cardLabel(card: HTMLElement, position: number) {
  const names: string[] = [];
  const dates: string[] = [];
  for (const row of card.querySelectorAll(':scope > .field-item')) {
    const key = row.querySelector(':scope > .field-item-label');
    const value = row.querySelector(':scope > .field-item-value');
    if (!key || !value || !visible(row) || !visible(key) || !visible(value)) continue;
    const label = key.textContent?.replace(/[\s：:]/g, '') ?? '';
    if (/^(证书名称|其[他它]证书(?:名称)?|证书|资格证书|职称[\/、]资格证书|资格证书[\/、]职称|毕业学校|毕业院校|学校名称|学历层次|专业|工作单位|实习单位|公司名称|单位名称|工作职位|实习职位|项目名称|组织名称|实践单位|称谓|语种|英语水平|奖项名称)$/.test(label)) {
      names.push(value.textContent?.trim() ?? '');
    } else if (/^(工作|实习|实践|项目)?(开始|结束|获得|取证|入学|毕业)(日期|时间)$/.test(label)) {
      dates.push(value.textContent?.trim() ?? '');
    }
  }
  return ['第 ' + position + ' 条', ...names.filter(Boolean).slice(0, 2), dates.filter(Boolean).slice(0, 2).join(' 至 ')].filter(Boolean).join(' · ');
}

// 列表顶端是新增，行内编辑紧随临时隐藏的原卡。只用布局判定，不按内容是否为空猜测。
function formKind(form: HTMLElement, section: string | null, title: string): '新增' | '编辑' | undefined {
  if (!section || !['campus', 'certificates', 'work', 'internship', 'education'].includes(section)) return;
  if (section === 'education' && (isUndergraduate(title) || title.trim() === '最高学历')) return;
  if (form.matches('.resume-module > .common-item > form.el-form.basic-wrapper')) return '新增';
  const box = form.parentElement?.previousElementSibling;
  if (form.matches('.resume-module > .common-item > div > form.el-form.basic-wrapper') &&
      box?.matches('.field-list-box') && !visible(box)) return '编辑';
}

function inspect(doc: Document, editsFor?: 'all' | number) {
  if (!isJob51(doc)) return [];
  return [...doc.querySelectorAll<HTMLElement>('.resume-content .resume-module')].filter(visible).flatMap((el) => {
    const header = el.querySelector(':scope > .resume-module-header');
    const title = header?.querySelector('.title')?.textContent?.trim();
    if (!header || !title) return [];
    const section = sectionFor(title);
    const forms = [...el.querySelectorAll<HTMLElement>('form.el-form')].filter((f) =>
      f.closest('.resume-module') === el && !f.closest('[role="dialog"],.el-dialog__wrapper') && visible(f));
    const actions = [...header.querySelectorAll<HTMLElement>('.right .custom-button')].filter((btn) =>
      visible(btn) && enabledAction(btn) &&
      /^(编辑|添加)$/.test(btn.textContent?.trim() ?? ''));
    const kinds = forms.map(form => formKind(form, section, title));
    const available = section && (!forms.length || kinds.every(Boolean));
    const cards = available
      ? [...el.querySelectorAll<HTMLElement>(':scope > .common-item > .field-list-box > .field-list')].filter(visible)
      : [];
    const headerAction = (kind: '添加' | '编辑') => {
      const matches = actions.filter(btn => btn.textContent?.trim() === kind);
      return available && matches.length === 1 ? matches[0] : null;
    };
    const add = headerAction('添加');
    const edits: { entry: Job51Edit; button: HTMLElement; target: HTMLElement }[] = [];
    // 解析和回读表单时无需逐卡扫描。技能由批量面板按名称和等级核对原卡。
    if (available && section !== 'skills' && (editsFor === 'all' || editsFor === id(el))) {
      const register = (button: HTMLElement, target: HTMLElement, label: string) => {
        const key = [routeKey(doc), id(el), id(target), id(button), cards.length].join('-');
        edits.push({ entry: { key, label, position: cards.indexOf(target) }, button, target });
      };
      cards.forEach((card, i) => {
        const edit = recordEdit(card);
        if (edit) register(edit, card, cardLabel(card, i + 1));
      });
      // 单一表单可能只有标题编辑。多卡时不猜标题编辑究竟对应哪条。
      const edit = headerAction('编辑');
      if (!forms.length && edit && !edits.length && cards.length <= 1) {
        register(edit, cards[0] ?? el, cards.length ? cardLabel(cards[0], 1) : title);
      }
    }
    const hint = !section
      ? (/承诺|志愿|声明/.test(title) ? '本人填写' : '暂未适配')
      : cards.length ? '请在网页编辑' : '请在网页展开';
    const info: Job51Module = {
      route: routeKey(doc), id: id(el), title, section, warning: !!header.querySelector('.op-icon-warning'),
      addKey: add ? [routeKey(doc), id(add), cards.length].join('-') : '',
      edits: edits.map(e => e.entry), savedCount: cards.length, hint,
      forms: forms.map((form, i) => {
        const rows = [...form.querySelectorAll('.el-form-item')].filter(row => !row.closest('.jbs_select_panel') && visible(row));
        const labels = rows.map(rowLabel);
        return {
          id: id(form), kind: kinds[i], label: forms.length > 1 ? title + ' · 第 ' + (i + 1) + ' 条' : title,
          slots: job51Slots({ section, title }, labels),
          certificateNote: section === 'certificates' && labels.includes('备注') &&
            rows.some(row => !!row.querySelector('.jsb_three_layer_container .jbs_three_layers_input')),
        };
      }),
    };
    return [{ info, el, forms, add, edits }];
  });
}

export function job51Modules(doc: Document): Job51Module[] {
  return inspect(doc, 'all').map(({ info }) => info);
}

const pending = new WeakMap<Element, number>();

// 只在当前文档和原模块内提供入口。全页重排或路由切换后不按标题重新绑定。
export function job51Target(doc: Document, mod: Job51Module) {
  const item = inspect(doc, mod.id).find(({ info }) =>
    info.id === mod.id && info.title === mod.title && info.route === mod.route);
  if (!item) throw new Error('模块已变化，请重新选择');
  return item;
}

export { visible as job51Visible };

export function job51Form(doc: Document, formId: number) {
  return inspect(doc).find(item => item.info.forms.some(f => f.id === formId))?.forms.find(f => id(f) === formId);
}

/** 在当前教育模块中核对其余已保存卡片。页面值仅在当前标签内比较。 */
export function checkJob51Education(doc: Document, formId: number, record: RecordSummary): void {
  const current = inspect(doc).find(m => m.info.section === 'education' && m.info.forms.some(f => f.id === formId));
  if (!current) throw new Error('教育表单已变化，请重新选择');
  const form = educationIdentity(parseJob51(doc, formId).fields);
  if (!educationCompatible(form, record)) {
    throw new Error('当前学校、学历或就读日期与所选记录不符，请核对学校别名或选择对应记录。');
  }
  const cards = [...current.el.querySelectorAll<HTMLElement>(':scope > .common-item > .field-list-box > .field-list')].filter(visible);
  for (const [i, card] of cards.entries()) {
    const rows = [...card.querySelectorAll('.field-item')].filter(visible).map(row => {
      const name = row.querySelector('.field-item-label');
      const value = row.querySelector('.field-item-value');
      return { label: name && visible(name) ? name.textContent ?? '' : '',
        current_value: value && visible(value) ? value.textContent : null };
    });
    const existing = educationIdentity(rows);
    if (!educationCompatible(existing, record)) continue;
    if (!existing.name) throw new Error('已有教育卡片信息不全，请先在网页核对，避免重复添加。');
    throw new Error(`第 ${i + 1} 张已保存的教育卡片可能就是这条经历。请在网页编辑已有记录，未写入本表单。`);
  }
}

export function job51Blocked(doc: Document) {
  return [...doc.querySelectorAll('[role="dialog"],.el-dialog__wrapper,.el-message-box__wrapper')].some(visible);
}

// 技能批量操作的所有入口均限定在当前模块。卡片内容只在本地核对，不随匹配请求上传。
export function job51SkillArea(doc: Document, moduleId: number) {
  const item = inspect(doc).find(row => row.info.id === moduleId && row.info.section === 'skills');
  if (!item) throw new Error('技能模块已变化，请重新选择');
  const cards = [...item.el.querySelectorAll<HTMLElement>(':scope > .common-item > .field-list-box > .field-list')]
    .filter(card => visible(card) && !item.forms.some(form => card.contains(form))).map(card => {
      const rows = [...card.querySelectorAll<HTMLElement>('.field-item')].filter(visible);
      const read = (label: RegExp) => {
        const hits = rows.filter(r => label.test(r.querySelector('.field-item-label')?.textContent?.trim() ?? ''));
        const value = hits.length === 1 ? hits[0].querySelector('.field-item-value') : null;
        return value && visible(value) ? value.textContent?.trim() ?? '' : '';
      };
      return { id: id(card), boxId: id(card.parentElement!), edit: recordEdit(card),
        name: read(/^(技能|技能名称|IT\s*技能)[：:]?$/i), level: read(/^(掌握程度|熟练程度)[：:]?$/) };
    });
  // 行内编辑会保留隐藏的原卡，在它后面的容器里显示表单。只比较容器身份，不读隐藏值。
  const form = item.forms.length === 1 ? item.forms[0] : null;
  const wrapper = form?.parentElement;
  const previous = wrapper?.previousElementSibling;
  const inlineBoxId = form?.matches('.resume-module > .common-item > div > form.el-form.basic-wrapper') &&
    wrapper && !wrapper.classList.length && !wrapper.hasAttribute('role') &&
    previous?.matches('.field-list-box') && !visible(previous) ? id(previous) : undefined;
  return {
    info: item.info, route: routeKey(doc), cards, forms: item.forms, inlineBoxId,
    adding: pending.has(item.el),
    blocked: job51Blocked(doc),
  };
}

// 限定在当前技能表单内，不能把相邻卡片的操作或模块头部的「添加」当作目标。
export function job51SkillButton(form: HTMLElement, action: '保存' | '取消'): HTMLButtonElement | null {
  if (!form.isConnected || !visible(form) || form.querySelector('.el-form-item.is-error,[aria-invalid=true]')) return null;
  const actions = [...form.querySelectorAll<HTMLButtonElement>(':scope > .btn-wrapper button[type="button"]:enabled')]
    .filter(btn => visible(btn) && btn.closest('form') === form &&
      !btn.closest('a,.is-loading,.is-disabled,[aria-disabled=true],[aria-busy=true]') && btn.textContent?.trim() === action);
  return actions.length === 1 ? actions[0] : null;
}
export function visitJob51(doc: Document, mod: Job51Module, action: Job51Action, formId?: number): void {
  const item = job51Target(doc, mod);
  if (!action) {
    const target = formId ? item.forms.find(f => id(f) === formId) : item.el;
    if (!target) throw new Error('编辑区已关闭，请重新选择');
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }
  const edit = action === '添加' ? undefined : item.edits.find(({ entry }) =>
    entry.key === action.key && entry.label === action.label);
  const button = action === '添加' && item.info.addKey === mod.addKey ? item.add : edit?.button;
  if (!button || item.forms.length || pending.has(item.el) || job51Blocked(doc)) {
    throw new Error('入口已变化或仍有弹窗，请在页面上确认');
  }
  const timer = window.setTimeout(() => pending.delete(item.el), 2000);
  pending.set(item.el, timer);
  (edit?.target ?? item.el).scrollIntoView({ block: 'center', behavior: 'smooth' });
  button.click();
}

// 已经确认新表单出现，不必让下一次切换等待防连点计时器。
export function job51Opened(el: Element) {
  window.clearTimeout(pending.get(el));
  pending.delete(el);
}

function manualReason(row: Element, controls: HTMLElement[], section: string): string | null {
  if (row.querySelector('.el-upload, input[type=file]')) return '附件';
  if (row.querySelector('.el-date-editor:not(.el-date-editor--date)')) return '日期';
  if (row.querySelector('.jbs_three_layers_input, .jsb_three_layer_container, .el-cascader')) return '级联选择';
  if (row.querySelector('.el-autocomplete,.jbs_suggest')) {
    // 只处理教育表单里单输入、显式关联建议列表的联想控件。常规文本与其他组合选择不走此路径。
    const field = controls[0];
    const box = field?.closest('.jbs_suggest .el-autocomplete[role="combobox"][aria-owns]');
    if (section === 'education' && controls.length === 1 && box && row.contains(box) &&
        field.matches('input[type="text"]:not([readonly]),input:not([type]):not([readonly])') &&
        !field.matches('[aria-readonly=true]') && !field.closest('.el-select,.el-date-editor')) return null;
    return '搜索选择';
  }
  if (controls.length !== 1) return '需手动核对';
  const el = controls[0] as HTMLInputElement;
  const select = el.closest('.el-select');
  if (select) return select.querySelector('.el-select__tags') || !el.readOnly ? '复杂下拉' : null;
  if (el.readOnly || el.getAttribute('aria-readonly') === 'true' ||
    !['text', 'tel', 'email', 'number', 'textarea', 'url'].includes(el.type)) return '特殊控件';
  return null;
}

export function parseJob51(doc: Document, formId?: number): ParseSummary {
  const current = inspect(doc).find((item) => item.info.forms.some((f) => f.id === formId));
  if (!current || !formId) throw new Error('请先选择一个已展开的 51job 表单');
  const { section, title } = current.info;
  if (!section) throw new Error('该模块需在网页手动处理');
  const form = current.forms.find((f) => id(f) === formId)!;
  const manual: { label: string; reason: string }[] = [];
  const rows = new Map<HTMLElement, { label: string; required: boolean; region?: boolean; category?: string }>();
  for (const row of form.querySelectorAll<HTMLElement>('.el-form-item')) {
    if (!visible(row) || row.closest('form') !== form || row.closest('.jbs_select_panel')) continue;
    const label = rowLabel(row);
    if (!label || /验证码|校验码|密码|动态码|短信验证|captcha|password/i.test(label)) continue;
    const controls = [...row.querySelectorAll<HTMLElement>('input:not([type=hidden]):not([type=password]):not([type=file]):not(:disabled),textarea:not(:disabled)')]
      .filter((e) => e.closest('.el-form-item') === row && !e.closest('.is-disabled,[aria-disabled=true],.jbs_select_panel') && visible(e));
    // 同一组件也用于地区、技能和考试。必须区分控件语义，不把选择器当普通文本。
    const region = section === 'basics' && controls.length === 1 &&
      !!controls[0].closest('.jsb_three_layer_container .jbs_three_layers_input') &&
      !controls[0].closest('.el-autocomplete,.el-select,.el-date-editor');
    const category = (section === 'language' || (section === 'skills' && /^(技能|技能名称)$/.test(label)) ||
      (section === 'certificates' && /^(职称\/资格证书|资格证书\/职称|证书名称|资格证书)$/.test(label))) && controls.length === 1 &&
      !!controls[0].closest('.jsb_three_layer_container .jbs_three_layers_input') &&
      !controls[0].closest('.el-autocomplete,.el-select,.el-date-editor');
    let reason = region || category ? null : manualReason(row, controls, section);
    if (section === 'language' && (!category || !job51Slot(current.info, label))) reason = '其他语言说明请自行核对';
    if (isParentForm(title) && !job51Slot(current.info, label)) reason = '家庭补充说明';
    if (section === 'family' && !/^(父亲|母亲)?(称谓|姓名|年龄|政治面貌|工作单位|职务|性别|联系电话|手机号|与本人关系)$/.test(label)) {
      reason = '请核对成员和字段';
    }
    if (isEvaluationForm(title) && !/^(自我评价|自我介绍)$/.test(label)) reason = '非自我评价字段';
    if (isAwardSummary(title) && (!isAwardSummary(label) || controls[0]?.tagName !== 'TEXTAREA')) reason = '奖惩补充说明';
    if (isOtherForm(title) && !reason &&
        !/^(是否服从调剂|是否接受调剂|招聘信息来源渠道|招聘信息来源|个人特长|特长|自我评价|个人优势|自我介绍|兴趣爱好|职业规划)$/.test(label)) {
      reason = '申请相关问题请本人核对';
    }
    if (!controls.length && reason !== '附件') continue;
    if (reason) manual.push({ label, reason });
    else rows.set(controls[0], {
      label, required: row.classList.contains('is-required'), region,
      category: category ? section : undefined,
    });
  }
  const result = parseFormRows(doc, rows, section);
  // 只有用户已选「其他」时，紧随其后的学校补充栏才等价于学校名称。
  if (section === 'education' && educationIdentity(result.fields).otherSelected) {
    const others = result.fields.filter(f => /^其[他它](?:学校|院校)(?:名称)?$/.test(f.label.trim()));
    if (others.length === 1 && others[0].control.type === 'text') others[0].keyCandidates = ['education.school_name'];
  }
  for (const field of result.fields) {
    const slot = job51Slot(current.info, field.label);
    if (slot) field.groupId = slot.id;
  }
  if (section === 'language' && new Set(result.fields.map(f => f.groupId)).size !== result.fields.length) {
    throw new Error('同一语言栏出现多次，请在网页核对');
  }
  result.stats = computeStats(result.fields);
  if (!result.fields.length) throw new Error('这张表单暂无可安全填写的控件，请在网页手动处理');
  // 路由、表单、字段顺序和节点身份都参与核对，防止位置相同的其他记录沿用方案。
  const identities = [...rows].map(([el, row]) => {
    if (row.category !== 'language' && row.category !== 'certificates') return row.category ? 'c' + id(el) : id(el);
    // 语言菜单展开时可重绘内部 input。只认原字段行、原组件内的单一触发器。
    const root = el.closest('.jsb_three_layer_container');
    const item = el.closest('.el-form-item');
    if (!root || !item || !item.contains(root) || el.tagName !== 'INPUT') throw new Error('分类栏结构已变化');
    return [row.category, id(item), id(root), (el as HTMLInputElement).type, Number(row.required)].join('.');
  });
  const token = [routeKey(doc), id(current.el), ...identities].join('-');
  if (section === 'language' || section === 'certificates') {
    // 版本使用有序的组件身份和栏位语义，实际定位、回读仍用解析出的真实选择器。
    if (identities.length !== result.fields.length) throw new Error('分类表单存在不可用控件，请核对');
    result.formRevision = computeFormRevision(result.fields, identities);
  }
  // 站点可复用原表单切换阶段。执行端仅收到版本串，也必须能识别本科绑定已失效。
  const scope = isUndergraduate(title) ? 'education-undergraduate' : isParentForm(title) ? 'parents'
    : isAwardSummary(title) ? 'award-summary' : isOtherForm(title) ? 'other'
    : isEvaluationForm(title) ? 'self-evaluation' : isPracticeForm(title) ? 'campus-practice' : section;
  result.formRevision = ['j51', formId, scope, token, result.formRevision].join(':');
  result.job51 = { formId, section, title, manual };
  result.url = doc.location.origin + doc.location.pathname;
  return result;
}

export function job51StillCurrent(doc: Document, form: ParseSummary, checkMember = false): boolean {
  if (!form.job51) return false;
  try {
    const current = parseJob51(doc, form.job51.formId);
    // 仅在写入前核对身份，避免把执行器自己填入的姓名判成表单失效。
    if (checkMember && form.job51.section === 'family' && !isParentForm(form.job51.title) &&
        JSON.stringify(job51MemberIdentity(current.fields)) !== JSON.stringify(job51MemberIdentity(form.fields))) return false;
    return form.job51.title === current.job51?.title && form.formRevision === current.formRevision;
  } catch {
    return false;
  }
}

export const job51Adapter: Adapter = {
  id: '51job-campus',
  detect: () => isJob51(),
  parse: parseJob51,
};
