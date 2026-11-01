<template>
  <a-card :title="`字段目录（${summary?.catalog_version ?? '…'}，共 ${summary?.counts.unique_fields_total ?? '…'} 个唯一字段）`">
    <a-row :gutter="16">
      <a-col :span="8">
        <a-table
          :data-source="summary?.sections ?? []"
          :columns="sectionColumns"
          row-key="id"
          size="small"
          :pagination="false"
          :custom-row="(r: Section) => ({ onClick: () => select(r.id) })"
          :row-class-name="(r: Section) => (r.id === current ? 'ant-table-row-selected' : '')"
        />
      </a-col>
      <a-col :span="16">
        <a-table
          v-if="detail"
          :data-source="detail.fields"
          :columns="fieldColumns"
          row-key="key"
          size="small"
          :pagination="{ pageSize: 15 }"
        />
        <a-empty v-else description="选择左侧分区查看字段" style="margin-top: 80px" />
      </a-col>
    </a-row>
  </a-card>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { http, errText, message } from '@/api'

interface Section { id: string; name: string; repeatable: boolean; field_count: number }
interface Field { key: string; label: string; type: string; sensitive?: boolean; required_for_completion?: boolean; aliases?: string[] }

const summary = ref<{ catalog_version: string; counts: { unique_fields_total: number }; sections: Section[] } | null>(null)
const detail = ref<{ fields: Field[] } | null>(null)
const current = ref('')

const sectionColumns = [
  { title: '分区', dataIndex: 'name', key: 'name' },
  { title: '重复', dataIndex: 'repeatable', key: 'repeatable', width: 60, customRender: ({ text }: { text: boolean }) => (text ? '✓' : '') },
  { title: '字段数', dataIndex: 'field_count', key: 'field_count', width: 70 },
]
const fieldColumns = [
  { title: 'key', dataIndex: 'key', key: 'key', width: 260 },
  { title: '标签', dataIndex: 'label', key: 'label' },
  { title: '类型', dataIndex: 'type', key: 'type', width: 90 },
  { title: '必填', dataIndex: 'required_for_completion', key: 'req', width: 60, customRender: ({ text }: { text?: boolean }) => (text ? '✓' : '') },
  { title: '敏感', dataIndex: 'sensitive', key: 'sens', width: 60, customRender: ({ text }: { text?: boolean }) => (text ? '🔒' : '') },
]

async function select(id: string) {
  current.value = id
  try {
    const { data } = await http.get(`/field-catalog/sections/${id}`)
    detail.value = data
  } catch (err) {
    message.error(errText(err))
  }
}

onMounted(async () => {
  try {
    const { data } = await http.get('/field-catalog/summary')
    summary.value = data
    await select(data.sections[0].id)
  } catch (err) {
    message.error(errText(err))
  }
})
</script>
