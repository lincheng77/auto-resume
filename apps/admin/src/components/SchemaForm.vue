<template>
  <div class="schema-form">
    <a-row :gutter="16">
      <a-col v-for="f in fields" :key="f.key" :span="spanFor(f)">
        <div class="sf-field">
          <label class="sf-label" :for="inputId(f)">
            <span v-if="f.required_for_completion" class="required-star">*</span>
            <span>{{ f.label }}</span>
            <a-tag v-if="f.derivation" color="purple" class="sf-tag">自动</a-tag>
            <a-tag v-else-if="f.sensitive" color="orange" class="sf-tag">敏感</a-tag>
          </label>

          <!-- 派生字段：只读展示 -->
          <a-input v-if="f.derivation" :id="inputId(f)" :value="display(model[f.key])" disabled :placeholder="'由 ' + deriveSource(f) + ' 自动计算'" />

          <!-- 布尔 -->
          <a-select
            v-else-if="f.type === 'boolean'"
            :id="inputId(f)"
            :value="model[f.key] ?? undefined"
            :options="boolOptions"
            allow-clear
            placeholder="未填写"
            @change="(v: boolean | undefined) => set(f.key, v ?? null)"
          />

          <!-- 枚举/字典 -->
          <a-select
            v-else-if="f.type === 'enum' && f.values"
            :id="inputId(f)"
            :value="model[f.key] ?? undefined"
            :options="toOptions(f.values)"
            allow-clear
            show-search
            placeholder="请选择"
            @change="(v: string | undefined) => set(f.key, v ?? null)"
          />
          <a-select
            v-else-if="f.type === 'dict_ref'"
            :id="inputId(f)"
            :value="model[f.key] ?? undefined"
            mode="tags"
            :max-count="1"
            :token-separators="[',']"
            placeholder="暂为文本输入，字典选择器后续版本提供"
            @change="(v: string[]) => set(f.key, v[0] ?? null)"
          />

          <!-- 多选 -->
          <a-select
            v-else-if="f.type === 'multi_enum'"
            :id="inputId(f)"
            :value="model[f.key] ?? []"
            mode="tags"
            placeholder="输入后回车可多项"
            @change="(v: string[]) => set(f.key, v)"
          />

          <!-- 日期 -->
          <a-date-picker
            v-else-if="f.type === 'date' && !f.precision"
            :id="inputId(f)"
            :value="model[f.key] ?? null"
            value-format="YYYY-MM-DD"
            style="width: 100%"
            placeholder="选择日期"
            @change="(_: unknown, ds: string) => set(f.key, ds || null)"
          />
          <a-date-picker
            v-else-if="f.type === 'date' && f.precision === 'year'"
            :id="inputId(f)"
            :value="model[f.key] ?? null"
            value-format="YYYY"
            picker="year"
            style="width: 100%"
            placeholder="选择年份"
            @change="(_: unknown, ds: string) => set(f.key, ds || null)"
          />

          <!-- 数字 -->
          <a-input-number
            v-else-if="f.type === 'integer' || f.type === 'number'"
            :id="inputId(f)"
            :value="model[f.key] ?? null"
            style="width: 100%"
            :placeholder="unitHint(f)"
            @change="(v: number | null) => set(f.key, v ?? null)"
          />

          <!-- 多行 -->
          <a-textarea
            v-else-if="f.type === 'text'"
            :id="inputId(f)"
            :value="model[f.key] ?? ''"
            :rows="3"
            :placeholder="f.description || ''"
            @update:value="(v: string) => set(f.key, v || null)"
          />

          <!-- 单行（含 region/url 降级为文本） -->
          <a-input
            v-else
            :id="inputId(f)"
            :value="model[f.key] ?? ''"
            :placeholder="regionHint(f)"
            @update:value="(v: string) => set(f.key, v || null)"
          />
        </div>
      </a-col>
    </a-row>
  </div>
</template>

<script setup lang="ts">
export interface FieldDef {
  key: string
  label: string
  type: string
  values?: string[]
  unit?: string
  sensitive?: boolean
  required_for_completion?: boolean
  derivation?: string | null
  description?: string
  precision?: string
}

const props = defineProps<{ fields: FieldDef[]; model: Record<string, unknown> }>()
const emit = defineEmits<{ (e: 'change'): void }>()

const boolOptions = [
  { label: '是', value: true },
  { label: '否', value: false },
]

// FIX-C：key 唯一 → 控件 id 唯一，label 显式 for 关联（无障碍 + 自家解析器 label[for] 规则）
function inputId(f: FieldDef): string {
  return 'ar-' + f.key.replace(/[^a-zA-Z0-9_-]/g, '-')
}

function toOptions(values: string[]) {
  return values.map((v) => ({ label: v, value: v }))
}

function set(key: string, value: unknown) {
  props.model[key] = value
  emit('change')
}

function spanFor(f: FieldDef): number {
  if (f.type === 'text') return 24
  if (f.type === 'boolean' || f.type === 'integer' || f.type === 'number') return 8
  return 12
}

function display(v: unknown): string {
  if (v === null || v === undefined) return ''
  return String(v)
}

function unitHint(f: FieldDef): string {
  return f.unit ? `单位：${f.unit}` : ''
}

function regionHint(f: FieldDef): string {
  if (f.type === 'region') return '如：河南省/郑州市（区级联选择器后续版本）'
  return f.description || ''
}

function deriveSource(f: FieldDef): string {
  if (f.key.endsWith('.age')) return '出生日期'
  if (f.key.startsWith('basics.highest_') || f.key === 'basics.graduate_school' || f.key === 'basics.graduate_major' || f.key === 'basics.current_education') return '教育背景'
  if (f.key.endsWith('.date_range')) return '起止时间'
  return '其他字段'
}
</script>

<style scoped>
.required-star { color: #ff4d4f; margin-right: 2px; }
.sf-field { display: flex; flex-direction: column; margin-bottom: 8px; }
.sf-label {
  display: inline-flex; align-items: center; gap: 4px;
  height: 24px; line-height: 24px;
  color: rgba(0, 0, 0, 0.88); font-size: 14px;
  margin-bottom: 4px; cursor: default;
}
.sf-tag { margin-left: 4px; line-height: 16px; }
</style>
