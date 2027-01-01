<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { requestBackground, type DraftProvider, type ResolveResultItem } from '../messaging';

const props = defineProps<{
  profile: string; revision: number; session: string; form: string;
  item: ResolveResultItem; limit: number; original: string; draft: string;
  busy: boolean; current: () => boolean;
}>();
const emit = defineEmits<{ adopt: [text: string] }>();
const providers = computed(() => props.item.shortening?.limit === props.limit
  ? props.item.shortening.providers.filter(p => p === 'local' || p === 'deepseek') : []);
const open = ref(false);
const waiting = ref(false);
const suggestion = ref('');
const error = ref('');
const label = (p: DraftProvider) => p === 'local' ? '内网模型' : ' DeepSeek';
let generation = 0;
function reset() {
  generation++;
  open.value = waiting.value = false;
  error.value = suggestion.value = '';
}
watch(() => [props.profile, props.session, props.form, props.revision, props.item.field_id, props.original,
  props.limit, props.draft, props.busy], reset, { flush: 'sync' });
onBeforeUnmount(reset);

function valid() {
  if (props.current()) return true;
  suggestion.value = '';
  error.value = '页面或方案已变化，请再次解析。';
  return false;
}

async function send(provider: DraftProvider) {
  if (!open.value || props.busy || waiting.value || !providers.value.includes(provider) || !valid()) return;
  const id = ++generation;
  waiting.value = true;
  error.value = '';
  try {
    const response = await requestBackground({ type: 'AR_SHORTEN', payload: {
      provider, profile_id: props.profile, profile_revision: props.revision, session_id: props.session,
      form_revision: props.form, field_id: props.item.field_id, limit: props.limit, consent: true,
    } });
    if (id !== generation || !valid()) return;
    if (!response.ok) {
      error.value = response.error;
      return;
    }
    const result = 'shortened' in response && response.shortened;
    if (!result || result.session_id !== props.session || result.profile_revision !== props.revision ||
        result.field_id !== props.item.field_id || result.provider !== provider || typeof result.text !== 'string' ||
        !result.text.trim() || result.text.length > props.limit ||
        result.text.split('\n').length !== props.item.shortening?.part_lengths.length) {
      error.value = '建议超长或与本次请求不符，已保留原草稿。';
      return;
    }
    suggestion.value = result.text;
  } finally {
    if (id === generation) waiting.value = false;
  }
}

function adopt() {
  if (!props.busy && suggestion.value && valid()) {
    emit('adopt', suggestion.value);
    reset();
  }
}
</script>

<template>
  <button v-if="providers.length && !open" class="ar-btn ar-btn-assist" type="button"
    :disabled="busy" @click="open = true">AI 精简</button>
  <div v-else-if="open" class="ar-jobs-preview">
    <template v-if="!suggestion">
      <span>仅发送下方档案原文及 {{ limit }} 字上限。请先核对隐私信息。</span>
      <div>{{ original }}</div>
      <button v-for="p in providers" :key="p" type="button" class="ar-btn ar-btn-assist"
        :disabled="busy || waiting" @click="send(p)">发送至{{ label(p) }}</button>
      <span v-if="waiting" role="status">精简中…</span>
      <p v-if="error" role="alert" class="ar-stat-warn">{{ error }}</p>
    </template>
    <template v-else>
      <span>建议 {{ suggestion.length }}/{{ limit }} 字，请核对事实。采用后仍需勾选。</span>
      <div>{{ suggestion }}</div>
      <button type="button" class="ar-btn ar-btn-assist" :disabled="busy" @click="adopt">采用精简稿</button>
    </template>
    <button class="ar-btn" type="button" @click="reset">关闭</button>
  </div>
  <span v-else-if="draft.length > limit" class="ar-stat-warn">
    {{ item.shortening ? '此项暂无可用模型，请手动精简。' : '精简服务未接入，请核对 API 版本。' }}
  </span>
</template>
