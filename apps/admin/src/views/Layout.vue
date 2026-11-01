<template>
  <a-layout style="min-height: 100vh">
    <a-layout-sider theme="light" :width="200">
      <div class="logo">auto-resume</div>
      <a-menu v-model:selectedKeys="selected" mode="inline" @click="onMenu">
        <a-menu-item key="profiles">我的资料</a-menu-item>
        <a-menu-item key="catalog">字段目录</a-menu-item>
        <a-menu-item key="aliases">别名管理</a-menu-item>
        <a-menu-item key="fills">填充记录</a-menu-item>
        <a-menu-item key="extension">插件与账号</a-menu-item>
      </a-menu>
    </a-layout-sider>
    <a-layout>
      <a-layout-header class="header">
        <span>{{ auth.user?.username }}</span>
        <a-button size="small" @click="logout">退出</a-button>
      </a-layout-header>
      <a-layout-content class="content">
        <router-view />
      </a-layout-content>
    </a-layout>
  </a-layout>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { http } from '@/api'
import { auth } from '@/router'

const route = useRoute()
const router = useRouter()
const selected = ref<string[]>([route.path.split('/')[1] || 'profiles'])

watch(() => route.path, (p) => { selected.value = [p.split('/')[1] || 'profiles'] })

function onMenu({ key }: { key: string | number }) {
  router.push('/' + key)
}

async function logout() {
  try { await http.post('/auth/logout') } catch { /* 忽略 */ }
  auth.user = null
  router.push('/login')
}
</script>

<style scoped>
.logo { font-weight: 600; font-size: 18px; padding: 18px 24px; }
.header {
  background: #fff; display: flex; align-items: center; justify-content: flex-end;
  gap: 16px; padding: 0 24px;
}
.content { padding: 24px; }
</style>
