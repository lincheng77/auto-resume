<template>
  <div v-if="profile">
    <a-page-header
      :title="profile.name"
      :sub-title="`目录 v${profile.catalog_version} · revision ${profile.revision}`"
      @back="() => $router.push('/profiles')"
    >
      <template #extra>
        <a-space>
          <a-button :loading="exporting" @click="exportJson">导出 JSON</a-button>
          <a-button @click="openMissing">缺失清单</a-button>
          <a-button @click="load()">重新加载</a-button>
        </a-space>
      </template>
    </a-page-header>

    <a-row :gutter="16">
      <!-- 左侧分区导航 -->
      <a-col :span="5">
        <a-card size="small">
          <a-menu v-model:selectedKeys="menuSel" mode="inline" @click="onMenu">
            <a-menu-item v-for="s in sections" :key="s.id">
              <div class="sec-item">
                <span>{{ s.name }}</span>
                <span class="sec-meta">{{ sectionMeta(s) }}</span>
              </div>
            </a-menu-item>
          </a-menu>
        </a-card>
      </a-col>

      <!-- 右侧编辑区 -->
      <a-col :span="19">
        <!-- 非重复分区 -->
        <a-card v-if="current && !current.repeatable" :title="current.name" size="small">
          <template #extra>
            <a-button type="primary" :loading="saving" :disabled="!dirty" @click="saveSingle">
              保存{{ dirty ? '（有修改）' : '' }}
            </a-button>
          </template>
          <SchemaForm
            v-if="singleFields.length"
            :fields="singleFields"
            :model="singleModel"
            @change="dirty = true"
          />
        </a-card>

        <!-- 重复分区 -->
        <template v-else-if="current">
          <a-card size="small" :title="current.name">
            <template #extra>
              <a-button type="primary" :loading="saving" :disabled="!sectionDirty.length" @click="saveAllRecords">
                保存全部{{ sectionDirty.length ? `（${sectionDirty.length} 条有修改）` : '' }}
              </a-button>
            </template>
            <a-empty v-if="!records.length" description="还没有记录" />
            <a-card
              v-for="(rec, i) in records"
              :key="rec.id"
              size="small"
              class="rec-card"
              :title="recordTitle(rec, i)"
            >
              <template #extra>
                <a-space>
                  <a-button size="small" :disabled="saving || i === 0" @click="moveUp(i)">上移</a-button>
                  <a-popconfirm :disabled="saving" title="删除该条记录？" @confirm="removeRecord(rec)">
                    <a-button size="small" danger>删除</a-button>
                  </a-popconfirm>
                </a-space>
              </template>
              <CampusClubAdvice
                v-if="rec.section === 'campus'"
                :profile-id="profile.id"
                :revision="profile.revision"
                :record-id="rec.id"
                :content="rec.content"
                :review="rec.club_review"
                :dirty="dirtyRecords.has(rec.id)"
                :saving="saving"
                @adopt="setClubFlag(rec, $event)"
              />
              <SchemaForm
                :fields="recordFields"
                :model="rec.content"
                @change="markDirty(rec.id)"
              />
            </a-card>
            <a-button block style="margin-top: 12px" :disabled="saving" @click="addRecord">＋ 新增一条{{ current.name }}</a-button>
          </a-card>
        </template>
      </a-col>
    </a-row>

    <!-- 缺失清单抽屉（P3.1）：必填未填项按分区分组，点击跳对应分区 -->
    <a-drawer v-model:open="missingOpen" title="缺失清单 · 必填未填项" width="420">
      <a-spin v-if="missingLoading" style="display: block; margin: 40px auto" />
      <template v-else>
        <a-empty v-if="missingTotal === 0" description="必填项都已填写" />
        <template v-else>
          <template v-for="s in missingData?.sections ?? []" :key="s.id">
            <template v-if="s.missing.length">
              <a-divider orientation="left" plain class="miss-divider">
                {{ s.name }}（{{ s.missing.length }}）
              </a-divider>
              <a-tag
                v-for="m in s.missing"
                :key="m.key"
                color="orange"
                class="miss-tag"
                :title="m.key"
                @click="gotoMissing(m.key)"
              >
                {{ m.label }}
              </a-tag>
            </template>
          </template>
          <p class="miss-hint">点击条目跳到对应分区填写；重复区段已有记录时不重复催填。</p>
        </template>
      </template>
    </a-drawer>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import { http, errText, message, profileIoApi } from '@/api'
import { downloadProfile, type MissingReport } from '@/profileIo'
import CampusClubAdvice, { type ClubReview } from '@/components/CampusClubAdvice.vue'
import SchemaForm, { type FieldDef } from '@/components/SchemaForm.vue'

interface Section { id: string; name: string; repeatable: boolean; field_count: number }
interface Profile { id: string; name: string; basics_json: Record<string, unknown>; intention_json: Record<string, unknown>; revision: number; catalog_version: string }
interface Rec { club_review?: ClubReview; id: string; section: string; sort_order: number; content: Record<string, unknown> }

const route = useRoute()
const pid = computed(() => String(route.params.id))

const profile = ref<Profile | null>(null)
const sections = ref<Section[]>([])
const singleFields = ref<FieldDef[]>([])
const recordFields = ref<FieldDef[]>([])
const singleModel = reactive<Record<string, unknown>>({})
const records = ref<Rec[]>([])
const currentId = ref<string>(route.query.section === 'campus' ? 'campus' : 'basics')
const menuSel = ref<string[]>([currentId.value])
const dirty = ref(false)
const dirtyRecords = reactive(new Set<string>())
const sectionDirty = computed(() => records.value.filter(rec => dirtyRecords.has(rec.id)))
const saving = ref(false)

const current = computed(() => sections.value.find((s) => s.id === currentId.value) ?? null)
const isBasics = computed(() => currentId.value === 'basics')
const isIntention = computed(() => currentId.value === 'intention')

function onMenu({ key }: { key: string | number }) {
  switchSection(String(key))
}

async function switchSection(id: string) {
  currentId.value = id
  menuSel.value = [id]
  dirty.value = false
  records.value = []
  recordFields.value = []
  const { data } = await http.get(`/field-catalog/sections/${id}`)
  if (id !== currentId.value) return
  if (data.repeatable) {
    recordFields.value = data.fields
    records.value = allRecords.value.filter((r) => r.section === id).sort((a, b) => a.sort_order - b.sort_order)
  } else {
    singleFields.value = data.fields
    Object.keys(singleModel).forEach((k) => delete singleModel[k])
    const src = isBasics.value ? profile.value!.basics_json : profile.value!.intention_json
    Object.assign(singleModel, src || {})
  }
}

const allRecords = ref<Rec[]>([])

async function load() {
  const [p, s, r] = await Promise.all([
    http.get(`/profiles/${pid.value}`),
    http.get('/field-catalog/summary'),
    http.get(`/profiles/${pid.value}/records`),
  ])
  profile.value = p.data
  sections.value = s.data.sections
  dirtyRecords.clear()
  allRecords.value = r.data
  await switchSection(currentId.value)
}

function sectionMeta(s: Section): string {
  if (s.repeatable) {
    const n = allRecords.value.filter((r) => r.section === s.id).length
    return n ? `${n} 条` : ''
  }
  const src = s.id === 'basics' ? profile.value?.basics_json : profile.value?.intention_json
  const filled = Object.values(src || {}).filter((v) => v !== null && v !== undefined && v !== '').length
  return `${filled}/${s.field_count}`
}

async function saveSingle() {
  if (!profile.value) return
  saving.value = true
  try {
    const body = isBasics.value
      ? { basics_json: { ...singleModel }, expected_revision: profile.value.revision }
      : { intention_json: { ...singleModel }, expected_revision: profile.value.revision }
    const { data } = await http.patch(`/profiles/${pid.value}`, body)
    profile.value = data
    dirty.value = false
    message.success('已保存')
  } catch (err) {
    message.error(errText(err))
  } finally {
    saving.value = false
  }
}

function setClubFlag(rec: Rec, value: boolean) {
  if (saving.value || rec.section !== 'campus' || dirtyRecords.has(rec.id)) return
  rec.content['campus.is_club'] = value
  markDirty(rec.id)
}

function markDirty(id: string) {
  dirtyRecords.add(id)
}

async function writeRecords(write: (profile: Profile) => Promise<void>) {
  if (!profile.value || saving.value) return
  saving.value = true
  try {
    await write(profile.value)
  } catch (err) {
    message.error(errText(err))
  } finally {
    saving.value = false
  }
}

async function saveAllRecords() {
  await writeRecords(async (owner) => {
    for (const rec of sectionDirty.value) {
      const id = rec.id
      const sent = JSON.stringify(rec.content)
      const { data } = await http.patch('/profiles/' + owner.id + '/records/' + id, {
        content: rec.content, expected_revision: owner.revision,
      })
      owner.revision = data.revision
      if (sent === JSON.stringify(rec.content)) {
        if (data.content) rec.content = data.content
        rec.club_review = data.club_review
        dirtyRecords.delete(id)
      }
    }
    message.success(sectionDirty.value.length ? '已保存提交的内容，还有新的修改' : '已保存全部记录')
  })
}

async function addRecord() {
  const section = current.value?.id
  if (!section) return
  await writeRecords(async (owner) => {
    const { data } = await http.post('/profiles/' + owner.id + '/records', {
      section, content: {}, expected_revision: owner.revision,
      sort_order: records.value.reduce((next, r) => Math.max(next, r.sort_order + 1), 0),
    })
    owner.revision = data.revision
    if (current.value?.id === section) records.value.push(data)
    allRecords.value.push(data)
    message.success('已新增，编辑后请保存')
  })
}

async function removeRecord(rec: Rec) {
  await writeRecords(async (owner) => {
    await http.delete('/profiles/' + owner.id + '/records/' + rec.id, {
      params: { expected_revision: owner.revision },
    })
    owner.revision++
    dirtyRecords.delete(rec.id)
    records.value = records.value.filter((r) => r.id !== rec.id)
    allRecords.value = allRecords.value.filter((r) => r.id !== rec.id)
    message.success('已删除')
  })
}

async function moveUp(i: number) {
  if (i <= 0 || !records.value[i]) return
  const ordered = [...records.value]
  const section = ordered[i].section
  ordered.splice(i - 1, 0, ...ordered.splice(i, 1))
  await writeRecords(async (owner) => {
    const { data } = await http.post('/profiles/' + owner.id + '/records/reorder', {
      expected_revision: owner.revision, section, record_ids: ordered.map(r => r.id),
    })
    owner.revision = data.revision
    ordered.forEach((r, index) => { r.sort_order = index })
    if (current.value?.id === section) records.value = ordered
  })
}

function recordTitle(rec: Rec, i: number): string {
  const nameKey = Object.entries(rec.content).find(
    ([k, v]) => v && typeof v === 'string' && k.endsWith('_name') || k.endsWith('school_name') || k === 'project_name',
  )
  const label = nameKey ? String(nameKey[1]) : `第 ${i + 1} 条`
  return `第 ${i + 1} 条 · ${label}`
}

// ---------- P3.1：导出 JSON + 缺失清单抽屉 ----------
const exporting = ref(false)
const missingOpen = ref(false)
const missingLoading = ref(false)
const missingData = ref<MissingReport | null>(null)
const missingTotal = computed(() =>
  (missingData.value?.sections ?? []).reduce((n, s) => n + s.missing.length, 0),
)

async function exportJson() {
  if (!profile.value) return
  exporting.value = true
  try {
    await downloadProfile(pid.value, profile.value.name)
  } catch (err) {
    message.error(errText(err))
  } finally {
    exporting.value = false
  }
}

async function openMissing() {
  missingOpen.value = true
  missingLoading.value = true
  try {
    const { data } = await profileIoApi.missing(pid.value)
    missingData.value = data as MissingReport
  } catch (err) {
    message.error(errText(err))
  } finally {
    missingLoading.value = false
  }
}

function gotoMissing(key: string) {
  missingOpen.value = false
  void switchSection(key.split('.')[0])
}

onMounted(load)
</script>

<style scoped>
.sec-item { display: flex; justify-content: space-between; align-items: center; width: 100%; }
.sec-meta { color: #999; font-size: 12px; }
.rec-card { margin-bottom: 12px; }
.miss-divider { margin: 12px 0 8px; }
.miss-tag { cursor: pointer; margin-bottom: 6px; }
.miss-hint { color: #999; font-size: 12px; margin-top: 16px; }
</style>
