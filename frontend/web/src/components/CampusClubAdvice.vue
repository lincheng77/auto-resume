<template>
  <div class="club-advice" role="status">
    <a-space wrap>
      <strong>{{ status }}</strong>
      <span v-if="dirty">点「保存全部」后生效，再回插件点「再次解析」。</span>
      <span v-else-if="review?.status === 'pending'">在下方「是否属于学生社团」选是或否。<template v-if="!review.ai_available">此名称仅支持手动判断。</template></span>
      <span v-else-if="review?.status === 'incomplete'">请补充组织名称或活动内容。</span>
      <a-button v-if="eligible && !preview" size="small" @click="preview = true">AI 建议</a-button>
    </a-space>
    <div v-if="preview && eligible" class="club-preview">
      <template v-if="!answer">
        <p>仅发送组织名称「{{ name }}」。如含个人或敏感信息，请改用手动标记。</p>
        <a-space wrap>
          <a-button size="small" type="primary" :loading="loading" @click="ask">发送至 DeepSeek</a-button>
          <a-button size="small" :disabled="loading" @click="reset">取消</a-button>
          <span v-if="error">{{ error }}</span>
        </a-space>
      </template>
      <a-space v-else wrap>
        <span v-if="answer === 'unsure'">仅凭名称无法确定，请手动标记。</span>
        <template v-else>
          <span>AI 建议选「{{ answer === 'club' ? '是' : '否' }}」，请按实际经历核对。</span>
          <a-button size="small" type="primary" @click="adopt">采用建议</a-button>
        </template>
        <a-button size="small" @click="reset">关闭</a-button>
      </a-space>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { http } from '@/api'

export interface ClubReview {
  status: 'pending' | 'included' | 'excluded' | 'incomplete'
  ai_available: boolean
}
type Category = 'club' | 'not_club' | 'unsure'
const props = defineProps<{
  profileId: string
  recordId: string
  revision: number
  content: Record<string, unknown>
  review?: ClubReview
  dirty: boolean
  saving: boolean
}>()
const emit = defineEmits<{ adopt: [value: boolean] }>()
const name = computed(() => String(props.content['campus.organization_name'] ?? '').trim())
const flag = computed(() => props.content['campus.is_club'])
const eligible = computed(() => !props.dirty && !props.saving && !!name.value && flag.value == null &&
  props.review?.status === 'pending' && props.review.ai_available)
const status = computed(() => {
  if (!props.dirty && props.review?.status === 'incomplete') return '社团活动缺少可汇总的内容'
  if (flag.value === true) return '已标记为社团'
  if (flag.value === false) return '已排除社团活动'
  if (props.dirty) return '保存后按组织名称判断'
  if (props.review?.status === 'included') return '已按组织名称计入社团活动'
  if (props.review?.status === 'pending') return '待确认，暂不计入社团活动'
  return '可手动标记是否属于学生社团'
})
const preview = ref(false)
const loading = ref(false)
const error = ref('')
const answer = ref<Category | null>(null)
let generation = 0
function reset() {
  generation++
  preview.value = loading.value = false
  answer.value = null
  error.value = ''
}
watch([name, flag, eligible, () => props.profileId, () => props.recordId, () => props.revision], reset, { flush: 'sync' })
onBeforeUnmount(reset)
async function ask() {
  if (!preview.value || !eligible.value || loading.value) return
  const request = ++generation
  loading.value = true
  error.value = ''
  try {
    const { data } = await http.post('/profiles/' + encodeURIComponent(props.profileId) + '/records/' +
      encodeURIComponent(props.recordId) + '/club-suggestion', {
      expected_revision: props.revision, confirmed_name: name.value, consent: true,
    })
    if (request !== generation) return
    if (!['club', 'not_club', 'unsure'].includes(data?.category)) throw new Error()
    answer.value = data.category
  } catch (e) {
    if (request !== generation) return
    const status = (e as { response?: { status?: number } }).response?.status
    error.value = status === 409 ? '档案有变化，请重新加载后核对。'
      : status === 429 ? '请求较多，请稍后再试或手动标记。' : '暂无 AI 建议，请手动标记。'
  } finally {
    if (request === generation) loading.value = false
  }
}
function adopt() {
  if (eligible.value && (answer.value === 'club' || answer.value === 'not_club')) {
    emit('adopt', answer.value === 'club')
    reset()
  }
}
</script>

<style scoped>
.club-advice { margin-bottom: 14px; color: #595959; }
.club-preview { margin-top: 8px; }
.club-preview p { margin-bottom: 6px; }
</style>
