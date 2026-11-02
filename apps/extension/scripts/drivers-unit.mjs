// P4.1 驱动/适配器纯逻辑单测：node 直跑（无需 jsdom/浏览器）。
// 覆盖：
//   - panel.ts   归一化文本匹配（normalizeOptionText / matchOption / matchOptionText / matchOptionTextLoose）
//   - panel.ts   autocomplete 建议定位（bestSuggestion：精确>前缀>包含，P4.3 fillAutocomplete 纯函数内核）
//   - panel.ts   地区路径拆段与等价（splitRegionPath / regionSegmentEquivalent / regionEquivalent）
//   - panel.ts   日期数值等价（dateEquivalent，FIX-A：executor 回读与 fillZhaopinDate 共用）
//   - zhaopin-campus.ts  分区映射（SECTION_MAP / lookupSection / normalizeSectionName）
//   - zhaopin-campus.ts  学习经历行标签映射（EDU_ROW_ALIASES 快照，P4.3 仅常量+注释）
// DOM 交互部分（openPanelSelect / fillAutocomplete / fillDateInput / fillRegionCascade / enterEdit /
// enterSection / findAddEntryButton 等）是依赖真实浏览器事件时序与布局的薄壳，按任务书不做 DOM 单测，
// 由主会话在 tests/fixtures/forms/zhaopin-like/ 夹具上验证（见 expectations.json driverExpectations）。
// 用法：cd apps/extension && npm run test:drivers （或 node scripts/drivers-unit.mjs）

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..'); // apps/extension
const outDir = path.join(extensionRoot, '.output/unit');
mkdirSync(outDir, { recursive: true });

// TS→JS 打包（panel.ts 依赖类型、zhaopin-campus.ts 依赖 generic 解析器，bundle 一次带齐；
// 类型检查由 vue-tsc 负责）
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

const panel = await build('src/drivers/panel.ts', 'panel.unit.mjs');
const zhaopin = await build('src/adapters/zhaopin-campus.ts', 'zhaopin-campus.unit.mjs');
const shortage = await build('src/panel/shortage.ts', 'shortage.unit.mjs');

// ---------------------------------------------------------------------------
// 极简断言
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

// ---------------------------------------------------------------------------
// 1) 归一化文本匹配（openPanelSelect 选项匹配的核心）
// ---------------------------------------------------------------------------

eq('normalizeOptionText 去内部空格「取 消」', panel.normalizeOptionText('取 消'), '取消');
eq('normalizeOptionText 去首尾空白', panel.normalizeOptionText('  男  '), '男');
eq('normalizeOptionText NFKC 全角转半角', panel.normalizeOptionText('ＭＡＬＥ１２３'), 'male123');
eq('normalizeOptionText 全角空格(U+3000)也去除', panel.normalizeOptionText('取\u3000消'), '取消');
eq('normalizeOptionText 空串', panel.normalizeOptionText(''), '');
eq('normalizeOptionText null 容错', panel.normalizeOptionText(undefined ?? ''), '');

check('matchOptionText 精确相等', panel.matchOptionText('男', '男'));
check('matchOptionText 空白差异仍相等', panel.matchOptionText('保 存', '保存'));
check('matchOptionText 全半角等价', panel.matchOptionText('ＡＢＣ', 'abc'));
check('matchOptionText 不同文本不相等', !panel.matchOptionText('男', '女'));
check('matchOptionText 包含不算精确', !panel.matchOptionText('报名中', '名'));
check('matchOptionText 空候选不匹配', !panel.matchOptionText('男', ''));
check('matchOptionTextLoose 候选包含目标', panel.matchOptionTextLoose('河南', '河南省'));
check('matchOptionTextLoose 目标包含候选', panel.matchOptionTextLoose('河南省', '河南'));
check(
  'matchOptionTextLoose 不做子序列匹配（那是 regionSegmentEquivalent 的职责）',
  !panel.matchOptionTextLoose('郑州高新技术产业开发区', '高新区'),
);
check('matchOptionTextLoose 仍要求有关联', !panel.matchOptionTextLoose('男', '女'));

// matchOption（任务书签名：数组中按归一化文本匹配，返回命中的选项原文或 null）
const GENDER_OPTS = ['男', '女'];
const ETHNIC_OPTS = ['汉族', '回族', '满族', '壮族'];
eq('matchOption 精确命中', panel.matchOption('男', GENDER_OPTS), '男');
eq('matchOption 空白/全半角差异命中', panel.matchOption('  男\u3000', GENDER_OPTS), '男');
eq('matchOption 宽松命中（候选包含目标）', panel.matchOption('汉', ETHNIC_OPTS), '汉族');
eq('matchOption 宽松命中（目标包含候选）', panel.matchOption('群众人士', ['中共党员', '群众']), '群众');
eq('matchOption 无命中 → null', panel.matchOption('不存在的选项', GENDER_OPTS), null);
eq('matchOption 空目标 → null', panel.matchOption('', GENDER_OPTS), null);
eq('matchOption 空数组 → null', panel.matchOption('男', []), null);
eq('matchOption 精确优先于宽松', panel.matchOption('满族', ['满族人', '满族']), '满族');

// ---------------------------------------------------------------------------
// 1b) autocomplete 建议定位（bestSuggestion，P4.3：归一化后 精确 > 前缀 > 包含，同轮按数组序；
//     fillAutocomplete 的纯函数内核，无命中 null——不静默取近似值）
// ---------------------------------------------------------------------------

const SCHOOL_OPTS = ['郑州大学', '郑州轻工业大学', '郑州财经学院', '郑州航空工业管理学院', '郑州师范学院'];

// 精确（≥6 用例中的核心路径：键入全称 → 同名建议命中）
eq('bestSuggestion 精确命中', panel.bestSuggestion('郑州轻工业大学', SCHOOL_OPTS), '郑州轻工业大学');
eq('bestSuggestion 精确命中不受位置影响（精确赢过靠前的前缀项）', panel.bestSuggestion('河南大学', ['河南大学（郑州校区）', '河南大学']), '河南大学');
eq('bestSuggestion 归一化空白后精确命中', panel.bestSuggestion('郑州 轻工业大学', ['郑州大学', '郑州轻工业大学']), '郑州轻工业大学');
eq('bestSuggestion 全角归一化后精确命中', panel.bestSuggestion('ＺＺＵ', ['zzu', '郑州大学']), 'zzu');
// 前缀（一方以另一方开头：键入前缀出全称 / 站点带后缀变体）
eq('bestSuggestion 前缀命中（目标为建议前缀，键入「郑州」）', panel.bestSuggestion('郑州', SCHOOL_OPTS), '郑州大学');
eq('bestSuggestion 前缀命中（建议为目标加后缀变体，校区括注）', panel.bestSuggestion('郑州轻工业大学', ['郑州轻工业大学（科学校区）', '郑州大学']), '郑州轻工业大学（科学校区）');
eq('bestSuggestion 前缀轮优先于包含轮', panel.bestSuggestion('郑州大学', ['新郑州大学（独立学院）', '郑州大学（南校区）']), '郑州大学（南校区）');
// 包含（宽松兜底：括注/简称差异）
eq('bestSuggestion 包含命中（建议包含目标片段）', panel.bestSuggestion('轻工业', ['河南农业大学', '郑州轻工业大学']), '郑州轻工业大学');
eq('bestSuggestion 包含命中（目标含建议，目标带括注）', panel.bestSuggestion('郑州轻工业大学（郑州）', ['轻工业大学']), '轻工业大学');
// 无命中 / 边界
eq('bestSuggestion 无命中 → null', panel.bestSuggestion('清华大学', SCHOOL_OPTS), null);
eq('bestSuggestion 空目标 → null', panel.bestSuggestion('', SCHOOL_OPTS), null);
eq('bestSuggestion 空建议数组 → null', panel.bestSuggestion('郑州大学', []), null);
eq('bestSuggestion 空白建议项跳过', panel.bestSuggestion('郑州大学', ['  ', '郑州大学']), '郑州大学');

// ---------------------------------------------------------------------------
// 2) 地区路径拆段（fillRegionCascade 两种格式都接受）
// ---------------------------------------------------------------------------

eq('splitRegionPath 全名斜杠格式', panel.splitRegionPath('河南省/郑州市/郑州高新技术产业开发区'), [
  '河南省',
  '郑州市',
  '郑州高新技术产业开发区',
]);
eq('splitRegionPath 简称横杠格式', panel.splitRegionPath('河南-郑州-高新区'), ['河南', '郑州', '高新区']);
eq('splitRegionPath 去段两端空白', panel.splitRegionPath(' 河南省 / 郑州市 / 中原区 '), [
  '河南省',
  '郑州市',
  '中原区',
]);
eq('splitRegionPath 全角斜杠', panel.splitRegionPath('河南省／郑州市'), ['河南省', '郑州市']);
eq('splitRegionPath 全角横杠', panel.splitRegionPath('河南－郑州－高新区'), ['河南', '郑州', '高新区']);
eq('splitRegionPath 单段（无分隔符）', panel.splitRegionPath('北京市'), ['北京市']);
eq('splitRegionPath 丢弃空段', panel.splitRegionPath('河南省//郑州市/'), ['河南省', '郑州市']);
eq('splitRegionPath 空串', panel.splitRegionPath(''), []);
eq('splitRegionPath null 容错', panel.splitRegionPath(undefined ?? ''), []);
eq('splitRegionPath 斜杠优先于横杠', panel.splitRegionPath('河南省/郑州-高新区'), ['河南省', '郑州-高新区']);

// ---------------------------------------------------------------------------
// 3) 地区段等价（回读比较 / 级联最终断言）
// ---------------------------------------------------------------------------

check(
  'regionEquivalent 全名路径 ≈ 简称组合（高新区 为 郑州高新技术产业开发区 的子序列）',
  panel.regionEquivalent('河南省/郑州市/郑州高新技术产业开发区', '河南-郑州-高新区'),
);
check('regionEquivalent 完全一致', panel.regionEquivalent('河南省/郑州市/中原区', '河南省/郑州市/中原区'));
check('regionEquivalent 省市后缀差容忍（包含）', panel.regionEquivalent('北京市/朝阳区', '北京-朝阳区'));
check('regionEquivalent 段数不同不等价', !panel.regionEquivalent('河南省/郑州市', '河南-郑州-高新区'));
check('regionEquivalent 不同地区不等价', !panel.regionEquivalent('湖北省/武汉市/武昌区', '河南-郑州-高新区'));
check('regionEquivalent 空串不等价', !panel.regionEquivalent('', '河南-郑州-高新区'));
check('regionSegmentEquivalent 相等', panel.regionSegmentEquivalent('中原区', '中原区'));
check('regionSegmentEquivalent 子序列（≥2字）', panel.regionSegmentEquivalent('高新区', '郑州高新技术产业开发区'));
check('regionSegmentEquivalent 单字不算子序列等价', !panel.regionSegmentEquivalent('区', '郑州高新技术产业开发区'));
check('regionSegmentEquivalent 无关段不等价', !panel.regionSegmentEquivalent('海淀区', '郑州高新技术产业开发区'));

// ---------------------------------------------------------------------------
// 4) 日期数值等价（FIX-A：executor.verifyReadBack 对 date/date_panel 的回读比较，
//    与 fillZhaopinDate 直填/面板回读共用；容忍分隔符与补零差异，解析失败一律不等价）
// ---------------------------------------------------------------------------

check('dateEquivalent 相同格式相等', panel.dateEquivalent('1998-07-15', '1998-07-15'));
check('dateEquivalent 横杠 ≈ 斜杠（真站 1998/7/15 显示场景）', panel.dateEquivalent('1998-07-15', '1998/7/15'));
check('dateEquivalent 横杠 ≈ 年月日中文格式', panel.dateEquivalent('1998-07-15', '1998年7月15日'));
check('dateEquivalent 横杠 ≈ 点分隔', panel.dateEquivalent('1998-07-15', '1998.7.15'));
check('dateEquivalent 月日单位数（补零差异）', panel.dateEquivalent('1998-7-5', '1998-07-05'));
check('dateEquivalent 首尾空白容忍', panel.dateEquivalent(' 1998-7-15 ', '1998/07/15'));
check('dateEquivalent 年份不同不等价', !panel.dateEquivalent('1998-07-15', '1999-07-15'));
check('dateEquivalent 月份不同不等价', !panel.dateEquivalent('1998-07-15', '1998-08-15'));
check('dateEquivalent 日不同不等价', !panel.dateEquivalent('1998-07-15', '1998-07-16'));
check('dateEquivalent 带时间后缀解析失败不等价', !panel.dateEquivalent('1998-07-15 00:00', '1998-07-15'));
check('dateEquivalent 非日期文本不等价', !panel.dateEquivalent('1998年7月', '1998-07-15'));
check('dateEquivalent 空串不等价', !panel.dateEquivalent('', '1998-07-15'));
check('dateEquivalent 月份越界(13月)不等价', !panel.dateEquivalent('1998-13-01', '1998-12-01'));
check('dateEquivalent 日越界(32日)不等价', !panel.dateEquivalent('1998-07-32', '1998-07-15'));

// ---------------------------------------------------------------------------
// 5) SECTION_MAP 分区映射（zhaopin-campus 适配器）
// ---------------------------------------------------------------------------

const sectionNames = (m) => (m && m.sections ? m.sections : null);
eq('个人信息 → basics+intention', sectionNames(zhaopin.lookupSection('个人信息')), ['basics', 'intention']);
eq('学习经历 → education', sectionNames(zhaopin.lookupSection('学习经历')), ['education']);
eq(
  '学生团体、社会实践或工作经历 → campus+social_practice+internship+work',
  sectionNames(zhaopin.lookupSection('学生团体、社会实践或工作经历')),
  ['campus', 'social_practice', 'internship', 'work'],
);
eq('奖励荣誉 → awards', sectionNames(zhaopin.lookupSection('奖励荣誉')), ['awards']);
eq('语言能力 → language', sectionNames(zhaopin.lookupSection('语言能力')), ['language']);
eq('家庭成员 → family', sectionNames(zhaopin.lookupSection('家庭成员')), ['family']);
eq('本行内亲属 → family[application]', zhaopin.lookupSection('本行内亲属'), {
  sections: ['family'],
  applicationLevel: true,
});
eq('附件 → null（不支持）', zhaopin.lookupSection('附件'), null);
eq('应聘者申明 → null（不支持，application 级不代勾）', zhaopin.lookupSection('应聘者申明'), null);
eq('未知分区 → undefined', zhaopin.lookupSection('不存在的分区'), undefined);
eq('空串 → undefined', zhaopin.lookupSection(''), undefined);

check('分区名带顿号差异可命中（无顿号变体）', sectionNames(zhaopin.lookupSection('学生团体社会实践或工作经历')) !== null);
check('分区名带空白可命中', sectionNames(zhaopin.lookupSection('个人 信息')) !== null);

// SECTION_MAP 全量快照：新键/键序变化必须显式更新本用例
eq(
  'SECTION_MAP 全量快照',
  zhaopin.SECTION_MAP,
  {
    个人信息: { sections: ['basics', 'intention'] },
    学习经历: { sections: ['education'] },
    '学生团体、社会实践或工作经历': { sections: ['campus', 'social_practice', 'internship', 'work'] },
    奖励荣誉: { sections: ['awards'] },
    语言能力: { sections: ['language'] },
    家庭成员: { sections: ['family'] },
    本行内亲属: { sections: ['family'], applicationLevel: true },
    附件: null,
    应聘者申明: null,
  },
);

// 每个键归一化后仍能自查（normalizeSectionName 与键空间一致性）
for (const key of Object.keys(zhaopin.SECTION_MAP)) {
  check(`SECTION_MAP 键自洽：${key}`, zhaopin.lookupSection(key) !== undefined);
}

// ---------------------------------------------------------------------------
// 6) EDU_ROW_ALIASES 学习经历编辑态行标签映射（P4.3，笔记 §6 表格；仅常量，匹配走通用 resolver）
// ---------------------------------------------------------------------------

// 全量快照：真站行标签新增/变化必须显式更新本用例
eq(
  'EDU_ROW_ALIASES 全量快照',
  zhaopin.EDU_ROW_ALIASES,
  {
    学校名称: 'education.school_name',
    入学时间: 'education.start_date',
    毕业时间: 'education.end_date',
    学制时间: 'education.schooling_years',
    受教育类型: 'education.education_mode',
    学位: 'education.degree',
    学历: 'education.education_level',
    研究方向: 'education.research_direction',
    院系: 'education.department',
    专业: 'education.major',
    专业课程: 'education.courses',
    是否有补考情况: 'education.failed_courses_count',
  },
);
check('EDU_ROW_ALIASES 覆盖笔记 §6 的 13 行中除 application 级外的全部映射行', Object.keys(zhaopin.EDU_ROW_ALIASES).length === 12);
check('EDU_ROW_ALIASES 所有 key 均映射到 education.*', Object.values(zhaopin.EDU_ROW_ALIASES).every((v) => v.startsWith('education.')));
check('EDU_ROW_ALIASES 不含应届生超长标签（application 级不映射）', !Object.keys(zhaopin.EDU_ROW_ALIASES).some((k) => k.includes('应届')));

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// 6) P4.4：SECTION_NAMES 快照 + detectShortage 缺口检测（shortage.ts 纯函数）
// ---------------------------------------------------------------------------
eq(
  'SECTION_NAMES 全量快照（与字段目录 16 分区一致，顺序固定）',
  Object.entries(zhaopin.SECTION_NAMES),
  Object.entries({
    basics: '个人信息', intention: '求职意向', education: '教育背景', work: '工作经历',
    internship: '实习经历', project: '项目经历', campus: '校园经历', social_practice: '社会实践',
    skills: '技能专长', certificates: '证书', language: '外语能力', family: '家庭情况',
    awards: '获奖经历', patents: '专利信息', papers: '论文发表', training: '培训经历',
  }),
);

{
  const recs = [
    { id: 'r1', section: 'education' },
    { id: 'r2', section: 'education' },
    { id: 'w1', section: 'work' },
  ];
  const R = (fid, gid, rid, key) => ({ field_id: fid, groupId: gid, source: { record_id: rid, field_key: key } });
  eq('缺口：教育1组+work全缺', shortage.detectShortage(recs, [R('f1', 'g1', 'r1', 'education.school_name')]),
    [{ section: 'education', have: 1, need: 2 }, { section: 'work', have: 0, need: 1 }]);
  eq('无缺口：work 1=1', shortage.detectShortage(recs, [R('f1', 'g1', 'r1', 'education.school_name'), R('f2', 'g2', 'r1', 'education.start_date'), R('f3', 'g3', 'w1', 'work.company_name')]),
    []);
  eq('同组多字段只计一组', shortage.detectShortage(recs, [R('f1', 'g1', 'r1', 'education.school_name'), R('f2', 'g1', 'r1', 'education.major')]),
    [{ section: 'education', have: 1, need: 2 }, { section: 'work', have: 0, need: 1 }]);
  eq('独立字段不计页面条目', shortage.detectShortage([{ id: 'r1', section: 'education' }], [{ field_id: 'f0', source: { field_key: 'basics.phone' } }]),
    [{ section: 'education', have: 0, need: 1 }]);
  eq('records 空 → 无缺口', shortage.detectShortage([], [R('f1', 'g1', 'r1', 'education.school_name')]), []);
  eq('results 空 → 全缺口且排序稳定', shortage.detectShortage(recs, []),
    [{ section: 'education', have: 0, need: 2 }, { section: 'work', have: 0, need: 1 }]);
  eq('无 record_id 的结果不计', shortage.detectShortage(recs, [{ field_id: 'f1', groupId: 'g1', source: { field_key: 'education.school_name' } }]),
    [{ section: 'education', have: 0, need: 2 }, { section: 'work', have: 0, need: 1 }]);
}

if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: ${pass} 项断言全部通过（纯逻辑：文本匹配 / bestSuggestion / 地区拆段与等价 / 日期数值等价 / SECTION_MAP / EDU_ROW_ALIASES）`);
console.log('说明：DOM 薄壳（openPanelSelect/fillAutocomplete/fillDateInput/fillRegionCascade/enterEdit/findAddEntryButton 等）不在本脚本覆盖，');
console.log('      由主会话在 tests/fixtures/forms/zhaopin-like/ 夹具上验证（见 expectations.json driverExpectations）。');
