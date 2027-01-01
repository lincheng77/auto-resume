import type { RecordSummary } from './messaging';

type Row = { label: string; current_value?: string | null };
const key = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const year = (s?: string | null) => s?.match(/(?:19|20)\d{2}/)?.[0];
const level = (s?: string | null) => {
  const v = key(s ?? '');
  return v.match(/博士|硕士|本科|大专|专科|高中|中专/)?.[0]?.replace('大专', '专科') ?? '';
};

export function schoolNames(record: RecordSummary): string[] {
  if (record.section !== 'education') return [];
  const seen = new Set<string>();
  return [...record.label.split('|'), ...(record.school_aliases ?? [])].filter(name => {
    const id = key(name);
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

// 主校名与“其他学校”一起看。混合表里的高中信息属于另一条记录。
export function educationIdentity(rows: readonly Row[]) {
  const values = rows.map(r => ({
    label: key(r.label).replace(/^本科(?:阶段|期间)?(?=.+)/, '').replace(/[:：]$/, ''),
    text: key(r.current_value ?? ''),
  })).filter(row => row.text && !/^(?:--+|请选择|请输入|暂无)$/.test(row.text));
  const read = (pattern: RegExp) => values.find(v => pattern.test(v.label))?.text;
  const primary = read(/^(?:学校|院校|学校名称|院校名称|毕业院校|毕业学校|就读学校|就读院校|所在学校|所在院校)$/);
  const other = read(/^其[他它](?:学校|院校)(?:名称)?$/);
  const otherSelected = !!primary && /^其[他它](?:学校|院校)?$/.test(primary);
  const name = !primary || otherSelected ? other : primary;
  return {
    name, otherSelected, level: level(read(/^(?:学历|学历层次|学历类别|学历水平)$/)),
    start: year(read(/^(?:入学|开始|起始)(?:日期|时间|年份)$/)),
    end: year(read(/^(?:毕业|结束)(?:日期|时间|年份)$/)),
  };
}

type Evidence = ReturnType<typeof educationIdentity>;
function conflicts(page: Evidence, rec: RecordSummary): boolean {
  const differs = (a?: string, b?: string) => !!a && !!b && a !== b;
  return differs(page.level, level(rec.education_level)) ||
    differs(page.start, year(rec.start_date)) || differs(page.end, year(rec.end_date));
}

export function educationCompatible(page: Evidence, rec: RecordSummary) {
  return rec.section === 'education' && !conflicts(page, rec) &&
    (!page.name || schoolNames(rec).some(s => key(s) === page.name));
}

export function matchingEducation(rows: readonly Row[], records: readonly RecordSummary[]) {
  const page = educationIdentity(rows);
  if (!page.name) return [];
  return records.filter(rec => educationCompatible(page, rec));
}

/** 只读卡没有结构化字段时，只有归属唯一才能据此编辑或排除。 */
export function educationCardDecision(cards: readonly string[], target: RecordSummary, records: readonly RecordSummary[]) {
  const blocked = { action: 'review' as const, index: -1 };
  const pool = records.filter(r => r.section === 'education');
  if (!pool.some(r => r.id === target.id)) return blocked;
  const claimed = new Set<string>();
  let index = -1;
  for (const [i, raw] of cards.entries()) {
    const text = key(raw);
    const years = [...text.matchAll(/(?:19|20)\d{2}/g)].map(m => m[0]);
    const degrees = new Set([...text.matchAll(/博士|硕士|本科|大专|专科|高中|中专/g)].map(m => level(m[0])));
    if (years.length > 2 || degrees.size > 1) return blocked;
    const hits = pool.filter(r => {
      if (!schoolNames(r).some(name => {
        const normalized = key(name);
        const at = text.indexOf(normalized);
        if (normalized.length < 2 || at < 0) return false;
        // 只读文本缺少字段边界。附属机构和独立学院需登记其完整校名。
        return !/^(?:附属|附中|附小|独立学院|分校)/.test(text.slice(at + normalized.length));
      })) return false;
      const entry = year(r.start_date), exit = year(r.end_date);
      if (degrees.size && level(r.education_level) && !degrees.has(level(r.education_level))) return false;
      if (years.length === 2) return (!entry || years[0] === entry) && (!exit || years[1] === exit);
      return !years.length || !entry || !exit || years[0] === entry || years[0] === exit;
    });
    if (hits.length !== 1 || claimed.has(hits[0].id)) return blocked;
    claimed.add(hits[0].id);
    if (hits[0].id === target.id) index = i;
  }
  return index < 0 ? { action: 'add' as const, index } : { action: 'edit' as const, index };
}
