<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import DraftShortener from './DraftShortener.vue';
import ClubReviewHint from './ClubReviewHint.vue';
import ResumeModuleList from './ResumeModuleList.vue';
import ResumeModuleHeader from './ResumeModuleHeader.vue';
import { addBossEntry, armBossFill, bossModules, bossSnapshot, checkBossRecord, locateBossEntry, locateBossModule, type BossModule } from '../adapters/boss-campus';
import { BOSS_GROUP_ID, bossOptionWord, bossRecordIssue, bossSourceMatches, bossWorkTypeCheck, matchingBossRecord } from '../adapters/boss-campus-rules';
import { schoolNames } from '../education';
import { valueToInputString } from '../fill/executor';
import { requestBackground, type BackgroundResponse, type FillResolveResponse, type FillValue, type RecordSummary, type ReportItem, type ResolveResultItem } from '../messaging';
import type { ParsedField, ParseSummary } from '../parser/types';
import FieldAssist from './Job51Assist.vue';
import { memorySlot, reviewable, storeMapping, type Mapping } from './assist';
import { admissionEvidence, readAdmissionEvidence } from './boss-education';
import { previewRow } from './boss-preview';
import { resolveExpiry } from './autonomous';

const props = defineProps<{ profileId: string }>();
const emit = defineEmits<{ busy: [busy: boolean]; expired: [] }>();
const list = shallowRef(bossModules(document));
const moduleId = ref(0);
const entryId = ref(0);
const header = ref<HTMLElement>();
// 新增先在面板内选来源，点确认前绝不触碰网页的添加入口。
const view = ref<'choose' | 'edit' | 'add'>('choose');
const newRecordId = ref('');
// null 跟随当前条目，空字符串代表用户手动清空。页面轮询不能把手动选择改回去。
const recordId = ref<string | null>(null);
const records = shallowRef<RecordSummary[]>([]);
const recordsLoaded = ref(false);
const busy = ref(false);
const error = ref('');
const message = ref('');
const result = shallowRef<ReportItem[] | null>(null);
const drafts = ref<Record<string, string>>({});
const assistPanel = ref<InstanceType<typeof FieldAssist>>();
const picked = ref<string[]>([]);
const plan = shallowRef<{
  summary: ParseSummary;
  snapshot: string;
  profile: string;
  resolve: FillResolveResponse;
  unifiedAdmission: boolean;
  record?: RecordSummary;
  englishRecord?: RecordSummary;
  workTypeNotice?: boolean;
} | null>(null);

const module = computed(() => list.value.find(item => item.id === moduleId.value));
const entry = computed(() => module.value?.entries.find(item => item.id === entryId.value));
const hasBlank = computed(() => module.value?.entries.some(e => e.kind === '空白'));
const canAdd = computed(() => !!module.value?.addable && !hasBlank.value);
const showPicker = computed(() => view.value === 'choose' && !!module.value?.addable);
const addOptions = computed(() => {
  const group = module.value;
  if (!group || !canAdd.value) return [];
  const others = group.entries.flatMap(row => row.identity ? [row.identity] : []);
  return records.value.filter(r => (r.section === group.section ||
    (group.section === 'work' && r.section === 'internship')) &&
    !bossRecordIssue({ occupied: false, section: r.section }, others, r, records.value));
});
const recordOptions = computed(() => {
  const scope = entry.value?.section ?? module.value?.section;
  if (module.value?.section === 'work' && !entry.value?.section) {
    return records.value.filter(record => record.section === 'work' || record.section === 'internship');
  }
  return records.value.filter(record => record.section === scope);
});
const autoRecord = computed(() => {
  const active = entry.value;
  if (!active?.identity || !module.value) return;
  const others = module.value.entries.flatMap(row => row.id !== active.id && row.identity ? [row.identity] : []);
  return matchingBossRecord(active.identity, others, records.value);
});
const target = computed(() => recordId.value === null ? autoRecord.value
  : recordOptions.value.find(record => record.id === recordId.value));
const rows = computed(() => plan.value?.summary.fields.map(field => {
  const item = plan.value!.resolve.results.find(item => item.field_id === field.fieldId);
  const sourceRecord = field.section === 'language' ? plan.value!.englishRecord
    : plan.value!.record;
  const aliases = sourceRecord && field.keyCandidates[0] === 'education.school_name' ? schoolNames(sourceRecord) : [];
  return previewRow(field, item, sourceRecord?.id, drafts.value[field.fieldId], aliases, plan.value!.unifiedAdmission);
}) ?? []);
const readyRows = computed(() => rows.value.filter(row => row.ready));
const ordinaryRows = computed(() => readyRows.value.filter(row => !row.editable));
const draftRows = computed(() => rows.value.filter(row => row.editable));
const protectedRows = computed(() => rows.value.filter(row => row.field.current_value !== null && !row.override));
const overwriteCount = computed(() => readyRows.value.filter(r => r.override && picked.value.includes(r.field.fieldId)).length);
function selectBlanks() {
  picked.value = rows.value.filter(r => r.ready && (r.override || r.editable
    ? picked.value.includes(r.field.fieldId) : true)).map(r => r.field.fieldId);
}
const reviewRows = computed(() => rows.value.filter(row => !row.ready && !row.editable && (row.field.current_value === null || row.override)));
const assistTargets = computed(() => reviewable(plan.value?.summary ?? null, plan.value?.resolve ?? null, drafts.value));

function setDraft(id: string, text: string) {
  drafts.value[id] = text;
  picked.value = picked.value.filter(other => other !== id);
}

function currentPlan() {
  const active = plan.value;
  if (!active || active.profile !== props.profileId || result.value || active.summary.bossCampus?.formId !== entryId.value ||
      !(resolveExpiry(active.resolve.expires_at) > Date.now())) return false;
  try {
    const live = bossSnapshot(document, entryId.value, plan.value?.record?.section);
    return live.snapshot === active.snapshot && live.summary.formRevision === active.summary.formRevision;
  } catch { return false; }
}

const manual = computed(() => plan.value?.summary.bossCampus?.manual ?? []);
const selectedLabels = computed(() => plan.value?.summary.bossCampus?.selectedLabels ?? []);
const reportLabels = { filled: '已填', failed: '失败', skipped: '跳过', stale: '过期' };
const selectedCount = computed(() => rows.value.filter(row => row.ready && picked.value.includes(row.field.fieldId)).length);

function resetPlan() {
  plan.value = null;
  drafts.value = {};
  picked.value = [];
  result.value = null;
  error.value = '';
  message.value = '';
}

function startView() {
  newRecordId.value = '';
  view.value = module.value?.entries.length === 1 ? 'edit'
    : !module.value?.entries.length && canAdd.value ? 'add' : 'choose';
}

function scrollPanelToTop() {
  void nextTick(() => {
    const host = header.value?.closest('.ar-session-body');
    if (host) host.scrollTop = 0;
  });
}

function switchEntry() {
  resetPlan();
  refresh();
  newRecordId.value = '';
  view.value = !module.value?.entries.length && canAdd.value ? 'add' : 'choose';
  scrollPanelToTop();
}

function chooseNew() {
  if (busy.value || !canAdd.value) return;
  resetPlan();
  newRecordId.value = '';
  view.value = 'add';
  scrollPanelToTop();
}

function refresh() {
  list.value = bossModules(document);
  if (moduleId.value && !module.value) {
    resetPlan();
    moduleId.value = 0;
    entryId.value = 0;
    recordId.value = null;
    error.value = '网页模块已变化，请重新选择。';
    return;
  }
  if (view.value === 'add' && !canAdd.value) {
    startView();
    message.value = hasBlank.value ? '网页已有空白条目，请先填写。' : '网页添加入口已变化，请重新选择。';
  }
  const missing = !!entryId.value && !entry.value;
  const unique = module.value?.entries.length === 1 ? module.value.entries[0] : undefined;
  if (missing || (!entryId.value && unique)) {
    resetPlan();
    entryId.value = unique?.id ?? 0;
    recordId.value = null;
    startView();
    if (missing) error.value = unique ? '网页条目已变化，请核对当前条目后重新预览。' : '网页条目已变化，请重新选择。';
  }
}

function requireReply(res: BackgroundResponse): asserts res is Extract<BackgroundResponse, { ok: true }> {
  if (res.ok) return;
  if (res.code === 'AUTH_EXPIRED' || res.code === 'NOT_CONNECTED') emit('expired');
  throw new Error(res.error);
}

async function operate(fn: () => Promise<void>) {
  if (busy.value || !props.profileId) return;
  busy.value = true;
  emit('busy', true);
  try { await fn(); }
  catch (e) { error.value = e instanceof Error ? e.message : '网页操作未完成，请重新核对。'; }
  finally { busy.value = false; emit('busy', false); }
}

async function loadRecords() {
  const profile = props.profileId;
  const res = await requestBackground({ type: 'AR_LIST_RECORDS' });
  requireReply(res);
  if (!('records' in res) || !res.records || res.profileId !== profile || profile !== props.profileId) {
    throw new Error('档案已变化，请重新读取。');
  }
  records.value = res.records;
  recordsLoaded.value = true;
}

function locate(m: BossModule) {
  error.value = '';
  try { locateBossModule(document, m); }
  catch (e) { error.value = e instanceof Error ? e.message : '请重新选择模块。'; }
}

function changeModule(id: number) {
  moduleId.value = id;
  entryId.value = module.value?.entries.length === 1 ? module.value.entries[0].id : 0;
  recordId.value = null;
  resetPlan();
  startView();
  if (module.value) locate(module.value);
  if (module.value?.section && module.value.section !== 'basics' && !recordsLoaded.value) void operate(loadRecords);
}

function changeEntry(id: number) {
  if (entryId.value !== id) recordId.value = null;
  entryId.value = id;
  view.value = 'edit';
  newRecordId.value = '';
  resetPlan();
  scrollPanelToTop();
  if (module.value && entryId.value) {
    try { locateBossEntry(document, module.value, entryId.value); }
    catch (e) { error.value = e instanceof Error ? e.message : '请重新选择网页记录。'; }
  }
}

function changeRecord(e: Event) {
  recordId.value = (e.target as HTMLSelectElement).value;
  resetPlan();
}

function labelRecord(record: RecordSummary) {
  const type = module.value?.section === 'work' ? record.section === 'internship' ? '实习' : '工作' : '';
  return [type, record.label, record.education_level, record.relation,
    [record.start_date, record.end_date].filter(Boolean).join(' 至 ')].filter(Boolean).join(' · ');
}

async function addEntry() {
  await operate(async () => {
    resetPlan();
    const chosen = module.value;
    const record = addOptions.value.find(r => r.id === newRecordId.value);
    if (view.value !== 'add' || !chosen || !record) throw new Error('请先选择一条未添加的档案记录。');
    await loadRecords();
    const fresh = addOptions.value.find(item => item.id === record.id && item.section === record.section);
    if (!fresh || view.value !== 'add' || newRecordId.value !== fresh.id || module.value !== chosen ||
        labelRecord(fresh) !== labelRecord(record)) throw new Error('档案记录已变化，请重新选择。');
    entryId.value = await addBossEntry(document, chosen, fresh, records.value);
    recordId.value = fresh.id;
    view.value = 'edit';
    newRecordId.value = '';
    refresh();
    message.value = '已定位新增条目，请核对后解析并匹配。';
  });
}

async function resolveFor(summary: ParseSummary, record?: RecordSummary) {
  const evidence = admissionEvidence(summary, record?.id);
  const request = evidence.length ? { ...summary, fields: [...summary.fields, ...evidence] } : summary;
  const reply = await requestBackground({ type: 'AR_RESOLVE', summary: request,
    sectionScope: summary.bossCampus!.section, bindings: record ? { [BOSS_GROUP_ID]: record.id } : undefined });
  requireReply(reply);
  if (!('resolve' in reply) || reply.profileId !== props.profileId) throw new Error('档案已变化，请重新预览。');
  const unifiedAdmission = readAdmissionEvidence(reply.resolve, evidence, record?.id);
  const results = reply.resolve.results.filter(item => !evidence.some(field => field.fieldId === item.field_id));
  return { ...reply, unifiedAdmission, resolve: { ...reply.resolve, results } };
}

async function preview() {
  await operate(async () => {
    resetPlan();
    const profile = props.profileId;
    const formId = entryId.value;
    const { summary, snapshot } = bossSnapshot(document, formId, target.value?.section);
    const section = summary.bossCampus!.section;
    if (!summary.fields.length) throw new Error(summary.bossCampus!.manual.map(item => item.label + '需在网页核对').join('、') || '这个条目没有受支持的字段。');
    const record = section === 'basics' ? undefined : target.value;
    if (section !== 'basics' && !record) throw new Error('请先选择一条对应的档案记录。');
    if (record) checkBossRecord(document, formId, record, records.value);
    let body = summary;
    let reply = await resolveFor(summary, record);
    let englishRecord: RecordSummary | undefined;
    const english = summary.fields.find(field => field.keyCandidates[0] === 'basics.english_level' && !field.current_value);
    if (english && summary.fields.length === 1 && reply.resolve.results.some(item =>
      item.field_id === english.fieldId && item.status === 'missing')) {
      const candidates = (reply.records ?? []).filter(item => item.section === 'language' &&
        ['英语', '英文', 'english'].includes(bossOptionWord('', item.language ?? '')));
      if (candidates.length === 1) {
        englishRecord = candidates[0];
        body = { ...summary, bossCampus: { ...summary.bossCampus!, section: 'language' },
          fields: [{ ...english, groupId: BOSS_GROUP_ID, section: 'language', keyCandidates: ['language.exam_type'] }] };
        reply = await resolveFor(body, englishRecord);
      }
    }
    const live = bossSnapshot(document, formId, record?.section);
    if (live.summary.formRevision !== summary.formRevision || live.snapshot !== snapshot || profile !== props.profileId || formId !== entryId.value) {
      throw new Error('页面条目或档案已变化，请重新预览。');
    }
    let matchedRecord: RecordSummary | undefined;
    let workTypeNotice = false;
    if (record) {
      matchedRecord = reply.records?.find(item => item.id === record.id && item.section === record.section);
      if (!matchedRecord || !reply.records) throw new Error('档案记录已变化，请重新选择。');
      checkBossRecord(document, formId, matchedRecord, reply.records);
      records.value = reply.records;
      const workType = body.fields.find(field => field.keyCandidates[0] === record.section + '.employment_type');
      if (workType?.current_value) {
        const raw = reply.resolve.results.find(item => item.field_id === workType.fieldId);
        const related = raw && bossSourceMatches(workType, raw, record.id) && raw.value;
        const status = bossWorkTypeCheck(workType.current_value, related ? valueToInputString(related) : undefined);
        if (status === 'conflict') throw new Error('网页工作类型与档案用工性质不符，请先核对。');
        workTypeNotice = status === 'unverified';
      }
    }
    plan.value = { summary: body, snapshot, profile, resolve: reply.resolve,
      unifiedAdmission: reply.unifiedAdmission, record: matchedRecord, englishRecord, workTypeNotice };
    picked.value = readyRows.value.filter(r => r.defaultSelected).map(r => r.field.fieldId);
  });
}

async function adopt(choices: Mapping[]) {
  await operate(async () => {
    const old = plan.value;
    if (!old || !currentPlan()) throw new Error('页面或方案已变化，请再次解析。');
    const scope = old.summary.bossCampus!;
    const byId = new Map(choices.map(choice => [choice.fieldId, choice]));
    for (const choice of choices) {
      const target = assistTargets.value.find(t => t.field_id === choice.fieldId);
      if (!target || !target.keys.includes(choice.key) || choices.length !== byId.size ||
          choice.memory !== memorySlot(old.profile, scope.title, scope.section, target)) {
        throw new Error('字段候选已变化，请再次解析。');
      }
    }
    const fields = old.summary.fields.map(field => {
      const choice = byId.get(field.fieldId);
      return choice ? { ...field, keyCandidates: [choice.key] } : field;
    });
    const summary = { ...old.summary, fields };
    const bound = old.record;
    const reply = await resolveFor(summary, bound);
    if (old !== plan.value || !currentPlan() || reply.resolve.profile_revision !== old.resolve.profile_revision ||
        (bound && !reply.records?.some(r => r.section === bound.section && r.id === bound.id))) {
      throw new Error('档案或网页已变化，请再次解析。');
    }
    if (old.record) checkBossRecord(document, scope.formId, old.record, reply.records!);
    const kept = new Map(readyRows.value
      .filter(r => (r.override || r.defaultSelected) && !byId.has(r.field.fieldId) && picked.value.includes(r.field.fieldId))
      .map(r => [r.field.fieldId, signature(r)]));
    plan.value = { ...old, summary, resolve: reply.resolve, unifiedAdmission: reply.unifiedAdmission };
    picked.value = readyRows.value.filter(r => (r.override || r.defaultSelected) && kept.get(r.field.fieldId) === signature(r)).map(r => r.field.fieldId);
    error.value = '';
    for (const choice of choices) {
      const row = rows.value.find(r => r.field.fieldId === choice.fieldId);
      if (!choice.remember || !row?.item || !bossSourceMatches(row.field, row.item, old.record?.id)) continue;
      try { await storeMapping(choice.memory, choice.key); }
      catch { error.value = '已更新预览，本机映射保存失败。'; }
    }
  });
}

function signature(r: typeof readyRows.value[number]) {
  return JSON.stringify([r.item?.source?.record_id, r.item?.source?.field_key, r.item?.value, r.modeOptions]);
}

const overseasKey = 'education.overseas_work_study';
function canConfirmNone(field: ParsedField, item?: ResolveResultItem) {
  return plan.value?.record?.section === 'education' && field.section === 'education' &&
    field.groupId === BOSS_GROUP_ID && field.control.type === 'textarea' &&
    field.keyCandidates.length === 1 && field.keyCandidates[0] === overseasKey && field.current_value === null &&
    item?.field_id === field.fieldId && item.status === 'missing' && item.missing_field_key === overseasKey &&
    item.missing_cause === 'no_value' && item.prompt_to_profile === true && !item.requires_confirmation;
}

// 用户只确认当前记录的缺失事实。补录后重新解析并验证来源，不用前端自造匹配结果。
async function confirmNoOverseas(fieldId: string) {
  await operate(async () => {
    const old = plan.value;
    const record = old?.record;
    const row = reviewRows.value.find(r => r.field.fieldId === fieldId);
    if (!old || !record || !row || !canConfirmNone(row.field, row.item) || !currentPlan()) {
      throw new Error('页面或方案已变化，请再次解析。');
    }
    const formId = old.summary.bossCampus!.formId;
    checkBossRecord(document, formId, record, records.value);
    const keep = new Map(readyRows.value.filter(r => picked.value.includes(r.field.fieldId))
      .map(r => [r.field.fieldId, signature(r)]));
    error.value = '';
    const saved = await requestBackground({ type: 'AR_SAVE_FIELD', payload: {
      sessionId: old.resolve.session_id, formRevision: old.summary.formRevision, fieldId,
      fieldKey: overseasKey, recordId: record.id, value: '无', saveToProfile: true,
    } });
    requireReply(saved);
    if (!('revision' in saved)) throw new Error('未能确认档案更新，请再次解析。');
    if (old !== plan.value) return;
    try {
      if (!currentPlan()) throw new Error();
      const answer = await resolveFor(old.summary, record);
      if (plan.value !== old) return;
      const matches = answer.resolve.results.filter(r => r.field_id === fieldId);
      if (!currentPlan() || answer.resolve.profile_revision !== saved.revision || !answer.records ||
          matches.length !== 1 || !bossSourceMatches(row.field, matches[0], record.id) ||
          matches[0].value?.value !== '无') throw new Error();
      checkBossRecord(document, formId, record, answer.records);
      plan.value = { ...old, resolve: answer.resolve, unifiedAdmission: answer.unifiedAdmission };
      picked.value = readyRows.value.filter(r => r.field.fieldId === fieldId ? r.defaultSelected
        : keep.get(r.field.fieldId) === signature(r)).map(r => r.field.fieldId);
      message.value = '已记入本段教育档案。确认填充后才会写入网页。';
    } catch {
      if (plan.value !== old) return;
      resetPlan();
      throw new Error('已记入本段教育档案，未能核对新方案，请再次解析。');
    }
  });
}

function rowHint(field: ParsedField, item?: ResolveResultItem): string {
  if (field.current_value !== null) return '网页已有值';
  const key = field.keyCandidates[0];
  if (key === overseasKey && item?.status === 'missing') {
    if (canConfirmNone(field, item)) return '本段未填写，请确认是否有海外经历';
    return item.missing_field_key === key ? '请在本段教育经历补充海外工作/学习经历，确实没有可填“无”' : '请更新资料中心的教育字段目录';
  }
  if (key === 'work.employment_type' || key === 'internship.employment_type') {
    return item?.status === 'missing' ? '请补充该条档案的用工性质，其他项可继续' : '请核对用工性质与工作类型，其他项可继续';
  }
  if (item?.missing_cause === 'incompatible') return '资料与网页格式或选项不匹配，请手填';
  if (item?.missing_cause === 'too_long') return '内容超长，请精简后手填';
  if (item?.status === 'missing' && item.missing_field_key === 'basics.club_activities_summary') {
    return item.club_counts ? '暂无可汇总内容' : '暂无明确的社团经历，可在校园经历中标记';
  }
  if (item?.status === 'missing') {
    if (item.missing_cause === 'no_value') return '档案缺值，请补充后再次解析';
    if (item.missing_field_key) return '请核对档案值和网页要求';
    if (field.keyCandidates[0] === 'basics.club_activities_summary') return '服务未识别社团字段，请核对 API 版本';
    return assistTargets.value.some(target => target.field_id === field.fieldId)
      ? '未匹配，可尝试 AI 解析' : '未匹配，请在网页手填';
  }
  if (item?.status === 'ambiguous' || item?.requires_confirmation) return '资料来源需核对';
  return '请在网页手填';
}

async function fill() {
  await operate(async () => {
    error.value = '';
    const approved = plan.value;
    if (!approved || approved.profile !== props.profileId || !selectedCount.value || result.value) return;
    const expiry = resolveExpiry(approved.resolve.expires_at);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new Error('匹配方案已过期，请重新预览。');
    const formId = approved.summary.bossCampus!.formId;
    const live = bossSnapshot(document, formId, approved.record?.section);
    if (live.summary.formRevision !== approved.summary.formRevision || live.snapshot !== approved.snapshot || formId !== entryId.value) {
      throw new Error('网页内容已经变化，请重新预览。');
    }
    if (approved.record) checkBossRecord(document, formId, approved.record, records.value);
    const values: Record<string, FillValue> = {};
    const overrides: string[] = [];
    for (const { field, item, ready, editable, draft, override, modeOptions } of rows.value) {
      if (!ready || !item?.value || !picked.value.includes(field.fieldId)) continue;
      if (override) overrides.push(field.fieldId);
      if (editable) {
        values[field.fieldId] = { type: 'string', value: draft.trim() };
        continue;
      }
      if (modeOptions.length) {
        values[field.fieldId] = { type: 'string', value: modeOptions.join('|') };
        continue;
      }
      const names = approved.record && field.keyCandidates[0] === 'education.school_name' ? schoolNames(approved.record) : [];
      values[field.fieldId] = names.length ? { ...item.value, schoolNames: names } : item.value;
    }
    armBossFill(document, approved.resolve.session_id, approved.summary.formRevision, approved.snapshot,
      Object.fromEntries(overrides.map(id => [id, values[id]])), approved.record?.section, values);
    const res = await requestBackground({ type: 'AR_FILL', payload: {
      session_id: approved.resolve.session_id, form_revision: approved.summary.formRevision,
      selected: Object.keys(values), values, overrides,
    } });
    requireReply(res);
    if (!('items' in res)) throw new Error('未收到写入回读报告，请先在网页核对。');
    result.value = res.items ?? [];
  });
}

watch(() => props.profileId, () => { resetPlan(); startView(); records.value = []; recordsLoaded.value = false; recordId.value = null; });
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => { timer = setInterval(() => { if (!busy.value) refresh(); }, 900); });
onUnmounted(() => { if (timer) clearInterval(timer); });
</script>

<template>
  <section ref="header" class="ar-jobs" aria-label="BOSS 校园简历">
    <ResumeModuleHeader site="BOSS" :title="module?.title" :active="!!module" :busy="busy"
      :count="list.length" @back="changeModule(0)" />
    <p v-if="error" class="ar-skill-note" role="alert">{{ error }}</p>
    <template v-if="!module">
      <ResumeModuleList v-slot="{ item: m }" site="BOSS" :modules="list" :busy="busy" @locate="locate">
        <button v-if="m.section" type="button" class="ar-jobs-use" :disabled="busy"
          :aria-label="'选择' + m.title" @click="changeModule(m.id)">选择此表单</button>
        <span v-else>本人填写</span>
      </ResumeModuleList>
    </template>
    <template v-else-if="plan">
      <p v-if="plan.record">对应记录 · {{ labelRecord(plan.record) }}</p>
      <p v-if="plan.englishRecord">对应记录 · {{ labelRecord(plan.englishRecord) }}</p>
      <p v-if="plan.workTypeNotice" class="ar-skill-note">档案未提供可核对的用工性质，请核对网页工作类型。</p>
      <p role="status">{{ result ? '已核对页面显示，未确认网站保存。' : overwriteCount ? '已选 ' + overwriteCount + ' 项覆盖，请核对网页原值和档案值。' : '只写入勾选项，未勾选的网页内容会保留。' }}</p>
      <p v-if="result && module.section === 'basics'" class="ar-target-notice">若网站仍提示必填，请在对应栏重新选择或编辑文字，再点到框外。</p>
      <p v-if="message && !result" role="status">{{ message }}</p>
      <details v-if="manual.length">
        <summary>需手动处理 {{ manual.length }} 项</summary>
        <ul><li v-for="(field, i) in manual" :key="i">{{ field.label }} · {{ field.reason }}</li></ul>
      </details>
    </template>
    <template v-else-if="view === 'add' && canAdd">
      <div class="ar-target">
        <p class="ar-target-current">新增记录</p>
        <p>只列出未填过且可区分的档案。确认后在网页新增一条空白记录。</p>
      </div>
      <label for="ar-boss-new-record">选择档案记录</label>
      <select id="ar-boss-new-record" v-model="newRecordId" class="ar-select" :disabled="busy || !addOptions.length">
        <option value="">{{ recordsLoaded && !addOptions.length ? '暂无可新增的档案记录' : '请选择记录' }}</option>
        <option v-for="record in addOptions" :key="record.id" :value="record.id">{{ labelRecord(record) }}</option>
      </select>
      <p v-if="recordsLoaded && !addOptions.length">已有相同经历或无法区分时，请先核对网页记录。</p>
      <div class="ar-target-actions">
        <button v-if="module.entries.length" type="button" class="ar-btn ar-btn-switch" :disabled="busy" @click="switchEntry">返回记录列表</button>
        <button v-if="!addOptions.length" class="ar-jobs-link" type="button" :disabled="busy" @click="operate(loadRecords)">重新读取</button>
        <button v-else type="button" class="ar-btn ar-btn-primary"
          :disabled="busy || !addOptions.some(record => record.id === newRecordId)" @click="addEntry">确认新增网页条目</button>
      </div>
    </template>
    <template v-else>
      <p v-if="module.section === 'basics' && module.entries.length === 1">仅匹配此表单，确认后才会写入。其他表单不受影响。</p>
      <div v-else class="ar-target ar-record-picker">
        <div v-if="entry && !showPicker" class="ar-record-heading">
          <p class="ar-target-current">{{ entry.kind === '空白' ? '填写空白' : '正在编辑' }} · {{ entry.label }}</p>
          <button v-if="module.addable && (canAdd || module.entries.length > 1)" type="button" class="ar-btn ar-btn-switch"
            :disabled="busy" @click="switchEntry">切换记录</button>
        </div>
        <p v-else-if="module.entries.length" class="ar-target-current">选择网页记录（{{ module.entries.length }}）</p>
        <p v-else>请先在网页添加条目，再返回匹配。</p>
        <div v-if="showPicker || (!module.addable && module.entries.length > 1)" class="ar-target-actions">
          <button v-for="each in module.entries" :key="each.id" type="button" class="ar-jobs-record"
            :disabled="busy || (!showPicker && entryId === each.id)" :aria-pressed="entryId === each.id" @click="changeEntry(each.id)">
            <span>{{ each.label }}</span>
            <b>{{ entryId === each.id ? (showPicker ? '继续编辑' : '已选择') : each.kind === '空白' ? '填写空白' : '编辑' }}</b>
          </button>
        </div>
        <p v-if="showPicker && hasBlank" class="ar-target-notice">已有空白记录，请直接填写。</p>
        <p v-else-if="!showPicker && entry?.identity?.pendingWorkType && !target" class="ar-target-notice">请按公司和在职时间选择工作或实习记录，无需先选网页工作类型。</p>
        <p v-else-if="!showPicker && module.section === 'work' && entry && !entry.section && !entry.identity?.pendingWorkType" class="ar-target-notice">无法确认网页工作类型，请在网页核对。</p>
      </div>
      <template v-if="!showPicker && module.section !== 'basics' && entry">
        <label for="ar-boss-record">{{ module.title }} · {{ recordId === null && target ? '已自动匹配' : '选择记录' }}</label>
        <select id="ar-boss-record" class="ar-select" :disabled="busy || !recordOptions.length" :value="target?.id ?? ''" @change="changeRecord">
          <option value="">{{ recordsLoaded && !recordOptions.length ? '暂无符合条件的记录' : '请选择记录' }}</option>
          <option v-for="record in recordOptions" :key="record.id" :value="record.id">{{ labelRecord(record) }}</option>
        </select>
        <button v-if="!recordsLoaded && !busy" class="ar-jobs-link" type="button" @click="operate(loadRecords)">重新读取</button>
      </template>
      <p v-if="message" role="status">{{ message }}</p>
      <button v-if="entry && !showPicker" type="button" class="ar-btn ar-btn-primary ar-jobs-start"
        :disabled="busy || (!entry.section && !entry.identity?.pendingWorkType) || (entry.section !== 'basics' && !target)" @click="preview">
        {{ busy ? '处理中…' : '解析并匹配' }}
      </button>
      <div v-if="showPicker && canAdd" class="ar-jobs-bottom">
        <span>网页上没有这段经历？</span>
        <button type="button" class="ar-jobs-link" :disabled="busy" @click="chooseNew">＋ 新增记录</button>
      </div>
    </template>
  </section>

  <template v-if="plan">
    <div class="ar-divider" role="separator"></div>
    <template v-if="!result">
      <div class="ar-stats">
        <span class="ar-stat-ok">可填 <b>{{ readyRows.length }}</b></span>
        <span>已有 <b>{{ protectedRows.length + selectedLabels.length }}</b></span>
        <span class="ar-stat-warn">待核对 <b>{{ reviewRows.length + draftRows.filter(r => !r.ready).length }}</b></span>
      </div>
      <div v-if="readyRows.length" class="ar-stats">
        <button type="button" class="ar-btn" :disabled="busy || !ordinaryRows.some(r => !r.override)" @click="selectBlanks">全选空白项</button>
        <button type="button" class="ar-btn" :disabled="busy" @click="picked = []">取消全选</button>
      </div>
      <div class="ar-list">
        <div v-for="row in draftRows" :key="row.field.fieldId" class="ar-field">
          <label class="ar-check">
            <input v-model="picked" type="checkbox" :disabled="busy || !row.ready" :value="row.field.fieldId">
            <span class="ar-label">{{ row.field.label }} · 核对后单独勾选</span>
            <span :class="row.ready ? 'ar-stat-ok' : 'ar-stat-warn'">{{ row.draft.length }}{{ row.limit === null ? ' 字' : '/' + row.limit }}</span>
          </label>
          <details v-if="row.override" class="ar-jobs-preview"><summary>覆盖 · 查看网页原值</summary><div>{{ row.field.current_value }}</div></details>
          <details class="ar-jobs-preview"><summary>原文 {{ row.text.length }} 字{{ row.long ? '，超过网页上限' : '' }}</summary><div>{{ row.text }}</div></details>
          <p v-if="row.limit !== null && row.draft.length > row.limit" class="ar-stat-warn">
            还需精简 {{ row.draft.length - row.limit }} 字，符合上限后可勾选。
          </p>
          <p v-else-if="!row.draft.trim()">请输入草稿后勾选。</p>
          <p v-else>{{ row.long && row.draft === row.localDraft ? '已在本机摘选原文。' : '' }}请核对后勾选，修改只用于本次填写。</p>
          <textarea :aria-label="row.field.label + '本次草稿'" class="ar-select" style="height: 7em; width: 100%; resize: vertical; white-space: pre-wrap"
            :value="row.draft" :disabled="busy" @input="setDraft(row.field.fieldId, ($event.target as HTMLTextAreaElement).value)"></textarea>
          <div v-if="row.long && row.item && row.limit !== null">
            <DraftShortener :key="plan.resolve.session_id" :profile="plan.profile" :revision="plan.resolve.profile_revision"
              :session="plan.resolve.session_id" :form="plan.summary.formRevision" :item="row.item"
              :original="row.text" :draft="row.draft" :limit="row.limit" :current="currentPlan"
              :busy="busy" @adopt="setDraft(row.field.fieldId, $event)" />
            <button v-if="row.draft !== row.localDraft" class="ar-btn" type="button"
              :disabled="busy" @click="setDraft(row.field.fieldId, row.localDraft)">恢复初稿</button>
          </div>
          <ClubReviewHint v-if="row.clubSummary" :item="row.item" :profile="plan.profile" />
        </div>
        <div v-for="row in ordinaryRows" :key="row.field.fieldId" class="ar-field">
          <label class="ar-check">
            <input v-model="picked" type="checkbox" :value="row.field.fieldId" :disabled="busy">
            <span class="ar-label">{{ row.field.label }}</span>
            <span v-if="row.override" class="ar-tag ar-tag-dirty">覆盖</span>
            <span v-if="row.override" class="ar-plan-value" :title="row.field.current_value + ' → ' + row.text">{{ row.field.current_value }} → {{ row.text }}</span>
            <span v-else-if="row.item?.value" class="ar-plan-value" :title="row.text">{{ row.text }}</span>
          </label>
          <details v-if="row.override || row.field.control.type === 'textarea' || row.text.length > 12" class="ar-jobs-preview">
            <summary>{{ row.override ? '对比网页与档案' : '查看完整内容' }}</summary>
            <div v-if="row.override">网页 · {{ row.field.current_value }}</div>
            <div>档案 · {{ row.text }}</div>
          </details>
        </div>
        <div v-for="label in selectedLabels" :key="'selected-' + label" class="ar-field">
          <div class="ar-field-line">
            <span class="ar-label">{{ label }}</span>
            <span class="ar-type">网页已选，保留原值</span>
          </div>
        </div>
        <div v-for="row in [...reviewRows, ...protectedRows]" :key="row.field.fieldId" class="ar-field">
          <div class="ar-field-line">
            <span class="ar-label">{{ row.field.label }}</span>
            <span class="ar-type">{{ row.same ? '与档案一致' : row.long ? '超出 ' + row.limit + ' 字，请手填' : rowHint(row.field, row.item) }}</span>
          </div>
          <button v-if="canConfirmNone(row.field, row.item)" type="button" class="ar-jobs-link"
            :disabled="busy" @click="confirmNoOverseas(row.field.fieldId)">确认无海外经历并记入本段档案</button>
          <ClubReviewHint v-if="row.field.keyCandidates[0] === 'basics.club_activities_summary'"
            :item="row.item" :profile="plan.profile" />
        </div>
      </div>
    </template>
    <template v-else>
      <div class="ar-stats">
        <span v-for="(label, status) in reportLabels" :key="status"
          :class="{ 'ar-stat-ok': status === 'filled', 'ar-stat-warn': status === 'failed' }">
          {{ label }} <b>{{ result.filter(item => item.status === status).length }}</b>
        </span>
      </div>
      <div class="ar-list" aria-label="填写结果">
        <div v-for="item in result" :key="item.field_id" class="ar-field">
          <div class="ar-field-line">
            <span class="ar-label"><i class="ar-dot" :class="'ar-dot-' + item.status"></i>
              {{ plan.summary.fields.find(field => field.fieldId === item.field_id)?.label }}
            </span>
            <span class="ar-type">{{ reportLabels[item.status] }}</span>
          </div>
          <div class="ar-field-sub"><span class="ar-miss-reason">{{ item.status === 'filled' ? '回读一致' : item.reason || '请核对网页' }}</span></div>
        </div>
      </div>
    </template>
    <FieldAssist manual v-if="!result && plan.summary.bossCampus" :key="plan.resolve.session_id"
      ref="assistPanel" :profile="plan.profile" :section="plan.summary.bossCampus.section" :title="plan.summary.bossCampus.title"
      :session="plan.resolve.session_id" :revision="plan.resolve.profile_revision" :version="plan.summary.formRevision"
      :targets="assistTargets" :busy="busy" :current="currentPlan" @adopt="adopt" />
    <footer class="ar-foot ar-foot-actions ar-foot-sticky">
      <button class="ar-btn" type="button" :disabled="busy" @click="preview">再次解析</button>
      <button v-if="!result && assistTargets.length" class="ar-btn ar-btn-assist" type="button"
        :disabled="busy" @click="assistPanel?.toggle()">AI 解析（{{ assistTargets.length }}）</button>
      <button v-if="plan.record || module?.entries.length !== 1" class="ar-btn"
        :class="result || !selectedCount ? 'ar-btn-primary ar-switch-next' : 'ar-btn-switch'"
        type="button" :disabled="busy" @click="switchEntry">切换记录</button>
      <button v-if="!result" class="ar-btn" :class="{ 'ar-btn-primary': selectedCount || !plan.record }" type="button" :disabled="busy || !selectedCount" @click="fill">{{ busy ? '填写中…' : (overwriteCount && overwriteCount === selectedCount ? '确认覆盖' : '确认填充') + '（' + selectedCount + '）' }}</button>
    </footer>
  </template>
</template>
