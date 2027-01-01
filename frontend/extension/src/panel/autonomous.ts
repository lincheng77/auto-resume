import type { FillResolveResponse, RecordSummary, ReportItem } from '../messaging';
import type { ParseSummary } from '../parser/types';
import { decideForm, type FormDecision } from './decision';

export interface ResolvedForm {
  response: FillResolveResponse;
  bindings: Record<string, string>;
  records: RecordSummary[];
}

export interface AutonomousHooks {
  parse(): Promise<ParseSummary>;
  resolve(summary: ParseSummary): Promise<ResolvedForm>;
  execute(summary: ParseSummary, resolved: ResolvedForm, plan: FormDecision): Promise<ReportItem[]>;
  save(): Promise<void>;
  valid(): boolean;
  decide?(plan: FormDecision): void;
  projectionKeys?: ReadonlySet<string>;
  review?(plan: FormDecision): Promise<boolean>;
  /** 每轮从 plan.selected 里剔除不自动执行的 id（如分步模式的覆盖项：需用户勾选后手动执行） */
  excludeIds?(plan: FormDecision): ReadonlySet<string>;
}

export interface AutonomousResult {
  state: 'saved' | 'unchanged' | 'blocked' | 'stopped';
  reason: string;
  rounds: number;
  items: ReportItem[];
}

// 面板与 content 在同一 bundle；停止状态不经网络，迟到的执行消息也不能重新激活任务。
let activeRun: string | null = null;
let runContextValid: () => boolean = () => true;
export function activateRun(id: string, valid: () => boolean = () => true): void { activeRun = id; runContextValid = valid; }
export function stopRun(id: string): void { if (activeRun === id) activeRun = null; }
export function isRunActive(id: string): boolean { return activeRun === id && runContextValid(); }

export function resolveExpiry(value: string): number {
  // API 历史载荷使用无时区的 UTC 时间，不能按浏览器本地时区解释。
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`);
}

export function blockerSummary(plan: FormDecision): string {
  const reasons = new Set(plan.blockers.map((item) => item.split('：').slice(1).join('：').trim()).filter(Boolean));
  if (reasons.has('记录身份未确定，禁止使用默认记录')) {
    const affected = plan.items.filter((item) => item.action === 'blocked' && item.reason === '记录身份未确定，禁止使用默认记录').length;
    return `记录身份未确定：${affected} 项未执行，未保存。展开处理说明查看字段详情`;
  }
  const count = plan.blockers.length;
  const reason = reasons.size === 1 ? [...reasons][0] : '多个字段未通过安全检查';
  return `${reason}：${count} 项未执行，未保存。展开处理说明查看详情`;
}

/** 每轮写一个字段，任何条件变化都先重新解析，避免把旧字段引用用于新表单。 */
export async function runAutonomous(
  hooks: AutonomousHooks,
  maxRounds = 100,
): Promise<AutonomousResult> {
  const items: ReportItem[] = [];
  let written = false;
  let profileRevision: number | null = null;
  let reviewed = !hooks.review;
  let reviewedForm: string | null = null;
  const formState = (summary: ParseSummary) => JSON.stringify([
    summary.formRevision,
    summary.fields.map((field) => [
      field.fieldId,
      field.groupId ?? null,
      field.label,
      field.labelSource,
      field.section ?? null,
      field.current_value,
      field.control.type,
      field.control.required,
      field.control.requiredConfidence ?? null,
      field.control.options ?? null,
      field.control.constraints ?? null,
      field.locator.strategy,
      field.locator.selector,
      field.locator.framePath,
      field.locator.shadowHosts ?? null,
    ]),
  ]);
  const attempted = new Set<string>();
  const finish = (state: AutonomousResult['state'], reason: string, rounds: number): AutonomousResult => ({ state, reason, rounds, items });
  for (let round = 1; round <= maxRounds; round += 1) {
    if (!hooks.valid()) return finish('stopped', '任务已停止或页面上下文已改变', round);
    const summary = await hooks.parse();
    if (!hooks.valid()) return finish('stopped', '解析后任务已停止', round);
    if (reviewedForm !== null && formState(summary) !== reviewedForm) return finish('blocked', '查看方案期间页面已变化，请重新解析；未执行或保存', round);
    reviewedForm = null;
    if (!summary.fields.length) return finish('blocked', '未找到可处理表单', round);
    const resolved = await hooks.resolve(summary);
    if (!hooks.valid()) return finish('stopped', '匹配后任务已停止', round);
    const expires = resolveExpiry(resolved.response.expires_at);
    if (!Number.isFinite(expires) || expires <= Date.now()) return finish('blocked', '匹配方案已过期', round);
    if (profileRevision !== null && resolved.response.profile_revision !== profileRevision) return finish('blocked', '资料版本已变化，请重新启动', round);
    profileRevision = resolved.response.profile_revision;
    const plan = decideForm(summary.fields, resolved.response, resolved.bindings, resolved.records, hooks.projectionKeys);
    hooks.decide?.(plan);
    if (!hooks.valid()) return finish('stopped', '决策后任务已停止', round);
    if (!reviewed && hooks.review) {
      if (!await hooks.review(plan) || !hooks.valid()) return finish('stopped', '已停止，未执行或保存', round);
      reviewed = true;
      reviewedForm = formState(summary);
      continue; // 大步确认后重新解析、匹配及校验版本，不执行等待前的旧方案。
    }
    const excluded = hooks.excludeIds?.(plan);
    const selected = excluded ? plan.selected.filter((x) => !excluded.has(x)) : plan.selected;
    if (!selected.length) {
      if (plan.blockers.length) return finish('blocked', blockerSummary(plan), round);
      if (!written) return finish('unchanged', '没有需要写入的字段，未触发保存；请查看保留项和未支持项', round);
      await hooks.save();
      return finish(hooks.valid() ? 'saved' : 'stopped', hooks.valid() ? '当前表单已保存' : '保存期间已停止，请核对页面状态', round);
    }
    const id = selected[0];
    const field = summary.fields.find((f) => f.fieldId === id)!;
    const result = resolved.response.results.find((r) => r.field_id === id)!;
    const signature = JSON.stringify([field.locator, field.label, field.current_value, result.value, result.source?.record_id]);
    if (attempted.has(signature)) return finish('blocked', '重复遇到同一待写字段，未取得进展', round);
    attempted.add(signature);
    const one: FormDecision = { ...plan, selected: [id], overrides: plan.overrides.filter((x) => x === id) };
    const report = await hooks.execute(summary, resolved, one);
    items.push(...report);
    if (!hooks.valid()) return finish('stopped', '已停止，未开始下一字段或保存', round);
    if (report.length !== 1 || report[0].field_id !== id || report[0].status !== 'filled' || !report[0].verified) {
      return finish('blocked', report[0]?.reason || '执行未通过真实回读，禁止保存', round);
    }
    written = true;
  }
  return finish('blocked', '达到自动处理轮数上限，未保存', maxRounds);
}
