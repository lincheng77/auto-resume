// T18c-① 身份预绑定纯函数单测：node 直跑（无需 jsdom/浏览器），组织方式同 drivers-unit.mjs
// （esbuild bundle src 模块 → 断言）。
// 覆盖（任务书 a-f + 边界）：
//   a. 页面值「网络空间部队信息工程大学」× 记录「中国人民解放军网络空间部队信息工程大学」
//      → 包含匹配唯一命中该记录（含 basis 文案形态）；
//   b. 同区段两条记录 label 都包含页面值 → 无建议（多命中不猜）；
//   c. 页面值「--」「无」→ 归一化后长度 <4 不参与，不绑定；
//   d. 组内 section 有 education/family 两个值（T18 标注缺失）→ 该组跳过不绑定；
//   e. label「学历」不属于 IDENTITY_LABELS → 不作为身份字段，不绑定；
//   f. 页面值与所有记录 label 互不包含 → 无建议；
//   边界：无 groupId 字段跳过 / 身份字段 current_value 为空则顺延下一个身份标签字段 /
//   该区段无记录不绑定 / 完全相等命中 / 同区段唯一候选但 label 互不包含不绑定。
// T20（2026-11-10）：suggestRemainingBinding 新开空表单消除法——激活映射 sections 内
//   剩余未绑定记录恰 1 条才建议（场景 a-d：剩余唯一建议 / 歧义不猜 / 无激活映射不绑 /
//   池空不绑；边界：有身份值不盲绑 / 依次消减 / 池外区段记录不入池）。
// T20c（2026-11-10）：computeOccupiedRecordIds 消除法占用判定——只读卡代表的记录计入
//   taken（label+start_date 双证据；同名公司记录靠日期区分），场景 a-e 见下方用例块。
// 用法：cd apps/extension && npm run test:identity （或 node scripts/identity-unit.mjs）

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..'); // apps/extension
const outDir = path.join(extensionRoot, '.output/unit');
mkdirSync(outDir, { recursive: true });

const build = async (entry, outfile) => {
  const result = await esbuild.build({
    entryPoints: [path.join(extensionRoot, entry)],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    logLevel: 'silent',
  });
  writeFileSync(path.join(outDir, outfile), result.outputFiles[0].text);
  return import(pathToFileURL(path.join(outDir, outfile)).href);
};

const identity = await build('src/panel/identityBinding.ts', 'identity-binding.unit.mjs');
const rematch = await build('src/panel/rematch.ts', 'rematch.unit.mjs'); // T26 二次请求 fields 组装

// ---------------------------------------------------------------------------
// 极简断言（同 drivers-unit.mjs）
// ---------------------------------------------------------------------------

let pass = 0;
const failures = [];

function check(name, cond) {
  if (cond) {
    pass += 1;
  } else {
    failures.push(`  - ${name}`);
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual ?? null);
  const b = JSON.stringify(expected ?? null);
  if (a === b) {
    pass += 1;
  } else {
    failures.push(`  - ${name}: 期望 ${b}，实际 ${a}`);
  }
}

/** ParsedField 运行时替身（suggestIdentityBindings 只读 groupId/section/label/current_value） */
function makeField(fieldId, { groupId = null, section = null, label, currentValue = null } = {}) {
  return { fieldId, groupId, section, label, current_value: currentValue };
}

/** RecordSummary 替身（T20c 起可带 start_date，computeOccupiedRecordIds 判定用） */
function makeRecord(id, section, label, sortOrder = 0, startDate = null) {
  return { id, section, sort_order: sortOrder, label, start_date: startDate };
}

// ---------------------------------------------------------------------------
// a) 包含匹配唯一命中（2026-11-08 教育经历实测形态：页面简称 ⊂ 记录全称）
// ---------------------------------------------------------------------------

const PAGE_SCHOOL = '网络空间部队信息工程大学';
const MASTER_REC = makeRecord('rec-edu-master', 'education', '中国人民解放军网络空间部队信息工程大学', 1);
const g1Fields = [
  makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: PAGE_SCHOOL }),
  makeField('f_0002', { groupId: 'g1', section: 'education', label: '入学时间' }),
];

{
  const out = identity.suggestIdentityBindings(g1Fields, [MASTER_REC]);
  eq('a 唯一命中该记录', Object.keys(out), ['g1']);
  eq('a recordId = 硕士记录', out.g1?.recordId ?? null, 'rec-edu-master');
  eq('a basis 文案形态', out.g1?.basis ?? null, `页面身份「${PAGE_SCHOOL}」↔ 记录「中国人民解放军网络空间部队信息工程大学」`);
}

// 反向包含：页面值 ⊃ 记录 label（页面带全称、记录是简称）同样命中
{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: '中国人民解放军网络空间部队信息工程大学（郑州校区）' })],
    [makeRecord('rec-1', 'education', '网络空间部队信息工程大学')],
  );
  eq('a 反向包含（记录 ⊂ 页面）命中', out.g1?.recordId ?? null, 'rec-1');
}

// 完全相等命中
{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'work', label: '公司名称', currentValue: '华为技术有限公司' })],
    [makeRecord('rec-2', 'work', '华为技术有限公司')],
  );
  eq('a 完全相等命中', out.g1?.recordId ?? null, 'rec-2');
}

// 归一化：全角/空白差异在包含匹配前折叠
{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '毕业院校', currentValue: 'ＮＯＫＩＡ 北京' })],
    [makeRecord('rec-3', 'education', 'NOKIA北京研究院')],
  );
  eq('a NFKC+去空白后包含命中', out.g1?.recordId ?? null, 'rec-3');
}

// ---------------------------------------------------------------------------
// b) 同区段两条记录都包含页面值 → 多命中不猜，无建议
// ---------------------------------------------------------------------------

{
  const out = identity.suggestIdentityBindings(
    g1Fields,
    [
      MASTER_REC,
      makeRecord('rec-edu-bachelor', 'education', '网络空间部队信息工程大学（本科）', 0),
    ],
  );
  eq('b 两条记录都包含页面值 → 无建议', out, {});
}

// ---------------------------------------------------------------------------
// c) 页面值「--」「无」→ 归一化后长度 <4，不绑定
// ---------------------------------------------------------------------------

for (const placeholder of ['--', '无', '——', '  ']) {
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: placeholder })],
    [MASTER_REC],
  );
  eq(`c 占位值「${placeholder}」不绑定`, out, {});
}

// ---------------------------------------------------------------------------
// d) 组内 section 有 education/family 两个值（T18 标注缺失）→ 该组跳过
// ---------------------------------------------------------------------------

{
  const out = identity.suggestIdentityBindings(
    [
      makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: PAGE_SCHOOL }),
      makeField('f_0002', { groupId: 'g1', section: 'family', label: '入学时间' }),
    ],
    [MASTER_REC],
  );
  eq('d 组内 section 多值（标注缺失）→ 不绑定', out, {});
}

// 无 section 标注（全空）同样跳过
{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', label: '学校名称', currentValue: PAGE_SCHOOL })],
    [MASTER_REC],
  );
  eq('d 组内无 section 标注 → 不绑定', out, {});
}

// ---------------------------------------------------------------------------
// e) label「学历」不属于 IDENTITY_LABELS → 不作为身份字段
// ---------------------------------------------------------------------------

{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '学历', currentValue: '硕士研究生' })],
    [makeRecord('rec-x', 'education', '硕士研究生')],
  );
  eq('e 「学历」不作身份字段（即使值能命中）→ 不绑定', out, {});
  check('e IDENTITY_LABELS 含「学校名称/公司名称」等身份标签', identity.IDENTITY_LABELS.has('学校名称') && identity.IDENTITY_LABELS.has('公司名称'));
  check('e IDENTITY_LABELS 不含「学历」', !identity.IDENTITY_LABELS.has('学历'));
}

// 身份字段 current_value 为空 → 顺延组内下一个满足条件的身份标签字段
{
  const out = identity.suggestIdentityBindings(
    [
      makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: null }),
      makeField('f_0002', { groupId: 'g1', section: 'education', label: '院校', currentValue: PAGE_SCHOOL }),
    ],
    [MASTER_REC],
  );
  eq('e 首个身份字段为空顺延下一个（唯一命中）', out.g1?.recordId ?? null, 'rec-edu-master');
}

// ---------------------------------------------------------------------------
// f) 页面值与所有记录 label 互不包含 → 无建议（该区段有候选但不匹配 / 无候选）
// ---------------------------------------------------------------------------

{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: '郑州轻工业大学' })],
    [MASTER_REC],
  );
  eq('f 区段有候选但互不包含 → 无建议', out, {});
}
{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: PAGE_SCHOOL })],
    [makeRecord('rec-w', 'work', '网络空间部队信息工程大学')],
  );
  eq('f 命中记录区段不符（work ≠ education）→ 无建议', out, {});
}
{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'campus', label: '公司名称', currentValue: '某科技公司' })],
    [MASTER_REC],
  );
  eq('f 该区段无候选 → 无建议', out, {});
}

// ---------------------------------------------------------------------------
// 边界：无 groupId 字段跳过；多个组各自独立建议
// ---------------------------------------------------------------------------

{
  const out = identity.suggestIdentityBindings(
    [
      makeField('f_0001', { label: '学校名称', currentValue: PAGE_SCHOOL }), // 无 groupId：跳过
      makeField('f_0002', { groupId: 'gA', section: 'education', label: '学校名称', currentValue: PAGE_SCHOOL }),
      makeField('f_0003', { groupId: 'gB', section: 'work', label: '公司名称', currentValue: '华为技术有限公司' }),
    ],
    [MASTER_REC, makeRecord('rec-2', 'work', '华为技术有限公司')],
  );
  eq('边界 无 groupId 字段跳过、两组各自建议', Object.keys(out).sort(), ['gA', 'gB']);
  eq('边界 gA → 教育记录', out.gA?.recordId ?? null, 'rec-edu-master');
  eq('边界 gB → 工作记录', out.gB?.recordId ?? null, 'rec-2');
}

// current_value 空串与 null 都视为空（不作为身份字段）
{
  const out = identity.suggestIdentityBindings(
    [
      makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: '' }),
      makeField('f_0002', { groupId: 'g1', section: 'education', label: '院校', currentValue: '   ' }),
    ],
    [MASTER_REC],
  );
  eq('边界 空串/纯空白 current_value 不绑定', out, {});
}

// ---------------------------------------------------------------------------
// T20 新开空表单绑定：suggestRemainingBinding 消除法（2026-11-10 智联 CC120896810
// 「实习/工作经历」分区实测）。任务书场景 a-d + 边界：
//   a) work+internship 各 1 条、work 已被身份建议占用 → 剩 internship 唯一 → 建议，
//      basis 注明「新空表单 → 剩余未绑定记录…消除法」；
//   b) 两候选都未被占用 → 不建议（歧义不猜）；
//   c) activeSections 空数组 → 不建议（无激活映射不做消除法）；
//   d) 候选池空 → 不建议（区段无记录 / 全被占用）；
//   边界：组有身份值（非空表单）不消除盲绑 / 候选区段不含在 activeSections 的记录
//   不入池 / 多条空表单依次消减。
// ---------------------------------------------------------------------------

const T20_WORK = makeRecord('rec-work-t20', 'work', '某科技公司', 0);
const T20_INTERN = makeRecord('rec-intern-t20', 'internship', '某实习单位', 1);
const T20_BOTH = [T20_WORK, T20_INTERN];
/** 新开空表单的典型字段形态：label 工作向、页面值全空、T18 无单候选标注（section=null） */
const T20_EMPTY_FORM = [
  makeField('f_2001', { groupId: 'g-empty', section: null, label: '工作单位', currentValue: null }),
  makeField('f_2002', { groupId: 'g-empty', section: null, label: '入职时间', currentValue: null }),
];

// a) work 已被占用 → 剩 internship 唯一 → 建议
{
  const sug = identity.suggestRemainingBinding(T20_EMPTY_FORM, T20_BOTH, new Set(['rec-work-t20']), ['internship', 'work']);
  eq('T20-a 剩余唯一 → 建议 internship 记录', sug?.recordId ?? null, 'rec-intern-t20');
  check('T20-a basis 注明消除法与记录名',
    (sug?.basis ?? '').includes('消除法') && (sug?.basis ?? '').includes('某实习单位'), true);
  check('T20-a basis 为「新空表单」开头口径', (sug?.basis ?? '').startsWith('新空表单'), true);
}

// b) 两候选都未被占用 → 不建议（歧义不猜）
{
  const sug = identity.suggestRemainingBinding(T20_EMPTY_FORM, T20_BOTH, new Set(), ['internship', 'work']);
  eq('T20-b 两候选未占用 → 无建议', sug, null);
}

// c) activeSections 空数组 → 不建议（无激活映射维持现状）
{
  const sug = identity.suggestRemainingBinding(T20_EMPTY_FORM, T20_BOTH, new Set(['rec-work-t20']), []);
  eq('T20-c activeSections 空 → 无建议', sug, null);
}

// d) 候选池空 → 不建议（两条都被占用 / activeSections 区段无记录两种形态）
{
  const sugAllTaken = identity.suggestRemainingBinding(T20_EMPTY_FORM, T20_BOTH, new Set(['rec-work-t20', 'rec-intern-t20']), ['internship', 'work']);
  eq('T20-d 候选全被占用 → 无建议', sugAllTaken, null);
  const sugNoSection = identity.suggestRemainingBinding(T20_EMPTY_FORM, [makeRecord('rec-edu-t20', 'education', '某大学')], new Set(), ['internship', 'work']);
  eq('T20-d activeSections 区段无记录 → 无建议', sugNoSection, null);
}

// 边界 1：组有身份值（非空表单）→ 不做消除法（身份场景交由 suggestIdentityBindings/用户手选）
{
  const withIdentity = [
    makeField('f_2101', { groupId: 'g-has-id', section: null, label: '工作单位', currentValue: '某实习单位' }),
  ];
  const sug = identity.suggestRemainingBinding(withIdentity, T20_BOTH, new Set(['rec-work-t20']), ['internship', 'work']);
  eq('T20-边界 组有身份值不消除盲绑', sug, null);
}

// 边界 2：多条空表单依次消减（taken 逐条累积）——第一条吃掉唯一剩余后，第二条池空无建议
{
  const taken = new Set(['rec-work-t20']);
  const first = identity.suggestRemainingBinding(T20_EMPTY_FORM, T20_BOTH, taken, ['internship', 'work']);
  eq('T20-边界 空表单1 → internship', first?.recordId ?? null, 'rec-intern-t20');
  taken.add(first.recordId);
  const second = identity.suggestRemainingBinding(
    [makeField('f_2201', { groupId: 'g-empty-2', section: null, label: '工作单位', currentValue: null })],
    T20_BOTH, taken, ['internship', 'work'],
  );
  eq('T20-边界 空表单2 池空 → 无建议', second, null);
}

// 边界 3：recordId 在 taken 中但区段不符的记录不影响池（education 记录被占用也不入池）
{
  const sug = identity.suggestRemainingBinding(
    T20_EMPTY_FORM,
    [T20_INTERN, makeRecord('rec-edu-t20b', 'education', '某大学')],
    new Set(['rec-edu-t20b']),
    ['internship', 'work'],
  );
  eq('T20-边界 池外区段记录不入池、唯一 internship 命中', sug?.recordId ?? null, 'rec-intern-t20');
}

// ---------------------------------------------------------------------------
// T20c 消除法占用判定：computeOccupiedRecordIds（2026-11-10 CC120896810「实习/工作经历」
// 分区实测缺陷——只读卡代表的记录不参与解析，不在 taken → 多区段池恒歧义 → 串数据）。
// 任务书场景 a-e + 边界：
//   a) work/internship 同 label、卡文本含 label+work 的 start_date → 仅 work 占用
//      （internship 的日期不在页面 → 不占用，消除法得以绑定 internship）；
//   b) 卡文本只含 label、记录无 start_date → 两条都占用（日期缺失即占用——保守，
//      宁可池空让用户手选也不盲绑）；
//   c) 记录无 start_date → label 命中即占用（与有日期记录同页时只占用无日期那条）；
//   d) 空卡文本 / label 无命中 → 无占用；
//   e) 日期全角数字（NFKC）归一化后也能命中占用。
// ---------------------------------------------------------------------------

const T20C_LABEL = '上海金融期货信息技术有限公司';
/** 实测形态：work 与 internship 记录公司同名，仅日期不同（work=2021-07-01 在页面、
 *  internship=2020-07-01 不在页面） */
const T20C_WORK = makeRecord('rec-t20c-work', 'work', T20C_LABEL, 0, '2021-07-01');
const T20C_INTERN = makeRecord('rec-t20c-intern', 'internship', T20C_LABEL, 1, '2020-07-01');
const T20C_CARD_WORK = `工作经历 ${T20C_LABEL} 2021-07-01 至今 职位 量化开发`;

// a) 卡文本含 label + work 的 start_date → 仅 work 占用，internship 空出供消除法绑定
{
  const occ = identity.computeOccupiedRecordIds([T20C_CARD_WORK], [T20C_WORK, T20C_INTERN]);
  eq('T20c-a 卡含 label+work 日期 → 仅 work 占用', [...occ].sort(), ['rec-t20c-work']);
  // 消除法联动（缺陷修复端到端）：taken=work 占用 → 剩 internship 唯一 → 建议绑定
  const sug = identity.suggestRemainingBinding(T20_EMPTY_FORM, [T20C_WORK, T20C_INTERN], occ, ['internship', 'work']);
  eq('T20c-a 联动：work 被占用 → 空表单建议 internship（此前恒歧义串数据）', sug?.recordId ?? null, 'rec-t20c-intern');
}

// b) 卡文本只含 label、记录无 start_date → 两条都占用（日期缺失即占用——保守）
{
  const occ = identity.computeOccupiedRecordIds(
    [`只读卡：${T20C_LABEL} 职位 --`],
    [makeRecord('rec-t20c-b-work', 'work', T20C_LABEL, 0), makeRecord('rec-t20c-b-intern', 'internship', T20C_LABEL, 1)],
  );
  eq('T20c-b 记录无日期、卡含 label → 两条都占用（保守）', [...occ].sort(), ['rec-t20c-b-intern', 'rec-t20c-b-work']);
}

// c) 记录无 start_date → label 命中即占用；同页有日期记录但日期不在卡 → 不占用
{
  const occ = identity.computeOccupiedRecordIds(
    [`${T20C_LABEL} 2021-07-01 至今`],
    [makeRecord('rec-t20c-c-nodate', 'work', T20C_LABEL, 0), T20C_INTERN],
  );
  eq('T20c-c 无日期记录 label 命中即占用、有日期但日期不在卡不占用', [...occ], ['rec-t20c-c-nodate']);
}

// d) 空卡文本 / label 无命中 → 无占用
{
  eq('T20c-d 空卡文本（含纯空白）→ 无占用', [...identity.computeOccupiedRecordIds(['', '   '], [T20C_WORK, T20C_INTERN])], []);
  eq('T20c-d label 无命中 → 无占用', [...identity.computeOccupiedRecordIds(['完全不相关的卡片文本'], [T20C_WORK, T20C_INTERN])], []);
  eq('T20c-d 无卡文本数组 → 无占用', [...identity.computeOccupiedRecordIds([], [T20C_WORK])], []);
  // 卡含 label 但缺记录日期（记录有日期）→ 双证据不成立 → 不占用（防同名互占池=0）
  eq(
    'T20c-边界 卡含 label 但记录日期不在卡 → 不占用',
    [...identity.computeOccupiedRecordIds([`只写公司名 ${T20C_LABEL} 无日期`], [T20C_WORK])],
    [],
  );
  // start_date 为空串等价缺失 → label 命中即占用
  eq(
    'T20c-边界 start_date 空串 → label 命中即占用',
    [...identity.computeOccupiedRecordIds([T20C_CARD_WORK], [makeRecord('rec-t20c-es', 'work', T20C_LABEL, 0, '')])],
    ['rec-t20c-es'],
  );
}

// e) 日期格式 NFKC 归一化（全角数字/全角连字符/全角空格）也能命中占用
{
  const occ = identity.computeOccupiedRecordIds(
    [`${T20C_LABEL}　２０２１－０７－０１ 至今`], // 全角空格+全角数字+全角连字符
    [T20C_WORK],
  );
  eq('T20c-e 全角日期 NFKC 归一化后命中占用', [...occ], ['rec-t20c-work']);
}

// ---------------------------------------------------------------------------
// T26 buildRematchFields（2026-11-11 歧义裁决多轮消解断链排查，任务书要求①）：
// 「summary.fields + chosenCandidate → 二次 resolve 请求 fields」映射的纯函数断言——
//   a. 带 chosen：该字段 keyCandidates=[所选 key]（协议 §4 用户显式裁决置顶）；
//   b. 不带 chosen：字段原对象原样返回（同引用、不拷贝不改写——rematch 原行为）；
//   边界：已有 keyCandidates 被替换为单元素（原数组不动）/入参数组不被改写/空 chosen 表
//   全部原样/chosen 含未知 field_id 无副作用。
// ---------------------------------------------------------------------------

{
  const f1 = {
    fieldId: 'f_0001',
    label: '毕业时间',
    keyCandidates: [],
    control: { type: 'date_panel', required: false },
    locator: { strategy: 'css', selector: '#a', framePath: [] },
    current_value: null,
    labelSource: 'form-item-label',
  };
  const f2 = {
    fieldId: 'f_0002',
    label: '学校名称',
    keyCandidates: ['education.school_name', 'campus.organization_name'],
    control: { type: 'text', required: false },
    locator: { strategy: 'css', selector: '#b', framePath: [] },
    current_value: null,
    labelSource: 'form-item-label',
  };
  const fields = [f1, f2];

  // a) 带 chosen → keyCandidates=[chosen]
  const out1 = rematch.buildRematchFields(fields, { f_0001: 'education.end_date' });
  eq('T26-a 带 chosen → keyCandidates=[所选 key]', out1[0]?.keyCandidates, ['education.end_date']);
  eq('T26-a 其余属性保留（浅拷贝 spread）', [out1[0]?.fieldId, out1[0]?.label], ['f_0001', '毕业时间']);

  // b) 不带 chosen → 原样（同引用、原 keyCandidates 数组不动）
  eq('T26-b 无 chosen 字段原对象返回（同引用）', out1[1] === f2, true);
  eq('T26-b 无 chosen 字段 keyCandidates 不动', out1[1]?.keyCandidates, ['education.school_name', 'campus.organization_name']);
  check('T26-b 原 keyCandidates 数组未被替换/改写', f2.keyCandidates.length === 2 && out1[1]?.keyCandidates === f2.keyCandidates);

  // 入参数组与对象不被改写
  eq('T26-边界 入参 fields 数组长度不变', fields.length, 2);
  eq('T26-边界 被 chosen 字段的原 keyCandidates 不变', f1.keyCandidates, []);

  // 空 chosen 表 → 全部原样
  const out2 = rematch.buildRematchFields(fields, {});
  check('T26-边界 空 chosen → 全部同引用原样', out2[0] === f1 && out2[1] === f2);

  // chosen 含未知 field_id → 无副作用
  const out3 = rematch.buildRematchFields(fields, { f_9999: 'work.end_date' });
  check('T26-边界 未知 field_id 不影响任何字段', out3[0] === f1 && out3[1] === f2);

  // 已有 keyCandidates 的字段被裁决 → 替换为单元素（原数组不动）
  const out4 = rematch.buildRematchFields(fields, { f_0002: 'campus.organization_name' });
  eq('T26-边界 已有 keyCandidates 被替换为单元素', out4[1]?.keyCandidates, ['campus.organization_name']);
  eq('T26-边界 原字段 keyCandidates 数组不受影响', f2.keyCandidates, ['education.school_name', 'campus.organization_name']);
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: ${pass} 项断言全部通过（T18c-① identityBinding：包含匹配唯一命中 / 多命中不猜 / 短占位不绑定 / section 多值跳过 / 非身份标签忽略 / 无命中不绑定 / 分组与空值边界；T20 suggestRemainingBinding 消除法：剩余唯一建议 / 歧义不猜 / 无激活映射不绑 / 池空不绑 / 有身份值不盲绑；T20c computeOccupiedRecordIds 占用判定：label+日期双证据占用 / 日期缺失保守占用 / 空卡与无命中不占用 / 全角日期归一化命中；T26 buildRematchFields 二次请求 fields 组装：带 chosen→keyCandidates=[所选] / 无 chosen→原样同引用 / 原入参零改写 / 空 chosen 与未知 field_id 无副作用）`);
