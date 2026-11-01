<script setup lang="ts">
// 悬浮球 + 面板（docs/adapter-guide.md §5）三步流：
// ①解析（P2.1）→ ②思考：resolved/missing/ambiguous/unsupported 分组预览，resolved 逐项可取消
// 勾选、已有值默认保护（勾选即覆盖）、missing 显示"仅本次填写"输入（P2.2 仅展示不回传）、
// ambiguous 显示候选单选 → ③报告：filled/skipped/failed/stale 逐项 + 原因，完成后后台上报。
// 未授权态只显示授权引导，不透出功能。全程无自动提交。

import { computed, onMounted, ref } from 'vue';
import { requestBackground, requestParse } from '../messaging';
import { valueToInputString } from '../fill/executor';
import type {
  ExtAuthState,
  FillResolveResponse,
  FillValue,
  ReportItem,
  ResolveResultItem,
} from '../messaging';
import type { ParseSummary, ParsedField } from '../parser/types';

type View = 'parse' | 'plan' | 'report';

const open = ref(false);
const loading = ref(false);
const connecting = ref(false);
const resolving = ref(false);
const filling = ref(false);
const error = ref<string | null>(null);
const summary = ref<ParseSummary | null>(null);
const authState = ref<ExtAuthState | null>(null);
const view = ref<View>('parse');
const resolve = ref<FillResolveResponse | null>(null);
const profileId = ref<string | null>(null);
const fillItems = ref<ReportItem[]>([]);
const reportStats = ref<Record<string, number>>({});
/** resolved 字段勾选状态（field_id → 是否填写） */
const checked = ref<Record<string, boolean>>({});
/** missing 字段的"仅本次填写"输入（P2.2 仅展示，不回传） */
const missingInput = ref<Record<string, string>>({});
/** ambiguous 字段选中的候选 key（P2.2 仅展示，不参与填写） */
const chosenCandidate = ref<Record<string, string>>({});

const needAuth = computed(() => !authState.value?.connected);

async function loadState(): Promise<void> {
  const res = await requestBackground({ type: 'AR_GET_STATE' });
  if (!res.ok) return;
  if ('state' in res) {
    authState.value = { connected: res.state.connected, exp: res.state.exp };
    profileId.value = res.profileId ?? null;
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
  } finally {
    connecting.value = false;
  }
}

async function load(run: boolean): Promise<void> {
  loading.value = true;
  error.value = null;
  const res = await requestParse(run);
  if (!res.ok) {
    error.value = res.error;
  } else if ('summary' in res) {
    summary.value = res.summary;
  }
  loading.value = false;
}

function toggle(): void {
  open.value = !open.value;
  if (open.value && !summary.value && !error.value && !needAuth.value) void load(false);
}

async function backToParse(): Promise<void> {
  view.value = 'parse';
  resolve.value = null;
  fillItems.value = [];
  error.value = null;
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

async function startResolve(): Promise<void> {
  if (!summary.value) return;
  resolving.value = true;
  error.value = null;
  try {
    const res = await requestBackground({ type: 'AR_RESOLVE', summary: summary.value });
    if (!res.ok) {
      if (!handleAuthError(res.code)) error.value = res.error;
      return;
    }
    if ('resolve' in res) {
      resolve.value = res.resolve;
      profileId.value = res.profileId;
      checked.value = {};
      missingInput.value = {};
      chosenCandidate.value = {};
      for (const item of res.resolve.results) {
        if (item.status !== 'resolved' || !item.value) continue;
        const field = fieldOf(item.field_id);
        // 已有值默认保护（不勾选=跳过；勾选=覆盖），空字段默认填写
        checked.value[item.field_id] = !(field?.current_value ?? '');
      }
      view.value = 'plan';
    }
  } finally {
    resolving.value = false;
  }
}

const fieldMap = computed<Map<string, ParsedField>>(() => {
  const map = new Map<string, ParsedField>();
  for (const f of summary.value?.fields ?? []) map.set(f.fieldId, f);
  return map;
});

function fieldOf(fieldId: string): ParsedField | undefined {
  return fieldMap.value.get(fieldId);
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

const selectedIds = computed<string[]>(() =>
  Object.entries(checked.value)
    .filter(([, on]) => on)
    .map(([id]) => id),
);

const selectedCount = computed(() => selectedIds.value.length);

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
  filling.value = true;
  error.value = null;
  try {
    const res = await requestBackground({
      type: 'AR_FILL',
      payload: {
        session_id: res0.session_id,
        form_revision: summary.value.formRevision,
        selected: selectedIds.value,
        overrides: overrides.value,
        values,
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

function previewValue(v: string | null): string {
  if (v == null || v === '') return '';
  return v.length > 14 ? `${v.slice(0, 14)}…` : v;
}

function displayValue(item: ResolveResultItem): string {
  if (!item.value) return '';
  const s = valueToInputString(item.value);
  return s.length > 18 ? `${s.slice(0, 18)}…` : s;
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

const expiresText = computed<string>(() => {
  if (!resolve.value) return '';
  const d = new Date(resolve.value.expires_at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
});

onMounted(() => {
  void loadState().then(() => {
    if (!needAuth.value) void load(false);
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
          <button class="ar-btn ar-btn-ghost" type="button" @click="open = false">收起</button>
        </div>
      </header>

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
          使用档案 <code>{{ profileId || '?' }}</code>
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
              <span v-if="item.source?.record_id" class="ar-tag">记录 {{ item.source.record_id.slice(0, 6) }}</span>
              <span
                class="ar-tag"
                :class="{ 'ar-tag-low': item.confidence !== 'high' }"
                :title="item.source?.reason"
                >{{ item.confidence === 'high' ? '高置信' : item.confidence === 'medium' ? '中置信' : '低置信' }}</span
              >
            </div>
          </div>

          <!-- missing：仅本次填写输入（P2.2 仅展示不回传） -->
          <div v-for="item in grouped.missing" :key="item.field_id" class="ar-field ar-plan-item">
            <div class="ar-field-line">
              <span class="ar-label">{{ fieldOf(item.field_id)?.label || item.field_id }}</span>
              <span class="ar-type">缺失</span>
            </div>
            <div class="ar-field-sub">
              <span class="ar-tag ar-tag-low">{{ item.missing_field_key ?? '未匹配' }}</span>
              <span class="ar-miss-reason">{{ item.reason }}</span>
            </div>
            <input
              v-model="missingInput[item.field_id]"
              class="ar-input"
              type="text"
              placeholder="仅本次填写（P2.2 暂存本地，不参与填写）"
            />
          </div>

          <!-- ambiguous：候选单选 -->
          <div v-for="item in grouped.ambiguous" :key="item.field_id" class="ar-field ar-plan-item">
            <div class="ar-field-line">
              <span class="ar-label">{{ fieldOf(item.field_id)?.label || item.field_id }}</span>
              <span class="ar-type">歧义</span>
            </div>
            <div class="ar-field-sub"><span class="ar-miss-reason">{{ item.reason }}</span></div>
            <div class="ar-radios">
              <label v-for="c in item.candidates ?? []" :key="c.field_key" class="ar-radio">
                <input v-model="chosenCandidate[item.field_id]" type="radio" :value="c.field_key" />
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
            class="ar-btn ar-btn-primary"
            type="button"
            :disabled="filling || selectedCount === 0"
            @click="confirmFill"
          >
            {{ filling ? '填充中…' : `确认填充（${selectedCount}）` }}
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
            <div class="ar-field-sub"><span class="ar-miss-reason">{{ statusText(item) }}</span></div>
          </div>
        </div>

        <footer class="ar-foot">
          <span class="ar-foot-note">执行摘要已上报（不自动提交表单）</span>
          <button class="ar-btn ar-btn-primary" type="button" @click="backToParse">返回解析</button>
        </footer>
      </template>

      <div v-else class="ar-loading">{{ loading ? '正在解析…' : '暂无数据' }}</div>
    </div>
  </div>
</template>

