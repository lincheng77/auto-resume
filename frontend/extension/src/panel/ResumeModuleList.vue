<script setup lang="ts" generic="T extends { id: number; title: string; warning?: boolean }">
defineProps<{ site: string; modules: readonly T[]; busy: boolean }>();
defineEmits<{ locate: [item: T] }>();
</script>

<template>
  <p>{{ modules.length ? '点模块名定位。先选择表单，再编辑已有记录或新增。' : '正在等待简历模块加载…' }}</p>
  <ul class="ar-jobs-list">
    <li v-for="m in modules" :key="m.id">
      <button type="button" class="ar-jobs-name" :disabled="busy" @click="$emit('locate', m)">
        {{ m.title }}<span v-if="m.warning" class="ar-jobs-warning" title="页面提示，请核对" aria-label="页面提醒">!</span>
      </button>
      <slot :item="m" />
    </li>
  </ul>
  <div class="ar-jobs-bottom">
    <span>仅处理选定表单</span>
    <button type="button" class="ar-btn" disabled :title="site + ' 暂不支持跨模块自动填写'">自动化开始</button>
  </div>
</template>
