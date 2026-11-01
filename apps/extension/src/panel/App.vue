<script setup lang="ts">
// 悬浮球 + 面板（docs/adapter-guide.md §5），P2.1 只实现「①解析」视图：
// 字段数 / 分组数 / 类型统计 + 逐字段列表（label、控件类型、必填、已有值状态）。
// ②规则匹配预览、③填充 属于 P2.2+。
import { computed, onMounted, ref } from 'vue';
import { requestParse } from '../messaging';
import type { ParseSummary } from '../parser/types';

const open = ref(false);
const loading = ref(false);
const summary = ref<ParseSummary | null>(null);
const error = ref<string | null>(null);

async function load(run: boolean): Promise<void> {
  loading.value = true;
  error.value = null;
  const res = await requestParse(run);
  if (res.ok) {
    summary.value = res.summary;
  } else {
    error.value = res.error;
  }
  loading.value = false;
}

function toggle(): void {
  open.value = !open.value;
  if (open.value && !summary.value && !error.value) void load(false);
}

function refresh(): void {
  void load(true);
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

function previewValue(v: string | null): string {
  if (v == null || v === '') return '';
  return v.length > 14 ? `${v.slice(0, 14)}…` : v;
}

onMounted(() => {
  // 预加载解析结果（content script 在页面 load 时已解析过，这里命中缓存）
  void load(false);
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
          Auto Resume · 表单解析
          <span v-if="parsedAtText" class="ar-time">{{ parsedAtText }}</span>
        </div>
        <div class="ar-actions">
          <button class="ar-btn" type="button" :disabled="loading" @click="refresh">
            {{ loading ? '解析中…' : '重新解析' }}
          </button>
          <button class="ar-btn ar-btn-ghost" type="button" @click="open = false">收起</button>
        </div>
      </header>

      <div v-if="error" class="ar-error">解析不可用：{{ error }}</div>

      <template v-else-if="summary">
        <div class="ar-meta" :title="summary.url">{{ summary.title || summary.url }}</div>

        <div class="ar-stats">
          <span>字段 <b>{{ summary.stats.fieldCount }}</b></span>
          <span>重复组 <b>{{ summary.stats.groupCount }}</b></span>
          <span>必填 <b>{{ summary.stats.requiredCount }}</b></span>
          <span>已有值 <b>{{ summary.stats.prefilledCount }}</b></span>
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

        <footer class="ar-foot">P2.1 仅解析展示 · 不联网 · 不提交</footer>
      </template>

      <div v-else class="ar-loading">{{ loading ? '正在解析…' : '暂无数据' }}</div>
    </div>
  </div>
</template>
