import type { FillResolveResponse, RecordSummary, ResolveSource } from '../messaging';
import type { ParsedField } from '../parser/types';
import { valueToInputString, verifyReadBack } from '../fill/executor';

export interface FieldDecision {
  fieldId: string;
  action: 'fill' | 'correct' | 'keep' | 'blocked';
  reason: string;
}

export interface FormDecision {
  items: FieldDecision[];
  selected: string[];
  overrides: string[];
  blockers: string[];
}

const PROFILE_SECTIONS = new Set(['basics', 'intention']);
const AGGREGATE_KEYS = new Set(['work.has_experience', 'education.has_overseas_study_experience']);
const DECLARATION = /承诺|本人声明|本人申明|同意.*(条款|协议)|承诺时间/;

/** 个人资料和申请级汇总值不属于经历记录，不要求组绑定。 */
export function requiresRecordBinding(source: NonNullable<FillResolveResponse['results'][number]['source']>): boolean {
  return !PROFILE_SECTIONS.has(source.field_key.split('.')[0]) && !AGGREGATE_KEYS.has(source.field_key);
}

const HIGH_SCHOOL_FIELDS = new Set(['education.school_name', 'education.start_date', 'education.end_date']);
const HIGH_SCHOOL_LEVELS = new Set(['高中', '普通高中', '高级中学']);

/** 51job 同一张教育表有时也询问高中的学校和时间。只在手动确认时复核独立来源。
 * 未标记的字段仍须严格匹配原组绑定，不能依靠标签或提示文案推断记录身份。 */
export function matchesConfirmedRecord(
  source: ResolveSource,
  field: ParsedField | undefined,
  binding: string | undefined,
  records: readonly RecordSummary[],
  job51Section?: string | null,
): boolean {
  if (!field?.groupId || !binding || !source.record_id) return false;
  if (source.record_slot == null) return source.record_id === binding;
  if (source.record_slot !== 'edu_high_school' || job51Section !== 'education' ||
      field.section !== 'education' || source.match_method !== 'alias' || !HIGH_SCHOOL_FIELDS.has(source.field_key)) {
    return false;
  }
  if (!records.some(r => r.id === binding && r.section === 'education')) return false;
  const schools = records.filter(r => r.section === 'education' && HIGH_SCHOOL_LEVELS.has(r.education_level ?? ''));
  return schools.length === 1 && schools[0].id === source.record_id;
}

/** 只使用当前页面证据及本轮绑定，不用后端默认值反推身份。 */
export function decideForm(
  fields: readonly ParsedField[],
  response: FillResolveResponse,
  bindings: Readonly<Record<string, string>>,
  records: readonly RecordSummary[],
  profileProjectionKeys: ReadonlySet<string> = new Set(),
): FormDecision {
  const plan: FormDecision = { items: [], selected: [], overrides: [], blockers: [] };
  const byId = new Map(response.results.map((r) => [r.field_id, r]));
  const recordById = new Map(records.map((r) => [r.id, r]));
  for (const field of fields) {
    const result = byId.get(field.fieldId);
    const current = field.current_value?.trim() ?? '';
    const block = (reason: string, required = field.control.required): void => {
      plan.items.push({ fieldId: field.fieldId, action: 'blocked', reason });
      if (required) plan.blockers.push(`${field.label || field.fieldId}：${reason}`);
    };
    if (DECLARATION.test(field.label)) {
      block('声明或承诺需要核对正文与授权', true);
      continue;
    }
    if (!result || result.status !== 'resolved' || !result.value || !result.source) {
      block(result?.reason || '暂无确定资料值', !current && field.control.required);
      continue;
    }
    if (result.requires_confirmation || result.confidence === 'low' || result.source.match_method === 'semantic') {
      block('证据不足，不能自动执行', true);
      continue;
    }
    const section = result.source.field_key.split('.')[0];
    const recordId = result.source.record_id;
    const profileProjection = result.source.field_key === 'education.degree_cert_date' &&
      section === 'education' && profileProjectionKeys.has(result.source.field_key);
    if (PROFILE_SECTIONS.has(section) && field.section && !PROFILE_SECTIONS.has(field.section)) {
      block('记录表单中的个人字段来源未经确认', true);
      continue;
    }
    if (profileProjection) {
      if (!recordId || recordById.get(recordId)?.section !== 'education') {
        block('个人信息投影的教育记录身份未确认', true);
        continue;
      }
    } else if (requiresRecordBinding(result.source)) {
      const binding = field.groupId ? bindings[field.groupId] : undefined;
      if (!binding || !recordById.has(binding)) {
        block('记录身份未确定，禁止使用默认记录', true);
        continue;
      }
      if (recordId !== binding) {
        block('字段来源与绑定记录不一致', true);
        continue;
      }
    }
    const expected = valueToInputString(result.value);
    if (!expected.trim()) {
      block('目标值为空', !current && field.control.required);
      continue;
    }
    if (current && verifyReadBack(field.control, expected, current)) {
      plan.items.push({ fieldId: field.fieldId, action: 'keep', reason: '已有值与资料等价' });
      continue;
    }
    plan.items.push({
      fieldId: field.fieldId,
      action: current ? 'correct' : 'fill',
      reason: current ? '身份及字段来源确定，按资料修正' : '资料值明确，填写空字段',
    });
    plan.selected.push(field.fieldId);
    if (current) plan.overrides.push(field.fieldId);
  }
  return plan;
}
