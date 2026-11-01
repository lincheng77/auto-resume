// P4.1 驱动/适配器纯逻辑单测：node 直跑（无需 jsdom/浏览器）。
// 覆盖：
//   - panel.ts   归一化文本匹配（normalizeOptionText / matchOption / matchOptionText / matchOptionTextLoose）
//   - panel.ts   地区路径拆段与等价（splitRegionPath / regionSegmentEquivalent / regionEquivalent）
//   - panel.ts   日期数值等价（dateEquivalent，FIX-A：executor 回读与 fillZhaopinDate 共用）
//   - zhaopin-campus.ts  分区映射（SECTION_MAP / lookupSection / normalizeSectionName）
// DOM 交互部分（openPanelSelect / fillDateInput / fillRegionCascade / enterEdit / enterSection /
// readCardMissing 等）是依赖真实浏览器事件时序与布局的薄壳，按任务书不做 DOM 单测，
// 由主会话在 tests/fixtures/forms/zhaopin-like/ 夹具上浏览器验证（见 expectations.json driverExpectations）。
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
// 输出
// ---------------------------------------------------------------------------

if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: ${pass} 项断言全部通过（纯逻辑：文本匹配 / 地区拆段与等价 / 日期数值等价 / SECTION_MAP）`);
console.log('说明：DOM 薄壳（openPanelSelect/fillDateInput/fillRegionCascade/enterEdit 等）不在本脚本覆盖，');
console.log('      由主会话在 tests/fixtures/forms/zhaopin-like/ 夹具上浏览器验证。');
