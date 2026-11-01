<template>
  <div class="login-wrap">
    <a-card title="auto-resume 资料中心" style="width: 360px">
      <a-form layout="vertical" @finish="submit">
        <a-form-item label="用户名" name="username">
          <a-input v-model:value="username" autocomplete="username" />
        </a-form-item>
        <a-form-item label="密码" name="password">
          <a-input-password v-model:value="password" autocomplete="current-password" @keyup.enter="submit" />
        </a-form-item>
        <a-button type="primary" block :loading="loading" @click="submit">登录</a-button>
      </a-form>
    </a-card>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { http, errText, message } from '@/api'
import { auth } from '@/router'

const username = ref('')
const password = ref('')
const loading = ref(false)
const router = useRouter()

async function submit() {
  if (!username.value || !password.value) return
  loading.value = true
  try {
    const { data } = await http.post('/auth/login', { username: username.value, password: password.value })
    auth.user = data
    router.push('/')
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
</style>
