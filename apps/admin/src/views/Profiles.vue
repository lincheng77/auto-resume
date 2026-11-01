<template>
  <a-card title="我的资料档案">
    <template #extra>
      <a-button type="primary" @click="showCreate = true">新建档案</a-button>
    </template>
    <a-table :data-source="profiles" :columns="columns" row-key="id" :loading="loading" :pagination="false">
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'name'">
          {{ record.name }}
          <a-tag v-if="record.is_default" color="blue">默认</a-tag>
        </template>
        <template v-else-if="column.key === 'actions'">
          <a-space>
            <a @click="$router.push(`/profiles/${record.id}`)">编辑</a>
            <a @click="rename(record)">重命名</a>
            <a-popconfirm title="确认删除该档案及其全部经历记录？" @confirm="remove(record)">
              <a style="color: #cf1322">删除</a>
            </a-popconfirm>
          </a-space>
        </template>
      </template>
    </a-table>
    <a-alert
      style="margin-top: 16px"
      type="info"
      message="分区编辑器（16 分区表单）为 P1 下一步；当前可先管理档案。"
      show-icon
    />

    <a-modal v-model:open="showCreate" title="新建档案" @ok="create" :confirm-loading="creating">
      <a-input v-model:value="newName" placeholder="档案名称，如：全量信息档案" @keyup.enter="create" />
    </a-modal>
  </a-card>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { http, errText, message } from '@/api'

interface Profile {
  id: string
  name: string
  revision: number
  is_default: boolean
  updated_at: string | null
}

const profiles = ref<Profile[]>([])
const loading = ref(false)
const showCreate = ref(false)
const creating = ref(false)
const newName = ref('')

const columns = [
  { title: '名称', key: 'name' },
  { title: '版本', dataIndex: 'revision', key: 'revision', width: 80 },
  { title: '更新时间', dataIndex: 'updated_at', key: 'updated_at', width: 200 },
  { title: '操作', key: 'actions', width: 160 },
]

async function load() {
  loading.value = true
  try {
    const { data } = await http.get('/profiles')
    profiles.value = data
  } catch (err) {
    message.error(errText(err))
  } finally {
    loading.value = false
  }
}

async function create() {
  if (!newName.value.trim()) return
  creating.value = true
  try {
    await http.post('/profiles', { name: newName.value.trim() })
    message.success('已创建')
    showCreate.value = false
    newName.value = ''
    await load()
  } catch (err) {
    message.error(errText(err))
  } finally {
    creating.value = false
  }
}

async function rename(record: Profile) {
  const name = prompt('新名称', record.name)
  if (!name || name === record.name) return
  try {
    await http.patch(`/profiles/${record.id}`, { name, expected_revision: record.revision })
    await load()
  } catch (err) {
    message.error(errText(err))
  }
}

async function remove(record: Profile) {
  try {
    await http.delete(`/profiles/${record.id}`)
    message.success('已删除')
    await load()
  } catch (err) {
    message.error(errText(err))
  }
}

onMounted(load)
</script>
