// T26（2026-11-11 歧义裁决多轮消解断链排查，任务书要求①）：「summary.fields + chosenCandidate
// → 二次 resolve 请求 fields」的映射从 App.vue rematch() 抽出为纯函数，供
// scripts/identity-unit.mjs 单测复现/排除断点（ambiguous 行选 education.end_date →
// 「重新匹配」两次仍 ambiguous：离线 match_field(key_candidates=[chosen], scope) 已直证
// exact_key/high，断点在 rematch→请求构建→后端之间，本函数是请求构建环节的可测内核）。
// 边界：仅改写带裁决的字段——keyCandidates=[所选 key]（用户显式选择置顶，协议 §4 多轮
// resolve 的 key_candidates 语义）；其余字段原对象原样返回（不拷贝、不改写，与抽出的
// 内联实现行为一致）；不改写入参、不做任何匹配推断（匹配在后端）。
// 隐私边界：与 identityBinding.ts 同边界——只在面板内存操作；chosen 的值来自后端 ambiguous
// 候选下发的 field_key，页面原值不出面板、不上行。

import type { ParsedField } from '../parser/types';

/**
 * 二次 resolve 请求的 fields 组装（纯函数）：
 * - fields：当前解析 summary 的字段列表；
 * - chosen：field_id → 用户在 ambiguous 候选中选定的 field_key（无裁决的字段不在表中）。
 * 命中 chosen 的字段浅拷贝并置 keyCandidates=[chosen]；其余字段原样（同一对象引用）返回。
 */
export function buildRematchFields(
  fields: ParsedField[],
  chosen: Record<string, string>,
): ParsedField[] {
  return (fields ?? []).map((f) => {
    const key = chosen?.[f.fieldId];
    return key ? { ...f, keyCandidates: [key] } : f;
  });
}
