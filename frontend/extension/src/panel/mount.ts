// 面板挂载：Shadow DOM 隔离样式，固定页面右下角。
// 不依赖 WXT 的 UI 工具，手动 host+shadowRoot+Vue mount，行为可控且便于排查。

import { createApp } from 'vue';
import App from './App.vue';
import panelCss from './panel.css?inline';

const HOST_ID = 'auto-resume-panel-host';

export function mountPanel(): void {
  const old = document.getElementById(HOST_ID);
  if (old) {
    // 重载扩展后，旧的隔离环境退出，但其空壳还在。只替换自身专用挂载节点。
    if (old.parentElement !== document.documentElement || old.tagName !== 'DIV' || old.childNodes.length ||
        old.style.position !== 'fixed' || old.style.zIndex !== '2147483647') return;
    old.remove();
  }

  const host = document.createElement('div');
  host.id = HOST_ID;
  // 站点可能替换 body，或给普通 div 设置定位和层叠样式。
  host.style.cssText = 'all: initial !important; display: block !important; position: fixed !important; right: 0 !important; bottom: 0 !important; z-index: 2147483647 !important;';
  document.documentElement.appendChild(host);

  // 避免网页通过 host.shadowRoot 读取面板内的档案信息或点击操作按钮。
  const shadowRoot = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = panelCss;
  shadowRoot.appendChild(style);

  const mountPoint = document.createElement('div');
  mountPoint.className = 'ar-root';
  shadowRoot.appendChild(mountPoint);

  createApp(App).mount(mountPoint);
}
