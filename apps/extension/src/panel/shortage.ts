// P4.4：检测「资料记录多于页面条目」的缺口（纯函数，无 Vue/DOM 依赖，供面板提示与单测）。
// 口径：页面条目数 = results 中记录类字段（source.record_id 非空）按 groupId 去重后的组数，
//       按 source.field_key 的区段聚合；资料条数 = resolve 响应 records 摘要按 section 计数。
//       独立字段（无 record_id）不参与；仅报缺口（need > have）。

export interface ShortageInputRecord {
  id: string;
  section: string;
}

export interface ShortageInputResult {
  field_id?: string;
  groupId?: string | null;
  source?: { record_id?: string | null; field_key?: string } | null;
}

export interface SectionShortage {
  section: string;
  have: number;
  need: number;
}

export function detectShortage(
  records: ShortageInputRecord[],
  results: ShortageInputResult[],
): SectionShortage[] {
  // 资料侧：按 section 计数
  const needBySection = new Map<string, number>();
  for (const r of records) {
    needBySection.set(r.section, (needBySection.get(r.section) ?? 0) + 1);
  }

  // 页面侧：记录类字段的 (section, groupId) 去重计数
  const seenPairs = new Set<string>();
  const haveBySection = new Map<string, number>();
  for (const res of results) {
    const rid = res.source?.record_id;
    const key = res.source?.field_key;
    const gid = res.groupId ?? res.field_id ?? null; // 无组信息的独立记录字段退化为 field 维度
    if (!rid || !key || !gid) continue;
    const section = key.split('.', 1)[0];
    const pair = `${section}\u0000${gid}`;
    if (seenPairs.has(pair)) continue;
    seenPairs.add(pair);
    haveBySection.set(section, (haveBySection.get(section) ?? 0) + 1);
  }

  const out: SectionShortage[] = [];
  for (const [section, need] of needBySection) {
    const have = haveBySection.get(section) ?? 0;
    if (need > have) out.push({ section, have, need });
  }
  // 稳定输出顺序（按 section 名），便于快照断言
  return out.sort((a, b) => a.section.localeCompare(b.section));
}
