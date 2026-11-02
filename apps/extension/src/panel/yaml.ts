// P4.5（docs/pipeline-spec.md §4.4）：解析结果 YAML 导出，供人工审阅/评审/版本比对。
// 持久化口径：内部链路 = JSON（内存 ParseSummary / 协议上行）；导出 = YAML（本模块），不回流。
// 纯本地序列化：无依赖、无网络请求、不触碰 background/令牌链路。
// 隐私红线：只导出元信息（url/title/stats/fields 的 label、labelSource、section、groupId、
// control.type/required/options），不导出 current_value（页面已有值可能含个人信息），
// 不导出 locator / keyCandidates / constraints 等内部字段。

import type { ParseSummary } from '../parser/types';

// ---------------------------------------------------------------------------
// 极简 YAML emitter（手写，2 空格缩进）
// 引号规则（任务书已定）：字符串含 : #{}[],&*!|>'"%\` 或空格、或前后空白、
// 或形似数字/布尔/null 时用单引号包裹（内部单引号转义为两个）；数字/布尔原样；
// null/undefined → null；空数组 → []、空对象 → {}
// ---------------------------------------------------------------------------

/** 含任一字符即需引号（含空格：任务书字符集首列为空格；前后空白另判） */
const NEEDS_QUOTE = /[:#{}[\],&*!|>'"%\\` ]/;

/** 形似数字（含 0x/0b/0o/前导零/下划线分隔）→ 裸排会被 YAML 解析成数值 */
const NUMERIC_LIKE =
  /^[-+]?(?:[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][-+]?[0-9]+)?|\.[0-9_]+|0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO]?[0-7_]+)$/;

/** 形似布尔/null（YAML 1.1 口径，覆盖 PyYAML 等常见阅读器） */
const BOOL_LIKE = /^(?:true|false|yes|no|on|off)$/i;
const NULL_LIKE = /^(?:null|~)$/i;

/** - / ? 后接空格或行尾是块序列/映射指示符歧义（如裸 "-"），必须引号 */
const INDICATOR_LIKE = /^[-?](?:$|\s)/;

function encodeString(s: string): string {
  const quote =
    s.length === 0 ||
    NEEDS_QUOTE.test(s) ||
    s !== s.trim() || // 前后空白
    /[\t\r\n\f\v]/.test(s) || // 控制空白：单行 emitter 无法裸排
    NUMERIC_LIKE.test(s) ||
    BOOL_LIKE.test(s) ||
    NULL_LIKE.test(s) ||
    INDICATOR_LIKE.test(s);
  return quote ? `'${s.replace(/'/g, "''")}'` : s;
}

/** 能内联在 `key: ` / `- ` 之后的标量或空容器；非空 map/array 返回 null 走块式 */
function inline(v: unknown): string | null {
  if (v === undefined || v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return String(v);
    case 'number':
      return Number.isFinite(v) ? String(v) : `'${String(v)}'`; // NaN/Infinity 保字面
    case 'string':
      return encodeString(v);
    default:
      break;
  }
  if (Array.isArray(v)) return v.length === 0 ? '[]' : null;
  if (typeof v === 'object') return Object.keys(v).length === 0 ? '{}' : null;
  return `'${String(v).replace(/'/g, "''")}'`; // 其余类型兜底（导出结构中不出现）
}

/** 非空 map/array 的块式行（含指定缩进）；数组项首行缩进让位给 "- " 序号 */
function blockLines(v: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent);
  const lines: string[] = [];
  if (Array.isArray(v)) {
    for (const item of v) {
      const head = inline(item);
      if (head !== null) {
        lines.push(`${pad}- ${head}`);
        continue;
      }
      const child = blockLines(item, indent + 2);
      lines.push(`${pad}- ${child[0].slice(indent + 2)}`);
      for (const line of child.slice(1)) lines.push(line);
    }
    return lines;
  }
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const head = inline(val);
    if (head !== null) {
      lines.push(`${pad}${encodeString(k)}: ${head}`);
    } else {
      lines.push(`${pad}${encodeString(k)}:`);
      lines.push(...blockLines(val, indent + 2));
    }
  }
  return lines;
}

function toYaml(v: unknown): string {
  const head = inline(v);
  if (head !== null) return `${head}\n`;
  return `${blockLines(v, 0).join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// ParseSummary → YAML（导出内容顺序固定，任务书已定；仅元信息，隐私红线见文件头）
// ---------------------------------------------------------------------------

export function summaryToYaml(summary: ParseSummary): string {
  const doc: Record<string, unknown> = {
    url: summary.url,
    title: summary.title,
    parsedAt: new Date(summary.parsedAt).toISOString(),
    parserVersion: summary.parserVersion,
    formRevision: summary.formRevision,
    stats: summary.stats, // 原样 map（含 typeCounts 嵌套 map）
    fields: summary.fields.map((f) => ({
      fieldId: f.fieldId,
      label: f.label,
      labelSource: f.labelSource,
      section: f.section ?? null,
      groupId: f.groupId ?? null,
      control: {
        type: f.control.type,
        required: f.control.required,
        options: (f.control.options ?? []).map((o) => ({ label: o.label, value: o.value })),
      },
    })),
  };
  return toYaml(doc);
}
