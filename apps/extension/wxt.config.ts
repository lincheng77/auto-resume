import { defineConfig } from 'wxt';

// P2.1 骨架：MV3 + 最小权限。
// 权限说明：
// - activeTab：用户主动操作时获取当前标签页信息
// - storage：预留（授权态/设置，P2.2+）
// - scripting：预留（P2.2+ 需要时向页面注入/刷新解析脚本）
// 不申请 <all_urls>、不申请 host_permissions；content script 仅匹配 localhost/127.0.0.1
// 用于夹具联调，后续平台适配阶段按平台追加 host。
export default defineConfig({
  srcDir: '.',
  modules: ['@wxt-dev/module-vue'],
  manifest: {
    name: 'Auto Resume 简历助手',
    description: '解析当前页面表单并辅助填写（P2.1：仅解析展示，不联网、不提交）。',
    permissions: ['activeTab', 'storage', 'scripting'],
  },
});
