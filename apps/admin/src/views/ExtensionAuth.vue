<template>
  <div class="ext-auth-wrap">
    <a-card title="浏览器扩展连接请求" style="width: 420px">
      <template v-if="!id">
        <a-alert type="warning" show-icon message="缺少授权参数" description="请从浏览器扩展重新发起「连接资料中心」。" />
      </template>
      <template v-else>
        <p>浏览器扩展请求连接你的资料中心账号，批准后将向扩展下发一次性授权码（60 秒内有效）。</p>
        <p class="ext-muted">state：<code>{{ state || '（缺失）' }}</code></p>
        <a-button type="primary" :loading="loading" @click="approve">批准连接</a-button>
        <p v-if="needLogin" class="ext-muted ext-mt">
          未登录。请先<a @click="goLogin">登录管理站</a>，再回到本页批准。
        </p>
        <template v-if="done">
          <a-alert class="ext-mt" type="success" show-icon message="已完成" description="授权码已发回扩展，可回到扩展面板继续。" />
          <p v-if="!redirected" class="ext-mt">
            扩展回调不可用，请手动复制授权码：<code class="ext-code">{{ code }}</code>
          </p>
        </template>
        <a-alert v-if="error" class="ext-mt" type="error" show-icon :message="error" />
      </template>
    </a-card>
  </div>
</template>

<script setup lang="ts">
// 扩展授权确认页（无需登录侧栏）。读 ?id&state&redirect_uri：
// - 进入页面先预检 /auth/me：未登录直接提示先登录（登录后原路回跳本页再批准）
// - 批准 → POST /auth/ext/approve（web 会话 Cookie）→ {code}
// - redirect_uri 为扩展的 chrome.identity.getRedirectURL()（*.chromiumapp.org）时自动重定向；
//   否则（扩展不可用/手动打开）展示授权码供手动复制。P2.2 简化为自动重定向+页面显示"已完成"。
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { http, errText, message } from '@/api'

const route = useRoute()
const router = useRouter()

const id = String(route.query.id ?? '')
const state = String(route.query.state ?? '')
const redirectUri = String(route.query.redirect_uri ?? '')

const loading = ref(false)
const done = ref(false)
const needLogin = ref(false)
const error = ref('')
const code = ref('')
const redirected = ref(false)

// 回调地址只接受扩展 chrome.identity 域（https://<ext-id>.chromiumapp.org/），拒绝开放重定向
const REDIRECT_RE = /^https:\/\/[a-z0-9-]+\.chromiumapp\.org\/$/

// 进入页面即预检登录态：未登录直接亮出"先登录"提示，不用等用户点批准撞 401
onMounted(async () => {
  if (!id) return
  try {
    await http.get('/auth/me')
  } catch {
    needLogin.value = true
  }
})

async function approve() {
  loading.value = true
  error.value = ''
  try {
    const { data } = await http.post<{ code: string }>('/auth/ext/approve', { authorization_id: id })
    code.value = data.code
    done.value = true
    if (redirectUri && REDIRECT_RE.test(redirectUri)) {
      redirected.value = true
      const sep = redirectUri.endsWith('?') ? '' : (redirectUri.includes('?') ? '&' : '?')
      location.href = `${redirectUri}${sep}code=${encodeURIComponent(data.code)}&state=${encodeURIComponent(state)}`
      return
    }
    message.success('已批准，请把授权码复制到扩展')
  } catch (err) {
    const status = (err as { response?: { status?: number } }).response?.status
    if (status === 401) {
      needLogin.value = true
      error.value = '请先登录管理站再批准连接'
    } else {
      error.value = errText(err)
    }
  } finally {
    loading.value = false
  }
}

function goLogin() {
  router.push({ path: '/login', query: { redirect: route.fullPath } })
}
</script>

<style scoped>
.ext-auth-wrap {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f5f6f8;
}

.ext-muted {
  color: #646a73;
  font-size: 12px;
}

.ext-mt {
  margin-top: 12px;
}

.ext-code {
  word-break: break-all;
}
</style>
