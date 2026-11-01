// 面板挂载：Shadow DOM 隔离样式，固定页面右下角。
// 不依赖 WXT 的 UI 工具，手动 host+shadowRoot+Vue mount，行为可控且便于排查。

import { createApp } from 'vue';
import App from './App.vue';
import panelCss from './panel.css?inline';

const HOST_ID = 'auto-resume-panel-host';

export function mountPanel(): void {
  if (document.getElementById(HOST_ID)) return;

  const host = document.createElement('div');
  host.id = HOST_ID;
  // 不挂 body：避免被页面框架重写 body 干扰
  (document.body ?? document.documentElement).appendChild(host);

  const shadowRoot = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = panelCss;
  shadowRoot.appendChild(style);

  const mountPoint = document.createElement('div');
  mountPoint.className = 'ar-root';
  shadowRoot.appendChild(mountPoint);

  createApp(App).mount(mountPoint);
}
