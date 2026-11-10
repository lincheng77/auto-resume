<script setup lang="ts">
// 悬浮球 + 面板（docs/adapter-guide.md §5）三步流：
// ①解析（P2.1）→ ②思考：resolved/missing/ambiguous/unsupported 分组预览，resolved 逐项可取消
// 勾选、已有值默认保护（勾选即覆盖）；P2.3 新增三个交互（机制=多轮 resolve，协议 §4）：
//   · 重复组绑定区：每组一个下拉（默认后端建议），变更后标记"需重新匹配"，点「重新匹配」
//     触发二次 resolve（bindings 回传 groups[].bound_record_id）；
//   · ambiguous：候选单选后加入"待重新匹配"，二次 resolve 时该字段 key_candidates=[所选 key]；
//   · missing 补录：输入框 + 两态开关「仅本次」（本地 adhoc，不请求）／「存到资料」
//     （AR_SAVE_FIELD 成功后并入待重新匹配）。
// → ③报告：filled/skipped/failed/stale 逐项 + 原因 + 来源（资料/派生/本次输入），完成后后台上报。
// P4.1：解析视图附适配器回传的「页面显示未填」标注（summary.missingOnPage，智联只读卡片 -- 信号）。
// T16：applyResolve 后按分区算「页面解析组数 vs 资料记录数」条目缺口，缺口>0 且该分区本会话
// 未补过 → 自动点页面「添加」补足差额（用户决策 2026-11-08 放开事故#10「插件不点添加」红线，
// 仅此一处分条目补足；「保 存」「取 消」「预览」「立即投递」仍绝不点击）→ 全部点完后
// 复用 load(true)+startResolve 重新解析+重新匹配，二轮结果照常展示。
// T16b：空记录分区只有「添加」入口、无「编辑」→ 2.0 卡死场景的引导——面板打开自动解析后
// 0 字段且无报错 → 读右侧激活分区名→lookupSection 得 section 候选→该区段档案有记录且页面
// 有「添加」入口 → 自动点一次「添加」开首表单后重走解析+匹配（护栏同 T16：每分区只引导一次）。
// T12：保存失败（编辑态未退出）且页面出现校验红字 → 新出现的条件必填往往档案已有值
// （如 work.start_date）→ 自动续填一轮再存；轮次上限 2、缺失/歧义需用户输入即停（绝不虚构）。
// 未授权态只显示授权引导，不透出功能。全程无自动提交（投递/预览永不点击）。

import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { requestBackground, requestParse } from '../messaging';
import {
  collectEditEntries,
  findAddEntryButton,
  getActiveSectionName,
  hasEditForm, // T20g：autoAdd 取消门槛改用「可见编辑表单」信号（isEditing 在多卡分区失真）
  isEditing,
  isSingleValueOnlyPartition, // T22：单值字段分区护栏（纯函数内核在适配器，drivers-unit 单测）
  lookupSection,
} from '../adapters/zhaopin-campus';
import { valueToInputString } from '../fill/executor';
import { clearFieldMarks, setMarks } from '../parser/marks';
import { beginStep, failStep, finishStep, pipeline, resetPipeline, type StepId } from './progress';
import { buildRematchFields } from './rematch';
import type {
  ExtAuthState,
  FillResolveResponse,
  FillValue,
  GroupBinding,
  ProfileBrief,
  RecordSummary,
  ReportItem,
  ResolveResultItem,
} from '../messaging';
import type { ParseSummary, ParsedField } from '../parser/types';
import { computeOccupiedRecordIds, suggestIdentityBindings, suggestRemainingBinding, type IdentitySuggestion } from './identityBinding';
import { summaryToYaml } from './yaml';

type View = 'parse' | 'plan' | 'report';

const open = ref(false);
const loading = ref(false);
const connecting = ref(false);
const resolving = ref(false);
const filling = ref(false);
const error = ref<string | null>(null);
const summary = ref<ParseSummary | null>(null);
const authState = ref<ExtAuthState | null>(null);
/** 档案切换下拉选项（AR_LIST_PROFILES）；空 = 未连接或无档案 */
const profiles = ref<ProfileBrief[]>([]);
const view = ref<View>('parse');
const resolve = ref<FillResolveResponse | null>(null);
const profileId = ref<string | null>(null);
const fillItems = ref<ReportItem[]>([]);
const reportStats = ref<Record<string, number>>({});
/** P4.4：自动保存页面状态（idle/saving/saved/failed/unsupported） */
const pageSaveState = ref<'idle' | 'saving' | 'saved' | 'failed' | 'unsupported'>('idle');
const pageSaveMsg = ref('');
/** resolved 字段勾选状态（field_id → 是否填写） */
const checked = ref<Record<string, boolean>>({});
/** missing 字段的现场补录输入（「仅本次」→ adhoc；「存到资料」→ AR_SAVE_FIELD） */
const missingInput = ref<Record<string, string>>({});
/** missing 补录两态开关（field_id → once | profile；目录外字段只有 once） */
const missingSaveMode = ref<Record<string, 'once' | 'profile'>>({});
/** ambiguous 字段选中的候选 key（选中即加入待重新匹配） */
const chosenCandidate = ref<Record<string, string>>({});
/** 组绑定：groupId → recordId（'' = 未绑定，走后端默认记录） */
const bindings = ref<Record<string, string>>({});
/** T18c-①：面板本地身份预绑定的「建议依据」（groupId → 文案；后端建议恒空后的展示源） */
const identityBases = ref<Record<string, string>>({});
/** T18b-②：用户显式取消勾选的 field_id（本大项内持续有效——T12 自动续填轮不得
 *  重新勾起并写入用户明确不要的字段，事故：勾掉「职位」后被自动续填轮写入） */
const userUnchecked = ref<Record<string, boolean>>({});
/** 用户改过绑定/有字段待重新匹配 → 需点「重新匹配」 */
const bindingsDirty = ref(false);
/** 待重新匹配的 field_id（ambiguous 已选 / missing 已存资料） */
const pendingRematch = ref<string[]>([]);
/** AR_RESOLVE 回传的资料记录摘要（绑定下拉选项） */
const records = ref<RecordSummary[]>([]);
/** P4.5 页面可视化标记显示态（pipeline-spec §4.3 生命周期：面板提供「显示/隐藏标记」开关；
 *  面板与 content 同一 JS 上下文（mountPanel 同 bundle），直接调 marks.ts 不走消息链路） */
const marksOn = ref(true);
/** T16 自动补条目：本会话已补过的分区（防循环——每分区整轮只自动补一次，补过不再触发） */
const autoAddedDone = ref<Record<string, boolean>>({});
/** T16 自动补条目进行中（防重入：补条目轮内的二次 resolve 不再触发新一轮补条目） */
const autoAdding = ref(false);
/** T16b 空分区引导：本会话已自动点过「添加」开首表单的分区候选（防重入，autoAddedDone 同款、
 *  key=section）。与 autoAddedDone 分开记录：T16b 只负责开首表单（次数固定 1），后续缺口仍由
 *  T16 二轮按 shortage 继续补，不能共用同一位（否则会挡住 T16 的续补）。 */
const emptySectionOpened = ref<Record<string, boolean>>({});
/** T16b 点「添加」开首表单后的稳定等待（新表单控件懒挂载，任务书指定 1200ms） */
const EMPTY_SECTION_SETTLE_MS = 1200;
/** T12 自动续填轮次上限（护栏：防 fill→保存失败→续填 无限循环；单次大项最多 2 轮） */
const AUTO_REFILL_MAX_ROUNDS = 2;
/** T12 自动续填轮次（模块级计数，非响应式：面板单例生命周期内持久。
 *  startResolve 前递增；成功保存/停止条件触发时不清零；大项切换/手动返回解析时复位） */
let autoFillRounds = 0;

const needAuth = computed(() => !authState.value?.connected);

async function loadState(): Promise<void> {
  const res = await requestBackground({ type: 'AR_GET_STATE' });
  if (!res.ok) return;
  if ('state' in res) {
    authState.value = { connected: res.state.connected, exp: res.state.exp };
    profileId.value = res.profileId ?? null;
  }
}

/** 档案下拉选项（连接后/打开面板时刷新）；profileId 以服务端校验结果为准 */
async function loadProfiles(): Promise<void> {
  const res = await requestBackground({ type: 'AR_LIST_PROFILES' });
  if (!res.ok) return;
  if ('profiles' in res) {
    profiles.value = res.profiles;
    if (res.profileId) profileId.value = res.profileId;
  }
}

async function connect(): Promise<void> {
  connecting.value = true;
  error.value = null;
  try {
    const res = await requestBackground({ type: 'AR_CONNECT' });
    if (!res.ok) {
      error.value = `连接失败：${res.error}`;
      return;
    }
    if ('state' in res) {
      authState.value = { connected: res.state.connected, exp: res.state.exp };
    }
    await loadProfiles();
  } finally {
    connecting.value = false;
  }
}

/** 当前档案展示名（下拉选项里的名称；列表没拿到时退化为 id 前 8 位） */
const profileName = computed(
  () => profiles.value.find((p) => p.id === profileId.value)?.name ?? (profileId.value ? profileId.value.slice(0, 8) : '?'),
);

/** 切换档案：记住选择 → 清空匹配态 → 回解析视图；已有解析结果则自动重新匹配，立即看到新档案的值 */
async function onSwitchProfile(e: Event): Promise<void> {
  const id = (e.target as HTMLSelectElement).value;
  if (!id || id === profileId.value) return;
  const res = await requestBackground({ type: 'AR_SELECT_PROFILE', payload: { profileId: id } });
  if (!res.ok) {
    if (!handleAuthError(res.code)) error.value = res.error;
    return;
  }
  profileId.value = id;
  resolve.value = null;
  fillItems.value = [];
  reportStats.value = {};
  bindings.value = {};
  identityBases.value = {}; // T18c-①：换档案 = 新记录集，身份建议依据一并复位
  userUnchecked.value = {}; // T18b-②：换档案 = 新大项，用户显式取消勾选意图复位
  bindingsDirty.value = false;
  pendingRematch.value = [];
  missingInput.value = {};
  missingSaveMode.value = {};
  autoAddedDone.value = {}; // T16：换档案 = 新记录集，条目缺口重新计算（本会话防循环位一并复位）
  emptySectionOpened.value = {}; // T16b：换档案 = 新记录集，空分区引导防重入位一并复位
  autoFillRounds = 0; // T12：换档案 = 新一轮，续填轮次复位
  pageSaveState.value = 'idle';
  pageSaveMsg.value = '';
  error.value = null;
  view.value = 'parse';
  if (summary.value) void startResolve();
}

async function load(run: boolean): Promise<void> {
  loading.value = true;
  error.value = null;
  const res = await requestParse(run);
  if (!res.ok) {
    error.value = res.error;
  } else if ('summary' in res) {
    summary.value = res.summary;
    // P4.5：重新解析成功 = 解析即标记（content 在交互式解析后已 applyFieldMarks），显示态重置为开
    if (run) marksOn.value = true;
  }
  loading.value = false;
}

/**
 * 解析视图「重新解析」按钮：手动重开一轮 = 视为新大项，T12 自动续填轮次在此复位
 * （大项切换后用户经此入口重新推进；自动续填链路直接调 load/startResolve，不经过本函数）。
 */
async function manualReparse(): Promise<void> {
  autoFillRounds = 0;
  userUnchecked.value = {}; // T18b-②：手动重开一轮 = 新大项（与 autoFillRounds 同生命周期）
  await load(true);
}

/**
 * 面板打开自动推进（任务书 目标2，用户决策 2026-11-02「自动点编辑」）：已连接且解析结果为空
 * 或 0 字段（刷新后只读卡片态）→ 自动交互式解析（点编辑→解析→探查→标记）。
 * 防重入：loading 中不触发；已有可用解析结果（fieldCount>0）不循环触发；
 * 只在「面板从关闭到打开」（含刷新后首次打开）时被调用。
 * T16b：自动解析完成后 0 字段且无报错 → 尝试空分区引导（guideEmptySectionAdd，
 * 开首表单后重走解析+匹配）；任一前提不满足 → 维持现状（解析视图 0 字段+匹配按钮禁用提示）。
 * 例外（主会话批准 2026-11-08）：报错为「未找到编辑按钮」（空分区的必然信号）时仍引导。
 * T12：面板重开视为新一轮大项，自动续填轮次在此复位。
 */
function maybeAutoAdvance(): void {
  autoFillRounds = 0;
  userUnchecked.value = {}; // T18b-②：面板重开视为新一轮大项（与 autoFillRounds 同生命周期）
  if (needAuth.value || loading.value) return;
  if ((summary.value?.stats.fieldCount ?? 0) > 0) return;
  void autoAdvanceAfterParse();
}

/** 自动推进链：load(true)（交互式解析）完成后按 T16b 判定是否空分区引导 */
async function autoAdvanceAfterParse(): Promise<void> {
  await load(true);
  // T16b 触发条件（主会话批准修正 2026-11-08）：空分区无「编辑」时 enterEdit 抛「未找到编辑按钮」
  // → load 报错置位是目标场景的必然信号，放行该特定错误签名仍进入引导；其余报错不引导维持现状。
  if (error.value && !/未找到「编辑」按钮/.test(error.value)) return;
  if ((summary.value?.stats.fieldCount ?? 0) > 0) return;
  await guideEmptySectionAdd();
}

/**
 * T16b 空分区引导（docs/implementation-plan.md T16b，2026-11-08 新站实测）：
 * 空记录分区只有「添加」入口、无「编辑」→ enterEdit 抛「未找到编辑按钮」，2.0 卡死，
 * 永远到不了 T16 补条目（其设计在 resolve 之后，resolve 又需先解析出字段——鸡生蛋）。引导链：
 * ① getActiveSectionName 读右侧分区列表激活项文本 → lookupSection 得 section 候选
 *   （面板与 content 同 bundle，直接 import zhaopin-campus——marks.ts 先例）；
 * ② records 里该 section 有记录、且页面 findAddEntryButton 命中 → pointer 三连点「添加」
 *   （复用 T16 的 tapAddButton 手法；次数固定 1：开首表单即可，后续缺口由 T16 二轮按 shortage 继续补）
 *   → 等 1200ms 新表单挂载 → load(true)+startResolve 重走解析+匹配；
 * ③ 任一前提不满足 → 维持现状（解析视图 0 字段+匹配按钮禁用提示）。
 * 防重入：emptySectionOpened 按 section 候选记录（autoAddedDone 同款，key=section），每分区本会话只引导一次。
 * 护栏：已在编辑态（isEditing，含懒挂载抓空的 0 字段场景）不引导——防误点表单内「添加」新增空条目。
 */
async function guideEmptySectionAdd(): Promise<void> {
  if (needAuth.value || loading.value) return;
  if (isEditing(document)) return;
  const name = getActiveSectionName(document);
  if (!name) return;
  const mapping = lookupSection(name);
  if (!mapping) return; // null=已知不支持分区（附件/申明等）、undefined=未知分区：均不引导
  if (mapping.sections.some((s) => emptySectionOpened.value[s])) return;
  // records 原本只在 resolve 成功后填充——扩展重载/新会话的引导发生在 resolve 前，
  // 需独立取一次（AR_LIST_RECORDS，主会话直执 2026-11-08）
  if (!records.value.length) {
    const res = await requestBackground({ type: 'AR_LIST_RECORDS' });
    if (res.ok && 'records' in res && Array.isArray(res.records)) records.value = res.records;
  }
  if (!records.value.some((r) => mapping.sections.includes(r.section))) return;
  const btn = findAddEntryButton(document);
  if (!btn) return;
  emptySectionOpened.value = {
    ...emptySectionOpened.value,
    ...Object.fromEntries(mapping.sections.map((s) => [s, true])),
  };
  tapAddButton(btn); // 次数固定 1（开首表单即可）；「添加」点击仅此场景+T16 补缺口（红线边界见 tapAddButton）
  await sleep(EMPTY_SECTION_SETTLE_MS);
  await load(true);
  await startResolve();
}

function toggle(): void {
  const wasOpen = open.value;
  open.value = !open.value;
  if (!wasOpen && open.value) maybeAutoAdvance(); // 仅「关→开」触发自动推进
}

/** P4.5 标记开关：setMarks 返回开关后的实际显示态（visible=true 且无可标记字段时 no-op
 *  返回 false，按钮态以页面真实状态为准） */
function toggleMarks(): void {
  marksOn.value = setMarks(!marksOn.value, summary.value?.fields ?? null, document);
}

/** 面板收起：清除页面可视化标记（pipeline-spec §4.3 生命周期：面板关闭时自动清除），
 *  显示态复位为开（下次「重新解析」默认解析即标记；重新解析会先清旧标记再加新标记，不残留） */
function collapse(): void {
  open.value = false;
  clearFieldMarks(document);
  marksOn.value = true;
}

async function backToParse(): Promise<void> {
  view.value = 'parse';
  resolve.value = null;
  fillItems.value = [];
  error.value = null;
  bindings.value = {};
  identityBases.value = {}; // T18c-①：新一轮从建议重建
  userUnchecked.value = {}; // T18b-②：手动返回解析 = 新大项，用户显式取消勾选意图复位
  bindingsDirty.value = false;
  pendingRematch.value = [];
  autoFillRounds = 0; // T12：手动返回解析 = 新一轮，续填轮次复位
  await load(true);
}

function handleAuthError(code?: string): boolean {
  if (code === 'AUTH_EXPIRED' || code === 'NOT_CONNECTED') {
    authState.value = { connected: false, exp: null };
    view.value = 'parse';
    return true;
  }
  return false;
}

const fieldMap = computed<Map<string, ParsedField>>(() => {
  const map = new Map<string, ParsedField>();
  for (const f of summary.value?.fields ?? []) map.set(f.fieldId, f);
  return map;
});

function fieldOf(fieldId: string): ParsedField | undefined {
  return fieldMap.value.get(fieldId);
}

/** field_id → groupId（组内上下文/绑定区推断用） */
const fieldGroup = computed<Map<string, string>>(() => {
  const map = new Map<string, string>();
  for (const f of summary.value?.fields ?? []) {
    if (f.groupId) map.set(f.fieldId, f.groupId);
  }
  return map;
});

/** 重复组出现顺序（页面从上到下） */
const groupOrder = computed<string[]>(() => {
  const out: string[] = [];
  for (const f of summary.value?.fields ?? []) {
    if (f.groupId && !out.includes(f.groupId)) out.push(f.groupId);
  }
  return out;
});

/**
 * 本地绑定建议推导（deterministic 纯读，startResolve 写入值与 applyResolve 重推导展示
 * 共用同一段逻辑，保证两处一致）：
 * ① T18c-① 身份预绑定 suggestIdentityBindings：组内身份字段页面值 × 记录标签唯一命中；
 * ② T20 空表单消除法（2026-11-10 智联 CC120896810「实习/工作经历」分区实测）：未被 ①
 *    覆盖、且组 section 无标注（新空表单无身份值也无单候选标注）或标注落在激活分区映射
 *    sections 集合内的组——候选池 = 激活分区映射 sections 内全部记录 − ①已占位记录
 *    − T20c 只读卡占用记录（computeOccupiedRecordIds：卡文本含 label+start_date 双证据），
 *    恰剩 1 条 → 建议绑定（basis 注明「新空表单 → 剩余未绑定记录消除法」）。
 * 顺序：groupOrder 页面从上到下，①全部占位完成后 ② 才开跑（消除法依赖前者已占位；
 * ②内部多条空表单依次消减，每建议一条即占用一条）。无激活映射（getActiveSectionName
 * 空或 lookupSection 失败）时不做消除法（维持现状）。
 */
function deriveLocalBindingSuggestions(): Record<string, IdentitySuggestion> {
  const fields = summary.value?.fields ?? [];
  const out: Record<string, IdentitySuggestion> = suggestIdentityBindings(fields, records.value);
  const activeName = getActiveSectionName(document);
  const activeMapping = activeName ? lookupSection(activeName) : null;
  if (!activeMapping || activeMapping.sections.length === 0) return out;
  // T20c（2026-11-10 CC120896810 实测缺陷修复）：消除法候选池额外减去「页面只读卡已代表
  // 的记录」——只读卡不参与解析（无身份字段建议），其记录此前不入 taken，多区段分区池恰
  // 2 条恒歧义不绑 → 组落默认记录串数据。判定：卡文本含记录 label + start_date 双证据
  // （computeOccupiedRecordIds 纯函数；编辑态表单容器无「编辑」按钮，collectEditEntries
  // 天然只收只读卡，打开的表单文本不会混入）。
  const cardTexts = collectEditEntries(document).map((e) => e.cardText);
  const occupied = computeOccupiedRecordIds(cardTexts, records.value);
  const taken = new Set([...Object.values(out).map((s) => s.recordId), ...occupied]);
  for (const gid of groupOrder.value) {
    if (out[gid]) continue; // 已有身份建议（有身份值的组）→ 跳过
    // 组 section 标注（T18 单候选分区标注）：标注唯一且不在激活映射集合内 → 组归属
    // 他区段（如激活分区是「实习/工作经历」而组标注 education），消除法不得跨分区绑
    const annotated = [
      ...new Set(
        fields
          .filter((f) => f.groupId === gid && (f.section ?? '').trim())
          .map((f) => (f.section ?? '').trim()),
      ),
    ];
    if (annotated.length === 1 && !activeMapping.sections.includes(annotated[0])) continue;
    const sug = suggestRemainingBinding(
      fields.filter((f) => f.groupId === gid),
      records.value,
      taken,
      activeMapping.sections,
    );
    if (sug) {
      out[gid] = sug;
      taken.add(sug.recordId);
    }
  }
  return out;
}

/** 应用一次 resolve 响应（首轮或二次）：重置计划态，绑定保留用户已设值 */
function applyResolve(res: { resolve: FillResolveResponse; profileId: string; records?: RecordSummary[] }): void {
  // T26 调试（临时插桩，2026-11-11「重新匹配两次仍 ambiguous」排查，真站观测后移除）：
  // 打印本次响应仍 ambiguous 的字段与候选 key——与 rematch() 的「发出的 key_candidates」
  // 日志对读：响应若仍含该字段且候选未变，而请求侧日志已带所选 key → 断点在后端请求
  // schema/scope 侧；请求侧日志为空 → 断点在面板 chosenCandidate→请求构建之间。
  console.log(
    '[T26 调试] applyResolve 响应 ambiguous =',
    JSON.stringify(
      res.resolve.results
        .filter((r) => r.status === 'ambiguous')
        .map((r) => ({ id: r.field_id, candidates: (r.candidates ?? []).map((c) => c.field_key) })),
    ),
  );
  resolve.value = res.resolve;
  profileId.value = res.profileId;
  if (res.records) records.value = res.records;
  checked.value = {};
  missingInput.value = {};
  missingSaveMode.value = {};
  chosenCandidate.value = {};
  pendingRematch.value = [];
  bindingsDirty.value = false;
  // T18c-①：身份建议依据复位后按当前 summary×records 重推导（与 startResolve 写入值一致，
  // deterministic 纯函数；保证绑定区「建议依据」在响应应用后的本轮渲染持续可见；
  // 后端 group_bindings 恒空（T18c-②），本地建议是唯一展示源）。
  // T20：重推导含空表单消除法建议（否则二轮 resolve 返回后「消除法」依据丢失）；
  // 用户已改绑定的组不显示与绑定不符的旧依据（防误导）。
  identityBases.value = {};
  const identity = deriveLocalBindingSuggestions();
  for (const [gid, s] of Object.entries(identity)) {
    if (bindings.value[gid] && bindings.value[gid] !== s.recordId) continue;
    identityBases.value[gid] = s.basis;
  }
  for (const item of res.resolve.results) {
    if (item.status !== 'resolved' || !item.value) continue;
    const field = fieldOf(item.field_id);
    // 已有值默认保护（不勾选=跳过；勾选=覆盖），空字段默认填写；
    // T18b-②：用户显式取消勾选的字段在本大项内不再默认勾起（防 T12 自动续填轮重写）
    checked.value[item.field_id] = !userUnchecked.value[item.field_id] && !(field?.current_value ?? '');
  }
  for (const item of res.resolve.results) {
    if (item.status !== 'missing' || !item.missing_field_key) continue;
    missingSaveMode.value[item.field_id] = 'once';
  }
  // 绑定默认建议：已设置的（用户确认过的）不覆盖；没建议的组默认未绑定
  for (const b of res.resolve.group_bindings) {
    if (!bindings.value[b.group_id]) bindings.value[b.group_id] = b.record_id;
  }
  for (const gid of groupOrder.value) {
    if (bindings.value[gid] === undefined) bindings.value[gid] = '';
  }
  view.value = 'plan';
  // T16：应用完匹配结果后计算条目缺口（页面组数 < 资料记录数）并自动补条目
  //（护栏见 autoAddMissingEntries：单分区上限 5、每分区本会话只补一次、入口缺失即停）
  void autoAddMissingEntries();
}

async function startResolve(): Promise<void> {
  if (!summary.value) return;
  resolving.value = true;
  error.value = null;
  bindings.value = {}; // 全新一轮：绑定从建议重新开始
  identityBases.value = {}; // T18c-①：身份建议依据随之重建
  beginStep('think', '匹配中…'); // 2.2 思考（进度时间线，任务书 目标1）
  try {
    // T18c-①：records 尚未拉取（扩展重载/新会话直进匹配）时先取一次记录摘要
    //（guideEmptySectionAdd 同款写法与窄化；身份预绑定需要记录标签做本地匹配）
    if (!records.value.length) {
      const res = await requestBackground({ type: 'AR_LIST_RECORDS' });
      if (res.ok && 'records' in res && Array.isArray(res.records)) records.value = res.records;
    }
    // T18c-① 页面身份预绑定：页面身份值只在面板本地可得（协议 §5 不上行），与同区段
    // 记录标签唯一命中 → 写入 bindings 随首轮 resolve 回传（groups[].bound_record_id）。
    // T20 问题2：无身份值的新空表单追加「剩余未绑定记录消除法」建议——点「添加」开出
    // 的表单字段 label 虽是工作向（投票归 work），但激活分区映射（如「实习/工作经历」→
    // [internship, work]）已确知其归属，有身份值的组先占位、恰剩 1 条即建议绑定该空表单。
    const identity = deriveLocalBindingSuggestions();
    for (const [gid, s] of Object.entries(identity)) {
      bindings.value[gid] = s.recordId;
      identityBases.value[gid] = s.basis;
    }
    const res = await requestBackground({
      type: 'AR_RESOLVE',
      summary: summary.value,
      bindings: Object.fromEntries(Object.entries(bindings.value).filter(([, v]) => v)),
    });
    if (!res.ok) {
      failStep('think', res.error);
      if (!handleAuthError(res.code)) error.value = res.error;
      return;
    }
    if ('resolve' in res) {
      applyResolve(res);
      finishStep('think'); // applyResolve 后完成 → 时间线推进到「执行填写」
    }
  } finally {
    resolving.value = false;
  }
}

/** 「开始智能匹配」按钮禁用态提示（任务书 目标2）：自动解析进行中 / 解析后仍 0 字段（含失败停留） */
const matchBtnTitle = computed(() => {
  if (loading.value) return '页面在只读卡片态，正在自动进入编辑并解析…';
  if ((summary.value?.stats.fieldCount ?? 0) === 0) return '未解析到表单字段，请确认页面处于可编辑状态';
  return '';
});

// ---------------------------------------------------------------------------
// 流水线进度卡（任务书 目标1，pipeline-spec §0）：时间线行模型 + 完成后 2s 自动收起
// ---------------------------------------------------------------------------

/** §0 步骤 → 时间线文案（顺序即展示顺序） */
const PROGRESS_STEPS: Array<{ id: Exclude<StepId, 'idle'>; name: string }> = [
  { id: 'site', name: '站点识别' },
  { id: 'sections', name: '大项识别' },
  { id: 'enter-edit', name: '进入编辑' },
  { id: 'parse', name: '解析表单' },
  { id: 'probe', name: '能力探查' },
  { id: 'marks', name: '标记字段' },
  { id: 'think', name: '智能匹配' },
  { id: 'act', name: '执行填写' },
];

type ProgressRowState = 'done' | 'current' | 'pending';

/** 每行状态：done=✓绿 / current=⋯蓝（busy 时带 detail）/ pending=○灰 */
const progressRows = computed<Array<{ id: Exclude<StepId, 'idle'>; name: string; state: ProgressRowState }>>(() =>
  PROGRESS_STEPS.map((s) => ({
    ...s,
    state: (pipeline.done.includes(s.id) ? 'done' : pipeline.step === s.id ? 'current' : 'pending') as ProgressRowState,
  })),
);

/** 全部完成（step 回 idle）或解析轮次结束（step 停在 think）2 秒后自动收起进度卡；
 *  触发回调时若新一轮已在推进（busy）或步骤已前进，则跳过复位，避免误清新一轮进度 */
let progressCollapseTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleProgressCollapse(): void {
  clearProgressCollapse();
  const atStep = pipeline.step;
  progressCollapseTimer = setTimeout(() => {
    progressCollapseTimer = null;
    if (!pipeline.busy && pipeline.step === atStep) resetPipeline();
  }, 2000);
}

function clearProgressCollapse(): void {
  if (progressCollapseTimer !== null) {
    clearTimeout(progressCollapseTimer);
    progressCollapseTimer = null;
  }
}

watch(
  () => pipeline.step,
  (step) => {
    if (step === 'idle' || step === 'think') scheduleProgressCollapse();
    else clearProgressCollapse();
  },
);

onUnmounted(clearProgressCollapse);

// ---------------------------------------------------------------------------
// P2.3：重复组绑定 / ambiguous 选择 / missing 补录 → 二次 resolve
// ---------------------------------------------------------------------------

/** 绑定区行模型：组序号 + 推断区段 + 建议项 + 该区段全部记录选项 */
interface BindingRow {
  groupId: string;
  index: number;
  section: string | null;
  suggested: GroupBinding | null;
  options: RecordSummary[];
}

function groupSectionOf(gid: string): string | null {
  // 1) 该组 resolved 结果的 field_key 前缀投票（只看记录区段）
  const votes = new Map<string, number>();
  for (const item of resolve.value?.results ?? []) {
    if (!item.source?.field_key) continue;
    if (fieldGroup.value.get(item.field_id) !== gid) continue;
    const section = item.source.field_key.split('.')[0] ?? '';
    if (!section || section === 'basics' || section === 'intention') continue;
    votes.set(section, (votes.get(section) ?? 0) + 1);
  }
  if (votes.size) {
    return [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
  }
  // 2) 回退：建议项对应记录的区段
  const suggested = resolve.value?.group_bindings.find((x) => x.group_id === gid);
  if (suggested) {
    const rec = records.value.find((r) => r.id === suggested.record_id);
    if (rec) return rec.section;
  }
  return null;
}

// ---------------------------------------------------------------------------
// T16 自动补条目（docs/pipeline-spec.md §9，用户决策 2026-11-08 放开事故#10 红线）：
// 页面条目少于资料记录（资料 N 条 > 页面 M 组）→ 自动点「添加」补足差额后重新解析+重新匹配。
// 红线边界：点击「添加」仅用于补足条目差额；「保 存」「取 消」「预览」「立即投递」仍绝不点击。
// ---------------------------------------------------------------------------

/** T16 单分区缺口上限（护栏：条目缺口异常大时不无限刷「添加」） */
const AUTO_ADD_CAP_PER_SECTION = 5;
/** T16 每次点「添加」后的稳定等待（真站新条目控件逐个懒挂载，2026-11-07 校准） */
const AUTO_ADD_SETTLE_MS = 800;
/** T16 单记录区段（非条目列表）：不参与补条目（与 groupSectionOf 投票排除集一致） */
const NON_ENTRY_SECTIONS = new Set(['basics', 'intention']);

/** 单分区条目缺口：have=页面解析组数 / need=资料记录数 / gap=本轮补条数（封顶上限） */
interface SectionShortage {
  section: string;
  have: number;
  need: number;
  gap: number;
}

/**
 * 条目缺口计算（applyResolve 后读取）：资料侧 = records 摘要按 section 计数；
 * 页面侧 = groupOrder 各组经 groupSectionOf 同款 field_key 前缀投票归属 section 后计数
 * （education/work 等记录区段成立；投票无据的组不计）。口径护栏：
 * - basics/intention 单记录区段不参与（无「添加」语义）；
 * - 页面组数 0 的区段不参与（组归属无投票依据，盲点「添加」有误点他区段入口的风险），
 *   **除非**激活分区名经 getActiveSectionName→lookupSection 的映射 sections 包含该区段
 *   （T20 护栏对齐 docs/pipeline-spec.md §9，2026-11-10「实习/工作经历」分区实测：该护栏
 *   制定时还没有分区上下文识别；现分区已确知，「添加」按钮就属于当前激活分区，无误点
 *   他区段入口的风险——have=0 的区段正是「资料 N 条 > 页面 0 组」补首条的目标场景，
 *   如 internship 资料 1 条、页面 0 组 → 点「添加」补足）。取不到激活映射（null/undefined）
 *   → 维持原护栏（不参与）。
 * - T22（2026-11-11 智联 CC424774210「技能/爱好」分区误补 4 张空爱好卡实测）单值字段
 *   分区护栏：该分区解析组的字段 key 前缀全属 PROFILE_JSON_SECTIONS（basics/intention，
 *   单值字段直存 profile JSON，无条目概念）→ 激活分区映射的 have=0 区段不再按上一条
 *   规则参与缺口计算（「技能/爱好」表单唯一字段解析为 basics.hobbies → skills 区段
 *   have=0/need=14 误算缺口 → 连点「添加」补空卡）。数据源=resolve 结果（面板 plan 视图
 *   拿不到 resolve 后 key，keyCandidates 只是候选不算数）：grouped.resolved 的
 *   item.source?.field_key 首段前缀，按 summary.fields 的 groupId 聚合成组（判定纯函数
 *   isSingleValueOnlyPartition 在适配器，drivers-unit 单测）。边界：无任何 resolved 结果
 *   （全部 missing/ambiguous）或组内混有记录区段前缀（如 skills.*）→ 判不了「全属」→
 *   维持现状口径（护栏不触发，照常补条目）。
 */
const sectionShortages = computed<SectionShortage[]>(() => {
  if (!resolve.value) return [];
  const needBySection = new Map<string, number>();
  for (const r of records.value) {
    needBySection.set(r.section, (needBySection.get(r.section) ?? 0) + 1);
  }
  const haveBySection = new Map<string, number>();
  for (const gid of groupOrder.value) {
    const sec = groupSectionOf(gid);
    if (!sec) continue;
    haveBySection.set(sec, (haveBySection.get(sec) ?? 0) + 1);
  }
  const activeName = getActiveSectionName(document);
  const activeSections = activeName ? (lookupSection(activeName)?.sections ?? []) : [];
  // T22 单值字段分区判定：各解析组（groupOrder）的 resolved field_key 前缀集合
  //（fieldGroup 做 field_id→groupId 归属；组内无 resolved 结果 → 空数组 → 判不了）
  const singleValueOnly = isSingleValueOnlyPartition(
    groupOrder.value.map((gid) => {
      const prefixes = new Set<string>();
      for (const item of grouped.value.resolved) {
        if (fieldGroup.value.get(item.field_id) !== gid) continue;
        const fk = item.source?.field_key ?? '';
        if (fk) prefixes.add(fk.split('.')[0] ?? '');
      }
      return [...prefixes];
    }),
  );
  const out: SectionShortage[] = [];
  for (const [section, need] of needBySection) {
    if (NON_ENTRY_SECTIONS.has(section)) continue;
    const have = haveBySection.get(section) ?? 0;
    if (have === 0 && !activeSections.includes(section)) continue;
    if (have === 0 && singleValueOnly) continue; // T22：单值字段分区无条目概念，不补
    if (need > have) {
      out.push({ section, have, need, gap: Math.min(need - have, AUTO_ADD_CAP_PER_SECTION) });
    }
  }
  return out.sort((a, b) => a.section.localeCompare(b.section));
});

/** pointer 三连点击（与适配器 enterEdit 同手法：pointerdown/pointerup + click——
 *  2026-11-07 真站校准裸 .click() 不触发，需完整 pointer 手势） */
function tapAddButton(btn: HTMLElement): void {
  const r = btn.getBoundingClientRect();
  const px = r.x + Math.min(10, r.width / 2);
  const py = r.y + Math.min(10, r.height / 2);
  btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, clientX: px, clientY: py }));
  btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, clientX: px, clientY: py }));
  btn.click(); // 点击目标由调用方决定：「添加」（T16 补缺口/T16b 引导）、「取 消」（T18e 退出编辑）；
  // 「保 存」只走 autoSavePage（failed=0 且 stale=0 时），「预览」「立即投递」不在任何路径（红线）。
}

/**
 * T18e 面板「取消编辑」（2026-11-10 真站实测缺口）：页面表单还开着（编辑态）时，站点忽略
 * 右侧分区切换（点导航无响应），插件流程卡死在旧表单上。本按钮点页面「取 消」退出编辑
 * （不保存——丢弃未保存改动属回退操作；「保 存」红线不变），随后重新解析回只读卡片态。
 * 仅页面不在编辑态时静默返回（无脑点取消有误点他处风险）。
 */
async function cancelEdit(): Promise<void> {
  if (needAuth.value || loading.value) return;
  if (!isEditing(document)) return;
  const btn = [...document.querySelectorAll('button')].find(
    (b) => b.offsetParent !== null && (b.textContent || '').replace(/\s+/g, '') === '取消',
  );
  if (!btn) {
    error.value = '页面在编辑态但未找到「取 消」按钮';
    return;
  }
  loading.value = true;
  try {
    tapAddButton(btn); // 指针三连同款（点击目标=取消，见 tapAddButton 注释边界）
    await sleep(900); // 表单退出动画 + 只读卡片回填
    await load(true);
  } finally {
    loading.value = false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * T16 自动补条目（applyResolve 后触发）：对每个有缺口且本会话未补过的分区，循环 gap 次
 * { 定位「添加」→ pointer 三连点击 → 等 800ms }；全部点完后复用既有链路
 * load(true)（交互式重新解析：点编辑→解析→探查→标记）+ startResolve()（重新匹配）→
 * 二轮结果照常展示（applyResolve 再次触发本函数时已被 autoAddedDone 拦住，不会循环）。
 * 护栏：单分区缺口上限 5；「添加」入口找不到 → 停止并提示手动补条目；每分区本会话只补一次。
 * T20e 遗留修复（2026-11-11）：autoAddedDone 置位从「先于点击」（成败都消耗，点击无效后
 * 本会话不再补）挪到「点后校验新编辑表单出现」之后；1+2 次重点仍无表单 → 也置位（防死
 * 循环）并 error 提示。点前等可点态超时（按钮恒 .icon-box-disabled）→ 未点击不消耗，
 * 置位不发生，下轮 resolve 仍可重试。
 * T20g（2026-11-11 教育分区两卡实测）：取消退出门槛由 isEditing 改为 hasEditForm——
 * isEditing=「无『编辑』按钮 && 有表单」，多卡分区进编辑态时另一张卡的「编辑」按钮仍可见
 * → 恒 false → 取消步骤被跳过 → 「添加」点击落在编辑态（.icon-box-disabled）→ 5s 超时报
 * 错（单卡分区无此问题）。hasEditForm 只看可见 .el-form 控件（saveForm 同款可靠信号）；
 * T20f 取消重试循环条件同步改用 hasEditForm。
 */
async function autoAddMissingEntries(): Promise<void> {
  if (autoAdding.value || needAuth.value) return;
  const pending = sectionShortages.value.filter((s) => !autoAddedDone.value[s.section]);
  if (!pending.length) return;
  autoAdding.value = true;
  let added = 0;
  try {
    // T20b（2026-11-10 真站实测）：编辑态下站点忽略「添加」（点击落空且 autoAddedDone 已置位，
    // 本会话不再重试）。补条目前先退出编辑态——此时填充尚未执行（applyResolve 阶段），表单
    // 无插件改动，「取 消」不丢值（仅可能丢弃用户手输的未保存内容，面板流程中不存在该场景）。
    // T20d（2026-11-10 家庭分区复现实测）：不可复用 cancelEdit——其尾部 load(true) 会经 enterEdit
    // 立刻重新打开一张卡，autoAdd 的「添加」点击又落回编辑态被站点吞掉。内联轻量退出：
    // 点「取 消」→等退出动画→**不重新解析**，页面保持只读态再点「添加」。
    // T20f（2026-11-11 教育分区实测）：单次取消偶发不生效（表单未退→添加按钮恒禁用 5s→报错），
    // 加自校验：取消后 2.4s 内仍未退出 → 再点一次（≤2 次重试）。
    // T20g（2026-11-11）：门槛 isEditing → hasEditForm（多卡分区 isEditing 恒 false 的失真修复）。
    if (hasEditForm(document)) {
      for (let attempt = 0; attempt < 3 && hasEditForm(document); attempt += 1) {
        const cancelBtn = [...document.querySelectorAll('button')].find(
          (b) => b.offsetParent !== null && (b.textContent || '').replace(/\s+/g, '') === '取消',
        );
        if (!cancelBtn) break;
        tapAddButton(cancelBtn);
        await sleep(1200);
      }
    }
    for (const s of pending) {
      for (let i = 0; i < s.gap; i += 1) {
        let btn = findAddEntryButton(document);
        if (!btn) {
          error.value = '未找到添加入口，请手动补条目';
          return;
        }
        // T20e（2026-11-10 家庭分区实测）：站点把编辑态/过渡中的添加按钮标 .icon-box-disabled
        //（点击无效但 DOM 无 disabled 属性，findAddEntryButton 照常命中）→ 点前轮询等可点态；
        // 点后校验「编辑表单出现」，未出现则重点（≤2 次，共 3 次点击）。T20e 遗留修复：
        // autoAddedDone 置位挪到校验之后——3 次仍无表单也置位（防死循环）+error；此处
        // （等可点态超时）未点击、不消耗，下轮 resolve 仍可重试。
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && btn.className.includes('icon-box-disabled')) {
          await sleep(300);
          btn = findAddEntryButton(document) ?? btn;
        }
        if (btn.className.includes('icon-box-disabled')) {
          error.value = '添加入口处于禁用态（站点未就绪），请稍后重试或手动补条目';
          return;
        }
        tapAddButton(btn);
        await sleep(AUTO_ADD_SETTLE_MS);
        let retries = 0;
        while (
          retries < 2 &&
          !([...document.querySelectorAll('.el-form')] as HTMLElement[]).some((f) => f.offsetParent !== null)
        ) {
          await sleep(500);
          tapAddButton(btn);
          await sleep(AUTO_ADD_SETTLE_MS);
          retries += 1;
        }
        const formShown = ([...document.querySelectorAll('.el-form')] as HTMLElement[]).some(
          (f) => f.offsetParent !== null,
        );
        if (!formShown) {
          // T20e 遗留：1+2 次重点后仍无编辑表单 → 消耗本分区（防死循环）并如实报错转人工
          autoAddedDone.value = { ...autoAddedDone.value, [s.section]: true };
          error.value = '点「添加」后编辑表单未出现（已重试 3 次），请手动补条目';
          return;
        }
        autoAddedDone.value = { ...autoAddedDone.value, [s.section]: true }; // T20e 遗留：校验通过才置位
        added += 1;
      }
    }
  } finally {
    autoAdding.value = false;
  }
  if (!added) return;
  await load(true); // 交互式重新解析（重新识别新增条目的 .el-form 组）
  await startResolve(); // 重新匹配 → applyResolve → 二轮结果照常展示
}

const bindingRows = computed<BindingRow[]>(() => {
  const rows: BindingRow[] = [];
  const all = resolve.value?.group_bindings ?? [];
  // T20c 多区段池兜底（2026-11-10 CC120896810 实测）：激活分区映射包含多个区段
  // （如「实习/工作经历」→ [internship, work]）时，绑定下拉合并这些区段的全部记录
  // （label 加「（区段名）」后缀区分同名记录；组投票把组归到 work 也照样能手选 internship）
  // ——消除法歧义/池空不绑时不再只显示投票区段记录。建议项仍 head 排最前（消除法成功时
  // 展示不受影响）；单区段分区（映射 1 个区段 / 取不到激活分区名）行为完全不变。
  const activeName = getActiveSectionName(document);
  const activeSections = activeName ? (lookupSection(activeName)?.sections ?? []) : [];
  const multiSection = activeSections.length > 1;
  const secRank = new Map(activeSections.map((s, idx) => [s, idx]));
  groupOrder.value.forEach((gid, i) => {
    // 后端建议恒空（T18c-②）→ 本地身份预绑定建议（T18c-①）参与 head 排序与「建议依据」展示
    const suggested =
      all.find((b) => b.group_id === gid) ??
      (identityBases.value[gid] && bindings.value[gid]
        ? { group_id: gid, record_id: bindings.value[gid], match_basis: identityBases.value[gid] }
        : null);
    const section = groupSectionOf(gid);
    if (!section && !suggested) return; // 非记录区段组（如基本信息组）不出现绑定下拉
    const poolSections = multiSection ? activeSections : section ? [section] : [];
    const inPool = poolSections.length
      ? records.value.filter((r) => poolSections.includes(r.section))
      : [];
    // 多区段合并时 label 加「（区段名）」后缀（浅拷贝，不改 records 原值）
    const labeled = multiSection
      ? inPool.map((r) => ({ ...r, label: `${r.label}（${r.section}）` }))
      : inPool;
    // 多区段按映射区段序分组（区段内按 sort_order）；单区段维持既有 sort_order 排序
    const sorted = multiSection
      ? [...labeled].sort(
          (a, b) =>
            (secRank.get(a.section) ?? 0) - (secRank.get(b.section) ?? 0) ||
            a.sort_order - b.sort_order,
        )
      : [...labeled].sort((a, b) => a.sort_order - b.sort_order);
    const head = suggested ? sorted.filter((r) => r.id === suggested.record_id) : [];
    const rest = sorted.filter((r) => !head.some((h) => h.id === r.id));
    let options = [...head, ...rest];
    // 记录摘要缺失时至少保证建议项可选
    if (suggested && !options.some((o) => o.id === suggested.record_id)) {
      options = [
        { id: suggested.record_id, section: section ?? '', sort_order: 0, label: `记录 ${suggested.record_id.slice(0, 8)}` },
        ...options,
      ];
    }
    rows.push({ groupId: gid, index: i + 1, section, suggested, options });
  });
  return rows;
});

const needRematch = computed(() => bindingsDirty.value || pendingRematch.value.length > 0);

function onBindingChange(): void {
  bindingsDirty.value = true;
  // T26 调试（临时）:显示绑定快照
  error.value = 'T26调试 change后 bindings=' + JSON.stringify(bindings.value);
}

/** T18b-②：resolved 勾选框变更 → 记录/解除用户显式取消勾选（本大项内持续有效） */
function onResolvedCheck(fieldId: string, e: Event): void {
  const on = (e.target as HTMLInputElement).checked;
  if (on) delete userUnchecked.value[fieldId];
  else userUnchecked.value[fieldId] = true;
}

function onChooseCandidate(fieldId: string): void {
  if (!chosenCandidate.value[fieldId]) return;
  pendingRematch.value = [...new Set([...pendingRematch.value, fieldId])];
}

/** 「存到资料」补录清单：missing + 选了存资料 + 已输入值 */
const profileSaves = computed<Array<{ fieldId: string; fieldKey: string; value: string }>>(() => {
  const out: Array<{ fieldId: string; fieldKey: string; value: string }> = [];
  for (const item of resolve.value?.results ?? []) {
    if (item.status !== 'missing' || !item.missing_field_key) continue;
    if ((missingSaveMode.value[item.field_id] ?? 'once') !== 'profile') continue;
    const v = (missingInput.value[item.field_id] ?? '').trim();
    if (!v) continue;
    out.push({ fieldId: item.field_id, fieldKey: item.missing_field_key, value: v });
  }
  return out;
});

/** 二次 resolve：先落「存到资料」补录，再带 bindings + ambiguous 所选 key 重新组请求 */
async function rematch(): Promise<void> {
  if (!summary.value || !resolve.value) return;
  resolving.value = true;
  error.value = null;
  try {
    for (const s of profileSaves.value) {
      const field = fieldOf(s.fieldId);
      const recordId = (field?.groupId ? bindings.value[field.groupId] : '') || null;
      const res = await requestBackground({
        type: 'AR_SAVE_FIELD',
        payload: { fieldKey: s.fieldKey, recordId, value: s.value, saveToProfile: true },
      });
      if (!res.ok) {
        if (!handleAuthError(res.code)) error.value = `保存「${s.fieldKey}」失败：${res.error}`;
        return;
      }
      pendingRematch.value = [...new Set([...pendingRematch.value, s.fieldId])];
    }
    // ambiguous 已选字段：二次请求 key_candidates=[所选 key]（协议 §4 多轮 resolve）。
    // T26（2026-11-11 歧义裁决多轮消解断链排查）：映射抽纯函数 buildRematchFields
    // （panel/rematch.ts，identity-unit 单测覆盖）。T26 调试（临时插桩，真站观测后移除）：
    // 打印裁决表与本次请求实际发出的 key_candidates——与 applyResolve 的响应日志对读定位
    // 断点：chosenCandidate 空 → 断点在选择→rematch 之间（状态被提前清）；key_candidates
    // 非空而响应仍 ambiguous → 断点在后端请求 schema/scope 侧（下一步抓 Network 的
    // /fill/resolve 请求体核对 fields[].key_candidates 是否送达）。
    const fields2 = buildRematchFields(summary.value.fields, chosenCandidate.value);
    console.log(
      '[T26 调试] rematch chosenCandidate =',
      JSON.stringify(chosenCandidate.value),
      '; 发出的 fields[].keyCandidates =',
      JSON.stringify(
        fields2
          .filter((f) => (f.keyCandidates ?? []).length > 0)
          .map((f) => ({ id: f.fieldId, keyCandidates: f.keyCandidates })),
      ),
    );
    const summary2: ParseSummary = {
      ...summary.value,
      fields: fields2,
    };
    const cleanBindings = Object.fromEntries(Object.entries(bindings.value).filter(([, v]) => !!v));
    // T26 调试（临时）:显示本次 rematch 发出的绑定与裁决
    error.value = 'T26调试 bindings=' + JSON.stringify(cleanBindings) + ' chosen=' + JSON.stringify(chosenCandidate.value);
    const res = await requestBackground({
      type: 'AR_RESOLVE',
      summary: summary2,
      bindings: cleanBindings,
    });
    if (!res.ok) {
      if (!handleAuthError(res.code)) error.value = res.error;
      return;
    }
    if ('resolve' in res) applyResolve(res);
  } finally {
    resolving.value = false;
  }
}

const grouped = computed(() => {
  const results = resolve.value?.results ?? [];
  const pick = (status: ResolveResultItem['status']) => results.filter((r) => r.status === status);
  return {
    resolved: pick('resolved'),
    missing: pick('missing'),
    ambiguous: pick('ambiguous'),
    unsupported: pick('unsupported'),
  };
});

/** 页面可见的 Element Plus 校验红字行数（.el-form-item__error；可见性过滤，隐藏行的红字不算） */
function visibleFormErrorCount(): number {
  let n = 0;
  document.querySelectorAll('.el-form-item__error').forEach((el) => {
    if (el.getClientRects().length > 0) n += 1;
  });
  return n;
}

/**
 * T12 保存失败自动续填（闭环）：保存失败（编辑态未退出）且页面出现校验红字 → 多为条件级联
 * 冒出的新必填（如选「签过合同」后出现的起止时间=work.start_date）——这类字段档案里往往已有值，
 * 自动走一轮 load(true) → startResolve → 确认填充（confirmFill 内部按 2.4 触发条件自动 autoSavePage）。
 * 全选可填项无需额外处理：applyResolve 默认勾选逻辑已是「空字段默认勾选」（新冒出的条件字段必为空）。
 * 护栏（严格）：
 * - 自动续填只消费「档案已有值」的新出现字段，绝不虚构——歧义/缺失>0（需用户输入/选择）即停；
 * - fillCount=0（无可自动补填字段）即停；解析报错即停；
 * - 轮次上限 AUTO_REFILL_MAX_ROUNDS（autoFillRounds 在 startResolve 前递增；成功保存/停止时
 *   不清零，大项切换/手动返回解析时复位），防 fill→保存失败→续填 无限循环；
 * - 页面无校验红字不触发（保存失败原因非缺失类，续填无意义）；
 * - 任一停止条件触发 → 如实展示：保存状态条维持失败文案，方案视图（若已进入）展示缺失/歧义明细。
 */
async function autoRefillAfterSaveFailure(): Promise<void> {
  if (needAuth.value || loading.value || resolving.value || filling.value) return;
  if (visibleFormErrorCount() === 0) return;
  if (autoFillRounds >= AUTO_REFILL_MAX_ROUNDS) return;
  await load(true);
  if (error.value) return;
  autoFillRounds += 1; // 续填轮次在 startResolve 前递增
  await startResolve();
  if (error.value || !resolve.value) return;
  // 前提：歧义=0 且缺失=0（需要用户输入的停止）且 fillCount>0（无可自动补填的停止）
  if (grouped.value.ambiguous.length > 0 || grouped.value.missing.length > 0) return;
  if (fillCount.value === 0) return;
  await confirmFill();
}

/** P4.4：自动点页面「保 存」（仅平台适配器支持时；投递/预览仍绝不点击） */
async function autoSavePage(): Promise<void> {
  pageSaveState.value = 'saving';
  pageSaveMsg.value = '';
  try {
    const res = await requestBackground({ type: 'AR_SAVE_PAGE' });
    if (!res.ok) {
      pageSaveState.value = /不支持/.test(res.error) ? 'unsupported' : 'failed';
      pageSaveMsg.value = res.error;
      // T12 闭环：保存失败（编辑态未退出）且页面有校验红字 → 自动续填一轮再存（护栏见函数注释）
      if (pageSaveState.value === 'failed') void autoRefillAfterSaveFailure();
      return;
    }
    pageSaveState.value = 'saved';
  } catch (e) {
    pageSaveState.value = 'failed';
    pageSaveMsg.value = e instanceof Error ? e.message : String(e);
  }
}

const selectedIds = computed<string[]>(() =>
  Object.entries(checked.value)
    .filter(([id, on]) => on && !userUnchecked.value[id]) // T18b-②：显式取消勾选的字段绝不入选
    .map(([id]) => id),
);

const selectedCount = computed(() => selectedIds.value.length);

/** 「仅本次」补录将随本次填充执行的字段（executor opts.adhocValues） */
const adhocPlan = computed<Array<{ fieldId: string; value: string }>>(() => {
  const out: Array<{ fieldId: string; value: string }> = [];
  for (const item of resolve.value?.results ?? []) {
    if (item.status !== 'missing') continue;
    if ((missingSaveMode.value[item.field_id] ?? 'once') !== 'once') continue;
    const v = (missingInput.value[item.field_id] ?? '').trim();
    if (v) out.push({ fieldId: item.field_id, value: v });
  }
  return out;
});

const fillCount = computed(() => selectedCount.value + adhocPlan.value.length + profileSaves.value.length);

/** 勾选即覆盖（已有值字段被勾选 = 用户确认覆盖） */
const overrides = computed<string[]>(() =>
  selectedIds.value.filter((id) => !!(fieldOf(id)?.current_value ?? '')),
);

function statusText(item: ReportItem): string {
  switch (item.status) {
    case 'filled':
      return item.verified ? '已填写（回读一致）' : '已填写';
    case 'skipped':
      return `已跳过${item.reason ? `：${item.reason}` : ''}`;
    case 'failed':
      return `失败${item.reason ? `：${item.reason}` : ''}`;
    case 'stale':
      return `已过期${item.reason ? `：${item.reason}` : ''}`;
    default:
      return item.status;
  }
}

/** ③报告的值来源：executor 只标 adhoc，其余结合 resolve 结果推断（资料/派生） */
function sourceText(item: ReportItem): string {
  if (item.source === 'adhoc') return '本次输入';
  if (item.source === 'derived') return '派生';
  if (item.source === 'profile') return '资料';
  const r = resolve.value?.results.find((x) => x.field_id === item.field_id);
  if (r?.source?.reason?.startsWith('由')) return '派生';
  if (r?.source) return '资料';
  return '';
}

async function confirmFill(): Promise<void> {
  const res0 = resolve.value;
  if (!res0 || !summary.value) return;
  const values: Record<string, FillValue> = {};
  for (const item of res0.results) {
    if (item.status !== 'resolved' || !item.value) continue;
    // T18b-②：勾选 + 非用户显式取消 才进入执行集合（values ⊆ selected 的面板侧保证）
    if (!checked.value[item.field_id] || userUnchecked.value[item.field_id]) continue;
    // content script 只收到本次确认字段的值
    values[item.field_id] = { type: item.value.type, value: item.value.value };
  }
  const adhoc: Record<string, string> = {};
  const extraSelected: string[] = [];
  const extraOverrides: string[] = [];
  for (const a of adhocPlan.value) {
    adhoc[a.fieldId] = a.value;
    extraSelected.push(a.fieldId);
    if (fieldOf(a.fieldId)?.current_value) extraOverrides.push(a.fieldId); // 显式补录=确认覆盖
  }
  // P4.4 UX 修正：「存到资料」= 入库 + 本次也填上（此前必须先点「重新匹配」才能填，反直觉）。
  // 保存失败则中止本次填充并报错，避免"没存上却填了"造成记忆偏差。
  for (const s of profileSaves.value) {
    const field = fieldOf(s.fieldId);
    const recordId = (field?.groupId ? bindings.value[field.groupId] : '') || null;
    const res = await requestBackground({
      type: 'AR_SAVE_FIELD',
      payload: { fieldKey: s.fieldKey, recordId, value: s.value, saveToProfile: true },
    });
    if (!res.ok) {
      if (!handleAuthError(res.code)) error.value = `保存「${s.fieldKey}」失败：${res.error}`;
      return;
    }
    adhoc[s.fieldId] = s.value;
    extraSelected.push(s.fieldId);
    if (fieldOf(s.fieldId)?.current_value) extraOverrides.push(s.fieldId);
  }
  filling.value = true;
  error.value = null;
  beginStep('act', '正在填写…'); // 2.3 执行（进度时间线，任务书 目标1）
  try {
    const res = await requestBackground({
      type: 'AR_FILL',
      payload: {
        session_id: res0.session_id,
        form_revision: summary.value.formRevision,
        selected: [...selectedIds.value, ...extraSelected],
        overrides: [...overrides.value, ...extraOverrides],
        values,
        ...(Object.keys(adhoc).length ? { adhoc } : {}),
      },
    });
    if (!res.ok) {
      failStep('act', res.error);
      if (!handleAuthError(res.code)) error.value = res.error;
      return;
    }
    if ('report' in res) {
      fillItems.value = res.items;
      reportStats.value = res.report?.stats ?? {};
      view.value = 'report';
      finishStep('act'); // 报告视图后完成 → 时间线全绿回 idle（2s 后自动收起进度卡）
      // P4.4（用户决策 2026-11-02）：填充全部成功（failed=0 且 stale=0）→ 自动点页面「保 存」。
      // 失败/过期则不动页面，提示用户手动保存；投递/预览仍绝不点击。
      const stats = reportStats.value;
      if ((stats.failed ?? 0) === 0 && (stats.stale ?? 0) === 0 && (stats.filled ?? 0) > 0) {
        void autoSavePage();
      }
    }
  } finally {
    filling.value = false;
  }
}

const typeChips = computed<Array<[string, number]>>(() => {
  const counts = summary.value?.stats.typeCounts ?? {};
  return Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
});

const parsedAtText = computed<string>(() => {
  if (!summary.value) return '';
  const d = new Date(summary.value.parsedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
});

/**
 * P4.5（docs/pipeline-spec.md §4.4）：导出解析结果 YAML（.yaml 下载，人工审阅/版本比对）。
 * 纯本地 Blob 下载，不发网络请求；内容只含元信息（summaryToYaml 内不带 current_value/locator）。
 * 下载失败（CSP 拦截等）→ 面板 error 提示，不静默。
 */
function exportYaml(): void {
  if (!summary.value) return;
  try {
    const yaml = summaryToYaml(summary.value);
    const blob = new Blob([yaml], { type: 'text/yaml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const pad = (n: number) => String(n).padStart(2, '0');
    const d = new Date();
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    a.href = url;
    // 域名点换横线 + 中文前缀：多点文件名在 Windows 隐藏扩展名时看着像"没有后缀"（用户反馈 2026-11-03）
    a.download = `解析-${new URL(summary.value.url).hostname.replace(/\./g, '-')}-${stamp}.yaml`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    error.value = `导出 YAML 失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

function previewValue(v: string | null): string {
  if (v == null || v === '') return '';
  return v.length > 20 ? `${v.slice(0, 20)}…` : v;
}

function displayValue(item: ResolveResultItem): string {
  if (!item.value) return '';
  const s = valueToInputString(item.value);
  return s.length > 24 ? `${s.slice(0, 24)}…` : s;
}

function countBy(items: ReportItem[], status: string): number {
  return items.filter((i) => i.status === status).length;
}

function methodText(method: string): string {
  switch (method) {
    case 'exact_key':
      return '标准字段';
    case 'alias':
      return '别名匹配';
    case 'platform_alias':
      return '平台映射';
    case 'semantic':
      return '语义匹配';
    default:
      return method;
  }
}

/** 记录展示名（绑定下拉/已填来源用） */
function recordLabel(recordId: string): string {
  const short = recordId.length > 8 ? recordId.slice(0, 8) : recordId;
  return records.value.find((r) => r.id === recordId)?.label ?? `记录 ${short}`;
}

const expiresText = computed<string>(() => {
  if (!resolve.value) return '';
  const d = new Date(resolve.value.expires_at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
});

onMounted(() => {
  void loadState().then(() => {
    if (!needAuth.value) {
      void loadProfiles();
      // 打开自动推进（任务书 目标2）：面板已开着（含「先开面板、授权状态后就绪」的竞态）则补触发；
      // 面板关闭时等 toggle 的「关→开」再触发。此前的 load(false) 自启解析移除：
      // 页面 load 自启解析已由 content.ts boot 承担（interactive=false），面板只在打开时自动推进。
      if (open.value) maybeAutoAdvance();
    }
  });
});
</script>

<template>
  <div class="ar-shell">
    <button
      v-if="!open"
      class="ar-ball"
      type="button"
      title="Auto Resume：解析当前表单"
      @click="toggle"
    >
      简
    </button>

    <div v-else class="ar-panel">
      <header class="ar-head">
        <div class="ar-title">
          Auto Resume
          <span v-if="view === 'parse' && parsedAtText" class="ar-time">{{ parsedAtText }}</span>
        </div>
        <div class="ar-actions">
          <button
            v-if="view === 'parse'"
            class="ar-btn"
            type="button"
            :disabled="loading || needAuth"
            @click="manualReparse"
          >
            {{ loading ? '解析中…' : '重新解析' }}
          </button>
          <button
            v-if="view === 'parse'"
            class="ar-btn"
            type="button"
            title="页面表单还开着（编辑态）时站点会忽略分区切换——点此点页面「取 消」退出编辑（不保存）"
            @click="cancelEdit"
          >
            取消编辑
          </button>
          <button v-if="view === 'parse' && summary" class="ar-btn" type="button" title="下载解析结果 YAML（供人工审阅/版本比对）" @click="exportYaml">
            导出YAML
          </button>
          <button
            v-if="view === 'parse' && summary"
            class="ar-btn"
            type="button"
            :title="marksOn ? '隐藏页面字段标记' : '在页面高亮已解析（可填）字段'"
            @click="toggleMarks"
          >
            {{ marksOn ? '标记开' : '标记关' }}
          </button>
          <button class="ar-btn ar-btn-ghost" type="button" @click="collapse">收起</button>
        </div>
      </header>

      <!-- 档案切换：连接后始终可见（此前无法切换简历） -->
      <div v-if="!needAuth && profiles.length" class="ar-profile">
        <label class="ar-profile-label" for="ar-profile-select">档案</label>
        <select id="ar-profile-select" class="ar-select" :value="profileId ?? ''" @change="onSwitchProfile">
          <option v-for="p in profiles" :key="p.id" :value="p.id">
            {{ p.name }}{{ p.is_default ? '（默认）' : '' }}
          </option>
        </select>
      </div>

      <!-- 流水线进度（任务书 目标1，pipeline-spec §0）：步骤时间线；全部完成 2s 后自动收起 -->
      <div v-if="pipeline.busy || pipeline.done.length" class="ar-progress">
        <div v-for="row in progressRows" :key="row.id" class="ar-progress-row" :class="'ar-progress-' + row.state">
          <span class="ar-progress-dot">{{ row.state === 'done' ? '✓' : row.state === 'current' ? '⋯' : '○' }}</span>
          <span class="ar-progress-name">{{ row.name }}</span>
          <span v-if="row.state === 'current' && pipeline.detail" class="ar-progress-detail">{{ pipeline.detail }}</span>
        </div>
      </div>

      <div v-if="error" class="ar-error">{{ error }}</div>

      <!-- 未授权态：只显示授权引导 -->
      <div v-if="needAuth" class="ar-auth">
        <p class="ar-auth-title">先连接资料中心</p>
        <p class="ar-auth-sub">授权后插件才能读取你的资料档案并预览匹配结果。登录管理站后点击连接。</p>
        <button class="ar-btn ar-btn-primary" type="button" :disabled="connecting" @click="connect">
          {{ connecting ? '等待授权窗口…' : '连接资料中心' }}
        </button>
        <p class="ar-auth-hint">连接地址 127.0.0.1:8321 · 授权码一次性，60 秒内有效</p>
      </div>

      <!-- ① 解析 -->
      <template v-else-if="view === 'parse' && summary">
        <div class="ar-meta" :title="summary.url">{{ summary.title || summary.url }}</div>

        <div class="ar-stats">
          <span>字段 <b>{{ summary.stats.fieldCount }}</b></span>
          <span>重复组 <b>{{ summary.stats.groupCount }}</b></span>
          <span>必填 <b>{{ summary.stats.requiredCount }}</b></span>
          <span>已有值 <b>{{ summary.stats.prefilledCount }}</b></span>
        </div>

        <!-- P4.1：适配器 readCardMissing 附带的页面侧缺失信号（智联只读卡片值为 -- 的标签） -->
        <div v-if="summary.missingOnPage?.length" class="ar-warn">
          页面显示未填：{{ summary.missingOnPage.join('、') }}
        </div>

        <div v-if="typeChips.length" class="ar-chips">
          <span v-for="[type, n] in typeChips" :key="type" class="ar-chip">{{ type }} ×{{ n }}</span>
        </div>

        <div class="ar-list">
          <div v-for="f in summary.fields" :key="f.fieldId" class="ar-field">
            <div class="ar-field-line">
              <span class="ar-label" :title="`${f.fieldId} · 来源 ${f.labelSource}`">
                {{ f.label || '（未命名）' }}
                <i
                  v-if="f.control.required"
                  class="ar-req"
                  :class="{ 'ar-req-low': f.control.requiredConfidence === 'low' }"
                  :title="f.control.requiredConfidence === 'low' ? '红星/类名推断，低置信' : 'required/aria-required'"
                  >*</i
                >
              </span>
              <span class="ar-type">{{ f.control.type }}</span>
            </div>
            <div class="ar-field-sub">
              <span v-if="f.groupId" class="ar-tag ar-tag-group" :title="`重复组 ${f.groupId}`">{{ f.groupId }}</span>
              <span v-if="f.section" class="ar-tag">{{ f.section }}</span>
              <span v-if="f.current_value" class="ar-value">已填：{{ previewValue(f.current_value) }}</span>
              <span v-else class="ar-empty">空</span>
            </div>
          </div>
        </div>

        <footer class="ar-foot ar-foot-actions">
          <button
            class="ar-btn ar-btn-primary"
            type="button"
            :disabled="resolving || loading || (summary?.stats.fieldCount ?? 0) === 0"
            :title="matchBtnTitle"
            @click="startResolve"
          >
            {{ resolving ? '匹配中…' : '开始智能匹配' }}
          </button>
          <span class="ar-foot-note">不自动提交 · 已有值默认保护</span>
        </footer>
      </template>

      <!-- ② 思考：匹配预览 -->
      <template v-else-if="view === 'plan' && resolve">
        <div class="ar-meta">
          使用档案 <b>{{ profileName }}</b>
          <span v-if="expiresText" class="ar-time">方案 {{ expiresText }} 前有效</span>
        </div>

        <div class="ar-stats">
          <span class="ar-stat-ok">可填 <b>{{ grouped.resolved.length }}</b></span>
          <span class="ar-stat-warn">缺失 <b>{{ grouped.missing.length }}</b></span>
          <span class="ar-stat-warn">歧义 <b>{{ grouped.ambiguous.length }}</b></span>
          <span>不支持 <b>{{ grouped.unsupported.length }}</b></span>
        </div>

        <template v-if="resolve.warnings.length">
          <div v-for="w in resolve.warnings" :key="w" class="ar-warn">{{ w }}</div>
        </template>

        <div class="ar-list">
          <!-- P2.3：重复组绑定区（页面组 ↔ 资料记录，默认后端建议，可改后重新匹配） -->
          <div v-if="bindingRows.length" class="ar-bind">
            <div class="ar-sec-title">重复组绑定</div>
            <div v-for="row in bindingRows" :key="row.groupId" class="ar-bind-row">
              <span class="ar-bind-label">第 {{ row.index }} 组</span>
              <select v-model="bindings[row.groupId]" class="ar-select" @change="onBindingChange">
                <option value="">未绑定（用默认记录）</option>
                <option v-for="opt in row.options" :key="opt.id" :value="opt.id">
                  {{ opt.label }}{{ row.suggested && opt.id === row.suggested.record_id ? '（建议）' : '' }}
                </option>
              </select>
              <span
                v-if="bindings[row.groupId] && row.suggested && bindings[row.groupId] !== row.suggested.record_id"
                class="ar-tag ar-tag-dirty"
                >已调整</span
              >
            </div>
            <div v-if="bindingRows.some((r) => r.suggested)" class="ar-bind-basis">
              建议依据：<span :title="bindingRows.map((r) => r.suggested?.match_basis).filter(Boolean).join('；')">{{
                bindingRows
                  .map((r) => `第 ${r.index} 组 ${r.suggested ? recordLabel(r.suggested.record_id) : ''}`)
                  .join('、')
              }}</span>
            </div>
          </div>

          <!-- resolved：逐项可取消勾选；已有值勾选=覆盖 -->
          <div v-for="item in grouped.resolved" :key="item.field_id" class="ar-field ar-plan-item">
            <label class="ar-check">
              <input v-model="checked[item.field_id]" type="checkbox" @change="onResolvedCheck(item.field_id, $event)" />
              <span class="ar-label" :title="item.source?.field_key">
                {{ fieldOf(item.field_id)?.label || '（未命名）' }}
                <i v-if="fieldOf(item.field_id)?.current_value" class="ar-tag ar-tag-override">覆盖</i>
              </span>
              <span class="ar-plan-value">{{ displayValue(item) }}</span>
            </label>
            <div class="ar-field-sub">
              <span class="ar-tag">{{ methodText(item.source?.match_method ?? '') }}</span>
              <span class="ar-tag">{{ item.source?.field_key }}</span>
              <span v-if="item.source?.record_id" class="ar-tag" :title="item.source.record_id">
                {{ recordLabel(item.source.record_id) }}
              </span>
              <span
                class="ar-tag"
                :class="{ 'ar-tag-low': item.confidence !== 'high' }"
                :title="item.source?.reason"
                >{{ item.confidence === 'high' ? '高置信' : item.confidence === 'medium' ? '中置信' : '低置信' }}</span
              >
            </div>
          </div>

          <!-- missing：现场补录（仅本次 / 存到资料） -->
          <div v-for="item in grouped.missing" :key="item.field_id" class="ar-field ar-plan-item">
            <div class="ar-field-line">
              <span class="ar-label">{{ fieldOf(item.field_id)?.label || item.field_id }}</span>
              <span class="ar-type">缺失</span>
            </div>
            <div class="ar-field-sub">
              <span class="ar-tag ar-tag-low">{{ item.missing_field_key ?? '未匹配' }}</span>
              <span class="ar-miss-reason">{{ item.reason }}</span>
              <span v-if="pendingRematch.includes(item.field_id)" class="ar-tag ar-tag-dirty">待重新匹配</span>
              <span
                v-else-if="(missingSaveMode[item.field_id] ?? 'once') === 'profile' && (missingInput[item.field_id] ?? '').trim()"
                class="ar-tag ar-tag-dirty"
                >将存到资料</span
              >
            </div>
            <div class="ar-missing-edit">
              <input
                v-model="missingInput[item.field_id]"
                class="ar-input"
                type="text"
                :placeholder="item.missing_field_key ? '现场补录' : '未匹配到字段目录，仅本次填写'"
              />
              <label v-if="item.missing_field_key && item.prompt_to_profile !== false" class="ar-radio">
                <input v-model="missingSaveMode[item.field_id]" type="radio" value="once" />
                仅本次
              </label>
              <label v-if="item.missing_field_key && item.prompt_to_profile !== false" class="ar-radio">
                <input v-model="missingSaveMode[item.field_id]" type="radio" value="profile" />
                存到资料
              </label>
            </div>
          </div>

          <!-- ambiguous：候选单选，选中后需重新匹配 -->
          <div v-for="item in grouped.ambiguous" :key="item.field_id" class="ar-field ar-plan-item">
            <div class="ar-field-line">
              <span class="ar-label">{{ fieldOf(item.field_id)?.label || item.field_id }}</span>
              <span class="ar-type">歧义</span>
            </div>
            <div class="ar-field-sub">
              <span class="ar-miss-reason">{{ item.reason }}</span>
              <span v-if="pendingRematch.includes(item.field_id)" class="ar-tag ar-tag-dirty">待重新匹配</span>
            </div>
            <div class="ar-radios">
              <label v-for="c in item.candidates ?? []" :key="c.field_key" class="ar-radio">
                <input
                  v-model="chosenCandidate[item.field_id]"
                  type="radio"
                  :value="c.field_key"
                  @change="onChooseCandidate(item.field_id)"
                />
                <code>{{ c.field_key }}</code>
                <span v-if="c.value">（{{ String(c.value.value) }}）</span>
              </label>
            </div>
          </div>

          <!-- unsupported -->
          <div v-for="item in grouped.unsupported" :key="item.field_id" class="ar-field ar-plan-item">
            <div class="ar-field-line">
              <span class="ar-label">{{ fieldOf(item.field_id)?.label || item.field_id }}</span>
              <span class="ar-type">不支持</span>
            </div>
            <div class="ar-field-sub"><span class="ar-miss-reason">{{ item.reason }}</span></div>
          </div>
        </div>

        <footer class="ar-foot ar-foot-actions">
          <button class="ar-btn" type="button" @click="backToParse">返回解析</button>
          <button
            class="ar-btn"
            type="button"
            :disabled="resolving"
            :title="needRematch ? '有绑定/歧义/补录变更，重新匹配后生效' : '无待重新匹配的变更'"
            @click="rematch"
          >
            {{ resolving ? '匹配中…' : needRematch ? '重新匹配 ●' : '重新匹配' }}
          </button>
          <button
            class="ar-btn ar-btn-primary"
            type="button"
            :disabled="filling || fillCount === 0"
            @click="confirmFill"
          >
            {{ filling ? '填充中…' : `确认填充（${fillCount}）` }}
          </button>
        </footer>
      </template>

      <!-- ③ 报告 -->
      <template v-else-if="view === 'report'">
        <div class="ar-stats">
          <span class="ar-stat-ok">已填 <b>{{ reportStats.filled ?? countBy(fillItems, 'filled') }}</b></span>
          <span>跳过 <b>{{ reportStats.skipped ?? countBy(fillItems, 'skipped') }}</b></span>
          <span class="ar-stat-warn">失败 <b>{{ reportStats.failed ?? countBy(fillItems, 'failed') }}</b></span>
          <span>过期 <b>{{ reportStats.stale ?? countBy(fillItems, 'stale') }}</b></span>
        </div>

        <div class="ar-list">
          <div v-for="item in fillItems" :key="item.field_id" class="ar-field">
            <div class="ar-field-line">
              <span class="ar-label">
                <i class="ar-dot" :class="`ar-dot-${item.status}`" />
                {{ fieldOf(item.field_id)?.label || item.field_id }}
              </span>
              <span class="ar-type">{{ item.status }}</span>
            </div>
            <div class="ar-field-sub">
              <span class="ar-miss-reason">{{ statusText(item) }}</span>
              <span v-if="sourceText(item)" class="ar-tag">{{ sourceText(item) }}</span>
            </div>
          </div>
        </div>

        <div v-if="pageSaveState !== 'idle'" class="ar-save-status" :class="'ar-save-' + pageSaveState">
          <template v-if="pageSaveState === 'saving'">⏳ 正在自动保存页面…</template>
          <template v-else-if="pageSaveState === 'saved'">✅ 已自动保存（页面已退回只读态）</template>
          <template v-else-if="pageSaveState === 'unsupported'">ℹ {{ pageSaveMsg || '该站点暂不支持自动保存，请手动点保存' }}</template>
          <template v-else>⚠ 自动保存未成功：{{ pageSaveMsg || '请检查必填项后手动点保存' }}</template>
        </div>

        <footer class="ar-foot">
          <span class="ar-foot-note">执行摘要已上报（不自动提交表单 · 投递永不自动）</span>
          <button class="ar-btn ar-btn-primary" type="button" @click="backToParse">返回解析</button>
        </footer>
      </template>

      <div v-else class="ar-loading">{{ loading ? '正在解析…' : '暂无数据' }}</div>
    </div>
  </div>
</template>
