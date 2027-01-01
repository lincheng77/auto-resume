import { schoolNames } from '../education';
import type { RecordSummary, ResolveResultItem } from '../messaging';
import type { ParsedField } from '../parser/types';

export const BOSS_ADAPTER_ID = 'boss-campus';
export const BOSS_GROUP_ID = 'g-form-1';
export type BossSection = 'basics' | 'education' | 'work' | 'internship' | 'project' | 'family' | 'certificates';

export function isBossCampusUrl(url: Pick<Location, 'origin' | 'pathname'> | undefined): boolean {
  return url?.origin === 'https://xiaoyuan.zhipin.com' && /^\/volunteer\/index\/?$/.test(url.pathname);
}

export function bossFormId(revision: string): number | undefined {
  const match = /^boss:([1-9]\d*):/.exec(revision);
  return match ? Number(match[1]) : undefined;
}

const modules = {
  BASE_INFO: { title: '个人基本信息', section: 'basics' },
  CONTACT: { title: '联系方式', section: 'basics' },
  EDUCATION: { title: '教育经历', section: 'education' },
  ENGLISH: { title: '英语能力', section: 'basics' },
  CERTIFICATE: { title: '其他资格证书', section: 'certificates' },
  WORK: { title: '工作/实习经历', section: 'work' },
  PROJECT: { title: '项目经历', section: 'project' },
  FAMILY: { title: '家庭情况', section: 'family' },
} as const;

export type BossModuleId = keyof typeof modules;

export function bossLabel(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, '').replace(/^[*✱]+|[*✱:]+$/g, '');
}

export function bossModuleDefinition(id: string, title: string): { title: string; section: BossSection } | undefined {
  const definition = Object.hasOwn(modules, id) ? modules[id as BossModuleId] : undefined;
  return definition?.title === bossLabel(title) ? definition : undefined;
}

// 每个标签只在已核对的模块里对应一个业务语义。场景、关系不等价或字段含义合并时留给本人。
const keys: Readonly<Partial<Record<BossModuleId, Readonly<Record<string, string>>>>> = {
  BASE_INFO: {
    真实姓名: 'basics.full_name', 性别: 'basics.gender', 出生年月: 'basics.birth_date',
    证件类型: 'basics.id_card_type', 政治面貌: 'basics.political_status', 民族: 'basics.ethnicity',
    籍贯: 'basics.native_place', 婚姻状况: 'basics.marital_status', '身高(CM)': 'basics.height',
    '体重(KG)': 'basics.weight', 健康状况: 'basics.health_status', 现居住城市: 'basics.residence_region',
    特长: 'basics.personal_strengths',
  },
  CONTACT: { 本人手机号: 'basics.phone', 邮箱: 'basics.email' },
  EDUCATION: {
    学校名称: 'education.school_name', 学历: 'education.education_level', 学位: 'education.degree',
    专业: 'education.major', 时间段: 'education.date_range', 受教育类型: 'education.education_mode',
    年级排名: 'education.grade_rank', 主修课程: 'education.courses',
  },
  ENGLISH: { 英语等级: 'basics.english_level' },
  CERTIFICATE: { 其他证书类型: 'certificates.certificate_name' },
  PROJECT: { 项目名称: 'project.project_name', 项目描述: 'project.project_description',
    项目职责: 'project.responsibilities', 项目成果: 'project.achievements', 项目链接: 'project.project_url',
    项目职务: 'project.project_role', 项目时间: 'project.date_range' },
  FAMILY: {
    家庭亲属姓名: 'family.member_name', 家庭亲属关系: 'family.relation', 出生日期: 'family.birth_date',
    家庭亲属工作单位: 'family.employer', 家庭亲属职务: 'family.position',
  },
};

export function bossFieldKey(module: BossModuleId, section: BossSection, label: string): string | undefined {
  const name = bossLabel(label);
  if (module === 'WORK' && (section === 'work' || section === 'internship')) {
    if (name === '工作类型') return section + '.employment_type';
    const suffix = name === '公司名称' ? 'company_name' : name === '在职时间' ? 'date_range'
      : name === '职位名称' ? 'position' : name === '工作内容' ? `${section}_description` : undefined;
    return suffix ? `${section}.${suffix}` : undefined;
  }
  const rows = keys[module];
  if (section !== modules[module]?.section || !rows || !Object.hasOwn(rows, name)) return undefined;
  return rows[name];
}

const normalize = (text?: string | null): string => text?.normalize('NFKC').trim().toLowerCase() ?? '';
const dateKey = (text?: string | null): string => {
  const s = normalize(text);
  if (/^(至今|目前|现在)$/.test(s)) return '至今';
  const m = /^(\d{4})(?:[-/.年](\d{1,2})(?:[-/.月](\d{1,2})日?)?月?)?$/.exec(s);
  if (!m) return '';
  const [year, month, day] = m.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const limit = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!year || (m[2] && (month < 1 || month > 12)) || (m[3] && (day < 1 || day > limit[month - 1]))) return '';
  return [m[1], ...m.slice(2).filter(Boolean).map(v => v.padStart(2, '0'))].join('-');
};
const dateConflict = (page?: string, profile?: string | null): boolean => {
  const a = dateKey(page), b = dateKey(profile);
  return !!a && !!b && !(a === b || a.startsWith(b + '-') || b.startsWith(a + '-'));
};

export interface BossIdentity {
  occupied: boolean;
  // 只有已识别且为空的工作类型单选框允许用档案区段补全上下文。
  pendingWorkType?: boolean;
  workType?: string;
  name?: string;
  relation?: string;
  category?: string;
  level?: string;
  start?: string;
  end?: string;
  section?: BossSection;
}

function nameMatches(page: BossIdentity, record: RecordSummary): boolean {
  const name = normalize(page.name);
  if (!name) return false;
  const known = record.section === 'education' ? schoolNames(record)
    : record.section === 'family' ? [record.member_name ?? ''] : record.label.split('|');
  return known.some(candidate => !/^第\s*\d+\s*条$/.test(candidate.trim()) && normalize(candidate) === name);
}

function clueConflict(page: BossIdentity, record: RecordSummary): boolean {
  return (page.pendingWorkType && record.section !== 'work' && record.section !== 'internship') ||
    (!!page.section && page.section !== record.section) ||
    (!!normalize(page.relation) && !!normalize(record.relation) && normalize(page.relation) !== normalize(record.relation)) ||
    (!!normalize(page.level) && !!normalize(record.education_level) && bossOptionWord('education.education_level', page.level!) !== bossOptionWord('education.education_level', record.education_level!)) ||
    dateConflict(page.start, record.start_date) || dateConflict(page.end, record.end_date);
}

function identityMatches(current: BossIdentity, records: readonly RecordSummary[]): RecordSummary[] {
  return records.filter(r => nameMatches(current, r) && !clueConflict(current, r));
}

/** 编辑与写入复用同一套身份检查。只有可唯一指认的已有条目才能预选，不能按行号或档案顺序猜。 */
export function matchingBossRecord(
  current: BossIdentity, others: readonly BossIdentity[], records: readonly RecordSummary[],
): RecordSummary | undefined {
  if (!current.occupied || !current.name || (!current.section && !current.pendingWorkType)) return;
  const hits = identityMatches(current, records);
  if (hits.length !== 1 || bossRecordIssue(current, others, hits[0], records)) return;
  // 同一雇主可能先实习再入职。缺类型时至少需要一个相符的年月，不能只按公司名猜。
  if (current.pendingWorkType && ![[current.start, hits[0].start_date], [current.end, hits[0].end_date]]
    .some(([page, saved]) => page && saved && bossMonth(page) && bossMonth(page) === bossMonth(saved))) return;
  return hits[0];
}

/** 同名且缺证据时保留冲突。复核同一模块其他行，避免把同一份经历写到两条网页记录。 */
export function bossRecordIssue(
  current: BossIdentity, others: readonly BossIdentity[], target: RecordSummary, records: readonly RecordSummary[],
): string | undefined {
  const pool = records.filter(r => r.section === target.section);
  if (pool.filter(r => r.id === target.id).length !== 1 || clueConflict(current, target)) return '所选档案记录与网页栏位不符。';
  if (current.occupied) {
    if (!current.name) return '当前网页记录已有内容。请先核对并补全网页记录名称。';
    const hits = identityMatches(current, pool);
    if (hits.length !== 1 || hits[0].id !== target.id) return '现有网页记录与所选档案记录无法唯一对应。';
  }
  if (others.some(row => row.occupied && !clueConflict(row, target) && (!row.name || nameMatches(row, target)))) {
    return '本模块其他条目可能已经记录了同一段经历，请先核对网页条目。';
  }
}

export function bossSourceMatches(field: ParsedField, item: ResolveResultItem, recordId?: string): boolean {
  const source = item.source;
  return item.field_id === field.fieldId && item.status === 'resolved' && !!item.value &&
    !item.requires_confirmation && !!source && source.record_slot == null &&
    field.keyCandidates.length === 1 && field.keyCandidates[0] === source.field_key &&
    (field.groupId === BOSS_GROUP_ID ? !!recordId && source.record_id === recordId
      : !field.groupId && field.section === 'basics' && source.record_id === null);
}

const optionWord = (text: string) => bossLabel(text).toLowerCase();

/** 枚举等价只在同一业务字段生效。相似文字和带额外条件的选项保留人工。 */
export function bossOptionWord(key: string, text: string): string {
  const word = optionWord(text);
  if (key === 'education.degree') return word.replace(/^(学士|硕士|博士|无)学位$/, '$1');
  if (key === 'education.education_level') {
    if (word === '博士研究生') return '博士';
    if (word === '硕士研究生') return '硕士';
    if (word === '专科' || word === '大学专科') return '大专';
    if (word === '大学本科') return '本科';
  }
  if (key === 'basics.english_level' || key === 'language.exam_type') {
    const short = word.replace(/^((?:cet|tem))-([48]|6)$/, '$1$2');
    if (/^(英语四级|大学英语四级)$/.test(short)) return 'cet4';
    if (/^(英语六级|大学英语六级)$/.test(short)) return 'cet6';
    if (short === '英语专业四级') return 'tem4';
    if (short === '英语专业八级') return 'tem8';
    if (short === '托福') return 'toefl';
    if (short === '多邻国英语测试') return 'det';
    if (short === '托业') return 'toeic';
    return short;
  }
  return word;
}

export function uniqueBossOption(key: string, candidates: readonly string[], options: readonly string[]): number | undefined {
  const words = options.map(option => bossOptionWord(key, option));
  for (const candidate of candidates) {
    const target = bossOptionWord(key, candidate);
    if (!target) continue;
    const hits = words.flatMap((word, i) => word === target ? [i] : []);
    if (hits.length > 1) throw new Error('网页有多个同名选项，请手工核对。');
    if (hits.length) return hits[0];
  }
}

export function bossMonth(raw: string): string | undefined {
  const date = dateKey(raw);
  return /^\d{4}-\d{2}(?:-\d{2})?$/.test(date) ? date.slice(0, 7) : undefined;
}

export function bossMonths(raw: string, count: number): string[] | undefined {
  const dates = raw.normalize('NFKC').trim().split(/\s*(?:~|至(?=\s*\d)|–|—)\s*/);
  if (dates.length !== count) return undefined;
  const months = dates.map(bossMonth);
  if (months.some(month => !month) || (months.length === 2 && months[0]! > months[1]!)) return undefined;
  return months as string[];
}

const CN_PROVINCE = /^(北京(?:市)?|天津(?:市)?|上海(?:市)?|重庆(?:市)?|河北(?:省)?|山西(?:省)?|辽宁(?:省)?|吉林(?:省)?|黑龙江(?:省)?|江苏(?:省)?|浙江(?:省)?|安徽(?:省)?|福建(?:省)?|江西(?:省)?|山东(?:省)?|河南(?:省)?|湖北(?:省)?|湖南(?:省)?|广东(?:省)?|海南(?:省)?|四川(?:省)?|贵州(?:省)?|云南(?:省)?|陕西(?:省)?|甘肃(?:省)?|青海(?:省)?|台湾(?:省)?|内蒙古(?:自治区)?|广西(?:壮族自治区)?|西藏(?:自治区)?|宁夏(?:回族自治区)?|新疆(?:维吾尔自治区)?|香港(?:特别行政区)?|澳门(?:特别行政区)?)$/;

export function bossRegionParts(raw: string): string[] | undefined {
  const parts = raw.normalize('NFKC').trim().split(/\s*(?:\/|>|→)\s*/);
  if (parts.some(part => !part) || parts.length > 5) return undefined;
  if (CN_PROVINCE.test(parts[0])) parts.unshift('中国');
  return parts.length >= 2 && (parts[0] === '中国' || parts[0] === '海外') ? parts : undefined;
}

export function bossRegionWord(label: string): string {
  return optionWord(label).replace(/(?:维吾尔|壮族|回族)?自治区$|特别行政区$|[省市]$/, '');
}

export function workSection(value?: string): 'work' | 'internship' | undefined {
  const type = bossLabel(value ?? '');
  if (type === '实习') return 'internship';
  if (type === '全职' || type === '兼职') return 'work';
}

export function bossWorkTypeCheck(page: string, saved?: string): 'matched' | 'conflict' | 'unverified' {
  const current = bossLabel(page);
  const concrete = saved?.split('|').map(bossLabel).filter(value => /^(全职|兼职|实习)$/.test(value)) ?? [];
  if (!concrete.length || !/^(全职|兼职|实习)$/.test(current)) return 'unverified';
  return concrete.includes(current) ? 'matched' : 'conflict';
}

// 由条目身份决定的字段不能只凭单个值改写。控件与键都必须来自本次站点解析。
const identityKeys = new Set([
  'basics.full_name', 'basics.id_card_type', 'education.school_name', 'education.education_level',
  'work.company_name', 'internship.company_name', 'work.employment_type', 'internship.employment_type', 'project.project_name',
  'family.member_name', 'family.relation', 'certificates.certificate_name',
]);

export function bossCanOverwrite(field: ParsedField): boolean {
  const [key] = field.keyCandidates;
  return field.current_value !== null && field.keyCandidates.length === 1 && !!key &&
    !identityKeys.has(key) && !key.endsWith('.date_range') &&
    ['text', 'number', 'textarea', 'email', 'tel', 'url', 'panel_select', 'date_panel',
      'date', 'month', 'region_cascade', 'search_select'].includes(field.control.type);
}
