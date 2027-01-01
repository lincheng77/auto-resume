// 解析器冒烟测试：jsdom 加载 native-basic 夹具 → 运行 src/parser/generic.ts（esbuild 转译）
// → 与 tests/fixtures/forms/native-basic/expectations.json 全量比对。
// 用法：cd frontend/extension && pnpm run test:parser
// 说明：jsdom 无布局实现，getClientRects 恒为空，故传 visibilityCheck:false；
//       真实浏览器路径由扩展加载夹具人工核对（见任务报告）。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..'); // extension
const repoRoot = path.resolve(extensionRoot, '../..'); // 仓库根
const fixtureDir = path.join(repoRoot, 'tests/fixtures/forms/native-basic');

const html = readFileSync(path.join(fixtureDir, 'index.html'), 'utf8');
const expectations = JSON.parse(readFileSync(path.join(fixtureDir, 'expectations.json'), 'utf8'));

// 1) 转译解析器（仅 TS→JS；类型检查由 vue-tsc 负责）
const src = readFileSync(path.join(extensionRoot, 'src/parser/generic.ts'), 'utf8');
const { code } = esbuild.transformSync(src, { loader: 'ts', format: 'esm' });
const outDir = path.join(extensionRoot, '.output/smoke');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'generic.smoke.mjs');
writeFileSync(outfile, code);

// 2) jsdom 环境：先装好 document，再动态 import 解析器模块
const dom = new JSDOM(html, {
  url: `http://127.0.0.1:8320${expectations.urlPath}`,
});
globalThis.document = dom.window.document;

const { parseGenericForm } = await import(pathToFileURL(outfile).href);
const summary = parseGenericForm(dom.window.document, { visibilityCheck: false });

// 3) 比对
const failures = [];
const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual ?? null);
  const b = JSON.stringify(expected ?? null);
  if (a !== b) failures.push(`  - ${name}: 期望 ${b}，实际 ${a}`);
};
const sortKeys = (obj) => Object.fromEntries(Object.entries(obj).sort(([x], [y]) => x.localeCompare(y)));

const exp = expectations.parserExpectations;
eq('stats.fieldCount', summary.stats.fieldCount, exp.fieldCount);
eq('stats.groupCount', summary.stats.groupCount, exp.groupCount);
eq('stats.requiredCount', summary.stats.requiredCount, exp.requiredCount);
eq('stats.prefilledCount', summary.stats.prefilledCount, exp.prefilledCount);
eq('stats.typeCounts', sortKeys(summary.stats.typeCounts), sortKeys(exp.typeCounts));
if (!/^[0-9a-f]{16}$/.test(summary.formRevision)) {
  failures.push(`  - formRevision: 应为 16 位 hex，实际 ${summary.formRevision}`);
}

exp.fields.forEach((ef, i) => {
  const f = summary.fields[i];
  if (!f) {
    failures.push(`  - 字段 ${ef.fieldId}：解析结果缺失（共 ${summary.fields.length} 个）`);
    return;
  }
  eq(`${ef.fieldId}.fieldId`, f.fieldId, ef.fieldId);
  eq(`${ef.fieldId}.label`, f.label, ef.label);
  eq(`${ef.fieldId}.control.type`, f.control.type, ef.type);
  eq(`${ef.fieldId}.control.required`, f.control.required, ef.required);
  eq(`${ef.fieldId}.requiredConfidence`, f.control.requiredConfidence ?? null, ef.requiredConfidence ?? null);
  eq(`${ef.fieldId}.current_value`, f.current_value, ef.current_value ?? null);
  eq(`${ef.fieldId}.groupId`, f.groupId ?? null, ef.groupId ?? null);
  eq(`${ef.fieldId}.section`, f.section ?? null, ef.section ?? null);
  eq(`${ef.fieldId}.locator.selector`, f.locator.selector, ef.locator);
  eq(`${ef.fieldId}.keyCandidates 为空`, f.keyCandidates.length, 0);
  if (ef.labelSource) eq(`${ef.fieldId}.labelSource`, f.labelSource, ef.labelSource);
  if (ef.options) eq(`${ef.fieldId}.control.options`, f.control.options, ef.options);
});
if (summary.fields.length > exp.fields.length) {
  failures.push(
    `  - 多解析出字段：${summary.fields.slice(exp.fields.length).map((f) => `${f.fieldId}(${f.label})`).join(', ')}`,
  );
}

// 4) 输出
if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(
  `PASS: ${summary.stats.fieldCount} 字段 / ${summary.stats.groupCount} 重复组 / 必填 ${summary.stats.requiredCount} / 已填 ${summary.stats.prefilledCount} 与 expectations.json 完全一致`,
);
console.log(`formRevision=${summary.formRevision}`);
console.table(
  summary.fields.map((f) => ({
    fieldId: f.fieldId,
    label: f.label,
    type: f.control.type,
    required: f.control.required ? (f.control.requiredConfidence === 'low' ? '必填*' : '必填') : '',
    value: f.current_value ?? '',
    group: f.groupId ?? '',
    section: f.section ?? '',
    source: f.labelSource,
    locator: f.locator.selector,
  })),
);

// Generic placeholder-only controls are omitted without hiding real form-item labels.
const placeholderDom = new JSDOM(`<form class="el-form">
  <div class="el-form-item"><label class="el-form-item__label">手机号</label><div class="el-form-item__content">
    <input type="tel" value="13000000002">
  </div></div>
  <div class="el-form-item"><div class="el-form-item__content">
    <input type="text" placeholder="请选择">
  </div></div>
</form>`);
const placeholderSummary = parseGenericForm(placeholderDom.window.document, { visibilityCheck: false });
const placeholderOnlyDom = new JSDOM(`<form class="el-form">
  <div class="el-form-item"><label class="el-form-item__label">手机号</label><div class="el-form-item__content">
    <input type="tel" value="13000000002">
  </div></div>
</form>`);
const placeholderOnlySummary = parseGenericForm(placeholderOnlyDom.window.document, { visibilityCheck: false });
if (placeholderSummary.fields.length !== 1 || placeholderSummary.fields[0]?.label !== '手机号') {
  failures.push(`placeholder filter: expected only phone label, got ${placeholderSummary.fields.map((f) => `${f.fieldId}(${f.label})`).join(', ')}`);
}
if (placeholderSummary.fields[0]?.fieldId !== 'f_0001' || placeholderSummary.stats.fieldCount !== 1 || placeholderSummary.stats.prefilledCount !== 1) {
  failures.push('placeholder filter: IDs or stats were not recomputed after filtering');
}
if (placeholderSummary.formRevision !== placeholderOnlySummary.formRevision) {
  failures.push('placeholder filter: form revision should be computed from retained fields only');
}
const specificDom = new JSDOM(`<form class="el-form">
  <input placeholder="请选择最高学历">
</form>`);
const specificSummary = parseGenericForm(specificDom.window.document, { visibilityCheck: false });
if (specificSummary.fields.length !== 1 || specificSummary.fields[0]?.label !== '请选择最高学历') {
  failures.push('placeholder filter: a specific placeholder label was incorrectly removed');
}
if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
