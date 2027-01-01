import type { RecordSummary } from '../messaging';
import type { ParsedField } from '../parser/types';
import catalogLite from '../panel/catalog-lite.json';

type ModuleScope = { title: string; section: string | null; autoLanguage?: boolean };

export function isUndergraduate(title: string): boolean {
  return /^本科(学历|教育|教育经历)$/.test(title.replace(/\s+/g, ''));
}

export type Job51Slot = { id: string; label: string };
export type Job51Bindings = Record<string, string>;

export const isParentForm = (title: string) => /^父母(信息|情况|基本信息)$/.test(title.replace(/\s/g, ''));
export const isOtherForm = (title: string) => /^其[他它]信息$/.test(title.replace(/\s/g, ''));
export const isAwardSummary = (title: string) => /^(奖惩|奖励|获奖)情况$/.test(title.replace(/\s/g, ''));

export const isEvaluationForm = (title: string) => /^自我(评价|评述)$/.test(title.replace(/\s/g, ''));
export const isPracticeForm = (title: string) => /^(在校|校内)实践(经验|经历)$/.test(title.replace(/\s/g, ''));

// 同一张在校实践表可引用不同类型的档案。只有本人选择记录后才能确定字段语义。
export const practiceSources = new Map([
  ['campus', { label: '校园经历', description: '工作内容' }],
  ['social_practice', { label: '社会实践', description: '实践内容' }],
  ['project', { label: '项目经历', description: '项目描述' }],
]);

export function job51Slot(scope: ModuleScope, label: string): Job51Slot | null {
  if (!scope.section || scope.section === 'basics') return null;
  const name = label.replace(/\s/g, '');
  if (isParentForm(scope.title)) {
    const role = name.match(/^(父亲|母亲)/)?.[1];
    return role ? { id: role === '父亲' ? 'g-father' : 'g-mother', label: role } : null;
  }
  if (scope.section === 'language') {
    const match = /^(英语水平|其他外语|外语水平)(\d*)$/.exec(name.normalize('NFKC'));
    if (!match) return null;
    const kind = match[1] === '英语水平' ? 'english' : match[1] === '其他外语' ? 'foreign' : 'language';
    return { id: 'g-' + kind + '-' + (match[2] || '1'), label };
  }
  return { id: 'g-form-1', label: isUndergraduate(scope.title) ? '本科学历' : scope.title };
}

export function job51Slots(scope: ModuleScope, labels: string[]): Job51Slot[] {
  const slots = new Map<string, Job51Slot>();
  for (const label of labels) {
    const slot = job51Slot(scope, label);
    if (slot) slots.set(slot.id, slot);
  }
  return [...slots.values()];
}

const father = new Set(['父亲', '父']);
const mother = new Set(['母亲', '母']);

// 绑定时和确认时共用同一规则。角色与语言都只看结构化字段。
export function canBindJob51Record(scope: ModuleScope, record: RecordSummary, group = 'g-form-1'): boolean {
  if (record.section !== scope.section) return false;
  if (isUndergraduate(scope.title)) return record.education_level === '本科';
  if (scope.section === 'family') {
    const role = record.relation?.trim();
    if (!role) return false;
    if (isParentForm(scope.title)) {
      return group === 'g-father' ? father.has(role) : group === 'g-mother' && mother.has(role);
    }
    return !father.has(role) && !mother.has(role);
  }
  if (scope.section === 'language') {
    const lang = record.language?.trim();
    if (!lang || lang === '其他' || lang.includes('|')) return false;
    if (group.startsWith('g-english-')) return lang === '英语';
    if (group.startsWith('g-foreign-')) return lang !== '英语';
    return group.startsWith('g-language-');
  }
  return true;
}

// 只有栏位和记录一一对应时自动解析。任何记录被两个栏位竞争都保留人工核对。
export function job51LanguageBindings(scope: ModuleScope, labels: string[], records: RecordSummary[]) {
  const bindings: Job51Bindings = {};
  const skipped: Record<string, string> = {};
  if (scope.section !== 'language') return null;
  for (const slot of job51Slots(scope, labels)) {
    const options = records.filter(r => canBindJob51Record(scope, r, slot.id));
    if (!options.length) {
      skipped[slot.id] = '没有对应语种的考试记录';
      continue;
    }
    if (options.length > 1 || Object.values(bindings).includes(options[0].id)) return null;
    bindings[slot.id] = options[0].id;
  }
  return { bindings, skipped };
}

// 父母表由网页角色决定记录。只绑定当前表单出现且档案中唯一的亲属，不按顺序兜底。
export function job51ParentBindings(scope: ModuleScope, labels: string[], records: RecordSummary[]) {
  const bindings: Job51Bindings = {};
  const skipped: Record<string, string> = {};
  if (scope.section === 'family' && isParentForm(scope.title)) {
    for (const slot of job51Slots(scope, labels)) {
      const candidates = records.filter(r => canBindJob51Record(scope, r, slot.id));
      if (candidates.length === 1) bindings[slot.id] = candidates[0].id;
      else skipped[slot.id] = slot.label + (candidates.length ? '有多条记录' : '缺少记录');
    }
  }
  return { bindings, skipped };
}

type MemberField = Pick<ParsedField, 'label' | 'current_value'>;

// 网页已填的称谓和姓名只在本地比对。姓名使用结构化原值，不使用缺名时生成的展示序号。
export function job51MemberIdentity(fields: MemberField[]) {
  const values = (label: RegExp) => fields.filter(f => label.test(f.label.trim()))
    .map(f => f.current_value?.normalize('NFKC').trim() ?? '');
  return { names: values(/^姓名$/), relations: values(/^(称谓|与本人关系)$/) };
}

export function job51MemberMatch(scope: ModuleScope, fields: MemberField[], records: RecordSummary[]) {
  const { names, relations } = job51MemberIdentity(fields);
  if (names.length > 1 || relations.length > 1) {
    return { hint: '当前表单有多位成员，请在网页分别核对。' };
  }
  const roles = catalogLite.fields.find(f => f.key === 'family.relation')?.values ?? [];
  const candidates = records.filter(r => canBindJob51Record(scope, r) && roles.includes(r.relation?.trim() ?? ''));
  if (!candidates.length) return { hint: '档案中没有关系明确的其他家庭成员，可跳过此表或在档案中补充。' };
  const matches = candidates.filter(r =>
    (!relations[0] || r.relation?.trim() === relations[0]) &&
    (!names[0] || r.member_name?.normalize('NFKC').trim() === names[0]));
  if (!matches.length) return { hint: '网页的称谓或姓名与档案不符，请核对后重新匹配。' };
  if (matches.length > 1) return { hint: '有多位符合条件的家庭成员，请在网页补充称谓或姓名后重新匹配。' };
  return { id: matches[0].id };
}

export function validJob51Bindings(scope: ModuleScope, groups: string[], selected: Job51Bindings,
  records: RecordSummary[], fields?: MemberField[]) {
  if (scope.section === 'family' && !isParentForm(scope.title)) {
    if (!fields || groups.length !== 1 || groups[0] !== 'g-form-1') return false;
    const { id } = job51MemberMatch(scope, fields, records);
    return !!id && id === selected[groups[0]];
  }
  const ids = groups.map(g => selected[g]);
  return new Set(ids).size === ids.length && groups.every(g => {
    const options = records.filter(r => canBindJob51Record(scope, r, g));
    if ((isParentForm(scope.title) || scope.autoLanguage) && options.length !== 1) return false;
    return !!selected[g] && options.some(r => r.id === selected[g]);
  });
}

// 仅转换匹配请求中的标签。面板、定位与回读始终使用原标签。
export function job51ResolveLabel(scope: ModuleScope & { otherCertificate?: boolean }, label: string): string {
  if (scope.section === 'family' && isParentForm(scope.title)) {
    return label.trim().replace(/^(父亲|母亲)\s*/, '');
  }
  if (scope.section === 'language') return label.normalize('NFKC').replace(/\s*\d+$/, '');
  if (scope.section === 'certificates') {
    if (scope.otherCertificate && label === '备注') return '证书名称及说明';
    if (/^(获证|取证|获得)(日期|时间)$/.test(label)) return '获得时间';
  }
  const practice = scope.section && practiceSources.get(scope.section);
  if (practice && isPracticeForm(scope.title)) {
    const name = label.replace(/\s/g, '');
    if (/^(实践|项目)?开始(日期|时间)$/.test(name)) return '开始时间';
    if (/^(实践|项目)?结束(日期|时间)$/.test(name)) return '结束时间';
    if (/^(实践|项目|实践项目)(内容|描述)$/.test(name)) return practice.description;
  }
  if (scope.section !== 'education' || !isUndergraduate(scope.title)) return label;
  const suffix = label.trim().replace(/^本科(?:阶段|期间)?[\s：:·-]*/, '');
  if (!suffix || suffix === label.trim() || /^(高中|高级中学|第一学历|初始学历|最高学历)/.test(suffix)) return label;
  return /^(?:所获|获得的?)学位$/.test(suffix) ? '学位' : suffix;
}
