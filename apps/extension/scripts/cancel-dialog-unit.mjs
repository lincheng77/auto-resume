// T31 单测（2026-11-11 主会话多卡/单卡取消编辑 + 空家庭区实测）：node 直跑，组织方式同
// identity-unit.mjs（esbuild bundle src 模块 → 断言；jsdom 片段构造弹窗 DOM）。
// 覆盖：
//   a. findUnsavedJumpPromptClose 确切弹窗识别：双文本守卫（「跳转提示」+「当前模块还未保存」
//      同时命中）、只匹配实际弹窗边界（.el-dialog / [role=dialog]，不吃宽 wrapper）、关闭钮
//      归属校验（closest 回到本弹窗）、按钮可见性；「不保存」「保存并跳转」绝不被返回（红线）；
//   b. 双弹窗场景：无关弹窗在前、目标弹窗在后 → 返回目标自己的 Close（最终审查收紧项回归）；
//   c. 文本不全 / 无关确认弹窗 / 无弹窗 → null；
//   d. SECTION_MAP 分区别名（主会话空家庭区实测）：「主要家庭成员」→ family（旧键不含该
//      语序 → lookupSection 落空 → T16b 空区引导不触发）；「系统亲友」语义不同 → 不映射
//      family（undefined，不制造亲友记录）；既有键回归（家庭主要成员/实习/工作经历）。
// 用法：cd apps/extension && node scripts/cancel-dialog-unit.mjs

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..'); // apps/extension
const outDir = path.join(extensionRoot, '.output/unit');
mkdirSync(outDir, { recursive: true });

const build = async (entry, outfile) => {
  const result = await esbuild.build({
    entryPoints: [path.join(extensionRoot, entry)],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    logLevel: 'silent',
  });
  writeFileSync(path.join(outDir, outfile), result.outputFiles[0].text);
  return import(pathToFileURL(path.join(outDir, outfile)).href);
};

const zhaopin = await build('src/adapters/zhaopin-campus.ts', 'zhaopin-campus.dialog.unit.mjs');

// ---------------------------------------------------------------------------
// 极简断言（同 identity-unit.mjs）
// ---------------------------------------------------------------------------

let pass = 0;
const failures = [];

function check(name, cond) {
  if (cond) {
    pass += 1;
  } else {
    failures.push(`  - ${name}`);
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual ?? null);
  const b = JSON.stringify(expected ?? null);
  if (a === b) {
    pass += 1;
  } else {
    failures.push(`  - ${name}: 期望 ${b}，实际 ${a}`);
  }
}

// ---------------------------------------------------------------------------
// jsdom 环境（无布局：补 getClientRects 可见性桩，见 drivers-unit §8 先例）
// ---------------------------------------------------------------------------

const dom = new JSDOM('<!doctype html><html><body></body></html>');
const doc = dom.window.document;
const elementProto = dom.window.Element.prototype;
const origGetClientRects = elementProto.getClientRects;
elementProto.getClientRects = function () {
  return [{}]; // 全可见（jsdom 无布局）
};

/** 目标弹窗 DOM（真站结构：el-dialog__wrapper > el-dialog > header(headerbtn) + body + footer） */
function jumpDialogHtml(id, { withHeaderbtn = true, ariaClose = false } = {}) {
  const closeBtn = withHeaderbtn
    ? `<button class="el-dialog__headerbtn" id="${id}-close"><i class="el-icon"></i></button>`
    : ariaClose
      ? `<button aria-label="Close" id="${id}-close"><i class="el-icon"></i></button>`
      : '';
  return `
  <div class="el-dialog__wrapper" id="${id}-wrapper">
    <div class="el-dialog" id="${id}">
      <div class="el-dialog__header">${closeBtn}<h3>跳转提示</h3></div>
      <div class="el-dialog__body">当前模块还未保存，是否要保存当前模块信息？</div>
      <div class="el-dialog__footer">
        <button id="${id}-keep">不保存</button>
        <button id="${id}-savejump">保存并跳转</button>
      </div>
    </div>
  </div>`;
}

function mount(html) {
  const root = doc.createElement('div');
  root.id = 't31-root';
  root.innerHTML = html;
  doc.body.appendChild(root);
  return root;
}

// a) 确切弹窗 → 返回自己的 headerbtn Close；绝不返回「不保存」「保存并跳转」
{
  const root = mount(jumpDialogHtml('t31-a'));
  const btn = zhaopin.findUnsavedJumpPromptClose(doc);
  check('T31-a 双文本守卫弹窗 → 返回 headerbtn', btn !== null && btn.id === 't31-a-close');
  check('T31-a 关闭钮归属本弹窗边界', btn?.closest('.el-dialog')?.id === 't31-a');
  const redLineIds = ['t31-a-keep', 't31-a-savejump'];
  check(
    'T31-a 红线：「不保存」「保存并跳转」绝不被返回',
    btn !== null && !redLineIds.includes(btn.id),
  );
  root.remove();
}

// b) aria-label=Close 兜底（站点用图标钮无 headerbtn 类）
{
  const root = mount(jumpDialogHtml('t31-b', { withHeaderbtn: false, ariaClose: true }));
  const btn = zhaopin.findUnsavedJumpPromptClose(doc);
  check('T31-b 无 headerbtn 类 → aria-label=Close 兜底命中', btn !== null && btn.id === 't31-b-close');
  root.remove();
}

// c) 双弹窗：无关弹窗在前、目标在后 → 返回目标自己的 Close（宽 wrapper 不吃他弹窗按钮）
{
  const unrelated = `
  <div class="el-dialog__wrapper">
    <div class="el-dialog" id="t31-c-unrelated">
      <div class="el-dialog__header"><button class="el-dialog__headerbtn" id="t31-c-wrong-close"></button></div>
      <div class="el-dialog__body">请您确认学校名称是否正确？</div>
      <div class="el-dialog__footer"><button>确认</button></div>
    </div>
  </div>`;
  const root = mount(unrelated + jumpDialogHtml('t31-c'));
  const btn = zhaopin.findUnsavedJumpPromptClose(doc);
  check('T31-c 双弹窗（无关在前）→ 命中目标自己的 Close', btn !== null && btn.id === 't31-c-close');
  check('T31-c 未命中无关弹窗的关闭钮', btn?.id !== 't31-c-wrong-close');
  root.remove();
}

// d) 文本不全（只含「跳转提示」）→ null（守卫拒绝）
{
  const root = mount(`
  <div class="el-dialog" id="t31-d">
    <div class="el-dialog__header"><button class="el-dialog__headerbtn" id="t31-d-close"></button></div>
    <div class="el-dialog__body">跳转提示：即将离开当前页面</div>
  </div>`);
  eq('T31-d 缺「当前模块还未保存」文本 → null', zhaopin.findUnsavedJumpPromptClose(doc), null);
  root.remove();
}

// e) 无关确认弹窗（T18f 保存确认框形态）→ null
{
  const root = mount(`
  <div class="el-dialog" id="t31-e">
    <div class="el-dialog__header"><button class="el-dialog__headerbtn"></button></div>
    <div class="el-dialog__body">请您确认学校名称是否正确？</div>
    <div class="el-dialog__footer"><button>确认</button></div>
  </div>`);
  eq('T31-e 无关确认弹窗 → null', zhaopin.findUnsavedJumpPromptClose(doc), null);
  root.remove();
}

// f) 弹窗不可见（jsdom 恢复默认空 getClientRects）→ null
{
  const root = mount(jumpDialogHtml('t31-f'));
  elementProto.getClientRects = origGetClientRects; // 全不可见
  eq('T31-f 弹窗不可见 → null', zhaopin.findUnsavedJumpPromptClose(doc), null);
  elementProto.getClientRects = function () {
    return [{}];
  };
  root.remove();
}

// g) 无弹窗 → null
{
  eq('T31-g 页面无弹窗 → null', zhaopin.findUnsavedJumpPromptClose(doc), null);
}

// ---------------------------------------------------------------------------
// SECTION_MAP 分区别名（主会话空家庭区实测根因）+ 既有键回归
// ---------------------------------------------------------------------------

eq('T31-h 主要家庭成员 → [family]（新别名）', zhaopin.lookupSection('主要家庭成员')?.sections, ['family']);
eq('T31-hb 家庭主要成员 → [family]（旧键回归）', zhaopin.lookupSection('家庭主要成员')?.sections, ['family']);
eq('T31-hc 家庭成员 → [family]', zhaopin.lookupSection('家庭成员')?.sections, ['family']);
eq('T31-i 系统亲友 → 不映射 family（undefined）', zhaopin.lookupSection('系统亲友') ?? undefined, undefined);
eq(
  'T31-j 实习/工作经历 → [internship, work]（T31 合并分区身份匹配前提，回归）',
  zhaopin.lookupSection('实习/工作经历')?.sections,
  ['internship', 'work'],
);
check('T31-k normalizeSectionName(「主要家庭 成员」) 仍命中（空白容错）', (() => {
  const m = zhaopin.lookupSection('主要家庭 成员');
  return m !== null && m !== undefined && m.sections.length === 1 && m.sections[0] === 'family';
})());

// ---------------------------------------------------------------------------
// T38（2026-11-11 中国航空集团站实测，主会话批准最小方案）：enterEdit 早退门槛 isEditing →
// hasEditForm 的 jsdom 回归——可见表单 + 另一张卡「编辑」入口仍可见时：
//   a. enterEdit 不点击任何「编辑」按钮（旧行为会重走轮换挑卡再点）；
//   b. 不消耗轮换记忆 lastTiePickIdx（经后续真实挑选落点核对：仍从文档序第一张开始）；
//   c. 真实开卡路径轮换语义不变（无表单时依次挑 0→1，每次消耗对应一次真实开卡）。
// 说明：仅用 jsdom 片段（无真实 panel）；enterEdit 内部 click 由监听器同步插入 .el-form+
// input 模拟站点开卡，使 pollUntil(hasEditForm) 即时成功、稳定窗口收敛。
// ---------------------------------------------------------------------------

// enterEdit 会 new PointerEvent（node 全局无此类）：shim 构造器返回 jsdom 原生 Event，
// 使 bundle（node realm）对 jsdom 元素的 dispatchEvent 跨 realm 可用；enterEdit 不读其字段。
if (typeof globalThis.PointerEvent !== 'function') {
  globalThis.PointerEvent = class PointerEventShim {
    constructor(type, init = {}) {
      return new dom.window.Event(type, { bubbles: true, composed: true, ...init });
    }
  };
}

/** 构造两张并列「编辑」卡（score 全 0：无 -- 占位），点击时向所属卡插入 .el-form+input 模拟开卡 */
function mountTwoEditCards(doc, rootId) {
  const root = doc.createElement('div');
  root.id = rootId;
  root.innerHTML = `
  <div class="card" id="${rootId}-card0"><button id="${rootId}-btn0">编辑</button></div>
  <div class="card" id="${rootId}-card1"><button id="${rootId}-btn1">编辑</button></div>`;
  doc.body.appendChild(root);
  const clicks = [];
  for (const i of [0, 1]) {
    const btn = root.querySelector(`#${rootId}-btn${i}`);
    btn.addEventListener('click', () => {
      clicks.push(`${rootId}-card${i}`);
      const form = doc.createElement('div');
      form.className = 'el-form';
      form.innerHTML = '<input type="text" />';
      root.querySelector(`#${rootId}-card${i}`).appendChild(form);
    });
  }
  return { root, clicks };
}

async function t38() {
  // enterEdit 内部引用裸 document 与 DOM 构造器（countVisibleControls 的 instanceof 判据，
  // node 无）→ 按 drivers-unit §9 先例切到 jsdom 文档/构造器，finally 全部还原不污染
  const realDocument = globalThis.document;
  const realInput = globalThis.HTMLInputElement;
  const realSelect = globalThis.HTMLSelectElement;
  const realTextArea = globalThis.HTMLTextAreaElement;
  globalThis.document = doc;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  try {
    // a) 可见表单已开 + 另一张卡「编辑」入口可见 → 早退：不点击、不消耗轮换
    const { root, clicks } = mountTwoEditCards(doc, 't38-root');
    const openForm = doc.createElement('div');
    openForm.className = 'el-form';
    openForm.innerHTML = '<input type="text" />';
    doc.body.appendChild(openForm);
    await zhaopin.enterEdit();
    eq('T38-a 表单已开 + 他卡「编辑」可见 → enterEdit 早退不点击', clicks, []);
    openForm.remove();

    // b) 关掉表单后再进 → 轮换从第一张开始（证明 a 未消耗 lastTiePickIdx），真实开卡即消耗
    await zhaopin.enterEdit(); // tie[0,1] 且 lastTiePickIdx=-1 → 文档序第一张（card0）
    eq('T38-b 无表单真实进入 → 轮换首挑文档序第一张（早退未消耗轮换）', clicks, ['t38-root-card0']);

    // c) 再次进入（无表单）→ 轮换推进到第二张（真实开卡才消耗的语义保持）
    root.querySelector('.el-form')?.remove();
    await zhaopin.enterEdit();
    eq('T38-c 真实开卡后轮换推进 → 第二次挑第二张', clicks, ['t38-root-card0', 't38-root-card1']);
    root.remove();
  } finally {
    globalThis.document = realDocument; // 用例自清理，不污染后续用例环境
    globalThis.HTMLInputElement = realInput;
    globalThis.HTMLSelectElement = realSelect;
    globalThis.HTMLTextAreaElement = realTextArea;
  }
}

await t38();

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: ${pass} 项断言全部通过（T31 findUnsavedJumpPromptClose：双文本守卫确切识别 / 仅弹窗边界不吃宽 wrapper / 关闭钮归属+可见性校验 / aria-label=Close 兜底 / 双弹窗无关在前命中目标 / 文本不全与无关弹窗与不可见与无弹窗 → null / 「不保存」「保存并跳转」绝不被返回；SECTION_MAP 别名：主要家庭成员→family / 旧键回归 / 系统亲友不映射 family / 实习/工作经历合并池回归；T38 enterEdit 早退：表单已开+他卡编辑可见不点击不消耗轮换 / 无表单真实进入轮换首挑第一张 / 真实开卡后轮换推进第二张）`);
