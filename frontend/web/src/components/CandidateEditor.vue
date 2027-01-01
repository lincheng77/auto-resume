<template>
  <div class="cand">
    <template v-if="quickSelect">
      <div class="cand-choices" role="group" aria-label="可接受的等级，可多选">
        <label v-for="option in options" :key="option" :class="{ picked: list.includes(option) }">
          <input type="checkbox" :checked="list.includes(option)" @change="commit(toggleCandidate(list, option))" />
          {{ option }}
        </label>
      </div>
      <div class="cand-hint">可多选。用 ↑ ↓ 调整优先级，填写时只选网页支持的第一项。</div>
    </template>
    <ol v-if="list.length" class="cand-list">
      <li v-for="(c, i) in list" :key="c" class="cand-item">
        <span class="cand-rank" :title="`优先级 ${i + 1}`">{{ i + 1 }}</span>
        <span class="cand-text" :title="c">{{ c }}</span>
        <a-tag v-if="isCustom(c)" class="cand-custom">自定义</a-tag>
        <span class="cand-ops">
          <a-button type="text" size="small" class="cand-op" :disabled="i === 0" title="提高优先级" @click="move(i, -1)">↑</a-button>
          <a-button type="text" size="small" class="cand-op" :disabled="i === list.length - 1" title="降低优先级" @click="move(i, 1)">↓</a-button>
          <a-button type="text" size="small" class="cand-op cand-remove" title="删除这个候选值" @click="remove(i)">×</a-button>
        </span>
      </li>
    </ol>
    <div class="cand-add">
      <a-auto-complete
        :id="id"
        v-model:value="draft"
        class="cand-input"
        :options="suggestions"
        :placeholder="quickSelect ? '其他等级，输入后按回车添加' : '选择或输入候选值，回车添加'"
        @select="onSelect"
        @keydown.capture="onKeydown"
      />
      <a-button :disabled="!typed" @click="add">添加</a-button>
    </div>
    <div v-if="!quickSelect && list.length > 1" class="cand-hint">按优先级排列，填写时取页面上有的第一个，只选一项</div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { addCandidate, moveCandidate, parseCandidates, removeCandidate, serializeCandidates, toggleCandidate } from '../candidates'

/** 枚举／字典字段的候选值编辑器：modelValue 是资料里的值（「值1|值2」候选链或单个值），options 是目录给的候选值。 */
const props = defineProps<{ id?: string; modelValue: unknown; options?: string[]; quickSelect?: boolean }>()
const emit = defineEmits<{ (e: 'update:modelValue', value: string | null): void }>()

const list = computed(() => parseCandidates(props.modelValue))
const draft = ref<string | undefined>('')
const typed = computed(() => (draft.value ?? '').trim())

/** 目录里还没加过、且包含已输入文字的候选值 */
const suggestions = computed(() =>
  (props.options ?? [])
    .filter((v) => !list.value.includes(v) && (typed.value === '' || v.includes(typed.value)))
    .map((v) => ({ value: v })),
)

function isCustom(c: string): boolean {
  return !!props.options?.length && !props.options.includes(c)
}

function commit(next: string[]) {
  emit('update:modelValue', serializeCandidates(next))
}

function add() {
  if (typed.value === '') return
  commit(addCandidate(list.value, typed.value))
  draft.value = ''
}

/** 选中下拉里的建议项 */
function onSelect(value: unknown) {
  if (typeof value !== 'string') return // 组件在建议项上回车时偶尔会带 undefined，只认真正的选项值
  commit(addCandidate(list.value, value))
  draft.value = ''
}

/** 回车：有匹配的建议项时交给组件选中高亮项（随后触发 select）；空输入不动；否则把输入的文字加为候选值 */
function onKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.key !== 'Enter') return
  if (typed.value !== '' && suggestions.value.length > 0) return
  e.preventDefault()
  e.stopPropagation()
  add()
}

function move(index: number, delta: -1 | 1) {
  commit(moveCandidate(list.value, index, delta))
}

function remove(index: number) {
  commit(removeCandidate(list.value, index))
}
</script>

<style scoped>
.cand { display: flex; flex-direction: column; gap: 4px; }
.cand-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.cand-item {
  display: flex; align-items: center; gap: 6px;
  min-height: 28px; padding: 2px 4px 2px 6px;
  border: 1px solid #d9d9d9; border-radius: 6px; background: #fafafa;
}
.cand-rank {
  flex: none; width: 18px; height: 18px; border-radius: 9px;
  background: #1677ff; color: #fff; font-size: 12px; line-height: 18px; text-align: center;
}
.cand-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cand-custom { flex: none; margin-right: 0; }
.cand-ops { flex: none; display: inline-flex; }
.cand-op { padding: 0 4px; }
.cand-add { display: flex; gap: 8px; align-items: center; }
.cand-input { flex: 1 1 auto; min-width: 0; }
.cand-hint { color: #586677; font-size: 12px; }
.cand-choices { display: flex; flex-wrap: wrap; gap: 6px; }
.cand-choices label {
  display: inline-flex; align-items: center; gap: 5px; cursor: pointer;
  padding: 3px 8px; font-size: 13px; border: 1px solid #d9d9d9; border-radius: 6px;
}
.cand-choices input { accent-color: #1677ff; margin: 0; }
.cand-choices .picked { background: #e6f4ff; border-color: #91caff; color: #0958d9; }
.cand-choices label:focus-within { outline: 2px solid #1677ff; outline-offset: 1px; }
</style>
