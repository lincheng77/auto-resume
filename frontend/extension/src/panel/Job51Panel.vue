<script setup lang="ts">
import { computed, ref, watch, shallowRef, nextTick, onBeforeUnmount } from 'vue';
import ResumeModuleList from './ResumeModuleList.vue';
import ResumeModuleHeader from './ResumeModuleHeader.vue';
import { openJob51, resumeJob51, job51SwitchHint, saveAndSwitchJob51, type Job51Opening, type SwitchTarget } from '../adapters/job51-switch';
import Job51Certificates from './Job51Certificates.vue';
import Job51Skills from './Job51Skills.vue';
import { matchingEducation } from '../education';
import { parseJob51, type Job51Action, type Job51Module } from '../adapters/job51';
import { isPracticeForm, practiceSources, job51LanguageBindings, canBindJob51Record, isAwardSummary, validJob51Bindings, type Job51Bindings } from '../adapters/job51-scope';
import type { ParseSummary } from '../parser/types';
import type { RecordSummary } from '../messaging';

const props = defineProps<{
  profileId: string;
  modules: Job51Module[];
  snapshot?: ParseSummary['job51'];
  records: RecordSummary[];
  busy: boolean;
  recordLabel: string;
  familyNotice: { formId: number; hint: string } | null;
  report: boolean;
  shown: boolean;
  verified?: (form: HTMLElement) => boolean;
}>();
const emit = defineEmits<{
  visit: [module: Job51Module, action: Job51Action, formId?: number];
  records: [];
  batchBusy: [value: boolean];
  match: [formId: number, bindings: Job51Bindings, otherCertificate: boolean, autoLanguage?: boolean];
  reset: [];
  refresh: [];
}>();

const target = shallowRef<Job51Module>();
const opened = shallowRef<Job51Opening>();
const targetModule = computed(() => props.modules.find(m => m.id === target.value?.id &&
  m.title === target.value.title && m.route === target.value.route));
// 展开时的快照仅用于保存校验。网页上编辑、删除或重排后，列表始终取本轮扫描。
const liveList = computed(() => !!targetModule.value?.forms.some(f => f.id === opened.value?.formId && f.kind));
const actions = computed(() => liveList.value ? targetModule.value : opened.value?.source ?? targetModule.value);
watch(targetModule, m => {
  const current = opened.value;
  if (!m || !current || !liveList.value || props.busy || run) return;
  const old = current.source;
  if (!current.action && JSON.stringify([old.edits, old.savedCount, old.forms]) ===
      JSON.stringify([m.edits, m.savedCount, m.forms])) return;
  try {
    // 只刷新当前可见的其他卡片，绝不把已删除的卡当作旧序号指向的记录。
    opened.value = resumeJob51(document, m, current.formId);
  } catch {
    notice.value = '网页记录已变更，请重新选择。';
  }
});
const peers = computed(() => opened.value?.source.forms.filter(f => f.id !== opened.value?.formId) ?? []);
const mode = computed(() => {
  const entry = opened.value;
  if (!entry) return '';
  if (entry.action === '添加') return '新增';
  if (entry.action) return '编辑 · ' + entry.action.label;
  return entry.source.forms.find(f => f.id === entry.formId)?.kind || '填写';
});
const editOptions = computed(() => {
  const action = opened.value?.action;
  return actions.value?.edits.filter(e => liveList.value || typeof action !== 'object' || action.key !== e.key) ?? [];
});
// 51job 在行内编辑时会暂时移除标题的「添加」。已展开列表可请求新增，
// 但真正点击必须等保存回读后重新找到唯一的添加入口。
const canRequestAdd = computed(() => !!actions.value?.addKey || !!opened.value?.source.addKey ||
  (!!opened.value && !opened.value.action && !!current.value?.kind));
const hasNext = computed(() => !!opened.value && !!(peers.value.length || editOptions.value.length || canRequestAdd.value));
const switchLocked = computed(() => props.busy || (!!opened.value && !props.verified));
const switchHint = computed(() => {
  if (props.busy || props.verified || !hasNext.value || !current.value || !props.shown) return '';
  return job51SwitchHint(document, current.value.id);
});
const showCardLabel = computed(() => (actions.value?.savedCount ?? 0) > 1 ||
  (!!opened.value && !opened.value.action));

function continueLabel(m: Job51Module, f: Job51Module['forms'][number]) {
  if (f.kind && m.forms.filter(item => item.kind === f.kind).length === 1) return '继续' + f.kind;
  return '继续' + (f.kind || '填写') + ' · ' + f.label;
}
const notice = ref('');
const working = ref('');
let run: AbortController | undefined;

function stop() {
  run?.abort();
  run = undefined;
  working.value = '';
}
onBeforeUnmount(stop);
watch(() => props.shown, shown => { if (!shown) stop(); });
watch(targetModule, mod => {
  if (!mod && target.value) {
    stop();
    target.value = undefined;
    opened.value = undefined;
  }
});

function selectModule(m: Job51Module) {
  // 已展开的普通单条表单直接恢复匹配界面。多表单和批量入口仍由用户指定。
  const single = m.forms.length === 1 ? m.forms[0] : undefined;
  if (single?.kind && m.section && !['certificates', 'skills', 'family', 'language'].includes(m.section)) {
    choose(m, single.id);
    return;
  }
  notice.value = '';
  target.value = m;
  emit('visit', m, '');
  if (m.section === 'certificates') emit('records');
}

async function enter(action: SwitchTarget) {
  const mod = actions.value;
  if (!mod || switchLocked.value || run) return;
  const controller = new AbortController();
  run = controller;
  const signal = controller.signal;
  const previous = opened.value;
  notice.value = '';
  try {
    let source = mod;
    if (previous) {
      working.value = '正在核对并保存当前记录…';
      emit('batchBusy', true);
      const result = await saveAndSwitchJob51(document, previous, action, props.verified, signal);
      if (signal.aborted) return;
      emit('reset');
      emit('refresh');
      opened.value = undefined;
      choice.value = 0;
      chosen.value = {};
      if (!result.action) {
        notice.value = '已保存。下一入口有变化，请重新选择。';
        return;
      }
      source = result.source;
      action = result.action;
    }
    if (typeof action === 'object' && 'formId' in action) {
      emit('batchBusy', false);
      await nextTick();
      if (!signal.aborted) choose(source, action.formId);
      return;
    }
    working.value = '正在打开网页表单…';
    const next = await openJob51(document, source, action, signal);
    if (signal.aborted) return;
    emit('refresh');
    if (previous) emit('batchBusy', false);
    await nextTick();
    const fresh = targetModule.value;
    if (signal.aborted || !fresh || fresh.forms.length !== 1 || fresh.forms[0].id !== next.formId) return;
    opened.value = fresh.forms[0].kind ? resumeJob51(document, fresh, next.formId) : next;
    choose(fresh, next.formId);
  } catch (err) {
    if (!signal.aborted) {
      notice.value = err instanceof Error ? err.message : '请手动核对当前网页。';
      emit('refresh');
    }
  } finally {
    if (previous) emit('batchBusy', false);
    if (run === controller) {
      working.value = '';
      run = undefined;
    }
  }
}

const skillId = ref(0);
const skillModule = computed(() => props.modules.find(m => m.id === skillId.value && m.section === 'skills'));
const choice = ref(0);
const chosen = ref<Job51Bindings>({});
const languagePending = ref(false);
const languageHint = ref('');
const languageReview = ref(false);
// 等本次档案摘要返回再判断，避免用上一份档案绑定或二次解析时循环触发。
watch([() => props.records, () => props.busy], () => {
  if (!languagePending.value || props.busy || selected.value?.section !== 'language') return;
  languagePending.value = false;
  const plan = job51LanguageBindings(selected.value, slots.value.map(s => s.label), props.records);
  if (!plan) {
    languageReview.value = true;
    languageHint.value = '同一栏有多条考试记录或多个栏位共用记录，请核对。每条记录只用一次。';
    return;
  }
  if (!Object.keys(plan.bindings).length) {
    languageHint.value = '档案中没有符合当前栏位的语种，请先补充语言考试记录。';
    return;
  }
  chosen.value = plan.bindings;
  emit('match', choice.value, plan.bindings, false, true);
});
const otherCertificate = ref(false);
const selected = computed(() => props.modules.find(m => m.forms.some(f => f.id === choice.value)));
const current = computed(() => selected.value?.forms.find(f => f.id === choice.value));
const practice = computed(() => !!selected.value && isPracticeForm(selected.value.title));
const slots = computed(() => (current.value?.slots ?? []).map(slot => ({
  ...slot,
  options: props.records.filter(r => practice.value ? practiceSources.has(r.section) : canBindJob51Record(selected.value!, r, slot.id)),
})));
const active = computed(() => Object.fromEntries(slots.value.flatMap(s => chosen.value[s.id] ? [[s.id, chosen.value[s.id]]] : [])));
const ready = computed(() => {
  if (!selected.value) return false;
  if (selected.value.section === 'basics') return true;
  if (practice.value) return slots.value.length === 1 && slots.value[0].options.some(r => r.id === active.value['g-form-1']);
  const groups = Object.keys(active.value);
  return groups.length > 0 && validJob51Bindings(selected.value, groups, active.value, props.records);
});
const openCount = computed(() => props.modules.reduce((n, m) => n + m.forms.length, 0));
watch(current, (form) => {
  if (!form) {
    choice.value = 0;
    opened.value = undefined;
  }
});
// 只使用本次重新读取的档案。没有校名、证据冲突或同校多解时保留手选。
watch(() => props.records, () => {
  const slot = slots.value[0];
  if (!slot || selected.value?.section !== 'education' || chosen.value[slot.id]) return;
  try {
    const hits = matchingEducation(parseJob51(document, choice.value).fields, slot.options);
    if (hits.length === 1) chosen.value[slot.id] = hits[0].id;
  } catch { /* 表单已切换，交由重新选择处理 */ }
});
function choose(m: Job51Module, formId: number) {
  notice.value = '';
  if (m.section === 'skills') {
    skillId.value = m.id;
    emit('records');
    return;
  }
  if (m.section === 'family') {
    emit('visit', m, '', formId);
    emit('match', formId, {}, false);
    return;
  }
  if (!opened.value && m.forms.some(f => f.id === formId && f.kind)) {
    try {
      opened.value = resumeJob51(document, m, formId);
      target.value = m;
    } catch {
      notice.value = '网页表单已变化，请重新选择。';
      emit('refresh');
      return;
    }
  }
  languageReview.value = false;
  languagePending.value = m.section === 'language';
  languageHint.value = '';
  choice.value = formId;
  chosen.value = Object.fromEntries((current.value?.slots ?? []).map(s => [s.id, '']));
  otherCertificate.value = false;
  emit('visit', m, '', formId);
  if (m.section !== 'basics') emit('records');
}
function back() {
  stop();
  notice.value = '';
  target.value = undefined;
  opened.value = undefined;
  languagePending.value = false;
  skillId.value = 0;
  choice.value = 0;
  chosen.value = {};
  otherCertificate.value = false;
  emit('reset');
}
</script>

<template>
  <section class="ar-jobs" aria-label="前程无忧简历">
    <ResumeModuleHeader site="51job" :title="snapshot?.title || skillModule?.title || current?.label || targetModule?.title"
      :active="!!(snapshot || current || skillModule || targetModule)" :busy="busy"
      :count="modules.length" :open-count="openCount" @back="back" />
    <div v-if="actions" class="ar-target">
      <p v-if="working" role="status">{{ working }}</p>
      <template v-else-if="opened || !actions.forms.length">
        <p v-if="opened" class="ar-target-current">
          {{ '正在' + mode }}
        </p>
        <p v-else>{{ actions.savedCount ? '网页已有 ' + actions.savedCount + ' 条记录，请选择要编辑的记录或新增。' : '请选择网页操作。' }}</p>
        <p v-if="switchHint && !notice" class="ar-target-notice" role="status">{{ switchHint }}</p>
        <div v-if="peers.length" class="ar-target-actions">
          <button v-for="f in peers" :key="f.id" type="button" :disabled="switchLocked" class="ar-jobs-use"
            @click="enter({ formId: f.id })">保存并{{ continueLabel(actions, f) }}</button>
        </div>
        <div v-else class="ar-target-actions">
          <button v-for="item in editOptions" :key="item.key" type="button" :disabled="switchLocked"
            :class="showCardLabel ? 'ar-jobs-record' : 'ar-jobs-link'"
            :aria-label="(opened ? '保存并编辑' : '编辑') + actions.title + (showCardLabel ? ' ' + item.label : '')"
            @click="enter(item)">
            <span v-if="showCardLabel">{{ item.label }}</span>
            <b>{{ opened ? '保存并编辑' : '编辑' }}</b>
          </button>
          <button v-if="canRequestAdd" class="ar-jobs-use" type="button"
            :aria-label="(mode === '新增' ? '保存并继续新增' : opened ? '保存并新增' : '新增') + actions.title"
            :disabled="switchLocked" @click="enter('添加')">
            {{ mode === '新增' ? '保存并继续新增' : opened ? '保存并新增' : '新增' }}
          </button>
        </div>
        <p v-if="opened && actions.section === 'certificates'">网页上另有 {{ actions.savedCount }} 条证书</p>
        <p v-if="actions.savedCount > actions.edits.length">未列出的记录请在网页编辑。</p>
        <p v-if="!opened && !actions.edits.length && !actions.addKey">{{ actions.hint }}</p>
      </template>
      <template v-else-if="!current && !snapshot">
        <p>网页已展开表单，请选择要继续填写的那一张。</p>
        <div class="ar-target-actions">
          <button v-for="f in actions.forms" :key="f.id" type="button" class="ar-jobs-use" :disabled="busy"
            @click="choose(actions, f.id)">{{ continueLabel(actions, f) }}</button>
        </div>
      </template>
      <p v-if="notice" role="alert" class="ar-target-notice">{{ notice }}</p>
      <p v-if="familyNotice && actions.forms.some(f => f.id === familyNotice?.formId)" class="ar-member-note">{{ familyNotice.hint }}</p>
    </div>
    <Job51Certificates v-if="targetModule?.section === 'certificates' && !snapshot && !current"
      :module="targetModule" :profile-id="profileId" :records="records" :busy="busy" :shown="shown"
      @busy="emit('batchBusy', $event)" @refresh="emit('refresh')" />
    <template v-if="snapshot">
      <p v-if="recordLabel">{{ snapshot.section === 'family' ? '按亲属关系自动匹配' : '对应记录' }} · {{ recordLabel }}</p>
      <p role="status">{{ hasNext ? '切换时会先核对并保存。未填完请在网页手动处理。' : report ? '请在网页核对结果，确认无误后手动保存。' : '只填写这张表单中勾选的字段，由你在网页保存。' }}</p>
      <details v-if="snapshot.manual.length">
        <summary>需手动处理 {{ snapshot.manual.length }} 项</summary>
        <ul><li v-for="(item, i) in snapshot.manual" :key="i">{{ item.label }} · {{ item.reason }}</li></ul>
      </details>
    </template>
    <Job51Skills v-else-if="skillModule" :module="skillModule" :profile-id="profileId" :records="records"
      :busy="busy" @busy="emit('batchBusy', $event)" @add="emit('visit', skillModule, '添加')"
      @single="(id, record) => emit('match', id, { 'g-form-1': record }, false)" />
    <template v-else-if="current">
      <p>仅匹配此表单，确认后才会写入。其他表单不受影响。</p>
      <p v-if="selected && isAwardSummary(selected.title)">按档案顺序汇总获奖记录。处分情况请本人核对并补充。</p>
      <p v-if="selected?.section === 'education'">按校名和别名匹配，已有值默认保留。</p>
      <p v-if="practice">请选择在校期间的记录，日期和项目描述都取自这一条。</p>
      <p v-if="selected?.section === 'language'" role="status">{{ languageHint || '正在按语种匹配考试记录…' }}</p>
      <template v-for="(slot, i) in (selected?.section === 'language' && !languageReview ? [] : slots)" :key="slot.id">
        <label :for="i ? slot.id : 'ar-job51-record'">{{ slot.label }} · 选择记录</label>
        <select :id="i ? slot.id : 'ar-job51-record'" v-model="chosen[slot.id]" class="ar-select" :disabled="busy">
          <option value="">{{ busy ? '读取中…' : !slot.options.length ? '暂无符合条件的记录' : slots.length > 1 ? '跳过此栏' : '请选择一条记录' }}</option>
          <option v-for="r in slot.options" :key="r.id" :value="r.id"
            :disabled="Object.values(active).includes(r.id) && chosen[slot.id] !== r.id">
            {{ practice ? practiceSources.get(r.section)?.label + ' · ' : '' }}{{ r.relation || r.language ? (r.relation || r.language) + ' · ' : '' }}{{ r.label }}{{ r.section === 'education' && r.education_level ? ' · ' + r.education_level : '' }}
          </option>
        </select>
      </template>
      <label v-if="current.certificateNote">
        <input v-model="otherCertificate" type="checkbox" :disabled="busy" />
        证书不在列表，选择「其他」并将证书名称写入备注
      </label>
      <button v-if="selected?.section !== 'language' || languageReview" type="button" class="ar-btn ar-btn-primary ar-jobs-start"
        :disabled="busy || !ready"
        @click="emit('match', current.id, active, !!current.certificateNote && otherCertificate)">{{ busy ? '处理中…' : '解析并匹配' }}</button>
    </template>
    <template v-else-if="!targetModule">
      <ResumeModuleList v-slot="{ item: m }" site="51job" :modules="modules" :busy="busy" @locate="emit('visit', $event, '')">
        <button v-if="m.section === 'skills' && (m.forms.length || m.addKey || m.savedCount)" type="button"
          class="ar-jobs-use" :disabled="busy" :aria-label="'选择' + m.title" @click="choose(m, 0)">批量填写</button>
        <button v-if="m.forms.some(f => f.kind)" class="ar-jobs-use" type="button" :disabled="busy"
          :aria-label="'选择' + m.title" @click="selectModule(m)">选择此表单</button>
        <template v-else-if="m.section && m.forms.length && m.section !== 'skills'">
          <button v-for="(f, i) in m.forms" :key="f.id" class="ar-jobs-use" type="button" :disabled="busy"
            :aria-label="(m.section === 'family' ? '解析并匹配' : '选择') + f.label" @click="choose(m, f.id)">
            {{ m.forms.length > 1 ? '选择第 ' + (i + 1) + ' 条' : m.section === 'family' ? '解析并匹配' : '选择此表单' }}
          </button>
        </template>
        <button v-else-if="m.section && m.section !== 'skills' && (m.addKey || m.edits.length)"
          type="button" class="ar-jobs-use" :disabled="busy" :aria-label="'选择' + m.title" @click="selectModule(m)">选择此表单</button>
        <span v-else-if="m.section !== 'skills' || !(m.forms.length || m.savedCount || m.addKey)">{{ m.hint }}</span>
        <p v-if="familyNotice && m.forms.some(f => f.id === familyNotice?.formId)" role="status"
          class="ar-member-note">{{ familyNotice.hint }}</p>
      </ResumeModuleList>
    </template>
  </section>
</template>
