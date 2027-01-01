<script setup lang="ts">
defineProps<{
  site: string;
  title?: string;
  active: boolean;
  busy: boolean;
  count: number;
  openCount?: number;
}>();
defineEmits<{ back: [] }>();
</script>

<template>
  <div class="ar-jobs-top">
    <b>{{ site }}</b>
    <strong>{{ title || '简历模块' }}</strong>
    <button v-if="active" type="button" class="ar-jobs-link" :disabled="busy" @click="$emit('back')">切换模块</button>
    <span v-else>{{ count }} 个模块<template v-if="openCount != null"> · 展开 {{ openCount }}</template></span>
  </div>
</template>
