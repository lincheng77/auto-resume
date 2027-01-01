import { createRouter, createWebHistory } from 'vue-router'
import { reactive } from 'vue'
import { http } from './api'

export const auth = reactive<{ user: { id: string; username: string } | null }>({ user: null })

async function checkAuth(): Promise<boolean> {
  if (auth.user) return true
  try {
    const { data } = await http.get('/auth/me')
    auth.user = data
    return true
  } catch {
    return false
  }
}

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/login', component: () => import('./views/Login.vue') },
    // 授权页独立核对当前账号。未登录时 HTTP 拦截器携带原授权地址回跳。
    { path: '/extension-auth', component: () => import('./views/ExtensionAuth.vue') },
    {
      path: '/',
      component: () => import('./views/Layout.vue'),
      children: [
        { path: '', redirect: '/profiles' },
        { path: 'profiles', component: () => import('./views/Profiles.vue') },
        { path: 'profiles/:id', component: () => import('./views/ProfileDetail.vue') },
        { path: 'catalog', component: () => import('./views/Catalog.vue') },
        { path: 'aliases', component: () => import('./views/Aliases.vue') },
        { path: 'fills', component: () => import('./views/Placeholder.vue'), props: { title: '填充记录' } },
        { path: 'extension', component: () => import('./views/Placeholder.vue'), props: { title: '插件与账号' } },
      ],
    },
  ],
})

router.beforeEach(async (to) => {
  if (to.path === '/login' || to.path === '/extension-auth') return true
  const ok = await checkAuth()
  // 未登录跳登录页并带上回跳地址；登录成功后原路返回（如扩展授权页）
  return ok ? true : { path: '/login', query: { redirect: to.fullPath } }
})
