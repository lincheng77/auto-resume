<script setup lang="ts">
import { computed } from 'vue';
import { WEB_ORIGIN } from '../api/config';
import type { ResolveResultItem } from '../messaging';

const props = defineProps<{ item?: ResolveResultItem; profile: string }>();
const counts = computed(() => props.item?.club_counts);
const guide = computed(() => {
  const c = counts.value;
  if (props.item?.missing_cause === 'incompatible') return '';
  if (!c) return props.item?.status === 'missing' && props.item.missing_field_key
    ? '在「校园经历」标记是否属于学生社团。' : '';
  if (!c.included && !c.pending && !c.excluded && !c.incomplete) return '档案里还没有校园经历。';
  if (c.included && !c.pending && !c.incomplete && !c.excluded) return '';
  const parts = [
    c.included && ('已纳入 ' + c.included + ' 条'),
    c.pending && (c.pending + ' 条待确认'),
    c.excluded && (c.excluded + ' 条已手动排除'),
    c.incomplete && (c.incomplete + ' 条缺少内容'),
  ].filter(Boolean);
  const action = c.pending ? (c.ai_eligible ? '可手动标记，其中 ' + c.ai_eligible + ' 条可请求 AI 建议。' : '请手动标记是否属于学生社团。')
    : c.incomplete ? '请补充组织名称或活动内容。' : '';
  return parts.join('，') + '。' + action;
});
</script>

<template>
  <p v-if="guide" class="ar-club-guide">
    {{ guide }}
    <a class="ar-jobs-link" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"
      :href="WEB_ORIGIN + '/profiles/' + encodeURIComponent(profile) + '?section=campus'">查看校园经历</a>
    修改并保存后，回到这里点「再次解析」。
  </p>
</template>
