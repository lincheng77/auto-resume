<template>
  <a-card title="我的资料档案">
    <template #extra>
      <a-space>
        <a-upload
          :show-upload-list="false"
          :before-upload="onPickFile"
          accept=".json,application/json"
        >
          <a-button>导入 JSON</a-button>
        </a-upload>
        <a-button :loading="creatingSample" @click="createSample">示例档案</a-button>
        <a-button type="primary" @click="showCreate = true">新建档案</a-button>
      </a-space>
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

    <!-- 导入 JSON（P3.1）：beforeUpload 拦截自读文件 → 选模式 → dry_run 报告 → 确认导入 -->
    <a-modal
      v-model:open="showImport"
      title="导入档案 JSON"
      :confirm-loading="importing"
      :ok-button-props="{ disabled: !report }"
      ok-text="确认导入"
      @ok="doImport"
    >
      <a-alert
        v-if="importFileName"
        type="info"
        :message="`文件：${importFileName}`"
        show-icon
        style="margin-bottom: 12px"
      />
      <a-form layout="vertical">
        <a-form-item label="导入模式">
          <a-radio-group v-model:value="importMode">
            <a-radio value="create_new">创建新档案</a-radio>
            <a-radio value="merge">合并到已有档案</a-radio>
          </a-radio-group>
        </a-form-item>
        <a-form-item v-if="importMode === 'merge'" label="目标档案" required>
          <a-select
            v-model:value="targetId"
            :options="targetOptions"
            placeholder="选择要合并进来的档案"
          />
        </a-form-item>
      </a-form>
      <a-button block :loading="checking" :disabled="!canCheck" @click="doDryRun">
        先校验（不写库）
      </a-button>
      <a-alert
        v-if="report"
        :type="report.unknown_keys.length || report.type_issues.length ? 'warning' : 'success'"
        show-icon
        style="margin-top: 12px"
      >
        <template #message>
          <div>将新建记录 {{ report.will_create_records }} 条，合并更新 {{ report.will_update_records }} 条</div>
          <div>未知键（忽略不写入）：{{ report.unknown_keys.join('、') || '无' }}</div>
          <div>类型问题（跳过）：{{ report.type_issues.join('；') || '无' }}</div>
          <div v-if="report.catalog_version_mismatch">目录版本与当前系统不一致，将按兼容模式导入</div>
        </template>
      </a-alert>
    </a-modal>
  </a-card>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { http, errText, message, profileIoApi } from '@/api'
import { parseFile, type ImportApplyResult, type ImportDiffReport } from '@/profileIo'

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

// ---------- P3.1：导入 JSON + 示例档案 ----------
const showImport = ref(false)
const importMode = ref<'create_new' | 'merge'>('create_new')
const importData = ref<object | null>(null)
const importFileName = ref('')
const targetId = ref<string | undefined>(undefined)
const report = ref<ImportDiffReport | null>(null)
const checking = ref(false)
const importing = ref(false)
const creatingSample = ref(false)

const targetOptions = computed(() =>
  profiles.value.map((p) => ({ label: `${p.name}（revision ${p.revision}）`, value: p.id })),
)
const canCheck = computed(
  () => !!importData.value && (importMode.value === 'create_new' || !!targetId.value),
)

watch(importMode, () => {
  report.value = null
})
watch(targetId, () => {
  report.value = null
})

// beforeUpload 拦截：文件不上传，本地 FileReader 解析后弹导入窗
function onPickFile(file: File): boolean {
  report.value = null
  parseFile(file)
    .then((data) => {
      importData.value = data
      importFileName.value = file.name
      showImport.value = true
    })
    .catch((e: Error) => message.error(e.message))
  return false
}

async function doDryRun() {
  if (!importData.value) return
  checking.value = true
  try {
    const { data } = await profileIoApi.importDryRun(importData.value, importMode.value, targetId.value)
    report.value = data as ImportDiffReport
  } catch (err) {
    message.error(errText(err))
  } finally {
    checking.value = false
  }
}

async function doImport() {
  if (!importData.value) return
  importing.value = true
  try {
    const { data } = await profileIoApi.importApply(importData.value, importMode.value, targetId.value)
    const res = data as ImportApplyResult
    message.success(`已导入「${res.name}」：新建 ${res.created_records} 条 / 更新 ${res.updated_records} 条`)
    showImport.value = false
    report.value = null
    importData.value = null
    importFileName.value = ''
    await load()
  } catch (err) {
    message.error(errText(err))
  } finally {
    importing.value = false
  }
}

async function createSample() {
  creatingSample.value = true
  try {
    const { data } = await profileIoApi.fromSample()
    message.success(`已创建示例档案「${data.name}」`)
    await load()
  } catch (err) {
    message.error(errText(err))
  } finally {
    creatingSample.value = false
  }
}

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
