<template>
  <a-card :title="title">
    <a-empty description="该模块在后续阶段开放（见 docs/implementation-plan.md）" />
  </a-card>
</template>

<script setup lang="ts">
defineProps<{ title: string }>()
</script>
