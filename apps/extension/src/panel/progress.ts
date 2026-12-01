// 流水线进度共享 store（任务书 目标1，docs/pipeline-spec.md §0 总流程）：
// 面板与 content script 同一 bundle、同一 JS 上下文（content.ts 经 mountPanel 挂面板），
// 直接 import 本模块更新进度，不走消息链路——同 marks.ts 先例。
//
// 步骤序列（§0，面板时间线文案见 App.vue PROGRESS_STEPS）：
//   site（第0步 站点识别）→ sections（第1步 大项识别）→ enter-edit（第2步 进入编辑）
//   → parse（2.1 解析）→ probe（2.1 能力探查）→ marks（2.1 标记字段）
//   → think（2.2 智能匹配，App.vue startResolve 上报）→ act（2.3 执行填写，App.vue confirmFill 上报）
//
// 更新约定（全部同步更新 reactive store，面板时间线即时可见）：
// - beginStep(id, detail?)：置当前步骤 + busy=true；首轮计时 startedAt 在首次 begin 时记录；
// - finishStep(id, detail?)：id 挪进 done，step 推进到下一枚举（act 之后回 idle 且 busy=false）；
// - failStep(id, detail)：停在失败步骤并写明原因，busy=false（进度卡靠 done.length 保持可见，
//   失败信息保留到下一次动作，不自动收起）；
// - resetPipeline()：回到初始 idle（新一轮交互式解析开始时由 content.ts 调用；全部完成后
//   2 秒自动收起进度卡由 App.vue 调用，见其 collapse 定时器）。

import { reactive } from 'vue';

/** 流水线步骤标识（§0 顺序 + idle 复位态；idle 只出现在 step 上，不可 begin） */
export type StepId =
  | 'site'
  | 'sections'
  | 'enter-edit'
  | 'parse'
  | 'probe'
  | 'marks'
  | 'think'
  | 'act'
  | 'idle';

/** 可推进的步骤顺序（idle 为复位态，不在序列内） */
const RUN_STEPS: readonly Exclude<StepId, 'idle'>[] = [
  'site',
  'sections',
  'enter-edit',
  'parse',
  'probe',
  'marks',
  'think',
  'act',
];

export interface PipelineState {
  /** 当前步骤（idle=未在跑/已收起） */
  step: StepId;
  /** 已完成的步骤（按完成顺序） */
  done: StepId[];
  /** 当前步骤的进展详情（如「选项探查 4/11」「标记 12 项」；空 = 无详情） */
  detail: string;
  /** 流水线是否在推进（面板时间线是否常驻展示的依据之一） */
  busy: boolean;
  /** 本轮流水线开始时间戳（ms）；null = 未开始（idle） */
  startedAt: number | null;
}

/** 面板与 content 共用的进度 store（同一 bundle 直接 import，初始 idle） */
export const pipeline = reactive<PipelineState>({
  step: 'idle',
  done: [],
  detail: '',
  busy: false,
  startedAt: null,
});

/** 进入某步骤（detail = 该步骤的即时详情，可省略） */
export function beginStep(id: Exclude<StepId, 'idle'>, detail?: string): void {
  pipeline.step = id;
  pipeline.busy = true;
  pipeline.detail = detail ?? '';
  if (pipeline.startedAt == null) pipeline.startedAt = Date.now();
}

/** 完成某步骤：挪进 done 并推进到下一枚举；act 之后回 idle（busy=false） */
export function finishStep(id: Exclude<StepId, 'idle'>, detail?: string): void {
  if (!pipeline.done.includes(id)) pipeline.done = [...pipeline.done, id];
  const idx = RUN_STEPS.indexOf(id);
  pipeline.step = idx >= 0 && idx < RUN_STEPS.length - 1 ? RUN_STEPS[idx + 1] ?? 'idle' : 'idle';
  if (detail !== undefined) pipeline.detail = detail;
  if (pipeline.step === 'idle') pipeline.busy = false;
}

/** 某步骤失败：停在原步骤并写明原因（busy=false；进度卡由 done 保持可见，不自动收起） */
export function failStep(id: Exclude<StepId, 'idle'>, detail: string): void {
  pipeline.step = id;
  pipeline.detail = detail;
  pipeline.busy = false;
}

/** 重新进入某步骤（分步运行逐字段多轮循环，T45）：该步及其后各步移出 done 再 begin——
 *  上一轮已完成的「智能匹配/执行填写」不能在新一轮进行时继续显示为 ✓ */
export function rebeginStep(id: Exclude<StepId, 'idle'>, detail?: string): void {
  const index = RUN_STEPS.indexOf(id);
  pipeline.done = pipeline.done.filter((done) => RUN_STEPS.indexOf(done as Exclude<StepId, 'idle'>) < index);
  beginStep(id, detail);
}

/** 复位到初始 idle（新一轮开始前清理上一轮，或全部完成后收起进度卡） */
export function resetPipeline(): void {
  pipeline.step = 'idle';
  pipeline.done = [];
  pipeline.detail = '';
  pipeline.busy = false;
  pipeline.startedAt = null;
}
