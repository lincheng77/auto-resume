import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    proxy: {
      // 本地开发：/api 转发到隧道端口（ssh -N -L 8320:127.0.0.1:8320 a6000）
      '/api': { target: process.env.API_PROXY || 'http://127.0.0.1:8320', changeOrigin: true },
    },
  },
})
