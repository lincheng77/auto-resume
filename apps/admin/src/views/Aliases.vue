<template>
  <a-space direction="vertical" :size="16" style="width: 100%">
    <a-card title="我的别名">
      <a-form layout="inline" style="margin-bottom: 16px">
        <a-form-item label="字段">
          <a-select
            v-model:value="form.field_key"
            show-search
            :options="fieldOptions"
            :filter-option="filterField"
            placeholder="搜索目录字段（key 或标签）"
            style="width: 340px"
            :default-active-first-option="false"
          />
        </a-form-item>
        <a-form-item label="别名">
          <a-input
            v-model:value="form.alias"
            placeholder="页面上的叫法，如：最高学历是否统招"
            style="width: 260px"
            @press-enter="add"
          />
        </a-form-item>
        <a-form-item>
          <a-button type="primary" :loading="adding" :disabled="!form.field_key || !form.alias.trim()" @click="add">
            新增
          </a-button>
        </a-form-item>
      </a-form>
      <a-table :data-source="userRows" :columns="userColumns" row-key="id" size="small" :pagination="false">
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'op'">
            <a-popconfirm title="删除该别名？" @confirm="remove((record as AliasRow).id)">
              <a-button type="link" danger size="small">删除</a-button>
            </a-popconfirm>
          </template>
        </template>
      </a-table>
    </a-card>

    <a-card title="平台别名（只读）">
      <template #extra>
        <a-tag color="blue">zhaopin-campus</a-tag>
      </template>
      <a-table
        :data-source="platformRows"
        :columns="platformColumns"
        row-key="id"
        size="small"
        :pagination="false"
      />
    </a-card>
  </a-space>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { http, errText, message } from '@/api'

interface AliasRow {
  id: string
  field_key: string
  alias: string
  scope: string
  platform: string | null
  created_at: string | null
}
interface CatalogField { key: string; label: string }

const userRows = ref<AliasRow[]>([])
const platformRows = ref<AliasRow[]>([])
const catalogFields = ref<CatalogField[]>([])
const adding = ref(false)
const form = reactive({ field_key: '', alias: '' })

const fieldOptions = computed(() =>
  catalogFields.value.map((f) => ({ value: f.key, label: `${f.key}（${f.label}）` })),
)

function filterField(input: string, option: { value: string; label: string }) {
  const q = input.trim().toLowerCase()
  if (!q) return true
  return option.value.toLowerCase().includes(q) || option.label.toLowerCase().includes(q)
}

const userColumns = [
  { title: '字段 key', dataIndex: 'field_key', key: 'field_key', width: 320 },
  { title: '别名', dataIndex: 'alias', key: 'alias' },
  { title: '创建时间', dataIndex: 'created_at', key: 'created_at', width: 180 },
  { title: '操作', key: 'op', width: 80 },
]
const platformColumns = [
  { title: '平台', dataIndex: 'platform', key: 'platform', width: 140 },
  { title: '字段 key', dataIndex: 'field_key', key: 'field_key', width: 320 },
  { title: '别名', dataIndex: 'alias', key: 'alias' },
]

async function loadAliases() {
  const { data } = await http.get('/field-aliases')
  userRows.value = data.user_aliases ?? []
  platformRows.value = data.platform_aliases ?? []
}

async function loadCatalogFields() {
  const { data } = await http.get('/field-catalog/summary')
  const sections: { id: string }[] = data.sections ?? []
  const details = await Promise.all(sections.map((s) => http.get(`/field-catalog/sections/${s.id}`)))
  catalogFields.value = details.flatMap(({ data: d }) => (d.fields ?? []) as CatalogField[])
}

async function add() {
  const alias = form.alias.trim()
  if (!form.field_key || !alias) return
  adding.value = true
  try {
    const { data } = await http.post('/field-aliases', { field_key: form.field_key, alias })
    userRows.value = [...userRows.value, data]
    form.alias = ''
    message.success('别名已添加')
  } catch (err) {
    message.error(errText(err))
  } finally {
    adding.value = false
  }
}

async function remove(id: string) {
  try {
    await http.delete(`/field-aliases/${id}`)
    userRows.value = userRows.value.filter((r) => r.id !== id)
    message.success('已删除')
  } catch (err) {
    message.error(errText(err))
  }
}

onMounted(async () => {
  try {
    await Promise.all([loadAliases(), loadCatalogFields()])
  } catch (err) {
    message.error(errText(err))
  }
})
</script>
