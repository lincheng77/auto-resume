<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import { requestBackground, type AssistTarget } from '../messaging';
import { catalogName, memorySlot, storeMapping, type Mapping } from './assist';

const props = defineProps<{
  profile: string; section: string; title: string; session: string; revision: number;
  version: string; targets: AssistTarget[]; busy: boolean; current: () => boolean; manual?: boolean;
}>();
const emit = defineEmits<{ adopt: [choices: Mapping[]] }>();
const panel = ref<HTMLElement>();
const open = ref(false);
const loading = ref(false);
const note = ref('');
const skip = ref<string[]>([]);
const picks = ref<string[]>([]);
const remember = ref<string[]>([]);
const proposals = ref<Mapping[]>([]);
let generation = 0;
const slot = (t: AssistTarget) => memorySlot(props.profile, props.title, props.section, t);
const visible = computed(() => props.targets.map(target => ({
  target, choice: proposals.value.find(p => p.fieldId === target.field_id && target.keys.includes(p.key)),
})));
const sendable = computed(() => visible.value.filter(r => !r.choice && !skip.value.includes(r.target.field_id)));
const selected = computed(() => visible.value.flatMap(({ choice }) =>
  choice && picks.value.includes(choice.fieldId) ? [{ ...choice, remember: remember.value.includes(choice.fieldId) }] : []));
function toggle() {
  open.value = !open.value;
  if (open.value) void nextTick(() => panel.value?.scrollIntoView({ block: 'nearest' }));
}
defineExpose({ toggle });

onBeforeUnmount(() => { generation++; });
onMounted(async () => {
  const epoch = generation;
  if (!props.targets.length) return;
  try {
    const saved = await browser.storage.local.get(props.targets.map(slot));
    if (epoch !== generation) return;
    for (const t of props.targets) {
      const key = saved[slot(t)];
      if (typeof key === 'string' && t.keys.includes(key)) {
        proposals.value.push({ fieldId: t.field_id, key, origin: '已记住', memory: slot(t), remember: false });
      }
    }
    if (proposals.value.length) open.value = true;
  } catch { note.value = '无法读取本机映射，仍可单次解析。'; }
});
function chooseLocal(target: AssistTarget, event: Event) {
  const key = (event.target as HTMLSelectElement).value;
  if (!props.manual || loading.value || props.busy || !props.current()) return;
  proposals.value = proposals.value.filter(p => p.fieldId !== target.field_id);
  picks.value = picks.value.filter(id => id !== target.field_id);
  remember.value = remember.value.filter(id => id !== target.field_id);
  if (!target.keys.includes(key)) return;
  proposals.value.push({ fieldId: target.field_id, key, origin: '手动指定', memory: slot(target), remember: false });
  picks.value.push(target.field_id);
}

async function forget(choice: Mapping) {
  try {
    await storeMapping(choice.memory, null);
    proposals.value = proposals.value.filter(p => p !== choice);
    picks.value = picks.value.filter(id => id !== choice.fieldId);
    remember.value = remember.value.filter(id => id !== choice.fieldId);
    picks.value = picks.value.filter(id => id !== choice.fieldId);
    note.value = '已移除本机映射。';
  } catch { note.value = '移除失败，请检查扩展状态。'; }
}

async function ask() {
  if (loading.value || props.busy || !sendable.value.length) return;
  if (!props.current()) { note.value = '页面或方案已变化，请再次解析。'; return; }
  const epoch = ++generation;
  const requested = sendable.value.map(r => r.target);
  loading.value = true;
  note.value = '正在请求 DeepSeek…';
  try {
    const res = await requestBackground({ type: 'AR_ASSIST', payload: {
      profile_id: props.profile, session_id: props.session, form_revision: props.version,
      field_ids: requested.map(t => t.field_id),
    } });
    if (epoch !== generation) return;
    if (!res.ok) { note.value = res.error; return; }
    if (!('assist' in res) || !props.current() || res.assist.session_id !== props.session ||
        res.assist.profile_revision !== props.revision) {
      note.value = '方案或档案已变化，已忽略旧建议。';
      return;
    }
    const seen = new Set<string>();
    const matches: Mapping[] = [];
    for (const item of res.assist.suggestions) {
      const t = requested.find(f => f.field_id === item.field_id);
      if (!t || seen.has(item.field_id) || !t.keys.includes(item.field_key) || item.requires_confirmation !== true) {
        note.value = '建议超出本次候选范围，已忽略。';
        return;
      }
      seen.add(item.field_id);
      matches.push({ fieldId: item.field_id, key: item.field_key, memory: slot(t), origin: 'AI 建议', remember: false });
    }
    proposals.value.push(...matches);
    note.value = matches.length ? '请核对建议。采用后只更新预览。' : '未找到可靠对应，请手动匹配。';
  } catch { note.value = 'AI 解析失败，保留原匹配结果。'; }
  finally { loading.value = false; }
}
</script>

<template>
  <section v-if="open" ref="panel" class="ar-assist" aria-label="AI 字段匹配">
    <header><strong>AI 字段匹配</strong><button type="button" class="ar-btn" @click="toggle">收起建议</button></header>
    <p v-if="!targets.length">没有适合 AI 匹配的字段。已匹配、档案缺值、敏感或不支持的字段不发送。</p>
    <template v-else>
      <p>仅向 DeepSeek 发送勾选的标签、控件类型、区段和候选字段名。请排除含个人信息的标签。</p>
      <div v-for="{target, choice} in visible" :key="target.field_id" class="ar-assist-row">
        <template v-if="choice">
          <label><input type="checkbox" v-model="picks" :value="choice.fieldId" :disabled="busy || loading" />
            {{ choice.origin }} · {{ target.label }} → <b>{{ catalogName(choice.key) }}</b></label>
          <button v-if="choice.origin === '已记住'" class="ar-btn" type="button" :disabled="busy || loading"
            @click="forget(choice)">忘记映射</button>
          <label v-else-if="picks.includes(choice.fieldId)"><input type="checkbox" v-model="remember"
            :value="choice.fieldId" :disabled="busy || loading" /> 记住本档案在此模块的映射</label>
        </template>
        <label v-else><input type="checkbox" :checked="!skip.includes(target.field_id)" :disabled="busy || loading"
          @change="skip = skip.includes(target.field_id) ? skip.filter(id => id !== target.field_id) : [...skip, target.field_id]" />
          {{ target.label }} <small>{{ target.control }}</small></label>
        <select v-if="manual && choice?.origin !== '已记住'" :aria-label="target.label + '手动匹配'"
          class="ar-select" :value="choice?.key ?? ''" :disabled="busy || loading" @change="chooseLocal(target, $event)">
          <option value="">也可直接选择档案字段</option>
          <option v-for="key in target.keys" :key="key" :value="key">{{ catalogName(key) }}</option>
        </select>
      </div>
      <p v-if="note" role="status">{{ note }}</p>
      <button v-if="visible.some(r => !r.choice)" class="ar-btn" type="button"
        :disabled="busy || loading || !sendable.length" @click="ask">发送至 DeepSeek（{{ sendable.length }}）</button>
      <button v-if="proposals.length" type="button" class="ar-btn ar-btn-primary"
        :disabled="busy || loading || !selected.length" @click="emit('adopt', selected)">采用并预览（{{ selected.length }}）</button>
    </template>
  </section>
</template>
