import { BOSS_GROUP_ID, bossSourceMatches } from '../adapters/boss-campus-rules';
import { splitValueCandidates, valueToInputString } from '../fill/executor';
import type { FillResolveResponse, ResolveResultItem } from '../messaging';
import type { ParsedField, ParseSummary } from '../parser/types';

const modeKey = 'education.education_mode';
const evidenceKeys = [
  ['education.admission_category', '招生类别'],
  ['education.is_national_unified_admission', '是否统招'],
] as const;

// 仅在本次已绑定的教育下拉匹配中查证招生类别。辅助项没有网页控件，不进入预览、AI 或写入列表。
export function admissionEvidence(summary: ParseSummary, recordId?: string): ParsedField[] {
  if (!recordId || summary.bossCampus?.section !== 'education') return [];
  const mode = summary.fields.find(f => f.section === 'education' && f.groupId === BOSS_GROUP_ID &&
    f.control.type === 'panel_select' && f.keyCandidates.length === 1 && f.keyCandidates[0] === modeKey);
  if (!mode) return [];
  return evidenceKeys.map(([key, label]) => ({ ...mode, fieldId: 'evidence_' + key.split('.')[1],
    keyCandidates: [key], label, current_value: null, control: { type: 'text', required: false } }));
}

export function directSource(item: ResolveResultItem | undefined): boolean {
  return !!item?.source && ['exact_key', 'platform_alias', 'alias'].includes(item.source.match_method) &&
    (item.confidence === 'high' || item.confidence === 'medium');
}

export function readAdmissionEvidence(
  resolved: FillResolveResponse, fields: readonly ParsedField[], recordId?: string,
): boolean {
  if (fields.length !== evidenceKeys.length || !recordId) return false;
  let confirmed = false;
  for (const field of fields) {
    const hits = resolved.results.filter(r => r.field_id === field.fieldId);
    if (hits.length !== 1) return false;
    const item = hits[0];
    if (item.status === 'missing' && !item.value && !item.requires_confirmation &&
        (!item.missing_cause || item.missing_cause === 'no_value')) continue;
    if (!bossSourceMatches(field, item, recordId) || !directSource(item) || !item.value) return false;
    const value = valueToInputString(item.value).trim();
    if (field.keyCandidates[0] === 'education.admission_category') {
      // 枚举在没有网页选项时会透传整条候选链。非定向描述培养去向，不能单独证明统招。
      const categories = splitValueCandidates(value);
      if (categories.some(c => c !== '统招' && c !== '非定向')) return false;
      confirmed ||= categories.includes('统招');
    } else {
      if (value !== '是') return false;
      confirmed = true;
    }
  }
  return confirmed;
}

// 只有同条教育记录同时明确了学习方式与统招事实，才接受网站的合并选项。
export function educationModeOptions(field: ParsedField, text: string, unified: boolean): string[] {
  return unified && field.control.type === 'panel_select' && field.keyCandidates[0] === modeKey && text === '全日制'
    ? ['全日制统招', '全日制统分统招', '全日制'] : [];
}
