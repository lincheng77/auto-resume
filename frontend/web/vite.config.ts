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
      // 本机默认复用 Docker 入口。独立调试后端时可把 API_PROXY 指到 8000。
      '/api': { target: process.env.API_PROXY || 'http://127.0.0.1:8321', changeOrigin: true },
    },
  },
})
