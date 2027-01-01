<template>
  <div class="login-wrap">
    <a-card title="auto-resume 资料中心" style="width: 360px">
      <a-form layout="vertical" @finish="submit">
        <div class="login-field">
          <label class="login-label" for="ar-login-username">用户名</label>
          <a-input id="ar-login-username" v-model:value="username" autocomplete="username" />
        </div>
        <div class="login-field">
          <label class="login-label" for="ar-login-password">密码</label>
          <a-input-password id="ar-login-password" v-model:value="password" autocomplete="current-password" @keyup.enter="submit" />
        </div>
        <a-button type="primary" block :loading="loading" @click="submit">登录</a-button>
      </a-form>
    </a-card>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { http, errText, message } from '@/api'
import { auth } from '@/router'

const route = useRoute()
const username = ref('')
const password = ref('')
const loading = ref(false)
const router = useRouter()

// 登录成功后回跳 ?redirect= 指定的站内路径（如扩展授权页）；只接受同应用绝对路径，防开放重定向
function redirectTarget(): string {
  const r = route.query.redirect
  if (typeof r === 'string' && r.startsWith('/') && !r.startsWith('//')) return r
  return '/'
}

async function submit() {
  if (!username.value || !password.value) return
  loading.value = true
  try {
    const { data } = await http.post('/auth/login', { username: username.value, password: password.value })
    auth.user = data
    await router.replace(redirectTarget())
  } catch (err) {
    message.error(errText(err))
  } finally {
    loading.value = false
  }
}
</script>

<style scoped>
.login-wrap {
  height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
}
.login-field { margin-bottom: 16px; }
.login-label { display: block; margin-bottom: 6px; color: rgba(0, 0, 0, 0.88); }
</style>
