// T18c-① 页面身份预绑定（docs/implementation-plan.md T18c，2026-11-08 教育经历实测）：
// 编辑态表单的组↔记录绑定此前由后端建议，但协议 §5 隐私红线不上传页面已有值
//（CurrentValue 只传状态枚举），后端永远看不见「这张卡是哪条记录」——其建议只能来自
// 组内已 resolved 值（未绑定时即确定性默认记录），恒命中默认记录自身（自我印证），
// 多组场景还会把同一默认记录绑给每个新组（硕士卡被本科数据覆盖的根因，见 T18c-②）。
// 页面真实身份值只在面板本地可得（ParsedField.current_value），记录标签经
// AR_LIST_RECORDS / AR_RESOLVE 回传（RecordSummary.label）→ 身份识别必须在面板做：
// 身份字段（学校名称/公司名称等）的页面值与同区段记录标签做归一化包含匹配，
// 唯一命中 → 作为该组绑定（bindings[gid]=recordId）随首轮 AR_RESOLVE 回传
//（groups[].bound_record_id 协议参数早已存在，无协议变更），依据文案入 identityBases
// 供绑定区「建议依据」展示。
// 隐私边界：本模块是纯函数，只在面板内存中比较页面值与记录标签；上报后端的只有
// recordId（绑定向导所需），页面原值与记录匹配过程不出本模块、不上行。
// T31（2026-11-11 实习/工作合并分区 T12 自动续填实测，docs/implementation-plan.md T31）：
// suggestIdentityBindings 扩展 allowedSections（合并分区无 T18 标注的组在激活分区映射
// sections 内匹配——旧版整组跳过导致续填轮绑定必丢、组落默认记录串数据）与同名多命中
// 日期严格消歧：按 start/end 角色分别对齐可用年份，冲突候选淘汰（年份集合无角色相交会
// 把 start 冲突的候选误判命中，主会话初审反例：表单 2020~2024 vs 候选 2021~2024）；
// 仍歧义 → 无建议，绝不自动串记录（App.vue autoRefill 门槛拦截自动填充，留绑定下拉手选）。
// T31 收敛（主会话意见）：不做跨轮 carry/签名记忆——续填轮表单已写入身份+日期值，身份
// 匹配可重新推导绑定。红线：不读密码框/验证码/隐藏域（调用方只传解析器产出的 ParsedField）；
// 不做网络请求。

import { educationIdentity, educationCompatible, matchingEducation, schoolNames } from '../education';
import type { ParsedField } from '../parser/types';
import type { RecordSummary } from '../messaging';

/** 组↔记录身份建议：recordId=建议绑定的资料记录；basis=「建议依据」展示文案 */
export interface IdentitySuggestion {
  recordId: string;
  basis: string;
}

/** 可识别「这段对应哪条记录」的身份字段名（label trim 后精确 ∈ 集合才算）。
 *  教育（学校名称/毕业院校/院校）+ 工作/实习（公司名称/单位名称/公司全称/工作单位/供职单位）；
 *  「学历」等非身份字段不入集（防学历层次值把组误绑到同名记录）。 */
export const IDENTITY_LABELS: ReadonlySet<string> = new Set([
  '学校名称',
  '学校', // 银联模板（cid=10150073）教育经历表单的院校字段标签即「学校」，2026-12-01 实测
  '毕业院校',
  '毕业学校',
  '就读学校',
  '其他学校',
  '院校',
  '公司名称',
  '单位名称',
  '公司全称',
  '工作单位',
  '供职单位',
  '项目名称',
  '项目/课题名称',
  '课题名称',
  '成员姓名',
  '亲属姓名',
]);

/** 身份文本归一化：NFKC（全半角）→ 去全部空白 → trim（大小写对中文无感，保持保守不折叠） */
export function normalizeIdentityText(text: string): string {
  return (text ?? '').normalize('NFKC').replace(/\s+/g, '').trim();
}

/** 日期证据控件类型：panel 驱动的日期系控件（date_panel 含 month_only 变体，T11） */
const DATE_VALUE_TYPES: ReadonlySet<string> = new Set(['date', 'month', 'datetime-local', 'date_panel']);
/** 日期证据标签兜底：控件类型判不了时按标签文本（入职时间/毕业时间/起止日期…） */
const DATE_LABEL_RE = /时间|日期/;
/** T31 起止角色标签：开始侧（开始/起始/入职/入学/参加工作） */
const START_LABEL_RE = /开始|起始|入职|入学|参加工作/;
/** T31 起止角色标签：结束侧（结束/截止/离职/毕业） */
const END_LABEL_RE = /结束|截止|离职|毕业/;

/** 字段是否携带日期值证据（控件类型或标签判定；只看解析器产出的 label/control，无 DOM 访问） */
function isDateishField(f: ParsedField): boolean {
  if (DATE_VALUE_TYPES.has(f.control?.type ?? '')) return true;
  return DATE_LABEL_RE.test(f.label ?? '');
}

/**
 * T31 日期证据（2026-11-11 实习/工作合并分区同名公司实测）：文本中的四位年份集合
 * （仅收 19xx/20xx，去重升序）。页面日期显示格式差异（2024-07-01 / 2024.07 / 2024年7月）
 * 归一化后都稳定出同一年 → 页面值与资料记录日期可按年份粒度对齐（T27b 同款放宽）。
 */
export function extractDateYears(text: string): string[] {
  const out = new Set<string>();
  for (const m of (text ?? '').matchAll(/\d{4}/g)) {
    const s = m[0];
    if (/^(19|20)\d{2}$/.test(s)) out.add(s);
  }
  return [...out].sort();
}

/** 起止角色分开的年份证据（角色不分的年份集合相交会把 start 冲突的候选误判命中——
 *  主会话初审反例：表单 2020~2024 vs 候选 2021~2024，end 同年相交但 start 矛盾） */
export interface DateYearEvidence {
  start: string[];
  end: string[];
}

/**
 * T31 表单组内日期证据：日期类字段（控件类型 ∈ DATE_VALUE_TYPES 或标签含「时间/日期」）
 * 非空 current_value 按标签起止角色归入 start/end 年份集合（去重升序）；角色不明（两类
 * 标注都不中，如「起止时间」单框区间）不作为角色证据（宁缺证据不猜角色）。某角色为空
 * 数组 = 该角色无页面证据。
 */
export function pageDateEvidence(members: readonly ParsedField[]): DateYearEvidence {
  const start = new Set<string>();
  const end = new Set<string>();
  for (const m of members ?? []) {
    if (!isDateishField(m)) continue;
    const v = m.current_value ?? '';
    if (!v.trim()) continue;
    const label = m.label ?? '';
    const isStart = START_LABEL_RE.test(label);
    const isEnd = END_LABEL_RE.test(label);
    if (!isStart && !isEnd) continue;
    for (const y of extractDateYears(v)) {
      if (isStart) start.add(y);
      if (isEnd) end.add(y);
    }
  }
  return { start: [...start].sort(), end: [...end].sort() };
}

/** 资料记录的日期证据：start_date/end_date 各自提取年份集合（角色天然分开） */
export function recordDateEvidence(r: RecordSummary): DateYearEvidence {
  return {
    start: extractDateYears(r.start_date ?? ''),
    end: extractDateYears(r.end_date ?? ''),
  };
}

/**
 * T31 角色冲突判定：某角色页面有证据且记录该角色有年份、但两个集合不相交 → 记录与表单
 * 矛盾（如页面 start=2020 而记录 start=2021）。任一角色无证据或无年份 → 不构成冲突
 * （无从否定；歧义由「唯一幸存」规则兜住）。
 */
export function dateEvidenceConflicts(page: DateYearEvidence, rec: DateYearEvidence): boolean {
  const clash = (p: string[], r: string[]): boolean =>
    p.length > 0 && r.length > 0 && !r.some((y) => p.includes(y));
  return clash(page.start, rec.start) || clash(page.end, rec.end);
}

/**
 * 组↔记录身份预绑定建议（纯函数）。
 * - 按 groupId 分组（无 groupId 的字段跳过）；组 section = 组内字段 section（T18 标注）
 *   非空值的唯一值。
 * - T31 扩展：allowedSections（激活分区映射的 sections，App.vue 传入）给到时，无 T18
 *   标注的组（合并分区如「实习/工作经历」→ [internship, work]，单候选标注不生效）也在
 *   allowedSections 内的记录池做身份匹配；有标注的组维持原区段池、标注不在 allowedSections
 *   内则跳过（不得跨分区绑）。allowedSections 缺省 → 行为与旧版完全一致（无标注组跳过）。
 * - 身份字段 = 组内第一个 label(trim) ∈ IDENTITY_LABELS 且 current_value 非空非 null 的字段。
 * - 匹配：normalize(页面值) 与 normalize(记录标签) 双向包含（任一包含另一即命中）；
 *   页面值归一化后长度 < 4 不参与（防「无」「--」等占位文本误绑）。
 * - T31 多命中同名消歧：命中 ≥2 条（实习/工作同名公司）时按 start/end 角色日期证据
 *   冲突淘汰（dateEvidenceConflicts）；恰好剩 1 条 → 建议（basis 注明年份佐证）；仍 0 或
 *   ≥2 条 → 无建议（歧义绝不自动串记录，留绑定下拉用户手选）。
 */
export function suggestIdentityBindings(
  fields: ParsedField[],
  records: RecordSummary[],
  allowedSections?: readonly string[],
): Record<string, IdentitySuggestion> {
  const out: Record<string, IdentitySuggestion> = {};
  const byGroup = new Map<string, ParsedField[]>();
  for (const f of fields ?? []) {
    if (!f.groupId) continue;
    const members = byGroup.get(f.groupId) ?? [];
    members.push(f);
    byGroup.set(f.groupId, members);
  }
  for (const [gid, members] of byGroup) {
    const sections = [
      ...new Set(members.map((m) => (m.section ?? '').trim()).filter((s) => !!s)),
    ];
    let pool: RecordSummary[];
    if (sections.length === 1) {
      if (allowedSections && !allowedSections.includes(sections[0])) continue; // 标注区段不在激活映射：不跨分区绑
      pool = (records ?? []).filter((r) => r.section === sections[0]);
    } else if (sections.length === 0 && allowedSections && allowedSections.length > 0) {
      // T31：合并分区无 T18 标注 → 在激活分区映射 sections 内匹配（此前整组跳过 → 续填轮绑定必丢）
      pool = (records ?? []).filter((r) => allowedSections.includes(r.section));
    } else {
      continue; // 多区段标注矛盾，或无标注且无激活映射：维持宁缺毋滥
    }
    if (pool.length > 0 && pool.every((r) => r.section === 'family')) {
      const relation = members.find((m) => /^(关系|称谓|主要家庭成员|请选择主要家庭成员)$/.test(m.label.trim()) && m.current_value?.trim());
      const name = members.find((m) => /^(姓名|成员姓名|亲属姓名)$/.test(m.label.trim()) && m.current_value?.trim());
      if (relation || name) {
        const hits = pool.filter((r) =>
          (!relation || normalizeIdentityText(r.relation ?? '') === normalizeIdentityText(relation.current_value!)) &&
          (!name || normalizeIdentityText(r.label) === normalizeIdentityText(name.current_value!)),
        );
        if (hits.length === 1) out[gid] = { recordId: hits[0].id, basis: '家庭关系／姓名唯一匹配' };
        continue;
      }
    }
    if (pool.length && pool.every(r => r.section === 'education')) {
      const page = educationIdentity(members);
      if (!page.name) continue;
      const exact = matchingEducation(members, pool);
      if (exact.length === 1) out[gid] = { recordId: exact[0].id, basis: '学校名称或别名与教育记录唯一匹配' };
      // 有登记名称或日期冲突时，不再退回旧版主名称包含建议。
      if (exact.length || pool.some(r => educationCompatible({ ...page, start: undefined, end: undefined, level: '' }, r))) continue;
      pool = pool.filter(r => educationCompatible({ ...page, name: undefined }, r) && !r.school_aliases?.length);
    }
    const identityField = members.find(
      (m) =>
        IDENTITY_LABELS.has((m.label ?? '').trim()) &&
        m.current_value !== null &&
        m.current_value !== undefined &&
        m.current_value.trim() !== '',
    );
    if (!identityField) continue;
    const pageValue = identityField.current_value ?? ''; // find 谓词已保证非空（防御 + TS 收窄）
    const np = normalizeIdentityText(pageValue);
    if (np.length < (pool.every((r) => r.section === 'family') ? 2 : 4)) continue;
    let hits = pool.filter((r) => {
      const nr = normalizeIdentityText(r.label ?? '');
      return nr !== '' && (nr.includes(np) || np.includes(nr));
    });
    // T31 同名公司日期消歧：命中多条时按 start/end 角色分别对齐可用年份，冲突候选拒绝
    // （如页面 2020~2024 vs 候选 start 2021 → start 角色矛盾即淘汰）；恰好剩 1 条才采用
    let dateConfirmed = false;
    if (hits.length > 1) {
      const page = pageDateEvidence(members);
      if (page.start.length > 0 || page.end.length > 0) {
        const survivors = hits.filter((r) => !dateEvidenceConflicts(page, recordDateEvidence(r)));
        if (survivors.length === 1) {
          hits = survivors;
          dateConfirmed = true;
        }
      }
    }
    if (hits.length !== 1) continue; // 0 或多条命中：不猜，留空由用户手选（歧义绝不自动串记录）
    out[gid] = {
      recordId: hits[0].id,
      basis: dateConfirmed
        ? `页面身份「${pageValue}」+ 起止年份佐证 ↔ 记录「${hits[0].label}」`
        : `页面身份「${pageValue}」↔ 记录「${hits[0].label}」`,
    };
  }
  return out;
}

/**
 * T20 新开空表单绑定（2026-11-10 智联 CC120896810「实习/工作经历」分区实测）：
 * 点「添加」开出的新空表单没有身份值（工作单位等输入框为空），suggestIdentityBindings
 * 无法覆盖；但激活分区名经 lookupSection 已确知本分区映射的 sections 集合（如
 * 「实习/工作经历」→ [internship, work]），若集合内记录减去本轮已被其他组绑定的记录后
 * 恰剩 1 条 → 该空表单只能是它（消除法，确定性成立），建议绑定。
 * 纯函数（与 suggestIdentityBindings 同边界：只在面板内存比较，不上行任何值）。
 * - fields：该组（同一 groupId）的解析字段。组内任一身份标签字段已有页面值 → 不是空表单
 *   → 返回 null（该场景由身份匹配/用户手选处理，消除法绝不越过身份证据盲绑）。
 * - records：资料记录摘要；takenRecordIds：本轮已绑定其他组的 recordId（身份建议已占位）；
 *   activeSections：激活分区映射的 sections 集合。
 * - 候选池 = records ∩ activeSections − takenRecordIds；恰好 1 条 → 建议；
 *   0 条（池空/全被占用）或 ≥2 条（歧义）→ null，不猜。
 */
export function suggestRemainingBinding(
  fields: ParsedField[],
  records: RecordSummary[],
  takenRecordIds: ReadonlySet<string>,
  activeSections: readonly string[],
): IdentitySuggestion | null {
  if (!activeSections || activeSections.length === 0) return null; // 无激活映射：不做消除法
  if (fields.length === 0 || fields.some((field) => !field.groupId || field.groupId !== fields[0].groupId)) return null;
  const targetSection = activeSections.length === 1 ? activeSections[0] : null;
  if (targetSection && fields.some((field) => field.section && field.section !== targetSection)) return null;
  const projectForm = activeSections.length === 1 && activeSections[0] === 'project';
  const hasIdentityValue = (fields ?? []).some(
    (m) =>
      IDENTITY_LABELS.has((m.label ?? '').trim()) &&
      m.current_value !== null &&
      m.current_value !== undefined &&
      m.current_value.trim() !== '',
  );
  if (hasIdentityValue) return null; // 组有身份值：非空表单，交由身份匹配/用户手选
  const pool = (records ?? []).filter(
    (r) => activeSections.includes(r.section) && !takenRecordIds.has(r.id),
  );
  if (pool.length !== 1) return null; // 0=候选池空；≥2=歧义不猜（宁缺毋滥）
  return {
    recordId: pool[0].id,
    basis: projectForm ? `项目分区唯一未占用项目记录「${pool[0].label}」` : `新空表单 → 剩余未绑定记录「${pool[0].label}」消除法`,
  };
}

/**
 * T20c 消除法占用判定（2026-11-10 智联 CC120896810「实习/工作经历」分区实测缺陷修复）：
 * 消除法（suggestRemainingBinding）此前只把「本轮有身份建议的组」计入 taken——页面上
 * 只读卡已代表的记录不参与解析，其记录不在 taken → 多区段分区（[internship, work]）
 * 候选池恰 2 条 → 歧义不绑 → 组落默认记录（工作数据串进实习卡）。
 * 本函数在消除法前把「页面只读卡已代表的记录」判为占用：
 * - 记录 label（归一化）出现在某张只读卡文本中，**且**记录 start_date（若有）也出现在
 *   同一卡文本中 → 该记录被占用（日期双保险：work 与 internship 记录公司同名时仅凭
 *   label 会把两条都判占用（池=0 永不绑定）；日期区分两条同名记录）；
 * - start_date 为空/空串（归一化后为空）→ label 命中即占用（日期缺失即保守占用，
 *   宁可池小让用户手选，也不盲绑串数据）；
 * - 空卡文本跳过；label 归一化为空的记录不参与。
 * 纯函数（与同文件其余函数同边界：只在面板内存比较，不上行任何值）。
 * - cardTexts：只读卡文本集合（collectEditEntries 的 cardText，编辑态表单不在内）；
 * - records：资料记录摘要（RecordSummary，T20c 起带 start_date）。
 */
/** 单卡归属判定（T20c/T27 历史语义，原样抽出供占用判定与未归属卡检测共用——逻辑零改动）：
 *  label 直配或尾部 8 字命中，且（无日期 ∥ start 任一命中 ∥ end 任一命中，T27b 年份粒度） */
function cardClaimsRecord(card: string, rec: RecordSummary): boolean {
  const nr = normalizeIdentityText(rec.label ?? '');
  if (!nr) return false; // label 归一化为空的记录不参与判定
  if (rec.section === 'education' && schoolNames(rec).some(name =>
    normalizeIdentityText(name).length >= 2 && card.toLowerCase().includes(normalizeIdentityText(name).toLowerCase())) &&
    !extractDateYears(card).length) return true;
  const nd = normalizeIdentityText(rec.start_date ?? '');
  const ne = normalizeIdentityText(rec.end_date ?? '');
  // T27a（2026-11-11 中国航空集团站实测）：站点卡显示学校**简称**（⊂ 记录全称）→ label
  // 直配失败时用 label 尾部 8 字兜底（中文校名尾部 8 字特异度足够）。
  const tail = nr.length >= 8 ? nr.slice(-8) : nr;
  // T27b：日期证据放宽到**年份**——站点导入的粗略日期(2021-01-01)与档案精确日期
  // (2021-07-01)同公司同年即应视为同一条经历(中国航空集团站实习/工作分区实测)。
  const dateHit = (d: string, c: string): boolean => {
    if (d === '') return false;
    return c.includes(d) || c.includes(d.slice(0, 4));
  };
  // T36（2026-11-11 中国航空集团站现场）：历史占用语义（label 直配/尾 8 字 + 起止任一年份命中）
  // **保持不变**（主会话明确要求，简称≠全称且非包含关系的卡不在此扩规则）。
  const labelHit = schoolNames(rec).some(n => card.toLowerCase().includes(normalizeIdentityText(n).toLowerCase())) ||
    card.includes(nr) || (nr.length >= 8 && card.includes(tail));
  if (!labelHit) return false;
  return nd === '' || dateHit(nd, card) || (ne !== '' && dateHit(ne, card));
}

export function selectPendingRecord(
  records: readonly RecordSummary[],
  taken: ReadonlySet<string>,
  activeSections: readonly string[],
): RecordSummary | null {
  return records.filter((r) => activeSections.includes(r.section) && !taken.has(r.id))
    .sort((a, b) => activeSections.indexOf(a.section) - activeSections.indexOf(b.section) || a.sort_order - b.sort_order || a.id.localeCompare(b.id))[0] ?? null;
}

/** 只有当前流程明确打开的新表单才可使用目标记录，既有身份冲突立即拒绝。 */
export function bindPendingRecord(
  fields: ParsedField[],
  record: RecordSummary,
  records: RecordSummary[],
  activeSections: readonly string[],
): Record<string, IdentitySuggestion> {
  if (!activeSections.includes(record.section)) return {};
  const groups = [...new Set(fields.map((f) => f.groupId).filter((g): g is string => !!g))];
  if (groups.length !== 1) return {};
  const identified = suggestIdentityBindings(fields, records, activeSections);
  if (identified[groups[0]]) return identified[groups[0]].recordId === record.id ? identified : {};
  const identityFields = fields.filter((f) => IDENTITY_LABELS.has(f.label.trim()) ||
    (record.section === 'family' && /^(姓名|关系|称谓|主要家庭成员|请选择主要家庭成员)$/.test(f.label.trim())));
  if (identityFields.some((f) => f.current_value?.trim())) return {};
  if (dateEvidenceConflicts(pageDateEvidence(fields), recordDateEvidence(record))) return {};
  return { [groups[0]]: { recordId: record.id, basis: '本轮插件新增的待处理记录' } };
}

export function computeOccupiedRecordIds(
  cardTexts: readonly string[],
  records: readonly RecordSummary[],
): Set<string> {
  const occupied = new Set<string>();
  // 卡文本预归一化（NFKC+去空白，与记录侧同款；全角日期串归一化后仍含数字可比较），
  // 空卡文本跳过
  const ncards = (cardTexts ?? [])
    .map((t) => normalizeIdentityText(t ?? ''))
    .filter((t) => t !== '');
  if (!ncards.length) return occupied;
  for (const rec of records ?? []) {
    if (ncards.some((card) => cardClaimsRecord(card, rec))) occupied.add(rec.id);
  }
  return occupied;
}

/** T44b（2026-12-01）：预选记录在页面的只读卡下标——卡文本按 cardClaimsRecord 的既有占用语义
 *  （label 直配/尾 8 字 + 起止任一年份命中）认领该记录；无卡认领返回 -1。纯函数；供面板决定
 *  解析前预选记录对应开哪张表单（有卡→该卡「编辑」，无卡→「添加」）。 */
export function findCardIndexForRecord(cardTexts: readonly string[], record: RecordSummary): number {
  return (cardTexts ?? []).findIndex((text) => {
    const card = normalizeIdentityText(text ?? '');
    return card !== '' && cardClaimsRecord(card, record);
  });
}

/**
 * T36（2026-11-11 中国航空集团站实测）分区既有条目计数（sectionShortages 的 have 口径纯函数）：
 * 旧口径只数「解析编辑组」（按 resolve field_key 前缀投票归属区段）——只读卡不产生解析组，
 * 其代表的记录漏计 → 合并分区 work=1/internship=0 误判缺口 → autoAdd 误点「添加」开出重复
 * 空表单。新口径（主会话核对指示：按 record ID 去重，不双计）：
 * ① 只读卡占用记录（computeOccupiedRecordIds）按记录**自身区段**计数；
 * ② 编辑组绑定了记录 → 该记录按自身区段计数，与 ① 用 claimed 集合去重（同一条记录只计
 *    一次，即便组投票区段≠记录区段——合并分区常态）；
 * ③ 未绑定但**有值**的编辑组 → 保守 +1（组投票区段）：打不开对应关系但页面确有这条经历，
 *    宁可 have 偏大不误 add；
 * ④ **全空**编辑组不计（autoAdd 刚点开的未保存空表单不是「卡」，不代表页面已有经历）。
 * 返回 section → have 计数 Map。纯函数（同文件既有边界：只在面板内存比较，不上行任何值）。
 */
export function sectionHaveCounts(
  records: readonly RecordSummary[],
  occupiedRecordIds: ReadonlySet<string>,
  attributedGroups: ReadonlyArray<{ section: string | null; hasValue: boolean; recordId?: string | null }>,
): Map<string, number> {
  const counts = new Map<string, number>();
  const bump = (section: string): void => {
    counts.set(section, (counts.get(section) ?? 0) + 1);
  };
  const byId = new Map((records ?? []).map((r) => [r.id, r as RecordSummary]));
  const claimed = new Set<string>(); // 已入账记录 id（占用 ∪ 绑定去重，同一条记录只计一次）
  for (const [id, rec] of byId) {
    if (!occupiedRecordIds?.has(id)) continue;
    claimed.add(id);
    bump(rec.section); // 只读卡按记录自身区段计数
  }
  for (const g of attributedGroups ?? []) {
    if (!g.hasValue) continue; // ④ 未保存空表单不是卡
    const rec = g.recordId ? byId.get(g.recordId) : undefined;
    if (rec) {
      if (!claimed.has(rec.id)) {
        claimed.add(rec.id);
        bump(rec.section); // ② 绑定记录按自身区段计数（不按组投票区段，避免同记录双计）
      }
      continue;
    }
    if (g.section) bump(g.section); // ③ 未绑定非空编辑组保守 +1
  }
  return counts;
}

/** T42（2026-11-30 用户决策）：顺序绑定兜底——通用于全部可重复分区。
 *
 * 消除法（suggestRemainingBinding）靠身份证据能解「有多卡/有身份值」的场景；空表单+
 * 多候选时证据不足会不绑。本兜底按分区记录的确定性顺序（sort_order 升序）依次对齐：
 * 第 1 个未决组取第一条未被占用的记录，后续组顺延——「第一个已填（占用），第二个自动
 * 对下一条」。身份证据建议先入 taken，优先级恒高于顺序；多候选身份冲突场景仍以证据为准。
 * 纯函数：调用方传入该分区记录（已过滤分区）、未决组 id 序列（页面组文档序）与已占用集合。
 */
export function sequentialBindingAssignments(
  groupIds: readonly string[],
  sectionRecords: readonly RecordSummary[],
  takenRecordIds: ReadonlySet<string>,
): Array<{ groupId: string; recordId: string; basis: string }> {
  const ordered = [...sectionRecords].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  const used = new Set(takenRecordIds);
  const out: Array<{ groupId: string; recordId: string; basis: string }> = [];
  for (const groupId of groupIds) {
    const rec = ordered.find((r) => !used.has(r.id));
    if (!rec) break; // 记录用尽：不再分（多余组走未绑定，由决策层按缺记录阻断）
    used.add(rec.id);
    const idx = ordered.findIndex((r) => r.id === rec.id);
    out.push({
      groupId,
      recordId: rec.id,
      basis: `顺序绑定：分区第 ${idx + 1} 条记录（${rec.label}）`,
    });
  }
  return out;
}
