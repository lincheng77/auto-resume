// P4.5 单测：ParseSummary → YAML 导出（docs/pipeline-spec.md §4.4，导出供人工审阅/版本比对）。
// 纯函数直测：esbuild 转译 src/panel/yaml.ts → 动态 import summaryToYaml（同 parser-smoke.mjs 法；
// yaml.ts 仅 type-only import，无运行时依赖，单文件转译即可）。
// 覆盖：嵌套结构 / 中文不引号 / 特殊字符引号 / 数字布尔歧义 / null / 空数组 /
//       固定 ParseSummary 样例 → 期望 YAML 字符串快照 / 隐私红线（不含 current_value、locator 等）。
// 用法：cd apps/extension && npm run test:yaml （或 node scripts/yaml-unit.mjs）

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..'); // apps/extension
const outDir = path.join(extensionRoot, '.output/unit');
mkdirSync(outDir, { recursive: true });

// 1) 转译（仅 TS→JS；类型检查由 vue-tsc 负责）
const src = readFileSync(path.join(extensionRoot, 'src', 'panel', 'yaml.ts'), 'utf8');
const { code } = esbuild.transformSync(src, { loader: 'ts', format: 'esm' });
const outfile = path.join(outDir, 'yaml.unit.mjs');
writeFileSync(outfile, code);
const { summaryToYaml } = await import(pathToFileURL(outfile).href);

// ---------------------------------------------------------------------------
// 极简断言
// ---------------------------------------------------------------------------

let pass = 0;
const failures = [];

const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual ?? null);
  const b = JSON.stringify(expected ?? null);
  if (a === b) {
    pass += 1;
  } else {
    failures.push(`  - ${name}: 期望 ${b}，实际 ${a}`);
  }
};

const check = (name, cond) => {
  if (cond) {
    pass += 1;
  } else {
    failures.push(`  - ${name}`);
  }
};

/** 快照失败时按行 diff 输出，便于定位缩进/引号差异 */
const eqSnapshot = (name, actual, expected) => {
  if (actual === expected) {
    pass += 1;
    return;
  }
  const a = actual.split('\n');
  const b = expected.split('\n');
  const diff = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) diff.push(`    行${i + 1}: 期望 ${JSON.stringify(b[i] ?? '<缺>')}，实际 ${JSON.stringify(a[i] ?? '<缺>')}`);
  }
  failures.push(`  - ${name}:\n${diff.join('\n')}`);
};

// ---------------------------------------------------------------------------
// 夹具：最小 ParseSummary（含 keyCandidates/locator/current_value/requiredConfidence
// 等真实字段形状，用于验证导出只取元信息）
// ---------------------------------------------------------------------------

const BASE_SUMMARY = {
  url: 'https://xiaoyuan.zhaopin.com/campus/apply/index',
  title: '校园招聘报名表',
  parsedAt: 1793608200000, // 2026-11-02T08:30:00.000Z（固定，快照可复现）
  parserVersion: 'p4.5',
  formRevision: 'rev-a1b2c3',
  stats: { fieldCount: 0, groupCount: 0, requiredCount: 0, prefilledCount: 0, typeCounts: {} },
  fields: [],
};

function makeField(overrides = {}) {
  return {
    fieldId: 'f_0001',
    label: '姓名',
    keyCandidates: [],
    control: { type: 'text', required: false },
    locator: { strategy: 'css', selector: '#name', framePath: [] },
    current_value: null,
    labelSource: 'label-for',
    ...overrides,
  };
}

function yamlWithFields(fields) {
  return summaryToYaml({ ...BASE_SUMMARY, fields });
}

// ---------------------------------------------------------------------------
// 1) 嵌套结构：map 内嵌 map（stats.typeCounts）、数组内嵌 map（fields → control → options）
// ---------------------------------------------------------------------------

const y1 = yamlWithFields([
  makeField({
    fieldId: 'f_0001',
    label: '性别',
    control: {
      type: 'select',
      required: true,
      options: [
        { value: '1', label: '男' },
        { value: '2', label: '女' },
      ],
    },
  }),
]);
eq(
  '嵌套结构缩进（fields → control → options）',
  y1.split('\n').slice(12, 20),
  [
    '  - fieldId: f_0001',
    '    label: 性别',
    '    labelSource: label-for',
    '    section: null',
    '    groupId: null',
    '    control:',
    '      type: select',
    '      required: true',
  ],
);
check('嵌套数组项（options → label/value）缩进正确', y1.includes('      options:\n        - label: 男\n          value: \'1\'\n        - label: 女\n          value: \'2\'\n'));

const y1b = summaryToYaml({
  ...BASE_SUMMARY,
  stats: { fieldCount: 1, groupCount: 0, requiredCount: 1, prefilledCount: 0, typeCounts: { text: 1, select: 1 } },
});
check('stats 原样 map（typeCounts 嵌套 map 逐键展开）', y1b.includes('  typeCounts:\n    text: 1\n    select: 1\n'));

// ---------------------------------------------------------------------------
// 2) 中文不引号（无特殊字符/空白/歧义的普通中文裸排）
// ---------------------------------------------------------------------------

const y2 = summaryToYaml({ ...BASE_SUMMARY, title: '张三的求职简历' });
check('中文裸排不引号', y2.includes('title: 张三的求职简历\n'));
check('中文不误加引号', !y2.includes("'张三的求职简历'"));
const y2b = yamlWithFields([makeField({ label: '最高学历' })]);
check('中文字段标签裸排', y2b.includes('    label: 最高学历\n'));

// ---------------------------------------------------------------------------
// 3) 特殊字符引号（: # ' 前后空白等；单引号内部转义为两个）
// ---------------------------------------------------------------------------

check('含冒号 → 引号', yamlWithFields([makeField({ label: '工作地点: 北京' })]).includes("label: '工作地点: 北京'\n"));
check("含单引号 → 引号且内部转义两个", yamlWithFields([makeField({ label: "O'Brien" })]).includes("label: 'O''Brien'\n"));
check('含 # → 引号', yamlWithFields([makeField({ label: '#1 热门岗位' })]).includes("label: '#1 热门岗位'\n"));
check('含 [] {} , → 引号', yamlWithFields([makeField({ label: '奖项(2024,[校级])' })]).includes("label: '奖项(2024,[校级])'\n"));
check('URL（含 :// 与 ?）→ 引号', summaryToYaml({ ...BASE_SUMMARY, url: 'https://s.example.com/a?b=1' }).includes("url: 'https://s.example.com/a?b=1'\n"));
check('前后空白 → 引号', yamlWithFields([makeField({ label: ' 前导空格 ' })]).includes("label: ' 前导空格 '\n"));
check('空字符串 → \'\'', yamlWithFields([makeField({ label: '' })]).includes("label: ''\n"));
check('裸 "-" → 引号（块序列指示符歧义）', yamlWithFields([makeField({ label: '-' })]).includes("label: '-'\n"));

// ---------------------------------------------------------------------------
// 4) 数字/布尔/null 歧义（形似即引号，避免被 YAML 解析成非字符串）
// ---------------------------------------------------------------------------

const y4 = yamlWithFields([
  makeField({ fieldId: 'f_0001', label: '123' }),
  makeField({ fieldId: 'f_0002', label: 'true' }),
  makeField({ fieldId: 'f_0003', label: 'null' }),
  makeField({ fieldId: 'f_0004', label: '1.50' }),
  makeField({ fieldId: 'f_0005', label: '-5' }),
  makeField({ fieldId: 'f_0006', label: 'yes' }),
  makeField({ fieldId: 'f_0007', label: '0x1A' }),
]);
check('整数串 → 引号', y4.includes("label: '123'\n"));
check('布尔串 → 引号', y4.includes("label: 'true'\n"));
check('null 串 → 引号', y4.includes("label: 'null'\n"));
check('小数串 → 引号', y4.includes("label: '1.50'\n"));
check('负数串 → 引号', y4.includes("label: '-5'\n"));
check('yes（YAML 1.1 布尔）→ 引号', y4.includes("label: 'yes'\n"));
check('十六进制串 → 引号', y4.includes("label: '0x1A'\n"));
check('非歧义英文串不引号', yamlWithFields([makeField({ label: '工程师' })]).includes('    label: 工程师\n'));
check('真布尔原样（required: true）', yamlWithFields([makeField({ control: { type: 'text', required: true } })]).includes('      required: true\n'));

// ---------------------------------------------------------------------------
// 5) null（section/groupId 可空 → null）
// ---------------------------------------------------------------------------

const y5 = yamlWithFields([makeField({})]);
check('缺 section → null', y5.includes('    section: null\n'));
check('缺 groupId → null', y5.includes('    groupId: null\n'));
const y5b = yamlWithFields([makeField({ section: undefined, groupId: undefined })]);
check('显式 undefined → null', y5b.includes('    section: null\n') && y5b.includes('    groupId: null\n'));

// ---------------------------------------------------------------------------
// 6) 空数组/空对象（options 空 → []；fields 空 → []；typeCounts 空 → {}）
// ---------------------------------------------------------------------------

const y6 = yamlWithFields([makeField({ control: { type: 'textarea', required: false } })]);
check('缺 options → []', y6.includes('      options: []\n'));
const y6b = yamlWithFields([makeField({ control: { type: 'radio', required: true, options: [] } })]);
check('显式空 options → []', y6b.includes('      options: []\n'));
check('空 fields → []', summaryToYaml(BASE_SUMMARY).includes('fields: []\n'));
check('空 typeCounts → {}', summaryToYaml(BASE_SUMMARY).includes('  typeCounts: {}\n'));

// ---------------------------------------------------------------------------
// 7) 固定 ParseSummary 样例 → 期望 YAML 字符串快照
// ---------------------------------------------------------------------------

const SAMPLE = {
  url: 'https://xiaoyuan.zhaopin.com/campus/apply/index?jobId=1001',
  title: '智联校园申请表',
  parsedAt: 1793608200000, // 2026-11-02T08:30:00.000Z
  parserVersion: 'p4.5',
  formRevision: 'rev-a1b2c3',
  stats: {
    fieldCount: 3,
    groupCount: 1,
    requiredCount: 2,
    prefilledCount: 1,
    typeCounts: { text: 1, select: 1, textarea: 1 },
  },
  fields: [
    makeField({
      fieldId: 'f_0001',
      label: '姓名',
      control: { type: 'text', required: true, requiredConfidence: 'high' },
      current_value: '张三',
      labelSource: 'label-for',
      section: '个人信息',
    }),
    makeField({
      fieldId: 'f_0002',
      label: '性别',
      keyCandidates: ['basics.gender'],
      control: {
        type: 'select',
        required: true,
        options: [
          { value: '1', label: '男' },
          { value: '2', label: '女' },
        ],
      },
      locator: { strategy: 'css', selector: 'div.el-select', framePath: [] },
      labelSource: 'form-item-label',
    }),
    makeField({
      fieldId: 'f_0003',
      label: '自我评价',
      control: { type: 'textarea', required: false },
      locator: { strategy: 'css', selector: 'textarea.memo', framePath: [] },
      labelSource: 'placeholder',
      section: '应聘者申明',
      groupId: 'g_0001',
    }),
  ],
  missingOnPage: ['附件简历'],
};

const EXPECTED = [
  "url: 'https://xiaoyuan.zhaopin.com/campus/apply/index?jobId=1001'",
  'title: 智联校园申请表',
  "parsedAt: '2026-11-02T08:30:00.000Z'",
  'parserVersion: p4.5',
  'formRevision: rev-a1b2c3',
  'stats:',
  '  fieldCount: 3',
  '  groupCount: 1',
  '  requiredCount: 2',
  '  prefilledCount: 1',
  '  typeCounts:',
  '    text: 1',
  '    select: 1',
  '    textarea: 1',
  'fields:',
  '  - fieldId: f_0001',
  '    label: 姓名',
  '    labelSource: label-for',
  '    section: 个人信息',
  '    groupId: null',
  '    control:',
  '      type: text',
  '      required: true',
  '      options: []',
  '  - fieldId: f_0002',
  '    label: 性别',
  '    labelSource: form-item-label',
  '    section: null',
  '    groupId: null',
  '    control:',
  '      type: select',
  '      required: true',
  '      options:',
  '        - label: 男',
  "          value: '1'",
  '        - label: 女',
  "          value: '2'",
  '  - fieldId: f_0003',
  '    label: 自我评价',
  '    labelSource: placeholder',
  '    section: 应聘者申明',
  '    groupId: g_0001',
  '    control:',
  '      type: textarea',
  '      required: false',
  '      options: []',
  '',
].join('\n');

eqSnapshot('固定样例快照（全量字符串比对）', summaryToYaml(SAMPLE), EXPECTED);

// ---------------------------------------------------------------------------
// 8) 隐私红线：不导出 current_value / locator / 内部字段
// ---------------------------------------------------------------------------

const y8 = summaryToYaml(SAMPLE);
check('不含 current_value 的值（张三）', !y8.includes('张三'));
check('不含 current_value 键', !y8.includes('current_value'));
check('不含 locator', !y8.includes('locator') && !y8.includes('selector') && !y8.includes('#name') && !y8.includes('el-select'));
check('不含 keyCandidates', !y8.includes('keyCandidates') && !y8.includes('basics.gender'));
check('不含 requiredConfidence / constraints', !y8.includes('requiredConfidence') && !y8.includes('constraints'));
check('不含 missingOnPage（页面缺失标签）', !y8.includes('missingOnPage') && !y8.includes('附件简历'));

// ---------------------------------------------------------------------------
// 9) 导出内容顺序固定：url → title → parsedAt → parserVersion → formRevision → stats → fields
// ---------------------------------------------------------------------------

const y9 = summaryToYaml(SAMPLE);
const order = ['url:', 'title:', 'parsedAt:', 'parserVersion:', 'formRevision:', 'stats:', 'fields:'];
const idxs = order.map((k) => {
  const line = y9.split('\n').findIndex((l) => l.startsWith(k));
  return line;
});
eq('七个顶层键按固定顺序出现（行号严格递增）', idxs, [...idxs].sort((a, b) => a - b));
check('parsedAt 为 ISO 字符串（含 T/Z）', y9.includes('parsedAt: ') && /parsedAt: '\d{4}-\d{2}-\d{2}T[\d:.]+Z'/.test(y9));

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: ${pass} 项断言全部通过（嵌套缩进 / 中文裸排 / 特殊字符与单引号转义 / 数字布尔 null 歧义 / 可空 null / 空数组空对象 / 固定样例快照 / 隐私红线 / 导出顺序）`);
console.log('说明：单文件 esbuild 转译直测 summaryToYaml；浏览器侧下载链路（Blob/URL.createObjectURL）由扩展加载人工核对。');
