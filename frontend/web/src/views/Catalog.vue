<template>
  <a-card title="字段目录">
    <template #extra>
      <a-typography-text v-if="catalog" type="secondary">
        v{{ catalog.catalog_version }} · {{ fields.length }} 个标准字段
      </a-typography-text>
    </template>

    <div class="catalog-tools">
      <a-input-search
        v-model:value="query" allow-clear placeholder="搜索网页叫法、标准字段或 key"
        aria-label="搜索字段" class="search"
      />
      <a-select v-model:value="section" :options="sectionOptions" aria-label="筛选分区" class="sections" />
      <span aria-live="polite">共 {{ filtered.length }} 项</span>
    </div>
    <a-table
      :data-source="filtered" :columns="columns" row-key="key" size="small" :loading="loading"
      :pagination="{ pageSize: 15, showSizeChanger: false, current: page, onChange: changePage }"
      :scroll="{ x: 830 }"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'standard'">
          <strong>{{ record.label }}</strong>
          <div class="field-key">{{ record.key }}</div>
        </template>
        <template v-else-if="column.key === 'aliases'">
          <span v-if="record.aliases?.length">{{ record.aliases.join('、') }}</span>
          <div v-if="record.section_aliases?.length">
            <a-tag color="blue">仅限{{ record.sectionName }}</a-tag>{{ record.section_aliases.join('、') }}
          </div>
          <span v-if="!record.aliases?.length && !record.section_aliases?.length">—</span>
        </template>
        <template v-else-if="column.key === 'flags'">
          <a-tag v-if="record.required_for_completion">必填</a-tag>
          <a-tag v-if="record.sensitive" color="gold">敏感</a-tag>
        </template>
      </template>
    </a-table>
  </a-card>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { errText, message } from '@/api'
import { loadCatalog, searchText, type FieldCatalog } from '@/fieldCatalog'

const catalog = ref<FieldCatalog>()
const loading = ref(true)
const query = ref('')
const section = ref('')
const page = ref(1)
const fields = computed(() => catalog.value?.sections.flatMap((s) =>
  s.fields.map((f) => ({ ...f, sectionId: s.id, sectionName: s.name, search: searchText(f) })),
) ?? [])
const sectionOptions = computed(() => [
  { value: '', label: '全部分区' },
  ...(catalog.value?.sections ?? []).map((s) => ({
    value: s.id, label: `${s.name}（${s.fields.length}${s.repeatable ? ' · 可重复' : ''}）`,
  })),
])
const filtered = computed(() => {
  const q = query.value.normalize('NFKC').trim().toLowerCase()
  return fields.value.filter((f) => (!section.value || f.sectionId === section.value) && f.search.includes(q))
})
function changePage(value: number) { page.value = value }
watch([query, section], () => { page.value = 1 })

const columns = [
  { title: '分区', dataIndex: 'sectionName', key: 'section', width: 110 },
  { title: '标准字段', key: 'standard', width: 280 },
  { title: '网页别名', key: 'aliases' },
  { title: '类型', dataIndex: 'type', key: 'type', width: 115 },
  { title: '属性', key: 'flags', width: 130 },
]

onMounted(async () => {
  try {
    catalog.value = await loadCatalog()
  } catch (err) {
    message.error(errText(err))
  } finally {
    loading.value = false
  }
})
</script>

<style scoped>
.catalog-tools { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
.search { width: 360px; max-width: 100%; }
.sections { width: 220px; }
.field-key { color: #606875; font: 12px/1.6 monospace; overflow-wrap: anywhere; }
</style>
