// T18c-① 身份预绑定纯函数单测：node 直跑（无需 jsdom/浏览器），组织方式同 drivers-unit.mjs
// （esbuild bundle src 模块 → 断言）。
// 覆盖（任务书 a-f + 边界）：
//   a. 页面值「北岸应用工程大学」× 记录「示例联合学院北岸应用工程大学」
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
// 用法：cd frontend/extension && pnpm run test:identity （或 node scripts/identity-unit.mjs）

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..'); // extension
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

/** ParsedField 运行时替身（suggestIdentityBindings 只读 groupId/section/label/current_value；
 *  T31 起可选 control——日期证据判定读 control.type） */
function makeField(fieldId, { groupId = null, section = null, label, currentValue = null, control = null } = {}) {
  return { fieldId, groupId, section, label, current_value: currentValue, ...(control ? { control } : {}) };
}

/** RecordSummary 替身（T20c 起可带 start_date；T31 起可带 end_date——角色日期消歧判定用） */
function makeRecord(id, section, label, sortOrder = 0, startDate = null, endDate = null) {
  return { id, section, sort_order: sortOrder, label, start_date: startDate, ...(endDate ? { end_date: endDate } : {}) };
}

// ---------------------------------------------------------------------------
// a) 包含匹配唯一命中（2026-11-08 教育经历实测形态：页面简称 ⊂ 记录全称）
// ---------------------------------------------------------------------------

const PAGE_SCHOOL = '北岸应用工程大学';
const MASTER_REC = makeRecord('rec-edu-master', 'education', '示例联合学院北岸应用工程大学', 1);
const g1Fields = [
  makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: PAGE_SCHOOL }),
  makeField('f_0002', { groupId: 'g1', section: 'education', label: '入学时间' }),
];

{
  const out = identity.suggestIdentityBindings(g1Fields, [MASTER_REC]);
  eq('a 唯一命中该记录', Object.keys(out), ['g1']);
  eq('a recordId = 硕士记录', out.g1?.recordId ?? null, 'rec-edu-master');
  eq('a basis 文案形态', out.g1?.basis ?? null, `页面身份「${PAGE_SCHOOL}」↔ 记录「示例联合学院北岸应用工程大学」`);
}

// 反向包含：页面值 ⊃ 记录 label（页面带全称、记录是简称）同样命中
{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: '示例联合学院北岸应用工程大学（南湾校区）' })],
    [makeRecord('rec-1', 'education', '北岸应用工程大学')],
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
      makeRecord('rec-edu-bachelor', 'education', '北岸应用工程大学（本科）', 0),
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
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: '南湾示例工业大学' })],
    [MASTER_REC],
  );
  eq('f 区段有候选但互不包含 → 无建议', out, {});
}
{
  const out = identity.suggestIdentityBindings(
    [makeField('f_0001', { groupId: 'g1', section: 'education', label: '学校名称', currentValue: PAGE_SCHOOL })],
    [makeRecord('rec-w', 'work', '北岸应用工程大学')],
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

// 项目记录的页面身份标签变体均可唯一匹配；多个候选仍不猜。
{
  const project = makeRecord('rec-project', 'project', '智数通——智能问数平台');
  for (const label of ['项目名称', '课题名称', '项目/课题名称']) {
    const out = identity.suggestIdentityBindings(
      [makeField('f-project', { groupId: 'g-project', section: 'project', label, currentValue: '智数通——智能问数平台' })],
      [project], ['project'],
    );
    eq(`项目身份标签 ${label} 唯一命中`, out['g-project']?.recordId ?? null, project.id);
  }
  const ambiguous = identity.suggestIdentityBindings(
    [makeField('f-project', { groupId: 'g-project', section: 'project', label: '项目/课题名称', currentValue: '智数通' })],
    [project, makeRecord('rec-project-2', 'project', '智数通项目')], ['project'],
  );
  eq('项目名称多候选不猜', ambiguous, {});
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

const T20C_LABEL = '示例蓝屿数据服务有限公司';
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
// T31（2026-11-11 实习/工作合并分区 T12 自动续填实测）：
//   1. allowedSections：合并分区无 T18 标注的组在激活映射 sections 内做身份匹配
//      （旧版整组跳过 → 续填轮绑定必丢 → 默认 work 记录串数据）；
//   2. 同名公司多命中 start/end 角色日期严格消歧：冲突候选淘汰，恰好剩 1 条才建议；
//   3. 主会话初审反例回归：表单 2020~2024 vs 候选 start2021/end2024（end 同年但 start
//      矛盾）→ 冲突淘汰，不再误命中；
//   4. 无日期证据的多命中维持不猜；allowedSections 缺省行为不变（无标注组跳过）；
//   5. extractDateYears 格式容错 / pageDateEvidence 角色拆分 / dateEvidenceConflicts。
// ---------------------------------------------------------------------------

// 日期替身：开始/结束时间字段（date_panel 控件类型，值形如真站 el-date-editor 回显）
function makePeriodFields(groupId, section, startVal, endVal) {
  return [
    makeField('f_start', { groupId, section, label: '开始时间', currentValue: startVal, control: { type: 'date_panel' } }),
    makeField('f_end', { groupId, section, label: '结束时间', currentValue: endVal, control: { type: 'date_panel' } }),
    makeField('f_company', { groupId, section, label: '工作单位', currentValue: '智联科技有限公司' }),
  ];
}

// 1) 无标注合并分区组 + allowedSections → 唯一命中 internship 记录（旧版 sections.length!==1 直接跳过）
{
  const recs = [
    makeRecord('rec-work', 'work', '智联科技有限公司', 1, '2019-07-01', '2022-06-30'),
    makeRecord('rec-intern', 'internship', '智联科技有限公司', 1, '2024-07-01', '2025-01-31'),
  ];
  const fields = makePeriodFields('g-form-1', null, '2024-07-01', '2025-01-31');
  const out = identity.suggestIdentityBindings(fields, recs, ['internship', 'work']);
  eq('T31-1 合并分区无标注组在 allowedSections 池内唯一命中', out['g-form-1']?.recordId, 'rec-intern');
  check('T31-1 basis 含页面身份与命中记录', (out['g-form-1']?.basis ?? '').includes('智联科技有限公司') && (out['g-form-1']?.basis ?? '').includes('页面身份'));

  // 旧版行为回归：无 allowedSections → 无标注组仍跳过（宁缺毋滥不放开）
  const outLegacy = identity.suggestIdentityBindings(fields, recs);
  eq('T31-4a 无 allowedSections → 无标注组仍不绑（旧行为不变）', outLegacy['g-form-1'], null);
}

// 2) 同名公司双命中 + start/end 角色日期消歧 → 淘汰 start 冲突的工作记录，唯一剩实习
{
  const recs = [
    makeRecord('rec-work', 'work', '智联科技有限公司', 1, '2021-01-01', '2024-01-01'),
    makeRecord('rec-intern', 'internship', '智联科技有限公司', 1, '2024-07-01', '2025-01-31'),
  ];
  const fields = makePeriodFields('g-form-1', null, '2024.07', '2025.01'); // 月变体回显格式
  const out = identity.suggestIdentityBindings(fields, recs, ['internship', 'work']);
  eq('T31-2 角色消歧后唯一命中实习记录', out['g-form-1']?.recordId, 'rec-intern');
  check('T31-2 basis 注明起止年份佐证', (out['g-form-1']?.basis ?? '').includes('起止年份佐证'));
}

// 3) 主会话初审反例：end 同年相交但 start 矛盾 → 冲突淘汰，不误命中（0 幸存 → 不绑）
{
  const page = identity.pageDateEvidence(makePeriodFields('g', null, '2020-01-01', '2024-12-31'));
  eq('T31-3a 页面证据 start=[2020] end=[2024]', [page.start, page.end], [['2020'], ['2024']]);
  const a = identity.recordDateEvidence(makeRecord('a', 'work', 'x', 1, '2021-01-01', '2024-06-30'));
  const b = identity.recordDateEvidence(makeRecord('b', 'work', 'x', 2, '2020-01-01', '2023-06-30'));
  check('T31-3b 候选A start2021 与页面 start2020 冲突', identity.dateEvidenceConflicts(page, a) === true);
  check('T31-3c 候选B end2023 与页面 end2024 冲突', identity.dateEvidenceConflicts(page, b) === true);
  const recs = [
    makeRecord('rec-a', 'work', '智联科技有限公司', 1, '2021-01-01', '2024-06-30'),
    makeRecord('rec-b', 'work', '智联科技有限公司', 2, '2020-01-01', '2023-06-30'),
  ];
  const out = identity.suggestIdentityBindings(makePeriodFields('g-form-1', null, '2020-01-01', '2024-12-31'), recs, ['work']);
  eq('T31-3d 双候选均冲突 → 恰好 0 幸存，不自动绑', out['g-form-1'], null);
}

// 4) 无页面日期证据的多命中维持不猜；单命中路径不受影响
{
  const recs = [
    makeRecord('rec-work', 'work', '智联科技有限公司', 1, '2019-07-01', '2022-06-30'),
    makeRecord('rec-intern', 'internship', '智联科技有限公司', 1, '2024-07-01', '2025-01-31'),
  ];
  const noDates = [makeField('f_c', { groupId: 'g-form-1', label: '工作单位', currentValue: '智联科技有限公司' })];
  eq('T31-4b 无日期证据多命中 → 不猜', identity.suggestIdentityBindings(noDates, recs, ['internship', 'work'])['g-form-1'], null);
  const recsSingle = [makeRecord('rec-intern', 'internship', '智联科技有限公司', 1)];
  const outSingle = identity.suggestIdentityBindings(noDates, recsSingle, ['internship', 'work']);
  eq('T31-4c 单命中不依赖日期证据（basis 无佐证后缀）', outSingle['g-form-1']?.recordId, 'rec-intern');
  check('T31-4c basis 无佐证后缀', !(outSingle['g-form-1']?.basis ?? '').includes('起止年份佐证'));
}

// 5) 标注区段不在 allowedSections → 跨分区不绑；标注在映射内维持原区段池
{
  const eduFields = [makeField('f_s', { groupId: 'g-form-1', section: 'education', label: '学校名称', currentValue: '北岸应用工程大学' })];
  const recs = [makeRecord('rec-edu', 'education', '示例联合学院北岸应用工程大学', 1)];
  eq(
    'T31-5a 标注 education 不在激活映射 [internship,work] → 跳过',
    identity.suggestIdentityBindings(eduFields, recs, ['internship', 'work'])['g-form-1'],
    null,
  );
  eq(
    'T31-5b 标注 education 在映射 [education] → 照常唯一命中',
    identity.suggestIdentityBindings(eduFields, recs, ['education'])['g-form-1']?.recordId,
    'rec-edu',
  );
}

// 6) extractDateYears 格式容错与年份过滤
eq('T31-6a YYYY-MM-DD / YYYY.MM / 中文年月 / 纯年', [identity.extractDateYears('2024-07-01'), identity.extractDateYears('2024.07'), identity.extractDateYears('2024年7月'), identity.extractDateYears('2019')], [['2024'], ['2024'], ['2024'], ['2019']]);
eq('T31-6b 非 19xx/20xx 四位数字不当年份', identity.extractDateYears('12024 0701'), []);

// 7) pageDateEvidence 角色拆分：角色不明标签不入证据（宁缺证据不猜角色）
{
  const ev = identity.pageDateEvidence([
    makeField('f_s', { groupId: 'g', label: '入职时间', currentValue: '2024-07-01', control: { type: 'date_panel' } }),
    makeField('f_e', { groupId: 'g', label: '毕业时间', currentValue: '2025-01-31', control: { type: 'date_panel' } }),
    makeField('f_r', { groupId: 'g', label: '起止时间', currentValue: '1999-01-01', control: { type: 'date_panel' } }),
  ]);
  eq('T31-7 角色拆分（入职→start、毕业→end、起止不明不入）', [ev.start, ev.end], [['2024'], ['2025']]);
}

// 8) dateEvidenceConflicts 缺证据角色不构成冲突
{
  const page = { start: ['2020'], end: [] };
  check(
    'T31-8 页面 end 无证据、记录 start 命中 → 不冲突',
    identity.dateEvidenceConflicts(page, { start: ['2020'], end: ['2019'] }) === false,
  );
  check(
    'T31-8b 页面 start 有证据、记录 start 缺年份 → 无从否定不冲突',
    identity.dateEvidenceConflicts(page, { start: [], end: ['2024'] }) === false,
  );
  check(
    'T31-8c 双角色均有证据且 start 不相交 → 冲突',
    identity.dateEvidenceConflicts({ start: ['2020'], end: ['2024'] }, { start: ['2021'], end: ['2024'] }) === true,
  );
}

// ---------------------------------------------------------------------------
// T36（2026-11-11 中国航空集团站实测（页面含青桥经历卡）：经历两卡均已保存，重新解析后 autoAdd 误开重复空表单）
//   1. computeOccupiedRecordIds 历史 T20c/T27 占用语义锁定（主会话明确要求不改）：简称-only
//      卡（label 互不包含）不占用——该场景由 App.vue「有值未绑定记录组」安全门槛兜住（停自动
//      添加），不在占用判定扩规则；
//   2. 合成两卡同司日期回归（卡文本带全称 label + 各自起止日期，历史语义可判）：双记录均被
//      占用 → sectionHaveCounts have=need → 无缺口（禁止 add）；空表单不计 have；
//   3. sectionHaveCounts have 口径：占用∪绑定按 record ID 去重不双计 / 未绑定非空组保守 +1 /
//      全空组（未保存新表单）不计 / 绑定记录按自身区段计数；
//   4. suggestRemainingBinding：占用后池空 → 空表单不自动绑默认记录。
// ---------------------------------------------------------------------------

const T36_LABEL = '示例青桥技术发展有限公司';
const T36_CARD_WORK =
  '工作经历示例青桥技术发展有限公司2021-07-01至2024-08-23职务系统工程师';
const T36_CARD_INTERN =
  '实习经历示例青桥技术发展有限公司2024-09-01至2025-01-31职务开发实习生';
const T36_REC_WORK = () => makeRecord('rec-w', 'work', T36_LABEL, 1, '2021-07-01', '2024-08-23');
const T36_REC_INTERN = () => makeRecord('rec-i', 'internship', T36_LABEL, 1, '2024-09-01', '2025-01-31');

// 1) 历史语义锁定：简称-only 卡不占用（未扩占用规则——主会话最终审查要求）
{
  const shortCardOnly = '工作经历青桥技术公司（简称:青桥技术公司）2021-07-01至2024-08-23';
  eq(
    'T36-1 简称-only 卡 × 全称 label → 历史语义不占用（改动锁定为不扩）',
    [...identity.computeOccupiedRecordIds([shortCardOnly], [T36_REC_WORK()])],
    [],
  );
}

// 2) 合成两卡同司日期（全称卡，历史语义可判）：双记录占用 → have=need → 无缺口
{
  const recs = [T36_REC_WORK(), T36_REC_INTERN()];
  const occupied = identity.computeOccupiedRecordIds([T36_CARD_WORK, T36_CARD_INTERN], recs);
  check(
    'T36-2a 两卡同司（全称+日期）→ 双记录均被占用',
    occupied.has('rec-w') && occupied.has('rec-i'),
  );
  const have = identity.sectionHaveCounts(recs, occupied, [
    { section: 'work', hasValue: false, recordId: null }, // autoAdd 误开的空表单（未保存，不算卡）
  ]);
  const need = { work: 1, internship: 1 };
  check(
    'T36-2b 两卡已在页 + 空表单不计 have → work/internship 均无缺口（禁止 add）',
    Object.entries(need).every(([sec, n]) => (have.get(sec) ?? 0) >= n),
  );
}

// 3) sectionHaveCounts：去重 / 保守未绑定 / 空表单不算 / 记录自身区段
{
  const recs = [T36_REC_WORK(), T36_REC_INTERN()];
  // 3a 现场合成：两卡占用 + 一张 autoAdd 误开的未保存空表单（work 投票、无值）→ 无缺口
  const have = identity.sectionHaveCounts(recs, new Set(['rec-w', 'rec-i']), [
    { section: 'work', hasValue: false, recordId: null },
  ]);
  eq('T36-3a 两卡占用 + 空表单不计 → work=1/internship=1', [have.get('work'), have.get('internship')], [1, 1]);
  // 3b 去重：编辑组绑定 rec-w 且 rec-w 又被只读卡占用 → 只计一次
  const haveDup = identity.sectionHaveCounts(recs, new Set(['rec-w', 'rec-i']), [
    { section: 'work', hasValue: true, recordId: 'rec-w' },
  ]);
  eq('T36-3b 绑定记录与只读占用同记录去重 → work=1', haveDup.get('work'), 1);
  // 3c 绑定记录按自身区段计数（组投票 work、绑定 internship 记录 → internship 入账）
  const haveCross = identity.sectionHaveCounts(recs, new Set(), [
    { section: 'work', hasValue: true, recordId: 'rec-i' },
  ]);
  eq('T36-3c 绑定 internship 记录按记录区段入账 → internship=1/work 无入账', [haveCross.get('work'), haveCross.get('internship')], [undefined, 1]);
  // 3d 未绑定非空组保守 +1（无法判定对应记录也计既有条目，宁大不小不误 add）
  const haveUnbound = identity.sectionHaveCounts(recs, new Set(), [
    { section: 'work', hasValue: true, recordId: null },
  ]);
  eq('T36-3d 未绑定非空编辑组保守 +1 → work=1', haveUnbound.get('work'), 1);
}

// 4) 消除法回归：两记录都被只读卡占用 → taken 池空 → 空表单不自动绑默认记录
{
  const recs = [T36_REC_WORK(), T36_REC_INTERN()];
  const occupied = identity.computeOccupiedRecordIds([T36_CARD_WORK, T36_CARD_INTERN], recs);
  const emptyForm = [makeField('f_c', { groupId: 'g-form-3', label: '工作单位', currentValue: null })];
  eq(
    'T36-4 占用池空 → 消除法不绑（杜绝默认 work 串入空表单）',
    identity.suggestRemainingBinding(emptyForm, recs, occupied, ['internship', 'work']),
    null,
  );
}

// 5) T36 逐卡未知占用门槛（App.vue sectionShortages 的纯函数内核：逐张卡单独
//    computeOccupiedRecordIds([cardText], activeRecords).size===0 即阻断 autoAdd）
{
  const recs = [T36_REC_WORK(), T36_REC_INTERN()];
  const activeRecords = recs.filter((r) => ['internship', 'work'].includes(r.section));
  const shortCardOnly = '实习经历示例蓝屿数据服务有限公司(简称:青桥技术公司)2024-09-01至2025-01-31';
  eq(
    'T36-5a 简称/异名只读卡对激活记录归零 → 门槛阻断 autoAdd（停止而非盲补）',
    identity.computeOccupiedRecordIds([shortCardOnly], activeRecords).size,
    0,
  );
  check(
    'T36-5b 全称卡可归属（size>0）→ 门槛放行',
    identity.computeOccupiedRecordIds([T36_CARD_WORK], activeRecords).size > 0,
  );
  check(
    'T36-5c 激活分区无对应记录 → 保守阻断（App.vue 侧 activeRecords.length===0 分支，纯输入模拟）',
    activeRecords.length > 0 && identity.computeOccupiedRecordIds([T36_CARD_WORK], []).size === 0,
  );
}

// 项目空表单：只允许单一同组项目字段绑定唯一未占用项目记录。
{
  const emptyProjectForm = [
    makeField('f_project_1', { groupId: 'g-project', section: 'project', label: '项目/课题名称' }),
    makeField('f_project_2', { groupId: 'g-project', section: 'project', label: '项目开始时间' }),
    makeField('f_project_3', { groupId: 'g-project', section: 'project', label: '项目结束时间' }),
    makeField('f_project_4', { groupId: 'g-project', section: 'project', label: '职务' }),
    makeField('f_project_5', { groupId: 'g-project', section: 'project', label: '项目简述' }),
  ];
  const project = makeRecord('rec-project-empty', 'project', '智数通——智能问数平台');
  const suggestion = identity.suggestRemainingBinding(emptyProjectForm, [project], new Set(), ['project']);
  eq('项目空表单唯一候选绑定', suggestion?.recordId ?? null, project.id);
  check('项目唯一候选绑定依据可解释', suggestion?.basis.includes('唯一未占用项目记录') ?? false, true);
  eq('项目空表单候选已占用则停止', identity.suggestRemainingBinding(emptyProjectForm, [project], new Set([project.id]), ['project']), null);
  eq('项目空表单多候选则停止', identity.suggestRemainingBinding(emptyProjectForm, [project, makeRecord('rec-project-2', 'project', '另一个项目')], new Set(), ['project']), null);
  eq('项目字段组不一致则停止', identity.suggestRemainingBinding([emptyProjectForm[0], { ...emptyProjectForm[1], groupId: 'g-other' }], [project], new Set(), ['project']), null);
  eq('项目字段区段冲突则停止', identity.suggestRemainingBinding([emptyProjectForm[0], { ...emptyProjectForm[1], section: 'work' }], [project], new Set(), ['project']), null);
}

// ---------------------------------------------------------------------------
// T42. sequentialBindingAssignments 顺序绑定兜底（2026-11-30 用户决策：通用全可重复分区）
// ---------------------------------------------------------------------------
{
  const recs = [
    { id: 'r1', section: 'education', sort_order: 0, label: '示例联合学院北岸应用工程大学' },
    { id: 'r2', section: 'education', sort_order: 1, label: '南湾示例工业大学' },
    { id: 'w1', section: 'work', sort_order: 2, label: '某公司' },
  ];
  // 基本顺序对齐：两个未决组依次取第 1、2 条（sort_order 升序）
  eq('T42-a 顺序对齐：g1→第1条 g2→第2条',
     identity.sequentialBindingAssignments(['g1', 'g2'], recs, new Set()).map((a) => [a.groupId, a.recordId]),
     [['g1', 'r1'], ['g2', 'r2']]);
  // 已占用跳过：第 1 条被占用 → 首个未决组顺延到第 2 条
  eq('T42-b 已占用跳过：首组取下一条',
     identity.sequentialBindingAssignments(['g1'], recs, new Set(['r1'])).map((a) => [a.groupId, a.recordId]),
     [['g1', 'r2']]);
  // 记录用尽：两组但只剩一条 → 只分一条（多余组不分配，由决策层阻断）
  eq('T42-c 记录用尽：只分到可用记录为止',
     identity.sequentialBindingAssignments(['g1', 'g2'], recs.slice(0, 1), new Set()).length, 1);
  // 分区过滤由调用方负责：传入非本分区记录时同样顺序取用（本函数不做分区断言）
  eq('T42-d 跨分区记录由调用方过滤',
     identity.sequentialBindingAssignments(['g1'], [recs[2]], new Set()).map((a) => [a.groupId, a.recordId]),
     [['g1', 'w1']]);
  // sort_order 乱序也按升序对齐
  const shuffled = [{ ...recs[1] }, { ...recs[0] }];
  eq('T42-e sort_order 升序确定性',
     identity.sequentialBindingAssignments(['g1', 'g2'], shuffled, new Set()).map((a) => a.recordId),
     ['r1', 'r2']);
}

// ---------------------------------------------------------------------------
// T44b. findCardIndexForRecord 预选记录的只读卡定位（2026-12-01 用户决策：解析前预选决定开哪张表单——
//      页面有该记录的卡 → 其「编辑」；没有 → 「添加」）+ 银联模板院校标签「学校」入身份标签集
// ---------------------------------------------------------------------------
{
  const master = makeRecord('rec-master', 'education', '示例联合学院北岸应用工程大学', 0, '2024-09-01', '2027-06-30');
  const bachelor = makeRecord('rec-bachelor', 'education', '南湾示例工业大学', 1, '2017-09-01', '2021-06-30');
  const cards = [
    '示例联合学院北岸应用工程大学 2024-09-01 2027-06-30 硕士研究生编辑',
    '南湾示例工业大学 2017-09-01 2021-06-30 本科编辑',
  ];
  eq('T44b-a 认领硕士卡下标', identity.findCardIndexForRecord(cards, master), 0);
  eq('T44b-b 认领本科卡下标', identity.findCardIndexForRecord(cards, bachelor), 1);
  eq('T44b-c 页面只有硕士卡时预选本科 → -1（走添加）', identity.findCardIndexForRecord([cards[0]], bachelor), -1);
  eq('T44b-d 同校且年份无交集的另一条记录不认领本科卡',
     identity.findCardIndexForRecord([cards[1]], { ...bachelor, id: 'rec-bachelor-2', start_date: '2022-09-01', end_date: '2024-06-30' }), -1);
  // 历史占用语义（T27b 年粒度）不变：同校且年份有交集 → 保守认领，走该卡「编辑」而非重复「添加」
  eq('T44b-d2 同校且年份有交集（T27b 年粒度）保守认领 → 编辑而非重复添加',
     identity.findCardIndexForRecord([cards[1]], { ...bachelor, id: 'rec-bachelor-2', start_date: '2021-09-01', end_date: '2023-06-30' }), 0);
  eq('T44b-e 空卡文本/空列表 → -1', identity.findCardIndexForRecord(['', '   '], master), -1);
  eq('T44b-f 无卡 → -1', identity.findCardIndexForRecord([], master), -1);
  // 银联模板（cid=10150073）教育经历表单院校标签即「学校」：编辑已有卡时按页面院校值识别记录
  const unionPayForm = [makeField('f_school', { groupId: 'g1', section: 'education', label: '学校', currentValue: '南湾示例工业大学' })];
  const bySchool = identity.suggestIdentityBindings(unionPayForm, [master, bachelor], ['education']);
  eq('T44b-g 「学校」标签作身份字段唯一命中本科', bySchool.g1?.recordId ?? null, bachelor.id);
  eq('T44b-h 「学校」标签多命中不猜（同校两条记录）',
     identity.suggestIdentityBindings(
       [makeField('f_school', { groupId: 'g1', section: 'education', label: '学校', currentValue: '南湾示例工业大学' })],
       [bachelor, { ...bachelor, id: 'rec-bachelor-2' }],
       ['education'],
     ).g1 ?? null, null);
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

{
  const { educationCardDecision, matchingEducation } = await build('src/education.ts', 'education.unit.mjs');
  const uni = { id:'r0', section:'education', sort_order:0, label:'远岬大学', school_aliases:['旧港学院','北湾学堂'],
    start_date:'2011-09-01', end_date:'2015-06-30', education_level:'本科' };
  const graduate = {...uni, id:'r1', start_date:'2015-09-01', end_date:'2018-06-30', education_level:'硕士研究生'};
  const rows = [{label:'毕业学校',current_value:'其他'}, {label:'其他学校',current_value:'旧 港学院'}];
  const decision = (cards, pool = [uni]) => educationCardDecision(cards, uni, pool).action;
  eq('登记别名不要求有共同前后缀', decision(['北湾学堂 -- 编辑']), 'edit');
  eq('校名只是附属机构的前缀时不编辑或新增', decision(['旧港学院附属中学']), 'review');
  eq('非空且学校未知不能自动新增', decision(['未知大学 编辑']), 'review');
  eq('仅有日期的教育卡不新增', decision(['2011-09-01']), 'review');
  eq('同校不同学历不靠顺序', decision(['远岬大学'], [uni, graduate]), 'review');
  eq('同一所学校两条候选卡冲突停止', decision(['远岬大学', '旧港学院']), 'review');
  eq('不同学历可区分', decision(['旧港学院 本科'], [uni, graduate]), 'edit');
  eq('年份角色互换不能认领', decision(['远岬大学 2015-09-01 至 2018-06-30']), 'review');
  eq('明确其他记录才允许新增', decision(['远岬大学 硕士研究生 2015-09-01 至 2018-06-30'], [uni, graduate]), 'add');
  eq('其他学校补充值可以识别', matchingEducation(rows,[uni]).map(r=>r.id), ['r0']);
  eq('已填主学校优先于残留其他学校', matchingEducation([{label:'学校',current_value:'新城商学院'},...rows],[uni]), []);
  eq('别名不能匹配附属学校', matchingEducation([{label:'学校',current_value:'旧港学院附属学校'}],[uni]), []);
  eq('兼容多个候选保留手选', matchingEducation(rows,[uni,graduate]).length,2);
  eq('同校可按起始年匹配', matchingEducation([...rows,{label:'入学时间',current_value:'2015-09'}],[uni,graduate]).map(r=>r.id),['r1']);
  eq('遇到同一学校的高中日期不误判', matchingEducation([...rows,{label:'高中毕业时间',current_value:'2010年'}],[uni]).length,1);
  eq('不跨记录读取别名', matchingEducation(rows,[{...uni,school_aliases:[]}]),[]);
  eq('记录有日期，卡片只有旧名也占用', [...identity.computeOccupiedRecordIds(['北湾学堂'],[uni])],['r0']);
  eq('学校别名不用于公司', matchingEducation(rows,[{...uni,section:'work'}]),[]);
}

if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: ${pass} 项断言全部通过（T42 顺序绑定兜底 / T18c-① identityBinding：包含匹配唯一命中 / 多命中不猜 / 短占位不绑定 / section 多值跳过 / 非身份标签忽略 / 无命中不绑定 / 分组与空值边界；T20 suggestRemainingBinding 消除法：剩余唯一建议 / 歧义不猜 / 无激活映射不绑 / 池空不绑 / 有身份值不盲绑；T20c computeOccupiedRecordIds 占用判定：label+日期双证据占用 / 日期缺失保守占用 / 空卡与无命中不占用 / 全角日期归一化命中；T26 buildRematchFields 二次请求 fields 组装：带 chosen→keyCandidates=[所选] / 无 chosen→原样同引用 / 原入参零改写 / 空 chosen 与未知 field_id 无副作用；T31 合并分区身份匹配 allowedSections：无标注组合并池唯一命中 / 缺省旧行为不变 / 跨分区标注不绑；同名公司 start/end 角色日期严格消歧：冲突淘汰唯一幸存 / end 同年 start 矛盾仍淘汰（初审反例回归）/ 无日期证据不猜 / 单命中路径不变；extractDateYears 格式容错 / pageDateEvidence 角色拆分起止不明不入 / dateEvidenceConflicts 缺证据角色不构成冲突；T36 防误添加：历史占用语义锁定（简称-only 卡不占用）/ 合成两卡同司日期双占用 → have=need 无缺口禁 add / sectionHaveCounts 占用∪绑定按 record ID 去重不双计 / 未绑定非空组保守 +1 / 全空表单不计 have / 绑定记录按自身区段 / 占用池空消除法不绑默认记录）`);
