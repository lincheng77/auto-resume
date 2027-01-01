<script setup lang="ts">
import { computed, ref, onBeforeUnmount, watch } from 'vue';
import type { Job51Module } from '../adapters/job51';
import type { RecordSummary } from '../messaging';
import { certificateBlock, certificateKey } from '../adapters/job51-certificate-rules';
import { inspectCertificates, certificateDraftHint, certificateRecords, runCertificates } from '../adapters/job51-certificates';
import { certificatePage } from '../adapters/job51-switch';

const props = defineProps<{ module: Job51Module; profileId: string; records: RecordSummary[]; busy: boolean; shown: boolean }>();
const emit = defineEmits<{ busy: [value: boolean]; refresh: [] }>();
const groups = [
  { id: 'certificates', title: '证书' },
  { id: 'awards', title: '获奖记录' },
];
const records = computed(() => certificateRecords(props.records));
const selected = ref<Record<string, boolean>>({});
const progress = ref<Record<string, string>>({});
const note = ref('');
const running = ref(false);
const scanning = ref(false);
const menu = ref<Awaited<ReturnType<typeof inspectCertificates>>>();
watch(() => props.module.forms.map(f => f.id).join('-'), () => { menu.value = undefined; });
function detected(record: RecordSummary) {
  if (!menu.value) return '';
  if (record.section === 'awards') return menu.value.other ? '其他证书栏' : '无其他栏';
  const count = menu.value.leaves.filter(n => certificateKey(n) === certificateKey(record.label)).length;
  return count === 1 ? '唯一匹配' : count ? '存在同名' : '菜单无匹配';
}
let task: AbortController | undefined;
const live = computed(() => {
  try { return { names: certificatePage(document, props.module), hint: certificateDraftHint(props.module) }; }
  catch { return { names: [], hint: '网页已变化，请重新选择证书模块。' }; }
});
const rows = computed(() => {
  const names = records.value.map(r => r.label);
  return records.value.map(record => {
    const check = detected(record);
    const reason = certificateBlock(record.label, names, live.value.names) ||
      (['无其他栏', '存在同名', '菜单无匹配'].includes(check) ? check : '');
    const checked = selected.value[record.id] ?? (record.section === 'certificates');
    return { record, reason, checked: !reason && checked };
  });
});
const picks = computed(() => rows.value.filter(r => r.checked).map(r => r.record));
function stop() { task?.abort(); }
onBeforeUnmount(stop);
watch(() => props.shown, visible => { if (!visible) stop(); });
watch(() => props.module, () => {
  if (running.value) return;
  for (const { record, reason } of rows.value) {
    if (progress.value[record.id] === '已保存' && reason !== '网页已有') {
      delete progress.value[record.id];
      note.value = '';
    }
  }
});
async function inspect() {
  if (props.busy || task) return;
  task = new AbortController();
  scanning.value = true;
  menu.value = undefined;
  note.value = '';
  progress.value = {};
  emit('busy', true);
  try {
    menu.value = await inspectCertificates(props.module, task.signal);
  } catch (e) {
    note.value = e instanceof Error ? e.message : '未能读完整个菜单，请手动核对。';
  } finally {
    task = undefined;
    scanning.value = false;
    emit('refresh');
    emit('busy', false);
  }
}
async function begin() {
  if (props.busy || task || live.value.hint || !picks.value.length) return;
  const batch = picks.value.slice();
  const controller = new AbortController();
  task = controller;
  running.value = true;
  progress.value = {};
  note.value = '';
  emit('busy', true);
  let active: RecordSummary | undefined;
  try {
    await runCertificates(props.module, props.profileId, props.records, batch, controller.signal, (record, state) => {
      active = record;
      progress.value[record.id] = state;
      if (state === '已保存') selected.value[record.id] = false;
    });
    const saved = batch.filter(r => progress.value[r.id] === '已保存').length;
    note.value = '本次已保存 ' + saved + ' 条，跳过 ' + (batch.length - saved) + ' 条。';
  } catch (e) {
    if (active && ['核对中','填写中','核验保存中'].includes(progress.value[active.id])) {
      progress.value[active.id] = '待核对';
    }
    note.value = e instanceof Error ? e.message : '已停止，请核对网页当前记录。';
  } finally {
    task = undefined;
    running.value = false;
    emit('refresh');
    emit('busy', false);
  }
}
</script>

<template>
  <section class="ar-skills ar-certs" aria-label="证书批量新增">
    <div class="ar-skills-tools">
      <strong>本地档案 · 已选 {{ picks.length }} 条</strong>
      <button class="ar-jobs-link" type="button" :disabled="busy"
        @click="rows.forEach(r => selected[r.record.id] = !r.reason && r.record.section === 'certificates')">仅选证书</button>
      <button class="ar-jobs-link" type="button" :disabled="busy"
        @click="rows.forEach(r => selected[r.record.id] = false)">清空</button>
    </div>
    <p>只新增勾选项，网页已有的同名记录会跳过。删除网页记录不会删除档案。</p>
    <div v-if="module.forms.length === 1" class="ar-skill-probe">
      <button v-if="scanning" class="ar-jobs-link" type="button" @click="stop">停止检测</button>
      <button v-else type="button" class="ar-jobs-link" :disabled="busy" @click="inspect">检测可填项</button>
      <span>{{ scanning ? '正在读取分类…' : menu ? '已检查 ' + menu.leaves.length + ' 个选项' : '只查看菜单，不填值或保存' }}</span>
    </div>
    <p v-if="!rows.length">{{ busy ? '正在读取档案…' : '没有可显示的证书或获奖记录。' }}</p>
    <template v-for="group in groups" :key="group.id">
      <template v-if="rows.some(r => r.record.section === group.id)">
        <b>{{ group.title }} · {{ rows.filter(r => r.record.section === group.id).length }}</b>
        <p v-if="group.id === 'awards'" class="ar-skill-note">有获奖证书且网站允许时再勾选。奖项名称写入「其他证书」，日期用获奖时间。</p>
        <label v-for="row in rows.filter(r => r.record.section === group.id)" :key="row.record.id" class="ar-skill-row"
          :class="{ 'ar-skill-locked': row.reason, 'ar-skill-current': row.checked }">
          <input type="checkbox" :checked="row.checked" :disabled="busy || !!row.reason"
            @change="selected[row.record.id] = !row.checked" />
          <span>{{ row.record.label }}</span>
          <span>{{ progress[row.record.id] || row.reason || detected(row.record) }}</span>
        </label>
      </template>
    </template>
    <div class="ar-skill-actions">
      <p v-if="note || (!running && live.hint)" class="ar-skill-note" role="status">{{ note || live.hint }}</p>
      <button v-if="running" class="ar-btn ar-jobs-start" type="button" @click="stop">停止批量新增</button>
      <button v-else class="ar-btn ar-btn-primary ar-jobs-start" type="button"
        :disabled="busy || !!live.hint || !picks.length" @click="begin">逐条填写并保存（{{ picks.length }}）</button>
    </div>
  </section>
</template>
