// 填写执行器（content script 侧）：
// 定位 → 跳过判定（用户取消 / 已有值保护）→ fillNative → blur → readBack → 规范化比较。
// 执行态语义（协议 §3）：filled=已写入且回读一致（verified 来自真实回读）；
// skipped=策略性跳过；failed=尝试但失败；stale=执行时字段已从 DOM 消失。
// 红线：不静默重试超过 1 次（P2.2 单次尝试）；绝不点击 submit/投递类按钮。

import { blurControl, fillNative, optionEquivalents, readBackNative } from '../drivers/native';
import type { FillValue, ReportItem, ResolveResultItem } from '../messaging';
import type { ControlInfo, ParsedField } from '../parser/types';

export interface FillOptions {
  /** 默认 true：已有值字段不覆盖，除非同时出现在 overrides */
  skipNonEmpty: boolean;
  /** 确认填写的 field_id 集合 */
  selected: Set<string>;
  /** 确认覆盖的 field_id 集合（已有值字段） */
  overrides: Set<string>;
}

/** 协议值 → 控件输入字符串 */
export function valueToInputString(value: FillValue): string {
  const v = value?.value;
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (Array.isArray(v)) return v.map((x) => String(x)).join('、');
  return String(v);
}

/** 回读规范化：去空白、全半角（NFKC）、小写（§3.3） */
function normText(s: string): string {
  return s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

/** 回读比较：文本相等，或枚举按 value/label 等价命中（如 bachelor == 本科） */
export function verifyReadBack(control: ControlInfo, expected: string, actual: string | null): boolean {
  if (actual === null || actual === undefined) return false;
  if (normText(expected) === normText(actual)) return true;
  return optionEquivalents(control, expected).some((e) => normText(e) === normText(actual));
}

export async function executeFill(
  descriptors: ParsedField[],
  results: ResolveResultItem[],
  opts: FillOptions,
): Promise<ReportItem[]> {
  const byId = new Map(descriptors.map((d) => [d.fieldId, d]));
  const items: ReportItem[] = [];

  for (const result of results) {
    if (result.status !== 'resolved' || !result.value) continue; // 只有 resolved 字段参与执行
    const field = byId.get(result.field_id);

    if (!field) {
      items.push({ field_id: result.field_id, status: 'stale', reason: '执行时字段已从 DOM 消失' });
      continue;
    }
    if (!opts.selected.has(result.field_id)) {
      items.push({ field_id: result.field_id, status: 'skipped', reason: '用户取消勾选' });
      continue;
    }
    const hasValue = field.current_value !== null && field.current_value !== '';
    if (opts.skipNonEmpty && hasValue && !opts.overrides.has(result.field_id)) {
      items.push({ field_id: result.field_id, status: 'skipped', reason: '已有值，默认不覆盖' });
      continue;
    }

    const input = valueToInputString(result.value);
    const ok = await fillNative(field.control, field.locator, input);
    if (!ok) {
      items.push({
        field_id: result.field_id,
        status: 'failed',
        verified: false,
        reason: '控件定位或写入失败',
        error_code: 'fill_failed',
      });
      continue;
    }

    await blurControl(field.locator);
    const readBack = await readBackNative(field.control, field.locator);
    if (verifyReadBack(field.control, input, readBack)) {
      items.push({ field_id: result.field_id, status: 'filled', verified: true });
    } else {
      items.push({
        field_id: result.field_id,
        status: 'failed',
        verified: false,
        reason: `回读值与目标不一致（目标「${input}」/ 回读「${readBack ?? '空'}」）`,
        error_code: 'verify_mismatch',
      });
    }
  }

  return items;
}
