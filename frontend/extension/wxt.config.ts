import { defineConfig } from 'wxt';

// P2.2：MV3 + 授权/填写闭环。
// 权限说明：
// - activeTab：用户主动操作时获取当前标签页信息
// - storage：授权态（令牌只存 background 的 chrome.storage.local）/记住的档案选择
// - scripting：需要时向页面注入/刷新解析脚本
// - identity：chrome.identity.getRedirectURL（授权回调域）；授权改用普通标签页，
//   background 以 tabs.onUpdated 捕获回调 URL 中的 code
// 普通网页上的浮动入口由 entrypoints/content.ts 的静态 matches 声明。
// 后台仍只列出本机服务、智联和授权回调域。回调需要 tabs.onUpdated 读取 URL。
export default defineConfig({
  srcDir: '.',
  modules: ['@wxt-dev/module-vue'],
  manifest: {
    name: 'Auto Resume 简历助手',
    description: '解析招聘表单，匹配简历资料，填写并回读结果。不会自动投递。',
    action: { default_title: 'Auto Resume · 在当前简历页恢复插件' },
    permissions: ['activeTab', 'storage', 'scripting', 'identity'],
    host_permissions: [
      'http://127.0.0.1/*',
      'http://localhost/*',
      'https://xiaoyuan.zhaopin.com/*',
      'https://*.chromiumapp.org/*',
    ],
  },
});
