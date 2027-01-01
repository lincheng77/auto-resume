<script setup lang="ts">
// 浮窗打开只展示入口；用户选择按步骤或自动化后才启动解析 → 思考 → 执行。
// 智联的导航、编辑、添加及保存由适配层处理，字段决策与回读复用规则循环。
// 旧手动诊断工具保留在详情入口，不参与正常启动流程。

import { computed, onUnmounted, ref, watch } from 'vue';
import { version as extensionVersion } from '../../package.json';
import { requestBackground, requestParse } from '../messaging';
import { getAdapter } from '../adapters';
import { isBossCampus } from '../adapters/boss-campus';
import { BOSS_ADAPTER_ID } from '../adapters/boss-campus-rules';
import BossCampusPanel from './BossCampusPanel.vue';
import { checkJob51Education, isJob51, job51Modules, job51StillCurrent, parseJob51, visitJob51, type Job51Action, type Job51Module } from '../adapters/job51';
import Job51Panel from './Job51Panel.vue';
import { job51SaveCheck } from '../adapters/job51-switch';
import Job51Assist from './Job51Assist.vue';
import { reviewable, storeMapping, type Mapping } from './assist';
import { isPracticeForm, practiceSources, isEvaluationForm, job51LanguageBindings, isParentForm, job51MemberMatch, job51ParentBindings, validJob51Bindings, type Job51Bindings } from '../adapters/job51-scope';
import { computeStats } from '../parser/generic';
import {
  collectEditEntries,
  countVisibleControls, // T44b：预选记录开表单后等可见控件数稳定（与 enterEdit 稳定窗口同款）
  findSectionItems,
  findAddEntryButton,
  findUnsavedJumpPromptClose, // T31：站点「跳转提示：当前模块还未保存」弹窗的仅-Close 关闭入口
  getActiveSectionName,
  hasEditForm, // T20g：autoAdd 取消门槛改用「可见编辑表单」信号（isEditing 在多卡分区失真）；T31 cancelEdit / T34 空区引导同款
  isSingleValueOnlyPartition, // T22：单值字段分区护栏（纯函数内核在适配器，drivers-unit 单测）
  lookupSection,
} from '../adapters/zhaopin-campus';
import { valueToInputString } from '../fill/executor';
import { clearFieldMarks, setMarks } from '../parser/marks';
import { beginStep, failStep, finishStep, pipeline, rebeginStep, resetPipeline, type StepId } from './progress';
import { buildRematchFields } from './rematch';
import type {
  BackgroundRequest,
  BackgroundResponse,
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
import {
  computeOccupiedRecordIds,
  findCardIndexForRecord, // T44b：预选记录在页面的只读卡定位（有卡→编辑，无卡→添加）
  sectionHaveCounts, // T36：分区既有条目计数（只读卡占用∪编辑绑定按 record ID 去重 + 未绑定非空组保守计）
  sequentialBindingAssignments,
  suggestIdentityBindings,
  suggestRemainingBinding,
  type IdentitySuggestion,
} from './identityBinding';
import { summaryToYaml } from './yaml';
import catalogLite from './catalog-lite.json';
import { activateRun, stopRun, isRunActive, runAutonomous, resolveExpiry } from './autonomous';
import { matchesConfirmedRecord, requiresRecordBinding, type FormDecision } from './decision';
import { verifySavedCard } from './savedCard';
import { educationCardDecision, educationCompatible, educationIdentity, schoolNames } from '../education';
import { bindPendingRecord, selectPendingRecord } from './identityBinding';

type View = 'parse' | 'plan' | 'report';

const candidateLabels = new Map(catalogLite.fields.map(f => [f.key, f.label]));
const open = ref(false);
const autonomousRunning = ref(false);
const autonomousMessage = ref('');
const autonomousPlan = ref<FormDecision | null>(null);
let autonomousId: string | null = null;
const runMode = ref<'guided' | 'automatic' | null>(null);
const guidedStep = ref<'idle' | 'identify' | 'section' | 'parse' | 'execute' | 'done'>('idle');
/** 分步会话：一个大项跑完后保持会话（锁住两个开始入口），直到退出分步/切换档案 */
const sectionSession = ref(false);
/** 下一个大项切换进行中 */
const sectionSwitching = ref(false);
let sectionWatchTimer: ReturnType<typeof setInterval> | null = null;
const runSection = ref('');
let continueStep: ((proceed: boolean) => void) | null = null;
let contextTimer: ReturnType<typeof setInterval> | null = null;

function waitForStep(): Promise<boolean> {
  return new Promise((accept) => { continueStep = accept; });
}

function advanceGuided(): void {
  const accept = continueStep;
  continueStep = null;
  accept?.(true);
}

function clearRunView(): void {
  summary.value = null;
  resolve.value = null;
  bindings.value = {};
  identityBases.value = {};
  checked.value = {};
  fillItems.value = [];
  reportStats.value = {};
  autonomousPlan.value = null;
  // 字段 id 按文档序自增：重新解析/切大项后旧 id 可能指向别的字段——补录输入/候选裁决一并作废
  missingInput.value = {};
  missingSaveMode.value = {};
  chosenCandidate.value = {};
  pendingRematch.value = [];
  clearFieldMarks(document);
  resetPipeline();
}

function resetStart(): void {
  if (autonomousRunning.value) return;
  clearRunView();
  userUnchecked.value = {};
  runMode.value = null;
  guidedStep.value = 'idle';
  autonomousMessage.value = '';
  error.value = null;
  pageSaveState.value = 'idle';
  sectionSession.value = false; // 分步会话随整体复位结束（切档案/退出等）
  pendingSectionBinding.value = null; // T45：解析前预选随会话结束复位（防跨会话/跨大项串用）
  mappedUnknownKeys.value = {}; // T48：字段指定随会话结束清空
  stopSectionWatch();
}

/** 大项观察器（2026-11-30 用户需求）：会话期间轮询页面激活大项——手动在页面切换大项时，
 *  插件同样感知并复位方案，与「下一个大项」按钮走同一复位路径。 */
function startSectionWatch(): void {
  stopSectionWatch();
  sectionWatchTimer = setInterval(() => {
    if (!sectionSession.value || autonomousRunning.value || sectionSwitching.value) return;
    if (guidedStep.value !== 'section' && guidedStep.value !== 'done') return;
    const name = getActiveSectionName(document);
    if (name && name !== runSection.value) {
      resetSectionSession(name, `检测到大项已切换为「${name}」，点击解析继续`);
    }
  }, 800);
}

function stopSectionWatch(): void {
  if (sectionWatchTimer) {
    clearInterval(sectionWatchTimer);
    sectionWatchTimer = null;
  }
}

/** 会话内复位：保留分步模式与会话状态，仅清上一大项的方案与结果，等待下一次解析 */
function resetSectionSession(newSection: string | null, message: string): void {
  clearRunView();
  userUnchecked.value = {};
  view.value = 'parse'; // 数据已清，回到解析视图；详情区随 showDetailsArea 隐藏空态
  runSection.value = newSection || '';
  guidedStep.value = 'section';
  sectionSwitching.value = false;
  pendingSectionBinding.value = null; // 新大项重新选择
  mappedUnknownKeys.value = {}; // T48：字段指定只在本大项内有效
  autonomousMessage.value = message;
}

/** 退出分步会话：回到两个开始入口 */
function exitSectionSession(): void {
  resetStart();
  autonomousMessage.value = '已结束本轮分步；可重新选择开始方式';
}

/** 上一个/下一个大项（2026-11-30 用户需求）：适配器切换到分区列表相邻项，成功后复位并等待解析 */
async function goSection(dir: 1 | -1): Promise<void> {
  if (sectionSwitching.value || autonomousRunning.value) return;
  const adapter = getAdapter();
  if (adapter.id !== 'zhaopin-campus' || !adapter.enterSection) {
    autonomousMessage.value = '当前页面不支持适配器切换大项，请在页面手动切换';
    return;
  }
  const items = findSectionItems(document);
  const current = getActiveSectionName(document);
  const strip = (text: string): string => (text || '').replace(/[\s*]/g, '').replace(/(未完成|已完成|✓|√)/g, '');
  const idx = items.findIndex((item) => {
    const label = strip(item.getAttribute('data-section') || item.textContent || '');
    return !!current && (label === current || label.includes(current) || current.includes(label));
  });
  const target = idx + dir;
  if (idx < 0 || target < 0 || target >= items.length) {
    autonomousMessage.value = dir === 1 ? '已是最后一个大项；如需处理其他大项请在页面手动切换' : '已是第一个大项';
    return;
  }
  const nextLabel = strip(items[target]?.getAttribute('data-section') || items[target]?.textContent || '');
  sectionSwitching.value = true;
  autonomousMessage.value = `正在切换到「${nextLabel}」…`;
  try {
    await adapter.enterSection(target);
  } catch (e) {
    sectionSwitching.value = false;
    autonomousMessage.value = `切换失败：${e instanceof Error ? e.message : String(e)}`;
    return;
  }
  const deadline = Date.now() + 6000;
  let name: string | null = null;
  while (Date.now() < deadline) {
    name = getActiveSectionName(document);
    if (name && name !== current) break;
    await sleep(100);
  }
  sectionSwitching.value = false;
  if (!name || name === current) {
    autonomousMessage.value = '大项切换未生效，请在页面手动切换；切换后插件会自动识别';
    return;
  }
  resetSectionSession(name, `已切换到「${name}」，点击解析继续；覆盖项可勾选后「确认填充」`);
}

function goNextSection(): Promise<void> {
  return goSection(1);
}

function goPrevSection(): Promise<void> {
  return goSection(-1);
}

/** 会话手动「添加(新加)」：点页面添加入口开一张新空表单（用户主动）；开表单后点「解析」自动填写 */
function hasOpenEditForm(): boolean {
  return hasEditForm(document);
}

async function manualAddEntry(): Promise<void> {
  if (autonomousRunning.value || sectionSwitching.value || filling.value || resolving.value) return;
  const adapter = getAdapter();
  if (adapter.id !== 'zhaopin-campus') {
    autonomousMessage.value = '当前页面不支持适配器添加';
    return;
  }
  if (hasEditForm(document)) {
    autonomousMessage.value = '页面已有打开的表单：点「解析」自动填写，填完点「保存(添加)」提交';
    return;
  }
  const btn = findAddEntryButton(document);
  if (!btn) {
    autonomousMessage.value = '未找到「添加」入口';
    return;
  }
  sectionSwitching.value = true;
  try {
    tapAddButton(btn);
    await sleep(EMPTY_SECTION_SETTLE_MS);
    autonomousMessage.value = hasEditForm(document)
      ? '已打开新表单：点「解析」自动填写，填完点「保存(添加)」提交'
      : '已点击添加，但表单未出现；可再点一次或手动处理';
  } finally {
    sectionSwitching.value = false;
  }
}

/** T44b（2026-12-01）：按解析前选定的记录打开表单（页面当前无打开表单时）。
 *  页面有该记录的只读卡（findCardIndexForRecord：label+日期认领，与占用判定同语义）→ 点那张卡的「编辑」；
 *  没有 → 点「添加」开新表单；两者皆无返回 false（调用方放弃预选）。
 *  点后等表单出现、可见控件数连续两次采样一致（与适配器 enterEdit 稳定窗口同款）——随后 AR_PARSE_RUN
 *  里 enterEdit 见表单已开直接复用，不再点任何按钮。 */
async function openFormForRecord(record: RecordSummary): Promise<boolean> {
  const entries = collectEditEntries(document);
  if (hasEditForm(document)) return true;
  const texts = entries.map(e => e.cardText);
  const decision = record.section === 'education' ? educationCardDecision(texts, record, records.value) : null;
  if (decision?.action === 'review') throw new Error('已有教育卡片归属不明确，请在网页编辑对应记录。本次未添加。');
  const cardIndex = decision?.index ?? findCardIndexForRecord(texts, record);
  const target = cardIndex >= 0 ? entries[cardIndex]!.btn : findAddEntryButton(document);
  if (!target) return false;
  tapAddButton(target); // 点击目标=该记录卡片的「编辑」或页面「添加」；均为非提交类按钮（红线只禁保存/投递/预览）
  const deadline = Date.now() + EMPTY_SECTION_SETTLE_MS + 3000;
  while (!hasEditForm(document) && Date.now() < deadline) await sleep(300);
  if (!hasEditForm(document)) throw new Error(`点击「${cardIndex >= 0 ? '编辑' : '添加'}」后表单未出现`);
  let previous = -1;
  const stableDeadline = Date.now() + 3000;
  while (Date.now() < stableDeadline) {
    const controls = countVisibleControls(document);
    if (controls > 0 && controls === previous) break;
    previous = controls;
    await sleep(150);
  }
  return true;
}

/** 会话手动「保存(添加)」：提交当前编辑态表单（编辑已有=保 存 / 新增=添 加），随后确认退出编辑态 */
async function manualSaveForm(): Promise<void> {
  if (autonomousRunning.value || sectionSwitching.value || filling.value || resolving.value) return;
  const adapter = getAdapter();
  if (adapter.id !== 'zhaopin-campus' || !adapter.saveForm) {
    autonomousMessage.value = '当前页面不支持适配器保存';
    return;
  }
  if (!hasEditForm(document)) {
    autonomousMessage.value = '页面没有打开的表单可保存';
    return;
  }
  sectionSwitching.value = true;
  pageSaveState.value = 'saving';
  try {
    await adapter.saveForm();
    pageSaveState.value = 'saved';
    autonomousMessage.value = '表单已提交保存；可解析下一个，或切换大项';
  } catch (e) {
    pageSaveState.value = 'failed';
    autonomousMessage.value = `保存失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    sectionSwitching.value = false;
  }
}

function stopAutonomous(): void {
  if (autonomousId) stopRun(autonomousId);
  continueStep?.(false);
  continueStep = null;
  autonomousMessage.value = '已请求停止；当前字段完成后不再继续，页面可能有未保存修改';
}

/** 分步模式大项判定：分区名经 lookupSection 落在 basics 候选，且名字本身指个人信息/基本信息
 *  （排除「自我评价」这类同样映射 basics 但语义不同的分区；银联模板分区名为「个人基本信息」）。 */
function isBasicsSectionName(name: string | null): boolean {
  if (!name) return false;
  if (!lookupSection(name)?.sections?.includes('basics')) return false;
  return /个人信息|基本信息/.test(name);
}

/** T38：请求级 section_scope——发送 resolve 前实时读页面激活大项；个人信息等 basics 分区
 *  表单携带 'basics'，供 resolver 消解跨区段同名标签（如「毕业时间」）。所有 AR_RESOLVE
 *  发送路径（分步运行/手动解析/重新匹配）统一走这里，避免部分路径漏带。 */
function currentSectionScope(): string | null {
  if (summary.value?.job51) return summary.value.job51.section;
  return isBasicsSectionName(getActiveSectionName(document)) ? 'basics' : null;
}

/** T44（2026-11-30 用户需求）：解析前预绑定——分步会话里为当前表单指定记录；resolve 时应用到首个组，
 *  覆盖身份/顺序建议。切换大项/退出会话即复位。
 *  T45（2026-12-01 用户决策）：① 绑定 UI 只保留解析按钮下方这一处，解析前即可选、解析后常驻；
 *  ② 改选只重新匹配（AR_RESOLVE），绝不触发取消/添加/重新解析；③ 解析前选定的记录决定开哪张表单。 */
const pendingSectionBinding = ref<string | null>(null);

/** 当前大项的可选记录：多区段合并分区按映射区段序、区段内 sort_order（顺序稳定，不随建议跳动）；
 *  多区段时 label 加「（区段名）」后缀（与 bindingRows 同款）。basics/intention 单值表单无绑定语义。 */
const prebindOptions = computed<RecordSummary[]>(() => {
  const mapping = runSection.value ? lookupSection(runSection.value) : null;
  if (!mapping || mapping.sections.length === 0) return [];
  if (mapping.sections.every((section) => NON_ENTRY_SECTIONS.has(section))) return [];
  const multi = mapping.sections.length > 1;
  const inPool = records.value.filter((r) => mapping.sections.includes(r.section));
  const labeled = multi ? inPool.map((r) => ({ ...r, label: `${r.label}（${r.section}）` })) : inPool;
  const rank = new Map(mapping.sections.map((section, idx) => [section, idx]));
  return [...labeled].sort(
    (a, b) => (rank.get(a.section) ?? 0) - (rank.get(b.section) ?? 0) || a.sort_order - b.sort_order,
  );
});
const sectionBindingUiVisible = computed(
  () => runMode.value === 'guided' && sectionSession.value && prebindOptions.value.length > 0,
);

/** 首组当前绑定的「建议依据」：用户改选后 identityBases 被清除 → 不再显示（即「已调整」） */
const prebindSuggestedId = computed<string>(() => {
  const g0 = groupOrder.value[0];
  return g0 && identityBases.value[g0] && bindings.value[g0] ? bindings.value[g0] : '';
});
const prebindBasis = computed(() => {
  const g0 = groupOrder.value[0];
  if (!sectionBindingUiVisible.value || !g0) return '';
  return identityBases.value[g0] && bindings.value[g0] ? `建议依据：${identityBases.value[g0]}` : '';
});

/** 绑定下拉双向绑定：解析前写入 pendingSectionBinding（解析时应用到首组，并决定开哪张表单）；
 *  解析后首组已存在，改选直接落到该组绑定并触发自动重匹配——只发 AR_RESOLVE，不解析页面、不动页面。
 *  改回「自动」= 重新采用插件的本地建议（身份/消除/顺序）。 */
const prebindModel = computed<string>({
  get() {
    const g0 = groupOrder.value[0];
    if (g0 && bindings.value[g0]) return bindings.value[g0];
    return pendingSectionBinding.value ?? '';
  },
  set(v: string) {
    pendingSectionBinding.value = v || null;
    const g0 = groupOrder.value[0];
    if (!g0) return; // 尚未解析：仅记录预选，等用户点解析
    if (v) {
      if (bindings.value[g0] === v) return;
      bindings.value[g0] = v;
    } else {
      const suggestion = deriveLocalBindingSuggestions()[g0];
      const target = suggestion?.recordId ?? '';
      if (bindings.value[g0] === target) return;
      bindings.value[g0] = target;
      if (suggestion) identityBases.value[g0] = suggestion.basis;
    }
    bindingsDirty.value = true; // 自动重匹配（仅匹配，不解析页面）
  },
});

async function startAutonomous(mode: 'guided' | 'automatic'): Promise<void> {
  if (isJob51()) return;
  if (autonomousRunning.value || loading.value || resolving.value || filling.value || autoAdding.value || guidingEmptySection || needAuth.value) return;
  if (contextTimer) clearInterval(contextTimer);
  contextTimer = null;
  const id = crypto.randomUUID();
  clearRunView();
  runMode.value = mode;
  guidedStep.value = mode === 'guided' ? 'identify' : 'execute';
  const context = { url: location.href, section: getActiveSectionName(document), profile: profileId.value };
  let sections = context.section ? lookupSection(context.section)?.sections ?? [] : [];
  const valid = () => isRunActive(id) && location.href === context.url &&
    getActiveSectionName(document) === context.section && profileId.value === context.profile;
  autonomousId = id;
  autonomousRunning.value = true;
  autonomousMessage.value = mode === 'guided' ? '正在识别站点与当前大项…' : '正在自主解析、判断和填写当前表单…';
  autonomousPlan.value = null;
  fillItems.value = [];
  pageSaveState.value = 'idle';
  error.value = null;
  resetPipeline();
  activateRun(id, () => location.href === context.url && profileId.value === context.profile);
  let pending: RecordSummary | null = null;
  let useInitialSummary = true;
  let planCheckedInit = false; // 自动化运行内只在首轮 decide 初始化面板勾选
  const writtenValues: string[] = [];
  let savedIdentity = '';
  let savedSchools: string[] = [];
  // 全新首轮（会话外）以个人信息为目标；会话内（下一个大项/解析当前大项）以当前大项为准
  const freshStart = !sectionSession.value;
  try {
    if (mode === 'guided') {
      const adapter = getAdapter();
      if (adapter.id !== 'zhaopin-campus') throw new Error('按步骤模式需识别到受支持的智联简历页面');
      // T41（2026-11-30 用户决策）：按步骤开始从页面当前大项直接开始，不再强制导航回个人信息；
      // 大项切换由用户手动或「下一个大项」完成，插件实时识别所处大项
      if (!context.section) throw new Error('未识别到当前大项（右侧分区列表），无法开始分步处理');
      if (location.href !== context.url) throw new Error('页面地址已变化，请重新开始');
      sections = lookupSection(context.section)?.sections ?? [];
    }

    runSection.value = context.section || '当前表单';
    activateRun(id, () => location.href === context.url && getActiveSectionName(document) === context.section && profileId.value === context.profile);
    contextTimer = setInterval(() => {
      if (location.href === context.url && getActiveSectionName(document) === context.section && profileId.value === context.profile) return;
      if (contextTimer) clearInterval(contextTimer);
      contextTimer = null;
      stopRun(id);
      continueStep?.(false);
      continueStep = null;
      clearRunView();
      autonomousMessage.value = '页面或档案已切换，旧方案已清除；请重新开始';
    }, 150);

    // T45：记录摘要在会话开始（等待解析点击之前）就加载——解析前的「重复组绑定」下拉靠它出选项
    const listed = await requestWithReconnect({ type: 'AR_LIST_RECORDS' }); // T49：登录过期自动重连后续接
    if (!listed.ok || !('records' in listed) || !Array.isArray(listed.records)) {
      throw new Error(!listed.ok ? listed.error : '无法读取当前档案记录');
    }
    if (!valid()) return;
    records.value = listed.records;

    if (mode === 'guided') {
      // 全新首轮：大项确认后暂停等待解析点击；会话内运行（下一个大项/解析当前大项）点击即确认，不再二次暂停
      if (freshStart) {
        guidedStep.value = 'section';
        // T45：分步会话从「等待点解析」起即生效——解析前就要能选重复组绑定（不等首轮运行结束）
        sectionSession.value = true;
        autonomousMessage.value = ''; // 暂停说明不再展示，解析按钮即入口
        if (!await waitForStep() || !valid()) return;
      }
      guidedStep.value = 'parse';
      autonomousMessage.value = '第二步：正在解析并自动填写安全项（覆盖项不自动写）…';
    }

    const parseInteractiveForm = async (): Promise<ParseSummary> => {
      const res = await requestBackground({ type: 'AR_PARSE_RUN' });
      if (!res.ok || !('summary' in res)) throw new Error(!res.ok ? res.error : '解析响应错误');
      if (!res.summary.fields.length) throw new Error('交互解析后仍未识别到可处理字段');
      summary.value = res.summary;
      return res.summary;
    };
    const parseSnapshot = async (): Promise<ParseSummary> => {
      const res = await requestBackground({ type: 'AR_PARSE_SNAPSHOT' });
      if (!res.ok || !('summary' in res)) throw new Error(!res.ok ? res.error : '解析响应错误');
      if (valid()) summary.value = res.summary;
      return res.summary;
    };
    const resolveForm = async (current: ParseSummary) => {
      summary.value = current;
      const identity = deriveLocalBindingSuggestions();
      if (pending) {
        const target = bindPendingRecord(current.fields, pending, records.value, sections);
        if (!Object.keys(target).length) throw new Error('新增表单与本轮目标记录无法重新核对，已停止');
        Object.assign(identity, target);
      }
      // T44：解析前指定的记录应用到首个组（身份/顺序建议让位）；记录不属于当前大项（会话/大项已变）则忽略
      const prebound = pendingSectionBinding.value
        ? records.value.find((r) => r.id === pendingSectionBinding.value && sections.includes(r.section)) ?? null
        : null;
      if (prebound) {
        const firstGid = groupOrder.value[0];
        if (prebound.section === 'education' && (groupOrder.value.length !== 1 ||
            !educationCompatible(educationIdentity(current.fields), prebound))) {
          throw new Error('已展开的学校、学历或日期与所选记录不一致。已保留表单，请核对后再解析。');
        }
        if (firstGid) identity[firstGid] = { recordId: prebound.id, basis: '解析前手动指定绑定' };
      }
      // T47 接续轮：沿用本表单上一轮已确认的绑定（刚被写入的同一张表单；运行中有值的组不做本地身份推导）
      for (const [gid, recordId] of Object.entries(continuation?.carriedBindings ?? {})) {
        if (recordId && groupOrder.value.includes(gid) && !identity[gid]) {
          identity[gid] = { recordId, basis: '沿用本表单已确认的绑定' };
        }
      }
      // 运行内沿用：同一张表单的后续轮次（已逐个写入值）本地推导不出绑定时，沿用本轮已确认的绑定
      //（bindings 在运行开始时清空，非空即本轮确认过）——不因重解析丢失决策依据；表单关闭由 parse 钩子拦截
      for (const gid of groupOrder.value) {
        if (!identity[gid] && bindings.value[gid]) {
          identity[gid] = { recordId: bindings.value[gid], basis: identityBases.value[gid] || '本轮已确认的绑定' };
        }
      }
      const nextBindings = Object.fromEntries(Object.entries(identity).map(([gid, suggestion]) => [gid, suggestion.recordId]));
      // T48：用户为未匹配标签指定的简历字段按字段签名带回（本大项内持续有效；重新解析后字段 id 已重排）
      const carried = Object.fromEntries(
        current.fields
          .map((f, i) => [f.fieldId, mappedUnknownKeys.value[fieldKeyOf(f, i, current.fields)] ?? ''] as const)
          .filter(([, key]) => !!key),
      );
      const request = Object.keys(carried).length ? { ...current, fields: buildRematchFields(current.fields, carried) } : current;
      rebeginStep('think', '匹配中…'); // 进度卡：智能匹配（分步运行由面板上报，content 只推进到标记）
      const res = await requestWithReconnect({ type: 'AR_RESOLVE', summary: request, bindings: nextBindings, sectionScope: currentSectionScope() }); // T49
      if (!res.ok || !('resolve' in res)) {
        const message = !res.ok ? res.error : '匹配响应错误';
        failStep('think', message);
        throw new Error(message);
      }
      if (res.profileId !== context.profile) throw new Error('资料档案已变化，已停止');
      if (Array.isArray(res.records)) records.value = res.records;
      pendingSectionBinding.value = null; // 已消费（后续轮次按已确认绑定走）
      if (valid()) {
        resolve.value = res.resolve;
        bindings.value = nextBindings;
        identityBases.value = Object.fromEntries(Object.entries(identity).map(([gid, suggestion]) => [gid, suggestion.basis]));
        view.value = 'plan';
        finishStep('think'); // → 时间线推进到「执行填写」
      }
      return { response: res.resolve, bindings: nextBindings, records: records.value };
    };

    if (mode === 'automatic' && getAdapter().id === 'zhaopin-campus' && !hasEditForm(document) && !collectEditEntries(document).length) {
      const mapping = context.section ? lookupSection(context.section) : null;
      if (!mapping || mapping.applicationLevel || !sections.length) throw new Error('当前大项没有可确认的编辑或新增路径');
      pending = selectPendingRecord(records.value, new Set(), sections);
      const button = findAddEntryButton(document);
      if (!pending || !button) throw new Error('没有待填记录或添加入口，未新增');
      tapAddButton(button);
      await sleep(EMPTY_SECTION_SETTLE_MS);
      if (!valid()) return;
      if (!hasEditForm(document)) throw new Error('添加后表单未出现，已停止');
    }

    // T44b：解析前选定了记录且页面无打开表单 → 按该记录开表单：页面有它的只读卡 → 点那张卡的「编辑」；
    // 没有 → 点「添加」开新表单（解析前的选择即新增意图）。两者皆无（无卡且无添加入口）→ 放弃预选，
    // 交给 enterEdit 默认路径，按页面实际表单匹配。
    if (mode === 'guided' && pendingSectionBinding.value && !hasEditForm(document)) {
      const target = records.value.find((r) => r.id === pendingSectionBinding.value && sections.includes(r.section)) ?? null;
      if (!target) throw new Error('预选记录已变化，请重新选择');
      if (!(await openFormForRecord(target))) {
        if (target.section === 'education') throw new Error('无法确定教育表单入口，请在网页展开对应记录');
        pendingSectionBinding.value = null;
        autonomousMessage.value = '预选记录在页面无对应卡片，也没有「添加」入口；已改按页面实际表单匹配';
      }
      if (!valid()) return;
    }

    // 一次交互解析内完成进入编辑、解析、能力探查和标记。
    const initialSummary = await parseInteractiveForm();
    if (!valid()) return;

    if (mode === 'guided') {
      // 分步模式到此为止（2026-12-01 用户决策：解析完成不得自动填写）——只做解析 + 匹配，页面一字未写。
      // 空字段且资料值明确 → 默认勾选；页面已有值 → 不勾选（覆盖需显式勾选）；点「确认填充」才写入并按门槛保存。
      const matched = await resolveForm(initialSummary);
      if (!valid()) return;
      checked.value = {};
      let overrideCount = 0;
      // T47 接续轮：只勾选「本轮新冒出」的空字段（上一轮已处理过的字段不再重复勾选）
      const keyById = new Map((summary.value?.fields ?? []).map((f, i, arr) => [f.fieldId, fieldKeyOf(f, i, arr)]));
      const eligible = (fieldId: string): boolean => !continuation || !continuation.knownKeys.has(keyById.get(fieldId) ?? '');
      for (const item of matched.response.results) {
        if (item.status === 'missing' && item.missing_field_key) missingSaveMode.value[item.field_id] = 'once';
        if (item.status !== 'resolved' || !item.value) continue;
        const hasValue = !!(fieldOf(item.field_id)?.current_value ?? '');
        if (hasValue) overrideCount += 1;
        checked.value[item.field_id] = !item.requires_confirmation && eligible(item.field_id) && !userUnchecked.value[item.field_id] && !hasValue;
      }
      const missingCount = matched.response.results.filter((item) => item.status === 'missing').length;
      const pendingCount = matched.response.results.filter((item) => item.status === 'ambiguous' || item.status === 'unsupported').length;
      // 进度卡：停在「执行填写」待办（不显示「匹配中」假进行态）；点「确认填充」后由 confirmFill 推进 act → idle
      failStep('act', `待确认填充 ${fillCount.value} 项`);
      autonomousMessage.value = [
        '解析完成：未写入页面',
        `已勾选可填 ${fillCount.value} 项`,
        overrideCount ? `覆盖 ${overrideCount} 项未勾选` : '',
        missingCount ? `缺失 ${missingCount} 项` : '',
        pendingCount ? `待处理 ${pendingCount} 项` : '',
      ]
        .filter(Boolean)
        .join('，') + '；点「确认填充」才写入并保存';
      return;
    }

    const result = await runAutonomous({
      valid,
      parse: async () => {
        if (useInitialSummary) {
          useInitialSummary = false;
          return initialSummary;
        }
        await sleep(200);
        if (!valid()) throw new Error('任务已停止或上下文改变');
        if (context.section && !hasEditForm(document)) throw new Error('当前编辑表单已关闭，停止自动处理，未打开其他记录');
        return parseSnapshot();
      },
      resolve: resolveForm,
      projectionKeys: isBasicsSectionName(context.section) ? new Set(['education.degree_cert_date']) : undefined,
      decide: (plan) => {
        autonomousPlan.value = plan;
        // 勾选只在首轮初始化：后续重匹配轮的 keep 方案不能清掉用户面板上的勾选状态
        if (!planCheckedInit) {
          checked.value = Object.fromEntries(plan.selected.map((fieldId) => [fieldId, true]));
          planCheckedInit = true;
        }
        autonomousMessage.value = `当前表单：待写 ${plan.selected.length} 项，保留 ${plan.items.filter((x) => x.action === 'keep').length} 项`;
      },
      execute: async (current, matched, plan) => {
        if (!valid()) return [];
        const values = Object.fromEntries(matched.response.results.filter((r) => plan.selected.includes(r.field_id) && r.value).map((r) => [r.field_id, executionValue(r)]));
        rebeginStep('act', `正在填写「${fieldOf(plan.selected[0])?.label ?? ''}」…`); // 进度卡：执行填写（逐字段）
        let res: Awaited<ReturnType<typeof requestBackground>>;
        try {
          res = await requestBackground({ type: 'AR_FILL', payload: {
            session_id: matched.response.session_id, run_id: id, form_revision: current.formRevision,
            selected: plan.selected, overrides: plan.overrides, values,
          } });
        } catch (e) {
          failStep('act', e instanceof Error ? e.message : String(e));
          throw e;
        }
        if (!res.ok || !('items' in res) || !Array.isArray(res.items)) {
          const message = !res.ok ? res.error : '填写响应错误';
          failStep('act', message);
          throw new Error(message);
        }
        if (valid()) {
          fillItems.value.push(...res.items);
          if (res.items.some((item) => item.status === 'filled' && item.verified)) {
            for (const value of Object.values(values)) writtenValues.push(valueToInputString(value));
            const recordIds = [...new Set(Object.values(matched.bindings))];
            if (recordIds.length === 1) {
              const rec = records.value.find(record => record.id === recordIds[0]);
              savedIdentity = rec?.label ?? '';
              savedSchools = rec ? schoolNames(rec) : [];
            }
          }
        }
        finishStep('act');
        return res.items;
      },
      save: async () => {
        if (!valid()) throw new Error('任务已停止，未保存');
        pageSaveState.value = 'saving';
        const res = await requestBackground({ type: 'AR_SAVE_PAGE', run_id: id });
        if (!res.ok) { pageSaveState.value = 'failed'; throw new Error(res.error); }
        if (!valid()) throw new Error('保存期间任务已停止，请核对页面');
        const cards = collectEditEntries(document).map((entry) => entry.cardText);
        if (!verifySavedCard(cards, { identity: savedIdentity, schoolNames: savedSchools, values: writtenValues })) {
          pageSaveState.value = 'failed';
          throw new Error('编辑态已退出，但只读卡身份或写入值未全部核对；不报告完成');
        }
        pageSaveState.value = 'saved';
      },
    });
    if (!valid()) {
      clearRunView();
      autonomousMessage.value = '任务已停止或页面上下文已改变，请重新开始；页面可能有未保存修改';
      return;
    }
    // 2026-11-30 用户决策：阻塞类汇总文案（「记录身份未确定：N 项未执行…展开处理说明…」）不再展示，
    // 未执行字段的原因在下方方案视图逐字段可见
    autonomousMessage.value = result.state === 'blocked'
      ? '部分字段未能自动处理，原因见下方方案视图对应字段；未执行、未保存'
      : result.reason;
    // 自动化模式收尾（分步模式不进入该循环）：阻塞时直接落方案视图，字段原因逐项可见；处理干净才落报告视图
    autonomousMessage.value = result.state === 'blocked'
      ? '部分字段未能自动处理，原因见下方方案视图对应字段；未执行、未保存'
      : result.reason;
    if (result.state === 'blocked') {
      view.value = 'plan';
    } else if (result.items.length) {
      view.value = 'report';
    }
    // 进度卡如实收尾：本轮没有执行填写（停在「执行填写」待办）时写明原因，不留「匹配中/正在填写」假进行态；
    // 执行过的轮次 execute 钩子已 finishStep('act') 回 idle（2 秒后自动收起）
    if (pipeline.step === 'act' && pipeline.busy) {
      failStep('act', result.state === 'blocked' ? '有字段待处理，未执行' : '无需填写');
    }
    reportStats.value = result.items.reduce<Record<string, number>>((out, item) => {
      out[item.status] = (out[item.status] ?? 0) + 1;
      return out;
    }, {});
  } catch (e) {
    autonomousMessage.value = valid() ? `已停止：${e instanceof Error ? e.message : String(e)}` : '任务已停止或页面上下文已改变';
  } finally {
    stopRun(id);
    continueStep = null;
    guidedStep.value = 'done';
    autonomousId = null;
    autonomousRunning.value = false;
    if (mode === 'guided') {
      // 分步会话：一个大项完成后保持（锁住开始入口），由「下一个大项」/「退出分步」推进或结束
      sectionSession.value = true;
      startSectionWatch();
    }
  }
}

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
/** T48：用户为「未匹配到资料字段的标签」指定的简历字段（字段签名 → key）。本大项内持续有效——
 *  重新匹配、再次解析、自动接续（字段 id 重排）后都保留；切换大项/退出会话才清空 */
const mappedUnknownKeys = ref<Record<string, string>>({});
/** 组绑定：groupId → recordId（'' = 未绑定，走后端默认记录） */
const bindings = ref<Record<string, string>>({});
/** T18c-①：面板本地身份预绑定的「建议依据」（groupId → 文案；后端建议恒空后的展示源） */
const identityBases = ref<Record<string, string>>({});
/** T18b-②：用户显式取消勾选的 field_id（本大项内持续有效——T12 自动续填轮不得
 *  重新勾起并写入用户明确不要的字段，事故：勾掉「职位」后被自动续填轮写入） */
const userUnchecked = ref<Record<string, boolean>>({});
/** 绑定或字段映射有变化时等待自动重匹配 */
const bindingsDirty = ref(false);
/** 待重新匹配的 field_id（歧义裁决或新指定的字段） */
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
/** T34 空区引导独立锁：guideEmptySectionAdd 进行中（双击/自动链并发不重复点「添加」开多张空表单） */
let guidingEmptySection = false;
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
    profileId.value = res.profileId ?? (profiles.value.some(p => p.id === profileId.value) ? profileId.value : null);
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

/** 登录过期自动重连（T49，2026-12-13 用户决策：「提示扩展令牌失效就直接跳转登录」）。
 *  任一路径收到 AUTH_EXPIRED / NOT_CONNECTED 都自动发起连接流程——打开授权页（管理端网页登录过期时先登录，
 *  再点一次「批准连接」），完成后授权页自动关闭、回到本页。single-flight：并发的多个失败请求只开一次授权页；
 *  用户正手动连接时不重复开。成功返回 true；用户关掉授权页/超时返回 false（授权块保留「连接资料中心」可手动重试）。 */
let reconnecting: Promise<boolean> | null = null;
/** true = 本次连接由登录过期触发（授权块换文案，区别于首次连接） */
const relogin = ref(false);

function reconnect(): Promise<boolean> {
  if (reconnecting) return reconnecting;
  if (connecting.value) return Promise.resolve(false);
  relogin.value = true;
  authState.value = { connected: false, exp: null }; // 面板立即切到授权块，显示「等待你在授权页完成登录与批准…」
  connecting.value = true;
  error.value = null;
  reconnecting = (async (): Promise<boolean> => {
    try {
      const res = await requestBackground({ type: 'AR_CONNECT' });
      if (!res.ok) {
        error.value = `连接失败：${res.error}`;
        return false;
      }
      if (!('state' in res)) {
        error.value = '连接响应异常，请重试';
        return false;
      }
      authState.value = { connected: res.state.connected, exp: res.state.exp };
      await loadProfiles();
      return true;
    } finally {
      connecting.value = false;
      reconnecting = null;
    }
  })();
  return reconnecting;
}

/** 登录过期自动续接：只读/幂等请求（列记录、匹配、列档案、选档案）失败于 AUTH_EXPIRED / NOT_CONNECTED 时，
 *  自动重连一次再重试同一请求；其余结果原样返回（重连失败则返回首次失败结果，调用方按原逻辑处理）。
 *  写入类请求（填写、存到资料）不走这里——重连后由用户再点一次。 */
async function requestWithReconnect(msg: BackgroundRequest): Promise<BackgroundResponse> {
  const first = await requestBackground(msg);
  if (first.ok || (first.code !== 'AUTH_EXPIRED' && first.code !== 'NOT_CONNECTED')) return first;
  return (await reconnect()) ? requestBackground(msg) : first;
}

/** 当前档案展示名（下拉选项里的名称；列表没拿到时退化为 id 前 8 位） */
const profileName = computed(
  () => profiles.value.find((p) => p.id === profileId.value)?.name ?? (profileId.value ? profileId.value.slice(0, 8) : '?'),
);

/** 切换档案：记住选择 → 清空匹配态 → 回解析视图；已有解析结果则自动重新匹配，立即看到新档案的值 */
async function onSwitchProfile(e: Event): Promise<void> {
  if (autonomousRunning.value || skillBatchBusy.value || bossBusy.value) return;
  const id = (e.target as HTMLSelectElement).value;
  if (!id || id === profileId.value) return;
  const res = await requestWithReconnect({ type: 'AR_SELECT_PROFILE', payload: { profileId: id } }); // T49
  if (!res.ok) {
    if (!handleAuthError(res.code, false)) error.value = res.error;
    return;
  }
  profileId.value = id;
  resetStart();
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
  // T31（主会话实测：语言分区报告 → 切空分区解析失败 → 面板仍显示语言 3 字段且「开始智能
  // 匹配」可点，旧分区方案会在新分区页面上执行）：新一轮解析开始即清上一分区的 summary 与
  // 匹配/填充方案——解析失败时面板停在「暂无数据 + 报错」，绝不再残留旧分区可执行结果。
  summary.value = null;
  resolve.value = null;
  fillItems.value = [];
  reportStats.value = {};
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
 * T34：手动入口（重新解析/返回解析）= 用户明确重试——仅重置当前激活分区映射的
 * emptySectionOpened 空区引导位（其余 section 保持；自动链路一律不重置）。
 */
function resetEmptySectionOpenedForActivePartition(): void {
  const activeName = getActiveSectionName(document);
  const mapping = activeName ? lookupSection(activeName) : null;
  if (!mapping || mapping.sections.length === 0) return;
  const next = { ...emptySectionOpened.value };
  for (const s of mapping.sections) delete next[s];
  emptySectionOpened.value = next;
}

/**
 * 解析视图「重新解析」按钮：手动重开一轮 = 视为新大项，T12 自动续填轮次在此复位
 * （大项切换后用户经此入口重新推进；自动续填链路直接调 load/startResolve，不经过本函数）。
 * T34：解析在途防重入（双击不重复解析）+ 重置当前分区空区引导位（用户明确重试）+ 经
 * autoAdvanceAfterParse 走完整链路（空分区解析失败时可进入 T16b 引导，不再停在错误页）。
 * T34（主会话审查）：引导/补条目/填充进行中一律不启动新一轮解析（入口守卫）。
 */
async function manualReparse(): Promise<void> {
  if (autonomousRunning.value) return;
  if (loading.value || guidingEmptySection || autoAdding.value || filling.value) return;
  autoFillRounds = 0;
  userUnchecked.value = {}; // T18b-②：手动重开一轮 = 新大项（与 autoFillRounds 同生命周期）
  resetEmptySectionOpenedForActivePartition(); // T34：用户明确重试，仅重置当前分区引导位
  await autoAdvanceAfterParse();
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
 * 防重入：emptySectionOpened 按 section 候选记录（autoAddedDone 同款，key=section），每分区本会话只引导一次；
 * 手动入口（重新解析/返回解析）经 resetEmptySectionOpenedForActivePartition 仅重置当前分区引导位以允许明确重试
 * （T34）。另有独立引导锁 guidingEmptySection（T34：双击/自动链并发不重复点「添加」）。
 * 护栏：已开编辑表单（hasEditForm，含懒挂载抓空的 0 字段场景）不引导——防误点表单内「添加」新增空条目
 * （T34：isEditing → hasEditForm，isEditing 在多卡分区因另一张卡「编辑」按钮可见恒 false 而失真，
 * 与 autoAdd 退出门槛/cancelEdit 前提同款）。
 */
async function guideEmptySectionAdd(): Promise<void> {
  // T34（主会话审查）：引导锁置位必须先于所有 await——原实现锁在 AR_LIST_RECORDS 等待之后，
  // 并发调用都可在等待期越过前置检查重复点「添加」。同步前置检查（无 await）先行，锁置位后
  // 剩余全流程 try/finally 包住。
  if (guidingEmptySection) return; // 引导进行中，双击/并发不重复点「添加」
  if (sectionSession.value) return; // T45：分步会话不走空区引导（含 load(true)+startResolve）；由解析按钮走 guided 链（enterEdit 自带添加兜底）
  if (needAuth.value || loading.value) return;
  if (autoAdding.value || filling.value) return; // T34：补条目/填充进行中不引导（互斥）
  if (hasEditForm(document)) return; // T34：isEditing → hasEditForm（多卡分区失真修复）
  const name = getActiveSectionName(document);
  if (!name) return;
  const mapping = lookupSection(name);
  if (!mapping) return; // null=已知不支持分区（附件/申明等）、undefined=未知分区：均不引导
  if (mapping.sections.some((s) => emptySectionOpened.value[s])) return;
  guidingEmptySection = true; // 先于所有 await 置位
  try {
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
    // T34：点击后确认新表单出现（轮询可见 .el-form，覆盖控件懒挂载）才 load/startResolve；
    // 未出现 → 清旧解析状态并提示（不 load(true)——旧方案会因 DOM 未按预期变化而失真，
    // 也不做自动重试）。引导位保持已消耗，用户经「重新解析」（重置当前分区引导位）明确重试。
    const deadline = Date.now() + EMPTY_SECTION_SETTLE_MS + 3000;
    let appeared = false;
    while (Date.now() < deadline) {
      await sleep(300);
      if (([...document.querySelectorAll('.el-form')] as HTMLElement[]).some((f) => f.offsetParent !== null)) {
        appeared = true;
        break;
      }
    }
    if (!appeared) {
      summary.value = null;
      resolve.value = null;
      fillItems.value = [];
      reportStats.value = {};
      view.value = 'parse';
      error.value = '点「添加」后空表单未出现（本分区已记为已引导）——请点重新解析重试';
      return;
    }
    await load(true);
    await startResolve();
  } finally {
    guidingEmptySection = false;
  }
}

function toggle(): void {
  open.value = !open.value;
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

/** 浮窗高度拖拽（2026-11-30 用户需求）：顶部把手上下拖动调整面板高度；高度记忆在本页 sessionStorage。 */
const PANEL_HEIGHT_KEY = 'arPanelHeight';
const PANEL_HEIGHT_MIN = 280;
const panelHeight = ref<number | null>(null);
const panelStyle = computed(() => (panelHeight.value ? { height: `${panelHeight.value}px`, maxHeight: 'none' } : undefined));

function readSavedPanelHeight(): number | null {
  try {
    const v = Number(sessionStorage.getItem(PANEL_HEIGHT_KEY));
    return Number.isFinite(v) && v >= PANEL_HEIGHT_MIN ? v : null;
  } catch {
    return null; // 站点禁用存储时退回默认 72vh
  }
}

function onResizeHandleDown(e: PointerEvent): void {
  const panel = (e.currentTarget as HTMLElement).parentElement;
  if (!panel) return;
  const startY = e.clientY;
  const startHeight = panel.offsetHeight;
  const move = (ev: PointerEvent): void => {
    const max = Math.max(window.innerHeight - 48, PANEL_HEIGHT_MIN + 40);
    panelHeight.value = Math.min(Math.max(startHeight + (startY - ev.clientY), PANEL_HEIGHT_MIN), max);
  };
  const up = (): void => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    try {
      if (panelHeight.value) sessionStorage.setItem(PANEL_HEIGHT_KEY, String(panelHeight.value));
    } catch {
      // 忽略存储不可用
    }
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/** 会话内「再次解析」：直接重跑整条 guided 链（解析→探查→标记→智能匹配→自动填写→保存），
 *  不经过旧手动路径（清方案→手动点开始智能匹配）。会话外保持原 backToParse 行为。 */
function reparseAgain(): Promise<void> | void {
  if (summary.value?.job51) return match51(summary.value.job51.formId, { ...bindings.value }, !!summary.value.job51.otherCertificate);
  if (sectionSession.value) return startAutonomous('guided');
  return backToParse();
}

async function backToParse(): Promise<void> {
  if (autonomousRunning.value) return;
  // T34（主会话审查）：引导/补条目/填充/解析进行中不重置状态（入口守卫）
  if (loading.value || guidingEmptySection || autoAdding.value || filling.value) return;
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
  resetEmptySectionOpenedForActivePartition(); // T34：用户明确重试，仅重置当前分区空区引导位
  await autoAdvanceAfterParse(); // T34：经完整链路（空分区可引导），不再只 load(true)
}

function handleAuthError(code?: string, autoReconnect = true): boolean {
  if (code === 'AUTH_EXPIRED' || code === 'NOT_CONNECTED') {
    view.value = 'parse';
    // T49：登录过期自动跳转授权页；autoReconnect=false 用于已经经过 requestWithReconnect 的路径（避免连不上时反复弹）
    if (autoReconnect) void reconnect();
    else authState.value = { connected: false, exp: null };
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
 *    T31 起传激活分区映射 sections（allowedSections）——合并分区（如「实习/工作经历」→
 *    [internship, work]）的表单无 T18 单候选标注，旧版整组跳过 → 续填轮绑定必丢；现在
 *    无标注组也在映射 sections 内的记录池匹配，同名公司多命中按 start/end 角色日期证据
 *    严格消歧（冲突候选淘汰，见 identityBinding）；
 * ② T20 空表单消除法（2026-11-10 智联 CC120896810「实习/工作经历」分区实测）：未被 ①
 *    覆盖、且组 section 无标注（新空表单无身份值也无单候选标注）或标注落在激活分区映射
 *    sections 集合内的组——候选池 = 激活分区映射 sections 内全部记录 − ①已占位记录
 *    − T20c 只读卡占用记录（computeOccupiedRecordIds：卡文本含 label+start_date 双证据），
 *    恰剩 1 条 → 建议绑定（basis 注明「新空表单 → 剩余未绑定记录消除法」）。
 * 顺序：groupOrder 页面从上到下，①全部占位完成后 ② 才开跑（消除法依赖前者已占位；
 * ②内部多条空表单依次消减，每建议一条即占用一条）。无激活映射（getActiveSectionName
 * 空或 lookupSection 失败）时不做消除法（维持现状）。T31 收敛（主会话意见）：不做跨轮
 * carry/签名记忆——续填轮表单已写入身份+日期值，①可重新推导绑定；推导不出的组由
 * autoRefill 门槛拦住不自动填（见 autoRefillAfterSaveFailure），不会串默认记录。
 */
function deriveLocalBindingSuggestions(): Record<string, IdentitySuggestion> {
  if (summary.value?.job51) return {}; // 明确指定记录，不能根据另一张展开的编辑卡猜测
  const fields = summary.value?.fields ?? [];
  const activeName = getActiveSectionName(document);
  const activeMapping = activeName ? lookupSection(activeName) : null;
  const allowedSections = activeMapping && activeMapping.sections.length > 0 ? activeMapping.sections : undefined;
  const out: Record<string, IdentitySuggestion> = suggestIdentityBindings(fields, records.value, allowedSections);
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
    const members = fields.filter((f) => f.groupId === gid);
    if ((autonomousRunning.value || activeMapping.sections.includes('education')) &&
        members.some((field) => field.current_value?.trim())) continue;
    // 组 section 标注（T18 单候选分区标注）：标注唯一且不在激活映射集合内 → 组归属
    // 他区段（如激活分区是「实习/工作经历」而组标注 education），消除法不得跨分区绑
    const annotated = [
      ...new Set(members.map((f) => (f.section ?? '').trim()).filter((s) => !!s)),
    ];
    if (annotated.length === 1 && !activeMapping.sections.includes(annotated[0])) continue;
    const sug = suggestRemainingBinding(members, records.value, taken, activeMapping.sections);
    if (sug) {
      out[gid] = sug;
      taken.add(sug.recordId);
    }
  }
  // T42：顺序绑定兜底——消除法未决的组按分区记录确定性顺序依次对齐（通用，全可重复分区）。
  // 保守跳过与消除法一致：运行中已有页面值的组不顺序盲绑（值可能属于其他记录）。
  const pendingGids = groupOrder.value.filter((gid) => {
    if (out[gid]) return false;
    const members = fields.filter((f) => f.groupId === gid);
    if ((autonomousRunning.value || activeMapping.sections.includes('education')) &&
        members.some((field) => field.current_value?.trim())) return false;
    const annotated = [
      ...new Set(members.map((f) => (f.section ?? '').trim()).filter((s) => !!s)),
    ];
    return !(annotated.length === 1 && !activeMapping.sections.includes(annotated[0]));
  });
  if (pendingGids.length) {
    const sectionRecords = records.value.filter((r) => activeMapping.sections.includes(r.section));
    for (const a of sequentialBindingAssignments(pendingGids, sectionRecords, taken)) {
      out[a.groupId] = { recordId: a.recordId, basis: a.basis };
      taken.add(a.recordId);
    }
  }
  return out;
}

/** 应用一次 resolve 响应（首轮或二次）：重置计划态，绑定保留用户已设值 */
function applyResolve(res: { resolve: FillResolveResponse; profileId: string; records?: RecordSummary[] }): void {
  if (summary.value?.job51?.otherCertificate) {
    const title = res.resolve.results.find(v => v.source?.field_key === 'certificates.certificate_name');
    const notes = res.resolve.results.find(v => v.source?.field_key === 'certificates.named_note');
    if (!title?.value || !notes?.value || title.source?.record_id !== notes.source?.record_id) {
      throw new Error('缺少证书名称或备注栏，请核对记录后重新匹配');
    }
    title.value = { type: 'string', value: '其他' };
  }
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
    checked.value[item.field_id] = !item.requires_confirmation && !userUnchecked.value[item.field_id] && !(field?.current_value ?? '');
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
  //（护栏见 autoAddMissingEntries：单分区上限 5、每分区本会话只补一次、入口缺失即停；
  //  分步会话内不触发——T45，改选绑定只重新匹配）
  if (!summary.value?.job51 && !autonomousRunning.value && !sectionSession.value) void autoAddMissingEntries();
}

async function startResolve(): Promise<void> {
  if (autonomousRunning.value) return;
  if (!summary.value || resolving.value || stale51()) return;
  resolving.value = true;
  error.value = null;
  if (!summary.value.job51) bindings.value = {}; // 51job 在匹配前已指定一条记录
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
    const res = await requestWithReconnect({
      type: 'AR_RESOLVE',
      summary: summary.value,
      bindings: Object.fromEntries(Object.entries(bindings.value).filter(([, v]) => v)),
      sectionScope: currentSectionScope(),
    });
    if (!res.ok) {
      failStep('think', res.error);
      if (!handleAuthError(res.code, false)) error.value = res.error;
      return;
    }
    if ('resolve' in res) {
      if (stale51()) return;
      if (summary.value?.job51 && res.profileId !== profileId.value) {
        clear51();
        error.value = '档案已变化，请核对当前档案后重新选择表单';
        return;
      }
      const scope = summary.value?.job51;
      if ((scope?.section === 'family' || scope?.section === 'language') &&
          !validJob51Bindings(scope, groupOrder.value, bindings.value, res.records ?? [], summary.value?.fields)) {
        clear51();
        error.value = (scope.section === 'language' ? '语言考试' : isParentForm(scope.title) ? '父母' : '家庭成员') + '记录已变化或无法核实，请核对档案后重新解析。';
        return;
      }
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

/** 2026-11-30 用户反馈：解析表单/能力探查/标记字段/智能匹配四个小步在展示上框成一组
 *  （「解析与匹配」逻辑阶段，progress.ts §0 的 2.1/2.2）；代码步骤不合并，仅展示分组。 */
const PROGRESS_GROUP_IDS: ReadonlyArray<Exclude<StepId, 'idle'>> = ['parse', 'probe', 'marks', 'think'];
const progressHead = computed(() => progressRows.value.slice(0, 3));
const progressGroupRows = computed(() => progressRows.value.slice(3, 7));
const progressTail = computed(() => progressRows.value.slice(7));
const progressGroupState = computed<ProgressRowState>(() => {
  const states = progressGroupRows.value.map((r) => r.state);
  if (states.includes('current')) return 'current';
  if (states.every((s) => s === 'done')) return 'done';
  return 'pending';
});

/** 详情区显隐：有实际内容（授权引导/解析方案/报告）才渲染；暂停等待解析的空态不显示 */
const showDetailsArea = computed(() => needAuth.value || !!summary.value || !!resolve.value || view.value === 'report');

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
    if (!item.source || !requiresRecordBinding(item.source)) continue;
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
// T16 自动补条目（docs/pipeline-spec.md §3，用户决策 2026-11-08 放开事故#10 红线）：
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
 * 页面侧 = T36 起经 sectionHaveCounts 计数（只读卡占用记录 ∪ 编辑组绑定记录按 record ID
 * 去重 + 未绑定非空组保守 +1 + 全空组不计；此前只数 groupSectionOf 投票组，只读卡漏计 →
 * 合并分区误判缺口误 add）。两道安全门槛（满足任一直接返回空，停自动添加）：
 * 当前有全空编辑表单（未保存新表单占据编辑槽，先绑定/填写/保存，见 hasEmptyFormGroup）；
 * 存在有值未绑定记录的记录区段组（basics/intention 单值表单不参与，见函数体内 T36 注释）。
 * 其余口径护栏：
 * - basics/intention 单记录区段不参与（无「添加」语义）；
 * - 页面组数 0 的区段不参与（组归属无投票依据，盲点「添加」有误点他区段入口的风险），
 *   **除非**激活分区名经 getActiveSectionName→lookupSection 的映射 sections 包含该区段
 *   （T20 护栏对齐 docs/pipeline-spec.md §3，2026-11-10「实习/工作经历」分区实测）。
 *   取不到激活映射（null/undefined）→ 维持原护栏（不参与）。
 * - T22（2026-11-11 智联 CC424774210「技能/爱好」分区误补 4 张空爱好卡实测）单值字段
 *   分区护栏：该分区解析组的字段 key 前缀全属 PROFILE_JSON_SECTIONS（basics/intention，
 *   单值字段直存 profile JSON，无条目概念）→ 激活分区映射的 have=0 区段不再按上一条
 *   规则参与缺口计算。边界：无任何 resolved 结果（全部 missing/ambiguous）或组内混有
 *   记录区段前缀（如 skills.*）→ 判不了「全属」→ 维持现状口径（护栏不触发，照常补条目）。
 */
/**
 * T36（主会话家庭分区审查）：当前解析里是否存在「全空编辑组」——点「添加」/T16b 刚开出的
 * 未保存空表单。空表单占据本轮编辑槽（不算已存在的卡，也不可被 autoAdd 取消后重复追加）：
 * 存在时不做任何自动添加（sectionShortages 返回空 / autoAdd 提示先绑定填写保存）。
 */
function hasEmptyFormGroup(): boolean {
  const hasValueByGroup = new Map<string, boolean>();
  for (const f of summary.value?.fields ?? []) {
    if (!f.groupId) continue;
    if ((f.current_value ?? '').trim() !== '') hasValueByGroup.set(f.groupId, true);
  }
  const seen = new Set<string>();
  for (const f of summary.value?.fields ?? []) {
    if (!f.groupId || seen.has(f.groupId)) continue;
    seen.add(f.groupId);
    if (!hasValueByGroup.get(f.groupId)) return true; // 该组全空
  }
  return false;
}

const sectionShortages = computed<SectionShortage[]>(() => {
  if (!resolve.value) return [];
  // T36（主会话家庭分区审查）：当前解析里有「全空编辑组」（点「添加」/T16b 刚开出的未保存
  // 空表单）时不做任何自动添加——该表单占据本轮编辑槽，须先绑定/填写/保存，下一轮再算缺口
  // （否则 have 漏计空表单会循环 cancel→add，把刚打开的表单取消掉）。空表单不计入 have 的
  // 口径保持（未保存表单不是「卡」，见 sectionHaveCounts）。
  if (hasEmptyFormGroup()) return [];
  const needBySection = new Map<string, number>();
  for (const r of records.value) {
    needBySection.set(r.section, (needBySection.get(r.section) ?? 0) + 1);
  }
  const activeName = getActiveSectionName(document);
  const activeSections = activeName ? (lookupSection(activeName)?.sections ?? []) : [];
  // 每张已保存卡片都要在当前分区找到归属。简称与全称无法对应时，数量差不能证明缺少记录。
  const editEntries = collectEditEntries(document);
  const activeRecords = activeSections.length
    ? records.value.filter((r) => activeSections.includes(r.section))
    : [];
  const hasUnclaimableCard =
    activeRecords.length === 0 ||
    editEntries.some((e) => computeOccupiedRecordIds([e.cardText], activeRecords).size === 0);
  if (hasUnclaimableCard) return [];
  if (activeSections.includes('education')) {
    const entry = activeRecords.find(r => r.section === 'education');
    if (!entry || educationCardDecision(editEntries.map(e => e.cardText), entry, activeRecords).action === 'review') return [];
  }
  // T36（2026-11-11 中国航空集团站实测）：have 旧口径只数解析编辑组——只读卡不产生解析组，
  // 合并分区 work=1/internship=0 误判缺口 → autoAdd 误点「添加」开重复空表单。新口径
  // （sectionHaveCounts 纯函数，identity-unit 单测）：只读卡占用记录 ∪ 编辑组绑定记录按
  // record ID 去重计数 + 未绑定非空组保守 +1 + 全空组（未保存新表单）不计。
  const haveBySection = sectionHaveCounts(
    records.value,
    computeOccupiedRecordIds(
      editEntries.map((e) => e.cardText),
      records.value,
    ),
    groupOrder.value.map((gid) => ({
      section: groupSectionOf(gid),
      hasValue: (summary.value?.fields ?? []).some(
        (f) => f.groupId === gid && (f.current_value ?? '').trim() !== '',
      ),
      recordId: bindings.value[gid] || null,
    })),
  );
  // T36 安全门槛（主会话指示：无法判定就停自动添加）：存在「有值但未绑定记录」的编辑组时，
  // 页面条目↔记录的对应关系判不明（该组可能正是缺口记录的已填卡，也可能已重复）→ 本轮不做
  // 任何自动添加，转人工核对（先绑定/手动添加后再匹配）。仅限记录区段组——basics/intention
  // 单值表单无绑定语义，不参与该门槛。
  const hasUnboundFilledGroup = groupOrder.value.some(
    (gid) =>
      !!groupSectionOf(gid) &&
      (summary.value?.fields ?? []).some(
        (f) => f.groupId === gid && (f.current_value ?? '').trim() !== '',
      ) &&
      !bindings.value[gid],
  );
  if (hasUnboundFilledGroup) return [];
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
 * （不保存——丢弃未保存改动属回退操作；「保 存」红线不变）。
 * T31 修复（2026-11-11 主会话多卡/单卡实测）：
 * - 编辑态前提 isEditing → hasEditForm：isEditing=「无『编辑』按钮 && 有表单」在多卡分区
 *   因另一张卡的「编辑」按钮仍可见恒 false → 本函数静默返回，用户卡在站点「跳转提示」弹窗；
 *   hasEditForm 与 autoAdd 退出门槛同款（T20g 先例）。
 * - 站点「跳转提示：当前模块还未保存，是否要保存当前模块信息？」弹窗挂着时页面被模态遮罩
 *   挡住，点「取 消」落空——先仅点该弹窗右上角 Close 关掉提示（「不保存」「保存并跳转」
 *   都有导航/保存语义，绝不由本函数点击；识别限定 findUnsavedJumpPromptClose 的双文本守卫），
 *   再点「取 消」。
 * - 取消后绝不 load(true)：交互式解析会立刻 autoEnterEdit 把表单重新打开（取消等于白点）。
 *   清掉过期 summary 并提示用户切分区/手动重新解析。
 * 页面无可见编辑表单时静默返回（无脑点取消有误点他处风险）。
 */
async function cancelEdit(): Promise<void> {
  if (autonomousRunning.value) return;
  if (needAuth.value || loading.value) return;
  if (!hasEditForm(document)) return;
  const promptClose = findUnsavedJumpPromptClose(document);
  if (promptClose) {
    tapAddButton(promptClose); // 仅 Close（头部关闭钮）；「不保存」「保存并跳转」不在任何路径
    await sleep(900); // 弹窗关闭动画
  }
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
    if (hasEditForm(document)) {
      error.value = '点「取 消」后编辑表单未退出（可能仍被站点弹窗挡住），请手动处理后重试';
      return;
    }
    // 清掉旧分区的过期 summary（load 清理逻辑同源），提示后续动作；不自动重开表单
    summary.value = null;
    resolve.value = null;
    fillItems.value = [];
    reportStats.value = {};
    error.value = '已退出编辑（未保存）。请切换分区，或点「重新解析」继续';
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
  // T45（2026-12-01 用户决策）：分步会话内添加/切大项由用户手动控制（「添加(新加)」「下一个大项」），
  // 自动补条目链路（取消→添加→重新解析→重新匹配）整体不参与——改选绑定只重新匹配，绝不解析页面
  if (sectionSession.value) return;
  if (autoAdding.value || needAuth.value) return;
  const pending = sectionShortages.value.filter((s) => !autoAddedDone.value[s.section]);
  if (!pending.length) return;
  // T36（主会话家庭分区审查，先于取消编辑）：存在全空编辑表单（未保存新表单占据本轮编辑槽）
  // 时不做任何自动添加、也不取消该表单——先绑定/填写/保存，下一轮再算缺口（防 have 漏计下
  // 循环 cancel→add，把刚打开的表单取消掉）。
  if (hasEmptyFormGroup()) {
    error.value = '当前有未保存的空表单：请先绑定记录、填写并保存，再自动补条目';
    return;
  }
  autoAdding.value = true;
  let added = 0;
  // T36（2026-11-11 项目分区现场）：autoAdd 一旦点过「取 消」/「添加」（DOM 可能已变），任何
  // 失败/异常路径都必须清掉 summary/resolve/fillItems 并回解析视图——旧 plan 的 field 指向
  // 可能已不存在的编辑表单 DOM，留在 plan 视图会被误「确认填充」。取消未退出也可能局部重绘，
  // 同样保守清理后重新解析（主会话指示）。
  let domMayHaveChanged = false;
  // T36（主会话定稿）：只清理不自动恢复——清方案后让用户明确点「重新解析」（load+startResolve
  // 自动重试会吞错误提示并可能再次触发 autoAdd）。
  const dropStalePlan = (msg: string): void => {
    summary.value = null;
    resolve.value = null;
    fillItems.value = [];
    reportStats.value = {};
    view.value = 'parse';
    error.value = msg;
  };
  try {
    // T36（项目分区实测，主会话指示）：取消编辑（退出/改 DOM）**之前**先确认「添加」入口
    // 存在——项目分区无添加入口，先退出会两头落空（表单被取消、条目补不了）。无入口 →
    // 保留当前编辑表单与有效匹配方案，仅提示（不为补条目失败阻塞已有表单的填写）。
    if (!findAddEntryButton(document)) {
      error.value = '该分区无「添加」入口：保留当前表单与匹配方案，可继续确认填充，条目请手动处理';
      return;
    }
    // T20b（2026-11-10 真站实测）：编辑态下站点忽略「添加」（点击落空且 autoAddedDone 已置位，
    // 本会话不再重试）。补条目前先退出编辑态——此时填充尚未执行（applyResolve 阶段），表单
    // 无插件改动，「取 消」不丢值（仅可能丢弃用户手输的未保存内容，面板流程中不存在该场景）。
    // T20d（2026-11-10 家庭分区复现实测）：不可复用 cancelEdit——其尾部 load(true) 会经 enterEdit
    // 立刻重新打开一张卡，autoAdd 的「添加」点击又落回编辑态被站点吞掉。内联轻量退出：
    // 点「取 消」→等退出动画→**不重新解析**，页面保持只读态再点「添加」。
    // T20f（2026-11-11 教育分区实测）：单次取消偶发不生效（表单未退→添加按钮恒禁用 5s→报错），
    // 加自校验：取消后 2.4s 内仍未退出 → 再点一次（≤2 次重试）。
    // T20g（2026-11-11）：门槛 isEditing → hasEditForm（多卡分区 isEditing 恒 false 的失真修复）。
    const editingBefore = hasEditForm(document);
    if (editingBefore) {
      for (let attempt = 0; attempt < 3 && hasEditForm(document); attempt += 1) {
        const cancelBtn = [...document.querySelectorAll('button')].find(
          (b) => b.offsetParent !== null && (b.textContent || '').replace(/\s+/g, '') === '取消',
        );
        if (!cancelBtn) break;
        domMayHaveChanged = true; // T36：点了「取 消」即视为 DOM 可能已变
        tapAddButton(cancelBtn);
        await sleep(1200);
      }
    }
    for (const s of pending) {
      for (let i = 0; i < s.gap; i += 1) {
        let btn = findAddEntryButton(document);
        if (!btn) {
          // T36：取消/点击已发生 → DOM 可能已变，旧方案失效须清（用户手动重新解析）
          if (domMayHaveChanged) {
            dropStalePlan('补条目中断：「添加」入口消失（页面状态已变化），旧方案已清除——请重新解析');
          } else {
            error.value = '未找到添加入口，请手动补条目（当前表单与方案保留）';
          }
          return;
        }
        // T20e（2026-11-10 家庭分区实测）：站点把编辑态/过渡中的添加按钮标 .icon-box-disabled
        //（点击无效但 DOM 无 disabled 属性，findAddEntryButton 照常命中）→ 点前轮询等可点态；
        // 点后校验「编辑表单出现」，未出现则重点（≤2 次，共 3 次点击）。此处（等可点态超时）
        // 未点击、不消耗 autoAddedDone。
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && btn.className.includes('icon-box-disabled')) {
          await sleep(300);
          btn = findAddEntryButton(document) ?? btn;
        }
        if (btn.className.includes('icon-box-disabled')) {
          // T36：取消已发生 → 可能局部重绘，保守清方案（用户手动重新解析）；未动 DOM → 保留现场
          if (domMayHaveChanged) {
            dropStalePlan('添加入口处于禁用态（站点未就绪），旧方案已清除——请重新解析');
          } else {
            error.value = '添加入口处于禁用态（站点未就绪），请稍后重试或手动补条目（当前表单与方案保留）';
          }
          return;
        }
        domMayHaveChanged = true; // T36：点「添加」前置位（此后任何失败/异常都按 DOM 已变处理）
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
          // T20e 遗留：1+2 次重点后仍无编辑表单 → 消耗本分区（防死循环）并如实报错转人工。
          // T36：已点击改 DOM → 旧 plan 失效须清（用户手动重新解析）。
          autoAddedDone.value = { ...autoAddedDone.value, [s.section]: true };
          dropStalePlan('点「添加」后编辑表单未出现（已重试 3 次），旧方案已清除——请手动补条目');
          return;
        }
        added += 1;
        // T36（主会话指示）：单轮只开一张空表单——连续 gap>1 会在编辑态连点「添加」（站点忽略
        // 或层层叠表单）。先绑定/填写/保存这一张，下一轮重算缺口继续补（成功路径不消耗
        // autoAddedDone；同轮兜底靠 hasEmptyFormGroup 全空表单门槛，不会无限连开）。
        break;
      }
      if (added) break;
    }
    if (!added) return;
    // T36（主会话定稿）：成功路径的重新解析+重新匹配留在本 try 内、autoAdding 仍为 true 时
    // 完成（finally 最后解锁——重解析期间 confirm 由 confirmFill 函数级三锁+模板 disable 拦住）。
    await load(true); // 交互式重新解析（重新识别新增条目的 .el-form 组）
    await startResolve(); // 重新匹配 → applyResolve → 二轮结果照常展示
  } catch (e) {
    // T36（主会话定稿）：异常路径只清方案不重试（不做网络恢复）——DOM 可能已变时旧 plan 失效。
    const msg = `自动补条目异常：${e instanceof Error ? e.message : String(e)}`;
    if (domMayHaveChanged) {
      dropStalePlan(`${msg}——旧方案已清除，请重新解析`);
    } else {
      error.value = `${msg}（当前表单与方案保留）`;
    }
  } finally {
    autoAdding.value = false;
  }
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
  if (activeSections.length && activeSections.every((section) => NON_ENTRY_SECTIONS.has(section))) return rows;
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

/** 方案视图里的逐组绑定行：分步会话中首组由解析按钮下方那一处常驻下拉承担（T45：UI 只有一处），
 *  这里只列第 2 组起（多组表单）；会话外（旧手动流程）维持全部行。 */
const planBindingRows = computed<BindingRow[]>(() =>
  sectionBindingUiVisible.value ? bindingRows.value.slice(1) : bindingRows.value,
);

const needRematch = computed(() => bindingsDirty.value || pendingRematch.value.length > 0);

function onBindingChange(): void {
  bindingsDirty.value = true;
}

// 2026-11-30 用户决策：「重新匹配」按钮移除，改由插件自动——字段映射/歧义选择/绑定调整
// 触发 needRematch 后去抖 800ms 自动重匹配（触发期间有运行/填充则顺延到下一次变脏）
let rematchDebounce: ReturnType<typeof setTimeout> | null = null;
watch(needRematch, (dirty) => {
  if (rematchDebounce) {
    clearTimeout(rematchDebounce);
    rematchDebounce = null;
  }
  if (!dirty) return;
  if (autonomousRunning.value || view.value !== 'plan' || !resolve.value) return;
  rematchDebounce = setTimeout(() => {
    rematchDebounce = null;
    if (!needRematch.value || autonomousRunning.value || resolving.value || filling.value || autoAdding.value) return;
    void rematch();
  }, 800);
});

/** T18b-②：resolved 勾选框变更 → 记录/解除用户显式取消勾选（本大项内持续有效） */
function onResolvedCheck(fieldId: string, e: Event): void {
  const on = (e.target as HTMLInputElement).checked;
  if (on) delete userUnchecked.value[fieldId];
  else userUnchecked.value[fieldId] = true;
}

function selectAllResolved(on: boolean): void {
  for (const item of grouped.value.resolved) {
    if (on && item.requires_confirmation) continue;
    checked.value[item.field_id] = on;
    if (on) delete userUnchecked.value[item.field_id];
    else userUnchecked.value[item.field_id] = true;
  }
}

function onChooseCandidate(fieldId: string): void {
  if (!chosenCandidate.value[fieldId]) return;
  pendingRematch.value = [...new Set([...pendingRematch.value, fieldId])];
}

/** T48（2026-12-03 用户反馈）：未匹配到资料字段的标签 → 当场指定它对应简历里的哪个字段。
 *  各公司模板字段名不同（如实习/工作经历用「企业名称 / 职务名称」，目录里是「公司名称 / 职位」），
 *  标签匹配不到时系统不知道值该存到哪，「存到资料」无从谈起；由用户指定一次即可。
 *  下拉选项 = 当前大项映射区段在字段目录里的全部字段（catalog-lite.json，pnpm gen:catalog-lite 生成）；
 *  无区段映射的分区（申请级）给个人信息/求职意向字段。真正的匹配与取值仍由后端按 key_candidates 完成。 */
type CatalogOption = { key: string; label: string; hint: string };
const catalogGroups = computed<Array<{ section: string; label: string; options: CatalogOption[] }>>(() => {
  const name = getActiveSectionName(document);
  const sections = name ? (lookupSection(name)?.sections ?? []) : [];
  const pool = summary.value?.job51 ? [summary.value.job51.section]
    : sections.length ? sections : ['basics', 'intention'];
  // 分组标题用目录里的区段名（「工作经历 / 实习经历」），不显示英文 id
  const sectionName = (section: string): string =>
    catalogLite.sections?.find((s) => s.id === section)?.name ?? section;
  // 枚举字段带候选值提示（最多 4 个、总长 24 字内）：「用工性质」这类只看名字认不出的字段，
  // 带上「全职/兼职/…」才好和页面标签对应（用户 2026-12-03：「经历类别」应该对应哪一个）
  const optionOf = (field: { key: string; label: string }): CatalogOption => {
    const values = (field as { values?: string[] }).values ?? [];
    const shown = values.slice(0, 4).join('/');
    const hint = shown && shown.length <= 24 ? `${shown}${values.length > 4 ? '…' : ''}` : '';
    return { key: field.key, label: field.label, hint };
  };
  const groups: Array<{ section: string; label: string; options: CatalogOption[] }> = [];
  for (const section of pool) {
    const options = catalogLite.fields
      .filter((field) => field.section === section)
      .map((field) => optionOf(field));
    if (options.length) groups.push({ section, label: sectionName(section), options });
  }
  return groups;
});

/** 指定/取消指定后自动重新匹配（复用歧义裁决的 key_candidates 机制）：
 *  资料里有值 → 变为可填；没有 → 缺失但已知字段，「仅本次 / 存到资料」即可用 */
/** 当前字段 id → 用户指定的 key（按字段签名从 mappedUnknownKeys 投影；重新解析后字段 id 重排仍对得上） */
const mappedUnknownById = computed<Record<string, string>>(() => {
  const fields = summary.value?.fields ?? [];
  const out: Record<string, string> = {};
  fields.forEach((f, i) => {
    const key = mappedUnknownKeys.value[fieldKeyOf(f, i, fields)];
    if (key) out[f.fieldId] = key;
  });
  return out;
});

function onMapUnknownField(fieldId: string, e: Event): void {
  const key = (e.target as HTMLSelectElement).value;
  const fields = summary.value?.fields ?? [];
  const index = fields.findIndex((f) => f.fieldId === fieldId);
  if (index < 0) return;
  const next = { ...mappedUnknownKeys.value };
  const signature = fieldKeyOf(fields[index]!, index, fields);
  if (key) next[signature] = key;
  else delete next[signature];
  mappedUnknownKeys.value = next;
  pendingRematch.value = [...new Set([...pendingRematch.value, fieldId])];
}

/** 「存到资料」补录清单：missing + 选了存资料 + 已输入值 */
const profileSaves = computed<Array<{ fieldId: string; fieldKey: string; value: string }>>(() => {
  const out: Array<{ fieldId: string; fieldKey: string; value: string }> = [];
  for (const item of resolve.value?.results ?? []) {
    if (item.status !== 'missing' || !item.missing_field_key || item.prompt_to_profile === false) continue;
    if ((missingSaveMode.value[item.field_id] ?? 'once') !== 'profile') continue;
    const v = (missingInput.value[item.field_id] ?? '').trim();
    if (!v) continue;
    out.push({ fieldId: item.field_id, fieldKey: item.missing_field_key, value: v });
  }
  return out;
});

// 自动重匹配只读取资料。补录由确认填充统一提交，不能在切换绑定时写入新记录。
// AI 建议只能由用户逐项采用。与人工指定一样，只让本地后端重新取值。
const assistPanel = ref<InstanceType<typeof Job51Assist> | null>(null);
const assistTargets = computed(() => reviewable(summary.value, resolve.value, missingInput.value));
const adopted = ref<Record<string, Mapping>>({});
const assistNote = ref('');
watch(summary, () => { adopted.value = {}; assistNote.value = ''; });

function assistCurrent(): boolean {
  const snap = summary.value;
  const plan = resolve.value;
  if (!open.value || view.value !== 'plan' || !snap?.job51 || !plan || !profileId.value ||
      job51Busy.value || needRematch.value || !(resolveExpiry(plan.expires_at) > Date.now())) return false;
  if (!job51StillCurrent(document, snap, true)) return false;
  const current = parseJob51(document, snap.job51.formId);
  return assistTargets.value.every(t => current.fields.some(f => f.fieldId === t.field_id && !f.current_value));
}

async function forgetAdopted(id: string) {
  const choice = adopted.value[id];
  if (!choice) return;
  try {
    await storeMapping(choice.memory, null);
    delete adopted.value[id];
    assistNote.value = '已忘记映射。本次预览保留，重新解析可恢复规则结果。';
  } catch { error.value = '无法移除本机映射。'; }
}

async function adoptSuggestions(choices: Mapping[]) {
  if (!assistCurrent() || !choices.length || !choices.every(p => assistTargets.value.some(t =>
      t.field_id === p.fieldId && t.keys.includes(p.key)))) {
    error.value = '方案、输入或档案已变化，请再次解析。';
    return;
  }
  await rematch(choices);
}

async function rematch(choices: Mapping[] = []): Promise<void> {
  if (stale51()) return;
  if (autonomousRunning.value || filling.value || resolving.value) return;
  if (!summary.value || !resolve.value) return;
  const previous = resolve.value;
  const previousProfile = profileId.value;
  const previousForm = summary.value;
  const inputs = () => JSON.stringify([bindings.value, mappedUnknownKeys.value, chosenCandidate.value]);
  const requested = inputs();
  resolving.value = true;
  error.value = null;
  try {
    // ambiguous 已选字段：二次请求 key_candidates=[所选 key]（协议 §4 多轮 resolve）。
    // T26（2026-11-11）：字段映射抽纯函数 buildRematchFields（panel/rematch.ts，identity-unit
    // 单测覆盖）；T31 清理临时调试插桩，正式逻辑不变。
    // T48：用户为未匹配标签指定的字段按签名随请求带回（否则一重匹配就退回「未匹配」）
    const accepted = Object.fromEntries(choices.map(p => [p.fieldId, p.key]));
    const fields2 = buildRematchFields(summary.value.fields, {
      ...mappedUnknownById.value, ...chosenCandidate.value, ...accepted,
    });
    const summary2: ParseSummary = {
      ...summary.value,
      fields: fields2,
    };
    const cleanBindings = Object.fromEntries(Object.entries(bindings.value).filter(([, v]) => !!v));
    const res = await requestBackground({
      type: 'AR_RESOLVE',
      summary: summary2,
      bindings: cleanBindings,
      sectionScope: currentSectionScope(),
    });
    if (!res.ok) {
      if (!handleAuthError(res.code)) error.value = res.error;
      return;
    }
    if ('resolve' in res) {
      if (previous !== resolve.value || previousForm !== summary.value || previousProfile !== profileId.value || stale51()) return;
      if (requested !== inputs()) {
        // 等待期间又改了映射或绑定，过期响应不覆盖新选择。
        error.value = '字段或绑定已改变，请再次解析';
        return;
      }
      if (choices.length) {
        const fresh = parseJob51(document, previousForm.job51!.formId);
        if (res.profileId !== previousProfile || res.resolve.profile_revision !== previous.profile_revision ||
            !(resolveExpiry(previous.expires_at) > Date.now()) || !open.value ||
            choices.some(p => {
              const field = fresh.fields.find(f => f.fieldId === p.fieldId);
              const result = res.resolve.results.find(r => r.field_id === p.fieldId);
              if (!field || field.current_value || missingInput.value[p.fieldId]?.trim() || !result) return true;
              if (result.status === 'missing') return result.missing_field_key !== p.key;
              return result.status !== 'resolved' || result.source?.field_key !== p.key ||
                (field.groupId && result.source.record_id !== cleanBindings[field.groupId]);
            })) {
          error.value = '采用失败，档案、表单或记录来源已变化。请再次解析。';
          return;
        }
        for (const p of choices) {
          const fields = previousForm.fields;
          const i = fields.findIndex(f => f.fieldId === p.fieldId);
          mappedUnknownKeys.value[fieldKeyOf(fields[i]!, i, fields)] = p.key;
        }
      }
      const drafts = missingInput.value;
      const modes = missingSaveMode.value;
      const sameRecord = !bindingsDirty.value && previousProfile === res.profileId;
      const previousKeys = new Map(previous.results.map((item) => [item.field_id, item.missing_field_key]));
      applyResolve(res);
      if (sameRecord) {
        for (const item of res.resolve.results) {
          const id = item.field_id;
          if (item.status !== 'missing' || !item.missing_field_key || !drafts[id]) continue;
          if (previousKeys.get(id) !== item.missing_field_key) continue;
          missingInput.value[id] = drafts[id];
          missingSaveMode.value[id] = modes[id] ?? 'once';
        }
      }
      if (choices.length) {
        const verified = choices.filter(p => res.resolve.results.some(r => r.field_id === p.fieldId &&
          r.status === 'resolved' && r.source?.field_key === p.key && r.value));
        for (const p of verified) adopted.value[p.fieldId] = p;
        assistNote.value = '已采用 ' + choices.length + ' 项映射，取到 ' + verified.length + ' 项档案值。核对后再确认填充。';
        try {
          await Promise.all(verified.filter(p => p.remember).map(p => storeMapping(p.memory, p.key)));
        } catch { assistNote.value += ' 本机映射未能全部保存。'; }
      }
      // T44 澄清：绑定变更只重新匹配，页面不重新解析
      autonomousMessage.value = '已按新绑定重新匹配（页面未重新解析）';
    }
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
  if (sectionSession.value) return; // T45：分步会话内不自动续填（load(true) 会重新解析页面）；失败如实展示，由用户点「再次解析」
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
  // T31（实习/工作合并分区同名公司实测）：绑定丢失/歧义的组不得自动续填——未绑定组走后端
  // 确定性默认记录（组投票 work 优先），会把工作记录的值串进实习表单。任一「重复组绑定」行
  // 未绑定 → 停止自动确认，留 plan 视图绑定下拉让用户手选后再重新匹配/填充。
  if (bindingRows.value.some((r) => !bindings.value[r.groupId])) return;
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

/** 表单字段签名（标签 + 同标签序号）：识别「本轮写入后冒出的新字段」（T47 自动接续） */
function fieldKeyOf(field: ParsedField, index: number, all: readonly ParsedField[]): string {
  const label = (field.label ?? '').trim();
  return `${label}#${all.slice(0, index).filter((x) => (x.label ?? '').trim() === label).length}`;
}
function fieldKeysOf(fields: readonly ParsedField[]): string[] {
  return fields.map((f, i) => fieldKeyOf(f, i, fields));
}

/** 一次「确认填充」内，因写入冒出新字段而自动再走「解析→匹配→填写」的轮数上限（T47） */
const AUTO_CONTINUE_MAX_ROUNDS = 3;
/** 自动接续进行中（防用户此刻再点「确认填充」造成嵌套；按钮显示「接续中…」） */
const autoContinuing = ref(false);
/** 接续轮上下文：由 startAutonomous('guided') 的解析链消费——沿用本表单上一轮已确认的绑定、只勾选新字段 */
let continuation: { carriedBindings: Record<string, string>; knownKeys: ReadonlySet<string> } | null = null;

/**
 * 「确认填充」入口（T47，2026-12-03 用户决策）：分步会话内，本轮写入让表单冒出新字段时
 * （上游选择展开条件字段，如选学历后多出院系/专业/专业课程）自动接续——再走一轮
 * 「解析 → 匹配 → 只勾选并填写新出现的空字段」，直到不再冒出新字段（上限 AUTO_CONTINUE_MAX_ROUNDS），
 * 最后照常按门槛自动保存。写入仍只发生在用户点了「确认填充」之后；覆盖已有值仍不自动写。
 */
async function confirmFill(): Promise<void> {
  if (autonomousRunning.value || autoContinuing.value || pageSaveState.value === 'saving') return;
  if (autoAdding.value || loading.value || filling.value || resolving.value || needRematch.value) return;
  const continueOnNewFields = sectionSession.value && view.value === 'plan';
  // original = 用户确认方案时的字段（判断「新字段里还有填不了的」）；known = 已处理过的字段（随接续轮累加，判断是否还冒出新字段）
  const original = new Set(fieldKeysOf(summary.value?.fields ?? []));
  const known = new Set(original);
  if (stale51()) return;
  const first = await confirmFillOnce(!continueOnNewFields && !summary.value?.job51);
  if (!continueOnNewFields || !first || !first.ok) return;

  autoContinuing.value = true;
  const collected: ReportItem[] = [...first.items];
  let blocked = '';
  try {
    // 每轮写完都核对当前表单。上限只限制继续写入的次数，最后一次快照仍然必需。
    for (let round = 0; ; round++) {
      const snap = await requestBackground({ type: 'AR_PARSE_SNAPSHOT' });
      if (!sectionSession.value || !summary.value || !resolve.value) return;
      if (!snap.ok || !('summary' in snap) || !snap.summary?.fields?.length) {
        blocked = '无法核对当前表单，请再次解析';
        break;
      }
      const fields = snap.summary.fields;
      if (!fieldKeysOf(fields).some((key) => !known.has(key))) {
        const emptyRequired = fields.filter((f) => f.control.required && !f.current_value?.trim());
        if (emptyRequired.length) blocked = `仍有 ${emptyRequired.length} 个必填项为空，请补齐后再次解析`;
        break;
      }
      if (round >= AUTO_CONTINUE_MAX_ROUNDS) {
        blocked = '已达到自动接续上限，仍有新字段，请再次解析';
        break;
      }
      continuation = { carriedBindings: { ...bindings.value }, knownKeys: known };
      try {
        await startAutonomous('guided');
      } finally {
        continuation = null;
      }
      if (!sectionSession.value) return;
      if (!summary.value || !resolve.value || autonomousRunning.value) {
        blocked = '接续解析未完成，请再次解析';
        break;
      }
      const keys = fieldKeysOf(summary.value.fields);
      if (!keys.some((key) => !known.has(key))) {
        blocked = '展开的字段已变化，请再次解析';
        break;
      }
      for (const key of keys) known.add(key);
      const next = await confirmFillOnce(false);
      if (next) collected.push(...next.items);
      if (!next?.ok) {
        blocked = '自动接续未完成，请检查填写结果';
        break;
      }
    }
  } catch {
    blocked = '接续请求失败，请再次解析';
  } finally {
    autoContinuing.value = false;
  }
  // 跨轮汇总报告（接续轮的解析会重置 fillItems）
  fillItems.value = collected;
  reportStats.value = collected.reduce<Record<string, number>>((out, item) => {
    out[item.status] = (out[item.status] ?? 0) + 1;
    return out;
  }, {});
  // 新字段里仍有插件填不了的（资料缺失/不支持/歧义）→ 留在方案视图让用户现场处理，不自动保存
  const keyById = new Map((summary.value?.fields ?? []).map((f, i, arr) => [f.fieldId, fieldKeyOf(f, i, arr)]));
  const pendingNew = (resolve.value?.results ?? []).filter(
    (item) => item.status !== 'resolved' && !original.has(keyById.get(item.field_id) ?? ''),
  ).length;
  if (blocked || pendingNew > 0) {
    view.value = 'plan';
    autonomousMessage.value = pendingNew > 0
      ? `已自动接续填写新出现的字段；其中 ${pendingNew} 项插件填不了（见下方），已填内容未保存，请补齐后点「确认填充」`
      : `${blocked}，已填内容未保存`;
    return;
  }
  const filled = (reportStats.value.filled ?? 0);
  if (filled > 0) {
    autonomousMessage.value = `已填写 ${filled} 项（含展开后自动接续的新字段），正在按门槛自动保存`;
    void autoSavePage();
  }
}

/** 单轮「确认填充」：写入勾选项并回读。autoSave=true（会话外 / 旧手动流程）时全部成功即自动保存；
 *  返回本轮报告；前置校验未过返回 null */
async function confirmFillOnce(autoSave: boolean): Promise<{ ok: boolean; filled: number; items: ReportItem[] } | null> {
  // T36（主会话定稿）：函数级三锁第一行——补条目进行中/解析加载中/填充中一律拒绝
  // （不只靠模板 disable；autoAdding 的 finally 在重解析前就会解锁，须函数自身守卫）。
  if (autonomousRunning.value) return null;
  if (autoAdding.value || loading.value || filling.value) return null;
  const res0 = resolve.value;
  if (!res0 || !summary.value) return null;
  const expires = resolveExpiry(res0.expires_at);
  if (!Number.isFinite(expires) || expires <= Date.now()) {
    error.value = '匹配方案已过期，请再次解析';
    return null;
  }
  if (summary.value.job51) switchCheck.value = undefined;
  const scope51 = summary.value.job51;
  if (scope51 && scope51.section !== 'basics' &&
      (!groupOrder.value.length || !validJob51Bindings(scope51, groupOrder.value, bindings.value, records.value, summary.value.fields))) {
    error.value = scope51.section === 'family' ? '家庭成员记录无法核实，请核对档案后重新解析。'
      : '所选记录与当前表单不符，请切换模块重新选择记录。';
    return null;
  }
  if (scope51?.section === 'education') {
    const selected = records.value.find(r => r.id === bindings.value[groupOrder.value[0]]);
    try {
      if (!selected) throw new Error('请重新选择教育记录');
      checkJob51Education(document, scope51.formId, selected);
    } catch (e) {
      error.value = e instanceof Error ? e.message : '请重新核对教育记录';
      return null;
    }
  }
  // 只核对本次勾选的记录字段；个人信息和申请级汇总值不需要绑定。
  const unboundItems = res0.results.filter((item) => {
    if (!checked.value[item.field_id] || userUnchecked.value[item.field_id]) return false;
    if (item.status !== 'resolved' || !item.value) return false;
    // 这些模块中的同名字段必须来自所选记录，避免匹配到本人姓名、年龄或其他分区。
    if (scope51 && isEvaluationForm(scope51.title) && item.source?.field_key !== 'basics.self_introduction') return true;
    if (scope51 && (isPracticeForm(scope51.title) || ['family', 'language', 'skills', 'certificates'].includes(scope51.section)) &&
        !item.source?.field_key.startsWith(scope51.section + '.')) return true;
    if (!item.source || !requiresRecordBinding(item.source)) return false;
    const field = fieldOf(item.field_id);
    const binding = field?.groupId ? bindings.value[field.groupId] : undefined;
    return !matchesConfirmedRecord(item.source, field, binding, records.value, summary.value?.job51?.section);
  });
  if (unboundItems.length > 0) {
    const names = unboundItems.map(item => fieldOf(item.field_id)?.label || item.source?.field_key || item.field_id);
    const hint = unboundItems.some(item => item.source?.record_slot === 'edu_high_school')
      ? '请核对档案中是否有且仅有一条高中记录，再次解析。'
      : '请核对所选记录并再次解析。';
    error.value = names.join('、') + '的来源记录无法确认，已停止填写。' + hint;
    return null;
  }
  if (scope51?.otherCertificate) {
    const picked = (key: string) => res0.results.some(r => r.source?.field_key === key &&
      checked.value[r.field_id] && !userUnchecked.value[r.field_id]);
    if (picked('certificates.certificate_name') !== picked('certificates.named_note')) {
      error.value = '选择「其他」时请同时勾选证书类型与注明名称的备注，或同时取消。';
      return null;
    }
  }
  const values: Record<string, FillValue> = {};
  for (const item of res0.results) {
    if (item.status !== 'resolved' || !item.value) continue;
    // T18b-②：勾选 + 非用户显式取消 才进入执行集合（values ⊆ selected 的面板侧保证）
    if (!checked.value[item.field_id] || userUnchecked.value[item.field_id]) continue;
    // content script 只收到本次确认字段的值
    values[item.field_id] = executionValue(item);
  }
  const adhoc: Record<string, string> = {};
  const selected = [...selectedIds.value];
  const confirmedOverrides = [...overrides.value];
  for (const a of adhocPlan.value) {
    adhoc[a.fieldId] = a.value;
    selected.push(a.fieldId);
    if (fieldOf(a.fieldId)?.current_value) confirmedOverrides.push(a.fieldId); // 显式补录=确认覆盖
  }
  // 补录和写页面属于同一次确认。在第一个异步请求前锁定，所有退出分支统一释放。
  const form = summary.value;
  const samePlan = () => resolve.value === res0 && summary.value === form && !needRematch.value &&
    (!form.job51 || job51StillCurrent(document, form, true));
  filling.value = true;
  error.value = null;
  try {
    for (const s of profileSaves.value) {
      if (!samePlan() || expires <= Date.now()) {
        error.value = '匹配方案已变化或过期，请再次解析';
        return null;
      }
      const field = fieldOf(s.fieldId);
      const recordId = /^(basics|intention)\./.test(s.fieldKey)
        ? null : (field?.groupId ? bindings.value[field.groupId] : '') || null;
      const res = await requestBackground({
        type: 'AR_SAVE_FIELD',
        payload: {
          sessionId: res0.session_id, formRevision: form.formRevision, fieldId: s.fieldId,
          fieldKey: s.fieldKey, recordId, value: s.value, saveToProfile: true,
        },
      });
      if (!res.ok) {
        if (!handleAuthError(res.code)) error.value = `保存「${s.fieldKey}」失败：${res.error}`;
        return null;
      }
      adhoc[s.fieldId] = s.value;
      selected.push(s.fieldId);
      if (field?.current_value) confirmedOverrides.push(s.fieldId);
    }
    if (!samePlan() || expires <= Date.now()) {
      error.value = '匹配方案已变化或过期，请核对已存资料并再次解析';
      return null;
    }
    beginStep('act', '正在填写…');
    const res = await requestBackground({
      type: 'AR_FILL',
      payload: {
        session_id: res0.session_id,
        form_revision: form.formRevision,
        selected,
        overrides: confirmedOverrides,
        values,
        ...(Object.keys(adhoc).length ? { adhoc } : {}),
      },
    });
    if (!res.ok) {
      failStep('act', res.error);
      if (!handleAuthError(res.code)) error.value = res.error;
      return null;
    }
    if ('report' in res) {
      fillItems.value = res.items;
      reportStats.value = res.report?.stats ?? {};
      view.value = 'report';
      finishStep('act'); // 报告视图后完成 → 时间线全绿回 idle（2s 后自动收起进度卡）
      // P4.4（用户决策 2026-11-02）：填充全部成功（failed=0 且 stale=0）→ 自动点页面「保 存」。
      // 失败/过期则不动页面，提示用户手动保存；投递/预览仍绝不点击。
      const stats = reportStats.value;
      const ok = (stats.failed ?? 0) === 0 && (stats.stale ?? 0) === 0;
      if (form.job51) {
        const checked = ok && samePlan() && res.items.some(i => i.status === 'filled' && i.verified) &&
          res.items.every(i => i.status === 'skipped' || (i.status === 'filled' && i.verified));
        switchCheck.value = checked ? job51SaveCheck(document, form, expires) : undefined;
      }
      if (ok && autoSave && (stats.filled ?? 0) > 0) {
        void autoSavePage();
      }
      return { ok, filled: stats.filled ?? 0, items: res.items };
    }
    return null;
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
 * P4.5（docs/pipeline-spec.md §2）：导出解析结果 YAML（.yaml 下载，人工审阅/版本比对）。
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

function executionValue(item: ResolveResultItem): FillValue {
  const value = item.value!;
  if (item.source?.field_key !== 'education.school_name' || fieldOf(item.field_id)?.control.type !== 'search_select') return value;
  const rec = records.value.find(r => r.id === item.source?.record_id && r.section === 'education');
  if (!rec || rec.label !== value.value) return value;
  return { ...value, schoolNames: schoolNames(rec) };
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
  const d = new Date(resolveExpiry(resolve.value.expires_at));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
});

onUnmounted(() => {
  if (autonomousId) stopRun(autonomousId);
  continueStep?.(false);
  if (contextTimer) clearInterval(contextTimer);
});

/** 空闲态当前大项（2026-11-30 用户需求）：面板打开未开始时实时展示页面所处大项，
 *  「按步骤开始」即从该大项开始。轻量轮询 1s，仅在非运行/非会话态刷新。 */
const idleSectionName = ref<string | null>(null);
const onJob51 = ref(isJob51());
const onBossCampus = ref(isBossCampus());
const bossBusy = ref(false);
const modules51 = ref<Job51Module[]>([]);
const familyNotice51 = ref<{ formId: number; hint: string } | null>(null);
watch(profileId, () => { familyNotice51.value = null; });
const skillBatchBusy = ref(false);
const switchCheck = ref<ReturnType<typeof job51SaveCheck>>();
watch([profileId, summary], () => { switchCheck.value = undefined; });
const job51Busy = computed(() => skillBatchBusy.value || loading.value || resolving.value || filling.value || autoAdding.value);
const bound51 = computed(() => Object.values(bindings.value).map(id => {
  const r = records.value.find(x => x.id === id);
  return r?.relation ? r.relation + ' · ' + r.label : r?.label;
}).filter(Boolean).join('、'));

function refresh51() {
  modules51.value = job51Modules(document);
}

function clear51() {
  familyNotice51.value = null;
  resetStart();
  view.value = 'parse';
  bindingsDirty.value = false;
}

function visit51(module: Job51Module, action: Job51Action, formId?: number) {
  if (job51Busy.value) return;
  familyNotice51.value = null;
  error.value = null;
  try {
    visitJob51(document, module, action, formId);
    if (action) modules51.value = job51Modules(document);
  } catch (e) {
    error.value = e instanceof Error ? e.message : '请重新选择模块';
  }
}

async function loadRecords51(): Promise<boolean> {
  if (job51Busy.value) return false;
  error.value = null;
  loading.value = true;
  records.value = [];
  try {
    const res = await requestWithReconnect({ type: 'AR_LIST_RECORDS' });
    if (!res.ok) error.value = res.error;
    else if ('records' in res && res.profileId === profileId.value && Array.isArray(res.records)) {
      records.value = res.records;
      return true;
    } else error.value = '档案已切换或读取失败，请重新选择';
    return false;
  } finally {
    loading.value = false;
  }
}

async function match51(formId: number, chosen: Job51Bindings, otherCertificate = false, autoLanguage = false) {
  if (job51Busy.value || needAuth.value) return;
  clear51();
  try {
    const snap = parseJob51(document, formId);
    const scope = snap.job51!;
    bindings.value = {};
    if (scope.section !== 'basics') {
      let skipped: Record<string, string> = {};
      if (isPracticeForm(scope.title)) {
        // 页面结构与版本保持不变，匹配区段和分组提示跟随明确选择的同一条记录。
        const record = records.value.find(r => r.id === chosen['g-form-1']);
        if (!record || !practiceSources.has(record.section)) throw new Error('请先选择一条在校实践记录');
        scope.section = record.section;
        for (const field of snap.fields) field.section = record.section;
      }
      if (scope.section === 'language' && autoLanguage) {
        const plan = job51LanguageBindings(scope, snap.fields.map(f => f.label), records.value);
        if (!plan || !Object.keys(plan.bindings).length) throw new Error('语言栏已变化，请重新核对');
        scope.autoLanguage = true;
        chosen = plan.bindings;
        skipped = plan.skipped;
      }
      if (scope.section === 'family') {
        // 每次都读取当前档案，避免沿用上一份资料或旧的角色绑定。
        if (!await loadRecords51()) return;
        if (!job51StillCurrent(document, snap, true)) throw new Error('家庭成员表单已变化，请重新解析');
        if (isParentForm(scope.title)) {
          const parents = job51ParentBindings(scope, snap.fields.map(f => f.label), records.value);
          chosen = parents.bindings;
          skipped = parents.skipped;
          if (!Object.keys(chosen).length) {
            throw new Error(Object.values(skipped).join('，') + '。请在档案中核对亲属关系后重新解析。');
          }
        } else {
          const match = job51MemberMatch(scope, snap.fields, records.value);
          if (match.hint !== undefined) {
            familyNotice51.value = { formId, hint: match.hint };
            return;
          }
          chosen = { 'g-form-1': match.id };
        }
      }
      const groups = Object.keys(chosen).filter(g => chosen[g]);
      if (!groups.length || !validJob51Bindings(scope, groups, chosen, records.value, snap.fields) ||
          !groups.every(g => snap.fields.some(f => f.groupId === g))) {
        throw new Error('请为这张表单选择对应记录');
      }
      if (scope.section === 'education') {
        checkJob51Education(document, formId, records.value.find(r => r.id === chosen[groups[0]])!);
      }
      // 未选择的角色或考试栏不能发送给后端走默认记录。保留原 fieldId 与完整表单版本。
      snap.fields = snap.fields.filter(f => {
        if (f.groupId && groups.includes(f.groupId)) return true;
        const reason = skipped[f.groupId ?? ''] ?? '未选记录';
        scope.manual.push({ label: f.label, reason: reason + '，已跳过' });
        return false;
      });
      snap.stats = computeStats(snap.fields);
      bindings.value = Object.fromEntries(groups.map(g => [g, chosen[g]]));
      scope.otherCertificate = scope.section === 'certificates' && otherCertificate;
    }
    summary.value = snap;
    await startResolve();
  } catch (e) {
    error.value = e instanceof Error ? e.message : '请重新选择编辑区';
  }
}

function stale51(): boolean {
  if (!summary.value?.job51 || job51StillCurrent(document, summary.value)) return false;
  clear51();
  modules51.value = job51Modules(document);
  error.value = '所选编辑区已变化，请重新选择表单。';
  return true;
}

const supportsGuided = ref(false);
const canStart = typeof crypto.randomUUID === 'function';

// 连接失效或首次读取失败后，再次展开也要刷新状态。已连接时保留当前会话与选中的档案。
watch(open, async visible => {
  if (!visible || authState.value?.connected) return;
  panelHeight.value = readSavedPanelHeight();
  await loadState();
  if (!needAuth.value) {
    if (onJob51.value && open.value) modules51.value = job51Modules(document);
    await loadProfiles();
  }
});

watch(open, (visible, _, onCleanup) => {
  if (!visible) return;
  const updateSection = () => {
    if (autonomousRunning.value || sectionSession.value) return;
    const site = getAdapter().id;
    if (!bossBusy.value && onBossCampus.value !== (site === BOSS_ADAPTER_ID)) {
      clear51();
      onBossCampus.value = site === BOSS_ADAPTER_ID;
    }
    if (onJob51.value !== (site === '51job-campus') && !job51Busy.value) {
      clear51();
      onJob51.value = site === '51job-campus';
    }
    if (onJob51.value && !needAuth.value && !job51Busy.value) {
      modules51.value = job51Modules(document);
      const key = summary.value?.job51?.formId;
      if (key && !modules51.value.some(m => m.forms.some(f => f.id === key))) stale51();
    }
    supportsGuided.value = site === 'zhaopin-campus';
    idleSectionName.value = supportsGuided.value && !needAuth.value ? getActiveSectionName(document) : null;
  };
  updateSection();
  // 兼容单页应用切换路由，普通站点仅判断 URL。
  const timer = setInterval(updateSection, 1000);
  onCleanup(() => clearInterval(timer));
});

</script>

<template>
  <div class="ar-shell">
    <button
      v-if="!open"
      class="ar-ball"
      type="button"
      title="Auto Resume：打开面板"
      @click="toggle"
    >
      简
    </button>

    <div v-else class="ar-panel" :class="{ 'ar-job51-panel': onJob51 || onBossCampus }" :style="panelStyle">
      <div class="ar-resize-handle" title="上下拖动调整面板高度" @pointerdown="onResizeHandleDown"><i class="ar-resize-grip" /></div>
      <header class="ar-head">
        <div class="ar-title">
          Auto Resume
          <span class="ar-time">v{{ extensionVersion }}</span>
          <span v-if="view === 'parse' && parsedAtText" class="ar-time">{{ parsedAtText }}</span>
        </div>
        <div class="ar-actions">
          <!-- 旧手动诊断流程入口（重新解析=load+开始智能匹配 / 取消编辑）：分步会话内不露，会话只走 guided 链 -->
          <button
            v-if="runMode && view === 'parse' && !sectionSession"
            class="ar-btn"
            type="button"
            :disabled="loading || needAuth"
            @click="manualReparse"
          >
            {{ loading ? '解析中…' : '重新解析' }}
          </button>
          <button
            v-if="runMode && view === 'parse' && !sectionSession"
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
          <button class="ar-btn ar-btn-ghost" type="button" :disabled="skillBatchBusy || bossBusy"
            :title="skillBatchBusy ? '请先停止批量填写，核对保存状态' : undefined" @click="collapse">收起</button>
        </div>
      </header>

      <!-- 档案切换：连接后始终可见（此前无法切换简历） -->
      <div v-if="!needAuth && profiles.length" class="ar-profile">
        <label class="ar-profile-label" for="ar-profile-select">档案</label>
        <select id="ar-profile-select" class="ar-select" :disabled="autonomousRunning || (onJob51 && job51Busy) || bossBusy" :value="profileId ?? ''" @change="onSwitchProfile">
          <option v-for="p in profiles" :key="p.id" :value="p.id">
            {{ p.name }}{{ p.is_default ? '（默认）' : '' }}
          </option>
        </select>
      </div>

      <!-- 流水线进度（任务书 目标1，pipeline-spec §0）：步骤时间线；全部完成 2s 后自动收起 -->
      <div v-if="!onJob51 && !onBossCampus && (pipeline.busy || pipeline.done.length)" class="ar-progress">
        <div v-for="row in progressHead" :key="row.id" class="ar-progress-row" :class="'ar-progress-' + row.state">
          <span class="ar-progress-dot">{{ row.state === 'done' ? '✓' : row.state === 'current' ? '⋯' : '○' }}</span>
          <span class="ar-progress-name">{{ row.name }}</span>
          <span v-if="row.state === 'current' && pipeline.detail" class="ar-progress-detail">{{ pipeline.detail }}</span>
        </div>
        <!-- 解析与匹配：四个小步框成一组（展示分组，代码步骤不变） -->
        <div class="ar-progress-group">
          <div class="ar-progress-row" :class="'ar-progress-' + progressGroupState">
            <span class="ar-progress-dot">{{ progressGroupState === 'done' ? '✓' : progressGroupState === 'current' ? '⋯' : '○' }}</span>
            <span class="ar-progress-name ar-progress-group-name">解析与匹配</span>
          </div>
          <div v-for="row in progressGroupRows" :key="row.id" class="ar-progress-row ar-progress-sub" :class="'ar-progress-' + row.state">
            <span class="ar-progress-dot">{{ row.state === 'done' ? '✓' : row.state === 'current' ? '⋯' : '○' }}</span>
            <span class="ar-progress-name">{{ row.name }}</span>
            <span v-if="row.state === 'current' && pipeline.detail" class="ar-progress-detail">{{ pipeline.detail }}</span>
          </div>
        </div>
        <div v-for="row in progressTail" :key="row.id" class="ar-progress-row" :class="'ar-progress-' + row.state">
          <span class="ar-progress-dot">{{ row.state === 'done' ? '✓' : row.state === 'current' ? '⋯' : '○' }}</span>
          <span class="ar-progress-name">{{ row.name }}</span>
          <span v-if="row.state === 'current' && pipeline.detail" class="ar-progress-detail">{{ pipeline.detail }}</span>
        </div>
      </div>

      <div v-if="error" class="ar-error">{{ error }}</div>
      <div class="ar-session-body">
      <BossCampusPanel v-if="onBossCampus && !needAuth" :key="profileId ?? ''" :profile-id="profileId ?? ''"
        @busy="bossBusy = $event" @expired="reconnect()" />
      <Job51Panel v-else-if="onJob51 && !needAuth" :key="profileId ?? ''" :modules="modules51"
        :snapshot="summary?.job51" :records="records" :busy="job51Busy" :record-label="bound51" :report="view === 'report'"
        :family-notice="familyNotice51" :profile-id="profileId ?? ''" @batch-busy="skillBatchBusy = $event"
        :shown="open" :verified="switchCheck" @refresh="refresh51"
        @visit="visit51" @records="loadRecords51" @match="match51" @reset="clear51" />
      <div v-else-if="!needAuth" class="ar-autonomous-actions">
          <template v-if="!autonomousRunning && !sectionSession">
            <button v-if="supportsGuided" class="ar-btn ar-btn-primary" type="button"
              :disabled="!canStart || loading || resolving || filling || autoAdding" @click="startAutonomous('guided')">按步骤开始</button>
            <button class="ar-btn" type="button"
              :disabled="!canStart || loading || resolving || filling || autoAdding" @click="startAutonomous('automatic')">自动化开始</button>
          </template>
          <template v-else-if="!autonomousRunning && sectionSession">
            <!-- 分步会话：开始入口锁定；推进 = 解析当前大项（新一轮 guided 运行）/ 下一个大项 / 退出分步。
                 done 态没有方案/报告可落（解析失败等）时仍给解析入口，否则会话内无法重试 -->
            <button v-if="guidedStep === 'section' || (guidedStep === 'done' && view === 'parse')" class="ar-btn ar-btn-primary" type="button"
              :disabled="loading || resolving || filling || autoAdding || sectionSwitching" @click="startAutonomous('guided')">
              解析{{ runSection ? `「${runSection}」` : '当前大项' }}
            </button>
            <button v-if="guidedStep === 'done'" class="ar-btn ar-btn-primary" type="button" :disabled="sectionSwitching" @click="goPrevSection">
              {{ sectionSwitching ? '切换中…' : '上一个大项' }}
            </button>
            <button v-if="guidedStep === 'done'" class="ar-btn ar-btn-primary" type="button" :disabled="sectionSwitching" @click="goNextSection">
              {{ sectionSwitching ? '切换中…' : '下一个大项' }}
            </button>
            <button v-if="guidedStep === 'done'" class="ar-btn" type="button"
              :disabled="sectionSwitching || autonomousRunning || hasOpenEditForm()" @click="manualAddEntry">
              添加(新加)
            </button>
            <button v-if="guidedStep === 'done'" class="ar-btn" type="button"
              :disabled="sectionSwitching || autonomousRunning || !hasOpenEditForm()" @click="manualSaveForm">
              保存(添加)
            </button>
            <button class="ar-btn ar-btn-ghost" type="button" @click="exitSectionSession">退出分步</button>
          </template>
          <template v-else>
            <button v-if="guidedStep === 'section'" class="ar-btn ar-btn-primary" type="button" @click="advanceGuided">
              解析{{ runSection ? `「${runSection}」` : '' }}
            </button>
            <button class="ar-btn" type="button" @click="stopAutonomous">停止</button>
          </template>
      </div>
      <div v-if="!needAuth && !onJob51 && !onBossCampus" class="ar-autonomous">
        <p v-if="!runMode && !canStart" class="ar-autonomous-status">
          通用模式 · 请使用 HTTPS 或本机页面启动填写。
        </p>
        <p v-else-if="!runMode && !supportsGuided" class="ar-autonomous-status">
          通用模式 · 自动化开始会尝试填写当前表单。分步填写仅支持智联校园简历页。
        </p>
        <p v-else-if="!runMode" class="ar-autonomous-status">
          当前大项：<b>{{ idleSectionName ? `「${idleSectionName}」` : '未识别' }}</b> · 按步骤开始将从当前大项处理
        </p>
        <!-- T44/T45：重复组绑定——分步会话唯一一处；解析前即可选（决定开哪张表单+首组绑定），解析后常驻可改（只重匹配） -->
        <div v-if="sectionBindingUiVisible" class="ar-bind-pre">
          <label class="ar-profile-label" for="ar-prebind-select">重复组绑定{{ planBindingRows.length ? '（第 1 组）' : '' }}</label>
          <select id="ar-prebind-select" v-model="prebindModel" class="ar-select" title="这条表单对应哪条资料记录：解析前选好，解析时按它开表单并绑定；解析后改选只重新匹配，不重新解析">
            <option value="">自动（按顺序）</option>
            <option v-for="r in prebindOptions" :key="r.id" :value="r.id">{{ r.label }}{{ r.id === prebindSuggestedId ? '（建议）' : '' }}</option>
          </select>
        </div>
        <p v-if="prebindBasis" class="ar-bind-basis ar-bind-basis-pre" :title="identityBases[groupOrder[0] ?? ''] || ''">{{ prebindBasis }}</p>
        <p v-else class="ar-autonomous-status">{{ runMode === 'guided' ? '按步骤模式' : '自动化模式' }} · {{ runSection || '正在识别大项' }}</p>
        <!-- 2026-11-30 用户决策：三步提示与暂停说明不再展示（解析按钮/状态文案已表达） -->
        <!--
        <ol v-if="runMode === 'guided'" class="ar-guided-steps">
          <li :aria-current="['identify', 'section'].includes(guidedStep) ? 'step' : undefined">1. 确认个人信息</li>
          <li :aria-current="guidedStep === 'parse' ? 'step' : undefined">2. 解析并自动填写（覆盖项不自动写）</li>
          <li :aria-current="guidedStep === 'execute' ? 'step' : undefined">3. 覆盖项勾选执行、回读与保存</li>
        </ol>
        -->

        <!-- 2026-11-30 用户决策：会话摘要的待填/待修正/保留/阻塞统计行暂时隐藏（方案明细在下方方案视图） -->
        <!--
        <p v-if="autonomousPlan && runMode === 'guided'" class="ar-autonomous-status">
          待填写 {{ autonomousPlan.items.filter(item => item.action === 'fill').length }} 项 ·
          待修正 {{ autonomousPlan.items.filter(item => item.action === 'correct').length }} 项 ·
          保留 {{ autonomousPlan.items.filter(item => item.action === 'keep').length }} 项 ·
          阻塞 {{ autonomousPlan.items.filter(item => item.action === 'blocked').length }} 项
        </p>
        -->

        <p v-if="autonomousMessage" class="ar-autonomous-status" role="status">{{ autonomousMessage }}</p>
        <!-- 2026-11-30 用户决策：会话摘要不再放「阻塞详情/处理说明」展板；逐字段原因在
             「解析与执行详情」的方案视图里按缺失/歧义/阻塞分组展示并支持现场补录 -->
      </div>
      <!-- 2026-11-30 用户决策：解析与执行详情不再做折叠面板，平铺展示，与上方内容用分隔线隔开；
           暂停等待解析（尚无方案/报告）时详情区整体不渲染，不显示「暂无数据」空态 -->
      <div v-if="showDetailsArea" class="ar-divider" role="separator"></div>
      <fieldset v-if="showDetailsArea" class="ar-details-body" :disabled="autonomousRunning" style="border: 0; padding: 0; margin: 0; min-width: 0">

      <!-- 未授权态：只显示授权引导 -->
      <div v-if="needAuth" class="ar-auth">
        <p class="ar-auth-title">{{ relogin ? '登录已过期，请重新登录' : '先连接资料中心' }}</p>
        <p class="ar-auth-sub">{{ relogin
          ? '已自动打开授权页：未登录先登录管理站，登录后点「批准连接」；完成后自动回到本页——只读步骤会自动接着做，填写类请再点一次。'
          : '授权后插件才能读取你的资料档案并预览匹配结果。点击连接会打开授权标签页：未登录先登录管理站，登录后回来点「批准连接」。' }}</p>
        <button class="ar-btn ar-btn-primary" type="button" :disabled="connecting" @click="connect">
          {{ connecting ? '等待你在授权页完成登录与批准…' : '连接资料中心' }}
        </button>
        <p class="ar-auth-hint">连接地址 127.0.0.1:8321 · 授权码一次性，60 秒内有效 · 批准后授权标签页自动关闭</p>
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

        <footer class="ar-foot ar-foot-actions ar-foot-sticky">
          <button
            v-if="!sectionSession"
            class="ar-btn ar-btn-primary"
            type="button"
            :disabled="resolving || loading || (summary?.stats.fieldCount ?? 0) === 0"
            :title="matchBtnTitle"
            @click="startResolve"
          >
            {{ resolving ? '匹配中…' : '开始智能匹配' }}
          </button>
          <span v-if="!sectionSession" class="ar-foot-note">不自动提交 · 已有值默认保护</span>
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

        <p v-if="onJob51 && assistNote" role="status" class="ar-assist-note">{{ assistNote }}</p>
        <template v-if="resolve.warnings.length">
          <div v-for="w in resolve.warnings" :key="w" class="ar-warn">{{ w }}</div>
        </template>

        <div class="ar-list">
          <!-- P2.3：重复组绑定区（页面组 ↔ 资料记录，默认本地建议，可改后重新匹配）。
               T45：分步会话首组在解析按钮下方那一处，这里只列第 2 组起；会话外维持全部行 -->
          <div v-if="!onJob51 && planBindingRows.length" class="ar-bind">
            <div class="ar-sec-title">重复组绑定{{ sectionBindingUiVisible ? '（第 2 组起）' : '' }}</div>
            <div v-for="row in planBindingRows" :key="row.groupId" class="ar-bind-row">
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
            <div v-if="planBindingRows.some((r) => r.suggested)" class="ar-bind-basis">
              建议依据：<span :title="planBindingRows.map((r) => r.suggested?.match_basis).filter(Boolean).join('；')">{{
                planBindingRows
                  .map((r) => `第 ${r.index} 组 ${r.suggested ? recordLabel(r.suggested.record_id) : ''}`)
                  .join('、')
              }}</span>
            </div>
          </div>

          <div v-if="grouped.resolved.length" class="ar-stats">
            <button class="ar-btn" type="button" @click="selectAllResolved(true)">全选（含覆盖）</button>
            <button class="ar-btn" type="button" @click="selectAllResolved(false)">取消全选</button>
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
            <details v-if="onJob51 && fieldOf(item.field_id)?.control.type === 'textarea'" class="ar-jobs-preview">
              <summary>查看完整内容</summary>
              <div>{{ item.value ? valueToInputString(item.value) : '' }}</div>
            </details>
            <div class="ar-field-sub">
              <span v-if="adopted[item.field_id]?.key === item.source?.field_key && adopted[item.field_id]" class="ar-tag ar-tag-ai">
                {{ adopted[item.field_id].origin }} · 已采用
              </span>
              <button v-if="adopted[item.field_id]?.remember || adopted[item.field_id]?.origin === '已记住'"
                type="button" class="ar-btn" @click="forgetAdopted(item.field_id)">忘记映射</button>
              <span v-if="item.requires_confirmation" class="ar-tag ar-tag-override">
                {{ item.review_reason || '需单独勾选确认' }}
              </span>
              <span class="ar-tag">{{ methodText(item.source?.match_method ?? '') }}</span>
              <span class="ar-tag">{{ item.source?.field_key }}</span>
              <span v-if="item.source?.record_id" class="ar-tag" :title="item.source.record_id">
                {{ item.source.record_slot === 'edu_high_school' ? '高中 · ' : '' }}{{ recordLabel(item.source.record_id) }}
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
            <!-- T48：标签没匹配到字段目录（各公司模板字段名不同）——当场指定它对应简历里的哪个字段；
                 选定后自动重新匹配：资料里有值 → 可填；没有 → 仍缺失，但「仅本次 / 存到资料」变为可用 -->
            <select
              v-if="!item.missing_field_key || mappedUnknownById[item.field_id]"
              class="ar-select ar-map-select"
              :value="mappedUnknownById[item.field_id] ?? ''"
              aria-label="指定对应的简历字段"
              @change="onMapUnknownField(item.field_id, $event)"
            >
              <option value="">未匹配到资料字段——点此指定它对应简历里的哪个字段</option>
              <optgroup v-for="group in catalogGroups" :key="group.section" :label="group.label">
                <option v-for="opt in group.options" :key="opt.key" :value="opt.key" :title="opt.hint">{{ opt.label }}{{ opt.hint ? `（${opt.hint}）` : '' }}</option>
              </optgroup>
            </select>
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
                <span :title="c.field_key">{{ candidateLabels.get(c.field_key) ?? c.field_key }}</span>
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

        <Job51Assist v-if="onJob51 && summary?.job51 && profileId" :key="resolve.session_id"
          ref="assistPanel" :profile="profileId" :section="summary.job51.section" :title="summary.job51.title"
          :session="resolve.session_id" :revision="resolve.profile_revision" :version="summary.formRevision"
          :targets="assistTargets" :busy="job51Busy || needRematch" :current="assistCurrent" @adopt="adoptSuggestions" />
        <footer class="ar-foot ar-foot-actions ar-foot-sticky">
          <button class="ar-btn ar-btn-primary" type="button" @click="reparseAgain">再次解析</button>
          <button v-if="onJob51" class="ar-btn ar-btn-assist" type="button"
            :disabled="job51Busy || needRematch" @click="assistPanel?.toggle()">
            AI 解析{{ assistTargets.length ? '（' + assistTargets.length + '）' : '' }}
          </button>
          <button
            class="ar-btn ar-btn-primary"
            type="button"
            :disabled="filling || autoAdding || autoContinuing || resolving || needRematch || pageSaveState === 'saving' || fillCount === 0"
            :title="autoAdding ? '正在自动补条目（页面编辑态切换中），请稍候…' : autoContinuing ? '正在自动接续填写展开后冒出的新字段…' : ''"
            @click="confirmFill"
          >
            {{ autoAdding ? '补条目中…' : autoContinuing ? '接续中…' : filling ? '填充中…' : `确认填充（${fillCount}）` }}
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

        <footer class="ar-foot ar-foot-sticky">
          <span v-if="onJob51" class="ar-foot-note">请核对后在网页手动保存</span>
          <span v-else class="ar-foot-note">执行摘要已上报（不自动提交表单 · 投递永不自动）</span>
          <button class="ar-btn ar-btn-primary" type="button" @click="reparseAgain">再次解析</button>
        </footer>
      </template>

      <div v-else class="ar-loading">{{ loading ? '正在解析…' : '暂无数据' }}</div>
      </fieldset>
      </div>
    </div>
  </div>
</template>
