import { directSource, educationModeOptions } from './boss-education';
import type { ParsedField } from '../parser/types';
import type { ResolveResultItem } from '../messaging';
import { splitValueCandidates, valueToInputString } from '../fill/executor';
import { bossCanOverwrite, bossMonths, bossOptionWord, bossRegionParts, bossRegionWord, bossSourceMatches, workSection } from '../adapters/boss-campus-rules';

// 已知字段以站点键为准。只有说明性文本可接受同区段的本机别名命中。
const descriptions = new Set([
  'basics.personal_strengths', 'basics.self_introduction', 'basics.hobbies', 'basics.career_plan',
  'education.courses', 'education.major', 'education.college', 'work.department', 'work.position',
  'work.work_description', 'internship.department', 'internship.position', 'internship.internship_description',
  'project.project_description', 'project.responsibilities', 'project.achievements',
]);

// 只取能放下的连续完整语句。首句就超限时不截断，留给本人编辑。
export function excerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  const units = text.match(/[^。！？!?；;\n]+(?:[。！？!?；;\n]+|$)/gu) ?? [];
  let end = 0;
  for (const unit of units) {
    const pos = text.indexOf(unit, end) + unit.length;
    if (pos > max) break;
    end = pos;
  }
  return text.slice(0, end).trim() || text;
}

// 比较网页实际可表达的精度。原值仅留在当前标签，既不送模型也不进入覆盖命令。
function sameValue(field: ParsedField, key: string, text: string, aliases: string[]): boolean {
  const page = field.current_value;
  if (!page) return false;
  if (field.control.type === 'date_panel') {
    const count = key.endsWith('.date_range') ? 2 : 1;
    const a = bossMonths(page, count), b = bossMonths(text, count);
    if (a && b) return a.join('/') === b.join('/');
  }
  if (field.control.type === 'region_cascade') {
    const a = bossRegionParts(page), b = bossRegionParts(text);
    if (a && b) return a.map(bossRegionWord).join('/') === b.map(bossRegionWord).join('/');
  }
  if (['panel_select', 'search_select'].includes(field.control.type) || key === 'education.school_name' || key === 'education.degree') {
    return [...splitValueCandidates(text), ...aliases].some(candidate =>
      bossOptionWord(key, candidate) === bossOptionWord(key, page));
  }
  const normalize = (s: string) => s.normalize('NFKC').replace(/\r\n?/g, '\n').trim();
  return normalize(page) === normalize(text);
}

// A club entry can contain a title and several paragraphs. Keep at least one
// complete unit per entry and distribute remaining room in profile order.
export function clubExcerpt(text: string, limit: number, lengths?: number[]): string {
  if (text.length <= limit) return text;
  let parts: string[];
  if (lengths?.length) {
    let offset = 0;
    parts = lengths.map(length => {
      const value = text.slice(offset, offset + length);
      offset += length + 1;
      return value;
    });
    if (parts.join('\n') !== text || parts.some(p => !p.trim())) return text;
  } else {
    // Older servers only supplied the rendered summary. Recognize clear line headers.
    parts = text.split(/\n(?=[^：\n]+：)/u);
    if (parts.length === 1 && text.includes('\n')) return text;
  }
  const choices = parts.map(part => {
    const header = part.match(/^[^：\n]+：/u)?.[0] ?? '';
    const body = part.slice(header.length);
    const units = body.match(/[^。！？!?；;\n]+(?:[。！？!?；;\n]+|$)/gu) ?? [];
    let end = 0;
    return units.map(unit => {
      end = body.indexOf(unit, end) + unit.length;
      return header.length + end;
    });
  });
  if (choices.some(list => !list.length)) return text;
  const selected = choices.map(list => list[0]);
  let room = limit - selected.reduce((sum, size) => sum + size, parts.length - 1);
  if (room < 0) return text;
  for (let round = 1; room > 0; round++) {
    let changed = false;
    for (const [i, options] of choices.entries()) {
      const next = options[round];
      if (!next || next - selected[i] > room) continue;
      room -= next - selected[i];
      selected[i] = next;
      changed = true;
    }
    if (!changed) break;
  }
  return selected.map((end, i) => parts[i].slice(0, end).trimEnd()).join('\n');
}

const educationOverrides = new Set(['education.degree', 'education.education_mode', 'education.courses']);

export function previewRow(field: ParsedField, item: ResolveResultItem | undefined, recordId?: string, edit?: string, aliases: string[] = [], unified = false) {
  const key = item?.source?.field_key;
  const local = !field.keyCandidates.length && key && key.startsWith(field.section + '.') &&
    descriptions.has(key) && item.confidence === 'high' && ['text', 'textarea'].includes(field.control.type);
  const matched = local ? { ...field, keyCandidates: [key] } : field;
  const valid = !!item && bossSourceMatches(matched, item, recordId);
  const existing = field.current_value !== null;
  const text = valid && item?.value ? valueToInputString(item.value).replace(/\r\n?/g, '\n').trim() : '';
  const modeOptions = directSource(item) ? educationModeOptions(field, text, unified) : [];
  const same = !!text && !!key && sameValue(field, key, text, [...aliases, ...modeOptions]);
  const override = existing && !!text && !same && bossCanOverwrite(field);
  const writable = valid && !!text && (!existing || override);
  const max = field.control.constraints?.maxlength;
  const limit = typeof max === 'number' && max >= 0 && ['text','textarea'].includes(field.control.type) ? max : null;
  const long = writable && limit !== null && text.length > limit;
  // 单个草稿可以覆盖多条经历。无法兼顾每条时保留全文供手工或 AI 精简。
  const clubSummary = key === 'basics.club_activities_summary';
  const editable = writable && item?.value?.type === 'string' && field.control.type === 'textarea' &&
    (clubSummary || (long && !!key && descriptions.has(key)));
  const localDraft = editable && long ? (clubSummary ? clubExcerpt(text, limit!, item?.shortening?.part_lengths)
    : excerpt(text, limit!)) : text;
  const draft = editable ? edit ?? localDraft : '';
  const employment = key === 'work.employment_type' || key === 'internship.employment_type';
  // 不把「实习记录」猜成实习，也不把所有工作猜成全职。用工性质必须明确且与区段相符。
  const typeVerified = !employment || (directSource(item) && field.control.type === 'panel_select' &&
    splitValueCandidates(text).length === 1 && workSection(text) === field.section);
  const ready = writable && typeVerified && (editable ? !!draft.trim() && (limit === null || draft.length <= limit) : !long);
  // 只预选已绑定记录的直接匹配。覆盖范围单独限定，不能让草稿、歧义候选或建议继承默认授权。
  const defaultSelected = ready && !editable && !local && !!recordId && !!key &&
    ((field.section === 'education' && key.startsWith('education.') && (!existing || educationOverrides.has(key))) ||
     (!existing && (field.section === 'work' || field.section === 'internship') && key.startsWith(field.section + '.'))) &&
    directSource(item) && splitValueCandidates(text).length === 1;
  return { field, item, ready, long, limit, text: modeOptions[0] ?? text, modeOptions, editable, draft, localDraft, clubSummary, same, override, defaultSelected,
    defaultOverride: override && defaultSelected };
}
