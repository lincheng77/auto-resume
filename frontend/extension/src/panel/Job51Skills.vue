<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { job51SkillArea, type Job51Module } from '../adapters/job51';
import { blankSkillFormId, type SkillPick, skillKey, inspectSkillForm, inspectSkillPick, saveSkillBatch, skillPicks, type SkillMenu } from '../adapters/job51-skills';
import type { RecordSummary } from '../messaging';

const props = defineProps<{
  module: Job51Module;
  profileId: string;
  records: RecordSummary[];
  busy: boolean;
}>();
const emit = defineEmits<{
  busy: [value: boolean];
  add: [];
  single: [formId: number, id: string];
}>();

const rows = computed(() => skillPicks(props.records));
const menu = ref<SkillMenu>();
const components = ref<Record<string, string>>({});
const scanning = ref(false);
const skipUnavailable = ref(true);
const omitted = ref<string[]>([]);
const manualUpdates = ref(new Map<string, NonNullable<SkillPick['update']>>());
const done = ref<string[]>([]);
const running = ref(false);
const pendingSave = ref(false);
const focusId = ref('');
const message = ref('');
const stopped = ref(false);
const area = ref<ReturnType<typeof job51SkillArea> | null>(null);
let controller: AbortController | null = null;

function refresh() {
  try { area.value = job51SkillArea(document, props.module.id); }
  catch { area.value = null; }
}
watch(() => props.module, refresh, { immediate: true });

const initialRoute = area.value?.route;
const unknown = computed(() => area.value?.cards.filter(c => !c.name).length ?? 0);
const list = computed(() => rows.value.map(row => {
  const saved = done.value.includes(row.id);
  const review = inspectSkillPick(row, area.value?.cards ?? [], menu.value);
  const component = review.choices.find(name => name === components.value[row.id]);
  const update = review.update;
  const requested = manualUpdates.value.get(row.id);
  const manual = update && requested?.id === update.id && requested.boxId === update.boxId && requested.name === update.name && requested.level === update.level;
  // 一张网页卡对应多条档案记录时，不能自动决定用哪一条。
  const auto = update?.automatic && rows.value.filter(r => skillKey(r.name) === skillKey(row.name)).length === 1;
  const locked = saved || (!update && !review.eligible && !component);
  const checked = !locked && !omitted.value.includes(row.id) && (!update || !!auto || !!manual);
  const priority = review.levels.join(' → ');
  const preview = review.levels.length > 1 && !locked && review.matchedLevel;
  const hint = saved ? '已保存' : update ? (checked ? (auto ? '将升级' : '将覆盖') : '可覆盖') :
    component ? '仅填 ' + component : review.hint ||
    (focusId.value === row.id ? (running.value ? '处理中' : '待核对') : '');
  const levelLabel = saved && review.currentLevel ? review.currentLevel :
    update ? update.level + ' → ' + (review.matchedLevel ?? review.levels[0]) :
    preview ? '本页选' + preview : priority || '缺等级';
  return { ...row, locked, component, choices: review.choices, priority, levelLabel, update, checked, hint };
}));
const selected = computed(() => list.value.filter(item => item.checked));
const additions = computed(() => selected.value.filter(item => !item.update));
const replacements = computed(() => selected.value.filter(item => item.update));
const canUpdate = computed(() => list.value.some(item => item.update && !item.locked));
const changed = computed(() => area.value?.route !== initialRoute);
const closeBlankId = computed(() => replacements.value.length && area.value ? blankSkillFormId(area.value) : undefined);
const unavailable = computed(() => changed.value || !area.value || area.value.forms.length > 1);
const blockUpdate = computed(() => unavailable.value || (!!area.value?.forms.length && !closeBlankId.value));
const blockAdd = computed(() => unavailable.value || (!area.value?.forms.length && !area.value?.info.addKey));

function toggle(row: (typeof list.value)[number]) {
  if (props.busy || row.locked) return;
  if (row.update) {
    if (row.checked) manualUpdates.value.delete(row.id);
    else manualUpdates.value.set(row.id, row.update);
    message.value = '';
    refresh();
  }
  omitted.value = row.checked ? [...omitted.value, row.id] : omitted.value.filter(id => id !== row.id);
}

function clearSelection(onlyUpdates = false) {
  manualUpdates.value.clear();
  const ids = list.value.filter(row => !onlyUpdates || row.update).map(row => row.id);
  omitted.value = [...new Set([...omitted.value, ...ids])];
}

function stop() {
  controller?.abort();
}
function visibilityChanged() {
  if (document.hidden) stop();
}
onBeforeUnmount(() => {
  stop();
  if (running.value || scanning.value) emit('busy', false);
});

function chooseComponent(id: string, name: string) {
  if (props.busy || scanning.value || running.value) return;
  components.value[id] = components.value[id] === name ? '' : name;
  omitted.value = omitted.value.filter(item => item !== id);
}

async function inspect() {
  if (props.busy || scanning.value || running.value || pendingSave.value || !area.value || changed.value) return;
  const abort = new AbortController();
  controller = abort;
  scanning.value = true;
  stopped.value = false;
  message.value = '正在读取当前网页的技能和等级选项…';
  emit('busy', true);
  document.addEventListener('visibilitychange', visibilityChanged);
  window.addEventListener('pagehide', stop);
  try {
    const options = await inspectSkillForm(props.module.id, area.value.route, abort.signal);
    if (abort.signal.aborted) return;
    refresh();
    menu.value = options;
    components.value = {};
    focusId.value = '';
    message.value = '已检测网页选项，保留了你取消的勾选。请核对后再开始。';
  } catch (err) {
    stopped.value = true;
    message.value = abort.signal.aborted ? '检测已停止' : err instanceof Error ? err.message : '检测失败，请重新核对';
  } finally {
    document.removeEventListener('visibilitychange', visibilityChanged);
    window.removeEventListener('pagehide', stop);
    scanning.value = false;
    controller = null;
    emit('busy', false);
  }
}

async function start(overwrite: boolean) {
  const picks = overwrite ? replacements.value : additions.value;
  if (props.busy || scanning.value || running.value || pendingSave.value || !picks.length || !area.value ||
      (overwrite ? blockUpdate.value : blockAdd.value)) return;
  const queue = picks.map(({ id, name, level, component, update }) => ({ id, name, level, component, update }));
  const before = done.value.length;
  let skipped = 0;
  let existing = 0;
  const route = area.value.route;
  const abort = new AbortController();
  controller = abort;
  stopped.value = false;
  running.value = true;
  emit('busy', true);
  document.addEventListener('visibilitychange', visibilityChanged);
  window.addEventListener('pagehide', stop);
  try {
    await saveSkillBatch(props.module.id, route, props.profileId, queue, abort.signal, (pick, step) => {
      focusId.value = pick.id;
      const index = queue.findIndex(x => x.id === pick.id) + 1;
      pendingSave.value = step === 'saving';
      if (step === 'skipped') skipped++;
      if (step === 'exists') existing++;
      if (overwrite && (step === 'exists' || step === 'skipped')) omitted.value.push(pick.id);
      if (step === 'saved' || step === 'exists') {
        if (step === 'saved') done.value.push(pick.id);
        refresh();
      }
      const status = { prepare: '核对', checking: '检测网页选项', skipped: '已跳过', fill: '填写',
        saving: '核验保存结果', saved: '已保存', exists: '网页已有' };
      message.value = index + ' / ' + queue.length + ' · ' + status[step] + ' · ' + (pick.component ?? pick.name);
    }, { closeBlankId: closeBlankId.value, skipUnavailable: skipUnavailable.value, onMenu: options => { menu.value = options; } });
    focusId.value = '';
    const count = done.value.length - before;
    message.value = overwrite
      ? '本次已核验更新等级 ' + count + ' 条。' + (skipped ? '无可用升级或无唯一匹配 ' + skipped + ' 条。' : '') +
        (existing ? '原等级已符合 ' + existing + ' 条。' : '')
      : '本次已核验保存 ' + count + ' 条，跳过 ' + (skipped + existing) + ' 条。' +
        (skipped ? '其中 ' + skipped + ' 条无唯一匹配，原因见列表。' : '') +
        (existing ? '网页已有 ' + existing + ' 条。' : '');
  } catch (err) {
    stopped.value = true;
    const name = rows.value.find(r => r.id === focusId.value)?.name || '本条';
    const reason = pendingSave.value ? '已请求保存，未核实结果。请先核对网页，勿重复添加。'
      : abort.signal.aborted ? '已停止，请核对当前表单。'
      : err instanceof Error ? err.message : '执行中断，请核对当前表单。';
    message.value = name + ' · ' + reason + (done.value.length > before ? ' · 本次已核验保存 ' + (done.value.length - before) + ' 条' : '');
  } finally {
    document.removeEventListener('visibilitychange', visibilityChanged);
    window.removeEventListener('pagehide', stop);
    if (overwrite) manualUpdates.value.clear();
    refresh();
    running.value = false;
    controller = null;
    emit('busy', false);
  }
}
</script>

<template>
  <div v-if="area?.inlineBoxId && !running && !scanning" class="ar-skills">
    <p v-if="message && stopped" class="ar-skill-note" role="status">{{ message }}</p>
    <p>网页正在编辑已有技能。请先在网页保存或取消，再继续批量填写。</p>
    <button type="button" class="ar-jobs-link" :disabled="busy" @click="refresh">重新检查</button>
  </div>
  <div v-else class="ar-skills">
    <label class="ar-skill-skip">
      <input type="checkbox" v-model="skipUnavailable" :disabled="busy || running || scanning || pendingSave" />
      自动检测并跳过不匹配的技能和等级
    </label>
    <p v-if="canUpdate">默认勾选可升级的记录。新增和覆盖分开保存，可随时取消勾选。</p>
    <p v-else>{{ skipUnavailable ? '开始后先检查菜单，只填写并保存能唯一匹配的项。' : '按勾选顺序填写并保存，遇到不匹配就停止。' }}</p>
    <div class="ar-skill-probe">
      <button type="button" class="ar-jobs-link" :disabled="busy || changed || pendingSave || area?.forms.length !== 1"
        @click="inspect">检测可填项</button>
      <button v-if="area?.info.addKey && !area.forms.length" type="button" class="ar-jobs-link"
        :disabled="busy || changed || pendingSave" @click="emit('add')">展开新增表单</button>
      <span v-else>{{ area?.forms.length !== 1 ? '请只保留一张空白技能表单' : '只查看选项，不填写或保存' }}</span>
    </div>
    <details v-if="menu" class="ar-skill-menu">
      <summary>查看网页可选项（{{ menu.names.length }} 个技能）</summary>
      <p>掌握程度 · {{ menu.levels.join('、') }}</p>
      <p>技能 · {{ menu.names.join('、') }}</p>
    </details>
    <div class="ar-skills-tools">
      <strong v-if="canUpdate">新增 {{ additions.length }} · 覆盖 {{ replacements.length }}</strong>
      <strong v-else>已选 {{ selected.length }} / {{ list.length }}</strong>
      <button type="button" class="ar-jobs-link" :disabled="busy" @click="omitted = []">{{ canUpdate ? '全选新增和升级' : menu ? '全选可填项' : '全选' }}</button>
      <button v-if="replacements.length" type="button" class="ar-jobs-link" :disabled="busy" @click="clearSelection(true)">取消覆盖</button>
      <button type="button" class="ar-jobs-link" :disabled="busy" @click="clearSelection()">清空</button>
    </div>
    <p v-if="unknown" class="ar-skill-note">网页有 {{ unknown }} 条记录未显示技能名，无法判重，请先核对。</p>
    <p v-if="menu && !canUpdate && !selected.length && list.length" class="ar-skill-note">当前没有勾选项。请核对下方原因，或从组合技能中选择可用分项。</p>
    <p v-if="!list.length">{{ busy ? '正在读取技能…' : '档案中还没有技能记录。' }}</p>
    <template v-for="row in list" :key="row.id">
      <label class="ar-skill-row"
        :class="{ 'ar-skill-current': focusId === row.id, 'ar-skill-locked': row.locked,
          'ar-skill-update': !!row.update && !row.locked }">
        <input type="checkbox" :aria-label="row.name" :disabled="busy || row.locked" :checked="row.checked"
          @change="toggle(row)" />
        <span>{{ row.name || '未命名技能' }}</span>
        <small v-if="row.hint">{{ row.hint }}</small>
        <span :title="row.priority">{{ row.levelLabel }}</span>
      </label>
      <div v-if="row.choices.length && !done.includes(row.id)" class="ar-skill-components">
        <button v-for="part in row.choices" :key="part" type="button" class="ar-jobs-link"
          :aria-pressed="row.component === part" :disabled="busy" @click="chooseComponent(row.id, part)">
          {{ row.component === part ? '取消分项' : '仅填 ' + part }}
        </button>
      </div>
    </template>
    <div class="ar-skill-actions">
      <p v-if="message" :class="{ 'ar-skill-note': stopped }" role="status">{{ message }}</p>
      <p v-if="changed">申请页面已切换，请返回模块列表重新选择。</p>
      <p v-else-if="!running && replacements.length && blockUpdate">覆盖前请先处理网页上已填写的表单。</p>
      <p v-else-if="!running && additions.length && blockAdd">当前没有可用的新增入口，请核对网页。</p>
      <button v-if="scanning" type="button" class="ar-btn ar-jobs-start" @click="stop">停止检测</button>
      <button v-else-if="running" type="button" class="ar-btn ar-jobs-start" @click="stop">停止批量填写</button>
      <template v-else>
        <button v-if="replacements.length" type="button" class="ar-btn ar-btn-primary ar-jobs-start" @click="start(true)"
          :disabled="busy || blockUpdate || pendingSave">
          {{ closeBlankId ? '关闭空表，覆盖等级并保存' : '覆盖等级并保存' }}（{{ replacements.length }}）
        </button>
        <button v-if="additions.length || !replacements.length" type="button" class="ar-btn ar-jobs-start"
          :class="{ 'ar-btn-primary': !replacements.length }" @click="start(false)"
          :disabled="busy || !additions.length || blockAdd || pendingSave">{{ canUpdate ? '仅新增并保存' : '逐条填写并保存' }}（{{ additions.length }}）</button>
        <button v-if="area?.forms.length === 1 && additions.length === 1 && !additions[0].component" type="button" class="ar-jobs-link ar-jobs-start"
          :disabled="busy || pendingSave || changed" @click="emit('single', area.info.forms[0].id, additions[0].id)">单条匹配（手动保存）</button>
      </template>
    </div>
  </div>
</template>
