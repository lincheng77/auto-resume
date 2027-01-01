// 生成面板用的字段目录精简版（key + label + section），写入 src/panel/catalog-lite.json。
// 用途（T48）：各公司模板的字段名不完全相同，标签匹配不到字段目录时，面板让用户当场在下拉里
// 指定「它对应简历里的哪个字段」——下拉选项即来自这份精简目录。只含字段 key/label/所属区段，
// 另带区段名（下拉分组标题，不显示英文 id）与枚举值（下拉里做候选值提示，便于认出「经历类别 ↔ 用工性质」
// 这类对应关系）；不含别名，真正的匹配与取值仍由后端 resolver 按 key_candidates 完成。
// 字段目录（backend/data/field-catalog.json）变更后运行：pnpm gen:catalog-lite
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const catalogPath = path.resolve(here, '../../../backend/data/field-catalog.json');
const target = path.resolve(here, '../src/panel/catalog-lite.json');
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
const sections = [];
const fields = [];
for (const section of catalog.sections ?? []) {
  if (section.id && section.name) sections.push({ id: section.id, name: section.name });
  for (const field of section.fields ?? []) {
    if (!field.key || !field.label) continue;
    const values = Array.isArray(field.values) ? field.values.filter((v) => typeof v === 'string' && v) : [];
    fields.push({ key: field.key, label: field.label, section: section.id, ...(values.length ? { values } : {}) });
  }
}
writeFileSync(`${target}\n`.trim(), `${JSON.stringify({ catalog_version: catalog.catalog_version, sections, fields }, null, 0)}\n`, 'utf8');
console.log(`catalog-lite: ${sections.length} sections / ${fields.length} fields (catalog ${catalog.catalog_version}) -> ${path.relative(process.cwd(), target)}`);
