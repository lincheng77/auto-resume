// FIX-D 事故#8 回归测试：background 消息路由（forwardToTab / forwardToTabId）。node 直跑（无 jsdom）。
// 背景：旧实现 forwardToActiveTab 用 tabs.query({active:true,currentWindow:true}) 定位转发目标，
// launchWebAuthFlow 授权弹窗留下多窗口痕迹后定位到 edge://extensions（无 content script），
// 报 NO_CONTENT_SCRIPT。首次真实浏览器 E2E 才暴露——jsdom 单测覆盖不到 MV3 tabs API
// （docs/dev-workflow.md §4 #8）。热修（commit 443f2fe）：forwardToTab 优先 sender.tab.id
// （消息来源标签页，即面板所在 tab），来源缺失才回退 active tab。
//
// 测法：两个函数直接调 browser API，无法当纯函数测 → esbuild bundle background.ts 后
// import，并在 import 前把 browser 桩挂到 globalThis（@wxt-dev/browser 在模块初始化时读取
// globalThis.browser 且要求 runtime.id 为真值，之后 bundle 内的 browser 绑定即指向桩对象）；
// 逐用例替换 tabs.query / tabs.sendMessage 行为并记录调用。
// 用法：cd apps/extension && npm run test:routing （或 node scripts/background-routing-unit.mjs）

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..'); // apps/extension
const outDir = path.join(extensionRoot, '.output/unit');
mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------------------
// browser 桩：必须在 import bundle 之前挂上 globalThis
// ---------------------------------------------------------------------------

const calls = { query: [], send: [] };
let activeTabs = []; // tabs.query 的返回（active+currentWindow 查询结果）
let sendMessageImpl = null; // (tabId, msg) => 响应；实现里抛错即模拟目标页无 content script

const browserStub = {
  runtime: {
    id: 'ar-routing-unit', // @wxt-dev/browser 以 runtime.id 判定可用性
    // T26：buildResolveBody 读取 manifest.version（adapter.version 字段），单测桩给固定值
    getManifest: () => ({ version: '0.0.0-unit' }),
  },
  tabs: {
    query: async (q) => {
      calls.query.push(q);
      return activeTabs;
    },
    sendMessage: async (tabId, msg) => {
      calls.send.push({ tabId, msg });
      if (!sendMessageImpl) return { ok: true };
      return await sendMessageImpl(tabId, msg);
    },
  },
};
globalThis.browser = browserStub;

// ---------------------------------------------------------------------------
// 极简断言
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
// esbuild 打包 background.ts（同 drivers-unit.mjs 打包法），导入被测函数
// ---------------------------------------------------------------------------

const build = await esbuild.build({
  entryPoints: [path.join(extensionRoot, 'entrypoints', 'background.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  // neutral 平台默认 mainFields 不含 main，而 wxt 的依赖 @wxt-dev/browser 只有 main 字段
  mainFields: ['module', 'main'],
  write: false,
  logLevel: 'silent',
});
const outfile = path.join(outDir, 'background-routing.unit.mjs');
writeFileSync(outfile, build.outputFiles[0].text);
const bg = await import(pathToFileURL(outfile).href);

check('bundle 导出 forwardToTab', typeof bg.forwardToTab === 'function');
check('bundle 导出 forwardToTabId', typeof bg.forwardToTabId === 'function');
check('bundle 导出 buildResolveBody（T26 透传断言用）', typeof bg.buildResolveBody === 'function');

/** 每个用例前重置桩行为与调用记录 */
function arrange({ active = [], onSend = null } = {}) {
  activeTabs = active;
  sendMessageImpl = onSend;
  calls.query.length = 0;
  calls.send.length = 0;
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

const NO_CS = 'NO_CONTENT_SCRIPT：当前页面未注入脚本（仅匹配 localhost/127.0.0.1）';

// ---------------------------------------------------------------------------
// 1) 事故#8 主场景回归：授权弹窗多窗口残留 → active 是 edge://extensions，
//    消息必须发给来源标签页（sender.tab.id=7），而不是被扫描到的 active tab
// ---------------------------------------------------------------------------

arrange({ active: [{ id: 99, url: 'edge://extensions/' }] });
const r1 = await bg.forwardToTab({ type: 'AR_PARSE_GET' }, { tab: { id: 7 } });
eq('事故#8：sender.tab.id=7 → 发到 7（而非 active 的 99）', calls.send.map((c) => c.tabId), [7]);
eq('事故#8：来源标签页存在时不做 active tab 扫描', calls.query.length, 0);
eq('正常响应透传', r1, { ok: true });
eq('消息原样下发', calls.send[0]?.msg, { type: 'AR_PARSE_GET' });

// ---------------------------------------------------------------------------
// 2) 基本路径：sender.tab.id 为 number → 发给该 id
// ---------------------------------------------------------------------------

arrange({ active: [{ id: 1 }] });
await bg.forwardToTab({ type: 'AR_PARSE_RUN' }, { tab: { id: 3 }, id: 'ext', url: 'http://127.0.0.1:5173/x' });
eq('sender.tab.id=3 → 发到 3', calls.send.map((c) => c.tabId), [3]);
eq('不回退到 active(id=1)', calls.send.every((c) => c.tabId !== 1), true);
eq('回退扫描未发生', calls.query.length, 0);

// ---------------------------------------------------------------------------
// 3) 来源缺失 → 回退 active tab（sender 无 tab / tab.id 非 number 两种形状）
// ---------------------------------------------------------------------------

arrange({ active: [{ id: 42 }] });
await bg.forwardToTab({ type: 'AR_PARSE_GET' }, {}); // 弹窗/页面外来源：无 tab
eq('sender 无 tab → 按 active+currentWindow 查询', calls.query, [{ active: true, currentWindow: true }]);
eq('sender 无 tab → 发给 active id=42', calls.send.map((c) => c.tabId), [42]);

arrange({ active: [{ id: 42 }] });
await bg.forwardToTab({ type: 'AR_PARSE_GET' }, { tab: {} }); // tab 存在但 id 缺失（非 number 同样回退）
eq('sender.tab.id 非 number → 回退 active', calls.send.map((c) => c.tabId), [42]);

arrange({ active: [] });
const r3 = await bg.forwardToTab({ type: 'AR_PARSE_GET' }, undefined); // sender 也可能直接缺失
eq('无 sender 且无 active tab → NO_ACTIVE_TAB', r3, { ok: false, error: 'NO_ACTIVE_TAB' });

// ---------------------------------------------------------------------------
// 4) forwardToTabId 直跑：发给指定 id，不触碰 tabs.query
// ---------------------------------------------------------------------------

arrange({});
const r4 = await bg.forwardToTabId(5, { type: 'AR_PARSE_RUN' });
eq('forwardToTabId(5) → 发到 5', calls.send.map((c) => c.tabId), [5]);
eq('forwardToTabId 不触发 tabs.query', calls.query.length, 0);
eq('forwardToTabId 正常响应透传', r4, { ok: true });

// ---------------------------------------------------------------------------
// 5) sendMessage 抛错（目标页无 content script）→ NO_CONTENT_SCRIPT 固定文案
// ---------------------------------------------------------------------------

arrange({ onSend: async () => { throw new Error('Could not establish connection. Receiving end does not exist.'); } });
const r5 = await bg.forwardToTab({ type: 'AR_PARSE_GET' }, { tab: { id: 7 } });
eq('来源路由下 sendMessage 抛错 → NO_CONTENT_SCRIPT 全文案', r5, { ok: false, error: NO_CS });

arrange({ active: [{ id: 9 }], onSend: async () => { throw new Error('receiving end does not exist'); } });
const r5b = await bg.forwardToTab({ type: 'AR_PARSE_GET' }, {});
check('回退路径 sendMessage 抛错 → 同样 NO_CONTENT_SCRIPT 文案', r5b.ok === false && r5b.error === NO_CS);

// ---------------------------------------------------------------------------
// 6) 响应缺 ok 字段（undefined / 空对象）→ EMPTY_RESPONSE
// ---------------------------------------------------------------------------

arrange({ onSend: async () => ({}) });
const r6 = await bg.forwardToTabId(7, { type: 'AR_PARSE_GET' });
eq('响应空对象（无 ok）→ EMPTY_RESPONSE', r6, { ok: false, error: 'EMPTY_RESPONSE' });

arrange({ onSend: async () => undefined });
const r6b = await bg.forwardToTabId(7, { type: 'AR_PARSE_GET' });
eq('响应 undefined → EMPTY_RESPONSE', r6b, { ok: false, error: 'EMPTY_RESPONSE' });

// ---------------------------------------------------------------------------
// 7) ok:true 带业务数据 → 原样透传（不包裹、不丢字段）
// ---------------------------------------------------------------------------

const summaryPayload = { ok: true, summary: { url: 'http://127.0.0.1:5173/form', fields: [], formRevision: 'r1' } };
arrange({ onSend: async () => summaryPayload });
const r7 = await bg.forwardToTabId(3, { type: 'AR_PARSE_RUN' });
eq('ok:true 响应原样透传', r7, summaryPayload);

// ---------------------------------------------------------------------------
// 8) AR_FILL 命令整体下发（payload 不丢），落到来源标签页
// ---------------------------------------------------------------------------

const fill = { type: 'AR_FILL', payload: { session_id: 's1', form_revision: 'r1', selected: [], overrides: [], values: {} } };
arrange({});
await bg.forwardToTab(fill, { tab: { id: 11 } });
eq('AR_FILL 整体下发到来源标签页 11', calls.send[0], { tabId: 11, msg: fill });

// ---------------------------------------------------------------------------
// 9) T26（2026-11-11 歧义裁决多轮消解断链排查）：buildResolveBody 的 fields[].key_candidates
//    透传断言——面板 rematch 把用户裁决写入 ParsedField.keyCandidates（buildRematchFields，
//    identity-unit 覆盖），本环节保证「页面 keyCandidates → 请求 key_candidates」不丢
//    （断点定位：若本断言过而真站仍 ambiguous，断点在后端请求 schema/scope 侧）。
//    buildResolveBody 本体零改动（仅加 export 供本测试导入）。
// ---------------------------------------------------------------------------

{
  const summaryT26 = {
    url: 'http://127.0.0.1:5173/form',
    title: 'T26 透传断言',
    parsedAt: 0,
    parserVersion: 'unit',
    formRevision: 'rev-1',
    stats: { fieldCount: 2, groupCount: 1, requiredCount: 0, prefilledCount: 0, typeCounts: {} },
    fields: [
      {
        fieldId: 'f_0001',
        groupId: 'g1',
        label: '毕业时间',
        keyCandidates: ['education.end_date'],
        control: { type: 'date_panel', required: false },
        locator: { strategy: 'css', selector: '#a', framePath: [] },
        current_value: null,
        labelSource: 'form-item-label',
      },
      {
        fieldId: 'f_0002',
        label: '姓名',
        keyCandidates: [],
        control: { type: 'text', required: false },
        locator: { strategy: 'css', selector: '#b', framePath: [] },
        current_value: '张三',
        labelSource: 'form-item-label',
      },
    ],
  };
  const body = bg.buildResolveBody(summaryT26, 'prof-t26', { g1: 'rec-edu-master' });
  eq('T26 key_candidates 透传（裁决字段）', body.fields[0]?.key_candidates, ['education.end_date']);
  eq('T26 key_candidates 透传（空候选兜底 []）', body.fields[1]?.key_candidates, []);
  eq('T26 field_id/label 原样入请求', [body.fields[0]?.field_id, body.fields[0]?.label], ['f_0001', '毕业时间']);
  eq('T26 group_id 与 bound_record_id 同请求下发', [body.fields[0]?.group_id, body.groups[0]?.bound_record_id], ['g1', 'rec-edu-master']);
  check('T26 current_value 只传状态枚举不传原值（隐私红线）', body.fields[1]?.current_value?.state === 'non_empty' && !('value' in (body.fields[1]?.current_value ?? {})));
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: ${pass} 项断言全部通过（事故#8 回归：sender.tab.id 优先路由 / 缺失回退 active / NO_ACTIVE_TAB / NO_CONTENT_SCRIPT 文案 / EMPTY_RESPONSE / 透传；T26 buildResolveBody：key_candidates 透传 / 空候选兜底 [] / field 元信息与组绑定同请求 / current_value 仅状态枚举）`);
console.log('说明：browser 桩在 import bundle 前注入 globalThis（@wxt-dev/browser 初始化时捕获）；');
console.log('      launchWebAuthFlow 多窗口残留场景以 active=edge://extensions 桩模拟，真实链路由主会话浏览器 E2E 覆盖。');
