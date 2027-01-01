// 让 tsc / vue-tsc 认识 SFC 与 Vite 的 ?inline CSS 导入
declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, never>, Record<string, never>, unknown>;
  export default component;
}

declare module '*.css?inline' {
  const css: string;
  export default css;
}
