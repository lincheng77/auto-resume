import { defineConfig } from 'wxt';

// P2.2：MV3 + 授权/填写闭环。
// 权限说明：
// - activeTab：用户主动操作时获取当前标签页信息
// - storage：授权态（令牌只存 background 的 chrome.storage.local）/记住的档案选择
// - scripting：需要时向页面注入/刷新解析脚本
// - identity：chrome.identity.getRedirectURL（授权回调域）；授权改用普通标签页，
//   background 以 tabs.onUpdated 捕获回调 URL 中的 code
// host_permissions：API_BASE（127.0.0.1:8320）与管理站同源，允许 background 直连 API
// （跨源 fetch + Cookie 会话），不申请 <all_urls>；content script 仅匹配 localhost/127.0.0.1
// 用于夹具联调，后续平台适配阶段按平台追加 host。
// P4.1：追加智联校园网申域名 https://xiaoyuan.zhaopin.com/*（只加这一个域名）。
// https://*.chromiumapp.org/* 仅用于授权回调（chrome.identity.getRedirectURL 固定域），
// 没有 host 权限时 tabs.onUpdated 不回传该域 URL，授权流程无法收码。
// 注意：WXT 由 entrypoints/content.ts 的 defineContentScript.matches 生成 manifest.content_scripts，
// 该处已同步追加同域匹配；本文件只负责 host_permissions。
export default defineConfig({
  srcDir: '.',
  modules: ['@wxt-dev/module-vue'],
  manifest: {
    name: 'Auto Resume 简历助手',
    description: '解析当前页面表单并辅助填写（P2.2：授权→匹配→预览→填充+回读+报告，不自动提交）。',
    permissions: ['activeTab', 'storage', 'scripting', 'identity'],
    host_permissions: [
      'http://127.0.0.1/*',
      'http://localhost/*',
      'https://xiaoyuan.zhaopin.com/*',
      'https://*.chromiumapp.org/*',
    ],
  },
});
