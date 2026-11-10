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
// 红线：不读密码框/验证码/隐藏域（调用方只传解析器产出的 ParsedField）；不做网络请求。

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
  '毕业院校',
  '院校',
  '公司名称',
  '单位名称',
  '公司全称',
  '工作单位',
  '供职单位',
]);

/** 身份文本归一化：NFKC（全半角）→ 去全部空白 → trim（大小写对中文无感，保持保守不折叠） */
export function normalizeIdentityText(text: string): string {
  return (text ?? '').normalize('NFKC').replace(/\s+/g, '').trim();
}

/**
 * 组↔记录身份预绑定建议（纯函数）。
 * - 按 groupId 分组（无 groupId 的字段跳过）；组 section = 组内字段 section（T18 标注）
 *   非空值的唯一值——无标注或有多个区段值 → 该组跳过（宁缺毋滥，绝不盲绑）。
 * - 身份字段 = 组内第一个 label(trim) ∈ IDENTITY_LABELS 且 current_value 非空非 null 的字段。
 * - 匹配：normalize(页面值) 与 normalize(记录标签) 双向包含（任一包含另一即命中）；
 *   页面值归一化后长度 < 4 不参与（防「无」「--」等占位文本误绑）。
 * - 候选 = 该组 section 的全部资料记录；恰好 1 条命中 → 建议；0 或 ≥2 条 → 无建议
 *   （保持未绑定，由用户在绑定下拉手选）。
 */
export function suggestIdentityBindings(
  fields: ParsedField[],
  records: RecordSummary[],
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
    if (sections.length !== 1) continue; // 无 T18 标注或多区段值：不做身份预绑定
    const section = sections[0];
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
    if (np.length < 4) continue; // 「无」「--」等短占位不参与（防误绑）
    const hits = (records ?? []).filter((r) => {
      if (r.section !== section) return false;
      const nr = normalizeIdentityText(r.label ?? '');
      return nr !== '' && (nr.includes(np) || np.includes(nr));
    });
    if (hits.length !== 1) continue; // 0 或多条命中：不猜，留空由用户手选
    out[gid] = {
      recordId: hits[0].id,
      basis: `页面身份「${pageValue}」↔ 记录「${hits[0].label}」`,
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
    basis: `新空表单 → 剩余未绑定记录「${pool[0].label}」消除法`,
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
    const nr = normalizeIdentityText(rec.label ?? '');
    if (!nr) continue; // label 归一化为空的记录不参与判定
    const nd = normalizeIdentityText(rec.start_date ?? '');
    const ne = normalizeIdentityText(rec.end_date ?? '');
    // T27a（2026-11-11 中国航空集团站实测）两处放宽：
    // ①站点卡显示学校**简称**（卡文本「网络空间部队信息工程大学」⊂ 记录全称
    //   「中国人民解放军网络空间部队信息工程大学」）→ label 直配失败时用 label
    //   尾部 8 字兜底（中文校名尾部 8 字特异度足够）；
    // ②日期证据 start/end **任一**命中即坐实（卡上入学时间被改为 09-30、档案
    //   09-01，start 单证据会漏判在读记录）。
    const tail = nr.length >= 8 ? nr.slice(-8) : nr;
    // T27b:日期证据放宽到**年份**——站点导入的粗略日期(2021-01-01)与档案精确日期
    // (2021-07-01)同公司同年即应视为同一条经历(中国航空集团站实习/工作分区实测)
    const dateHit = (d: string, card: string): boolean => {
      if (d === '') return false;
      return card.includes(d) || card.includes(d.slice(0, 4));
    };
    const hit = ncards.some((card) => {
      const labelHit = card.includes(nr) || (nr.length >= 8 && card.includes(tail));
      if (!labelHit) return false;
      return nd === '' || dateHit(nd, card) || (ne !== '' && dateHit(ne, card));
    });
    if (hit) occupied.add(rec.id);
  }
  return occupied;
}
