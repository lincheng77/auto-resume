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
// 未授权态只显示授权引导，不透出功能。全程无自动提交。

import { computed, onMounted, ref } from 'vue';
import { requestBackground, requestParse } from '../messaging';
import { valueToInputString } from '../fill/executor';
import { clearFieldMarks, setMarks } from '../parser/marks';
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
/** 用户改过绑定/有字段待重新匹配 → 需点「重新匹配」 */
const bindingsDirty = ref(false);
/** 待重新匹配的 field_id（ambiguous 已选 / missing 已存资料） */
const pendingRematch = ref<string[]>([]);
/** AR_RESOLVE 回传的资料记录摘要（绑定下拉选项） */
const records = ref<RecordSummary[]>([]);
/** P4.5 页面可视化标记显示态（pipeline-spec §4.3 生命周期：面板提供「显示/隐藏标记」开关；
 *  面板与 content 同一 JS 上下文（mountPanel 同 bundle），直接调 marks.ts 不走消息链路） */
const marksOn = ref(true);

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
  bindingsDirty.value = false;
  pendingRematch.value = [];
  missingInput.value = {};
  missingSaveMode.value = {};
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

function toggle(): void {
  open.value = !open.value;
  if (open.value && !summary.value && !error.value && !needAuth.value) void load(false);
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
  bindingsDirty.value = false;
  pendingRematch.value = [];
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

/** 应用一次 resolve 响应（首轮或二次）：重置计划态，绑定保留用户已设值 */
function applyResolve(res: { resolve: FillResolveResponse; profileId: string; records?: RecordSummary[] }): void {
  resolve.value = res.resolve;
  profileId.value = res.profileId;
  if (res.records) records.value = res.records;
  checked.value = {};
  missingInput.value = {};
  missingSaveMode.value = {};
  chosenCandidate.value = {};
  pendingRematch.value = [];
  bindingsDirty.value = false;
  for (const item of res.resolve.results) {
    if (item.status !== 'resolved' || !item.value) continue;
    const field = fieldOf(item.field_id);
    // 已有值默认保护（不勾选=跳过；勾选=覆盖），空字段默认填写
    checked.value[item.field_id] = !(field?.current_value ?? '');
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
}

async function startResolve(): Promise<void> {
  if (!summary.value) return;
  resolving.value = true;
  error.value = null;
  bindings.value = {}; // 全新一轮：绑定从建议重新开始
  try {
    const res = await requestBackground({ type: 'AR_RESOLVE', summary: summary.value });
    if (!res.ok) {
      if (!handleAuthError(res.code)) error.value = res.error;
      return;
    }
    if ('resolve' in res) applyResolve(res);
  } finally {
    resolving.value = false;
  }
}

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

const bindingRows = computed<BindingRow[]>(() => {
  const rows: BindingRow[] = [];
  const all = resolve.value?.group_bindings ?? [];
  groupOrder.value.forEach((gid, i) => {
    const suggested = all.find((b) => b.group_id === gid) ?? null;
    const section = groupSectionOf(gid);
    if (!section && !suggested) return; // 非记录区段组（如基本信息组）不出现绑定下拉
    const inSection = section ? records.value.filter((r) => r.section === section) : [];
    const sorted = [...inSection].sort((a, b) => a.sort_order - b.sort_order);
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
    // ambiguous 已选字段：二次请求 key_candidates=[所选 key]（协议 §4 多轮 resolve）
    const summary2: ParseSummary = {
      ...summary.value,
      fields: summary.value.fields.map((f) => {
        const chosen = chosenCandidate.value[f.fieldId];
        return chosen ? { ...f, keyCandidates: [chosen] } : f;
      }),
    };
    const cleanBindings = Object.fromEntries(Object.entries(bindings.value).filter(([, v]) => !!v));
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

/** P4.4：自动点页面「保 存」（仅平台适配器支持时；投递/预览仍绝不点击） */
async function autoSavePage(): Promise<void> {
  pageSaveState.value = 'saving';
  pageSaveMsg.value = '';
  try {
    const res = await requestBackground({ type: 'AR_SAVE_PAGE' });
    if (!res.ok) {
      pageSaveState.value = /不支持/.test(res.error) ? 'unsupported' : 'failed';
      pageSaveMsg.value = res.error;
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
    .filter(([, on]) => on)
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
    if (!checked.value[item.field_id]) continue;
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
      if (!handleAuthError(res.code)) error.value = res.error;
      return;
    }
    if ('report' in res) {
      fillItems.value = res.items;
      reportStats.value = res.report?.stats ?? {};
      view.value = 'report';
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
    a.download = `parse-${new URL(summary.value.url).hostname}-${stamp}.yaml`;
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
      void load(false);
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
            @click="load(true)"
          >
            {{ loading ? '解析中…' : '重新解析' }}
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

      <div v-if="error" class="ar-error">{{ error }}</div>

      <!-- 未授权态：只显示授权引导 -->
      <div v-if="needAuth" class="ar-auth">
        <p class="ar-auth-title">先连接资料中心</p>
        <p class="ar-auth-sub">授权后插件才能读取你的资料档案并预览匹配结果。登录管理站后点击连接。</p>
        <button class="ar-btn ar-btn-primary" type="button" :disabled="connecting" @click="connect">
          {{ connecting ? '等待授权窗口…' : '连接资料中心' }}
        </button>
        <p class="ar-auth-hint">连接地址 127.0.0.1:8320 · 授权码一次性，60 秒内有效</p>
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
            :disabled="resolving"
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
              <input v-model="checked[item.field_id]" type="checkbox" />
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
