import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { parse, compileScript } from '@vue/compiler-sfc';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.output/unit');
mkdirSync(out, { recursive: true });
const dom = new JSDOM('<nav><li class="active">个人信息</li><li>学习经历</li><li>项目经历</li></nav><div id="app"></div>', { url: 'https://xiaoyuan.zhaopin.com/scrd/resume' });
for (const key of ['window', 'document', 'location', 'Element', 'Node', 'SVGElement', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLFormElement', 'HTMLLabelElement', 'HTMLButtonElement', 'HTMLFieldSetElement', 'HTMLLegendElement', 'HTMLTableCellElement', 'Event', 'MutationObserver']) globalThis[key] = dom.window[key];
dom.window.Element.prototype.getClientRects = () => [{}];
dom.window.Element.prototype.getBoundingClientRect = () => ({ height: 30, width: 100, top: 0, left: 0, bottom: 30, right: 100 });
const calls = [];
let current = '';
const field = () => ({ fieldId: 'name', label: '姓名', labelSource: 'label-for', section: 'basics', keyCandidates: [], current_value: current || null, control: { type: 'text', required: true }, locator: { strategy: 'css', selector: '#name', framePath: [] } });
const summary = () => ({ url: location.href, title: '个人信息', formRevision: 'one', parsedAt: new Date().toISOString(), fields: [field()], stats: { fieldCount: 1, groupCount: 0, requiredCount: 1, prefilledCount: current ? 1 : 0 } });
globalThis.__panelBrowser = { runtime: { sendMessage(req, callback) { void respond(req).then(callback); } } };
async function respond(req) {
  calls.push(req.type);
  switch (req.type) {
    case 'AR_GET_STATE': return { ok: true, state: { connected: true, exp: Date.now() + 60000 }, profileId: 'profile' };
    case 'AR_LIST_PROFILES': return { ok: true, profiles: [{ id: 'profile', name: '测试档案', is_default: true }], selectedProfileId: 'profile' };
    case 'AR_LIST_RECORDS': return { ok: true, records: [] };
    case 'AR_PARSE_SNAPSHOT': case 'AR_PARSE_RUN': return { ok: true, summary: summary() };
    case 'AR_RESOLVE': return { ok: true, profileId: 'profile', records: [], resolve: { schema_version: 1, request_id: 'r', profile_revision: 1, session_id: 's', expires_at: new Date(Date.now() + 60000).toISOString(), group_bindings: [], warnings: [], results: [{ field_id: 'name', status: 'resolved', confidence: 'high', value: { type: 'string', value: '合成姓名' }, source: { field_key: 'basics.full_name', record_id: null, match_method: 'alias', reason: '规则' } }] } };
    case 'AR_FILL': current = '合成姓名'; return { ok: true, items: [{ field_id: 'name', status: 'filled', verified: true }] };
    case 'AR_SAVE_PAGE': document.querySelector('.el-form')?.remove(); document.body.insertAdjacentHTML('beforeend', '<div class="content-box"><div class="icon-box"><span class="icon-text">编辑</span></div>合成姓名</div>'); return { ok: true, saved: true };
    default: throw new Error(`Unexpected message: ${req.type}`);
  }
}
const result = await esbuild.build({ entryPoints: [path.join(root, 'src/panel/App.vue')], bundle: true, format: 'esm', platform: 'node', external: ['vue'], write: false, plugins: [{ name: 'panel-test', setup(build) {
  build.onResolve({ filter: /^wxt\/browser$/ }, () => ({ path: 'browser', namespace: 'mock' }));
  build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: 'export const browser = globalThis.__panelBrowser;' }));
  build.onLoad({ filter: /\.vue$/ }, ({ path: file }) => {
    const { descriptor } = parse(readFileSync(file, 'utf8'), { filename: file });
    return { contents: compileScript(descriptor, { id: 'panel-test', inlineTemplate: true }).content, loader: 'ts', resolveDir: path.dirname(file) };
  });
} }] });
const bundle = path.join(out, 'panel-startup.mjs');
writeFileSync(bundle, result.outputFiles[0].text);
// Mount the compiled production component with Vue's DOM renderer.
const { createApp, nextTick } = await import('vue');
const { default: App } = await import(pathToFileURL(bundle).href);
const app = createApp(App);
app.mount(document.querySelector('#app'));
const flush = async () => { await new Promise((r) => setTimeout(r, 20)); await nextTick(); };
const waitFor = async (predicate) => { const end = Date.now() + 4000; while (!predicate() && Date.now() < end) await flush(); assert.ok(predicate(), document.querySelector('#app').textContent); };
const button = (text) => [...document.querySelectorAll('#app button')].find((b) => b.textContent.trim() === text);
const click = async (text) => { assert.ok(button(text), `Missing button ${text}`); assert.equal(button(text).disabled, false); button(text).click(); await flush(); };
await flush();
assert.deepEqual(calls.filter((c) => /PARSE|RESOLVE|FILL|SAVE/.test(c)), []);
await click('简');
assert.ok(button('按步骤开始')); assert.ok(button('自动化开始'));
await click('收起'); await click('简');
assert.deepEqual(calls.filter((c) => /PARSE|RESOLVE|FILL|SAVE/.test(c)), []);
await click('按步骤开始');
await waitFor(() => !!button('解析个人信息'));
assert.deepEqual(calls.filter((c) => /PARSE|RESOLVE|FILL|SAVE/.test(c)), []);
document.body.insertAdjacentHTML('beforeend', '<form class="el-form"><input id="name"></form>');
await click('解析个人信息');
// 2026-11-30 用户决策：解析后不再有「执行个人信息」暂停——安全项（空字段填充）自动执行并保存核对
await waitFor(() => calls.includes('AR_SAVE_PAGE'));
await waitFor(() => !!button('按步骤开始') && !button('按步骤开始').disabled);
assert.equal(button('执行个人信息'), undefined);
assert.equal(calls.filter((c) => c === 'AR_PARSE_RUN').length, 1);
assert.ok(calls.filter((c) => c === 'AR_PARSE_SNAPSHOT').length >= 1);
assert.ok(calls.filter((c) => c === 'AR_RESOLVE').length >= 2);
assert.equal(calls.filter((c) => c === 'AR_FILL').length, 1);
// 第二轮：页面已有值 → 方案判为覆盖 → 分步不自动写，直接落在方案视图等用户勾选执行
current = '张三';
await click('按步骤开始'); await waitFor(() => !!button('解析个人信息'));
const saveBefore = calls.filter((c) => c === 'AR_SAVE_PAGE').length;
document.body.insertAdjacentHTML('beforeend', '<form class="el-form"><input id="name"></form>');
await click('解析个人信息');
await waitFor(() => !!button('确认填充（0）'));
assert.equal(button('执行个人信息'), undefined);
assert.match(document.querySelector('#app').textContent, /覆盖 1 项未自动写/);
assert.equal(calls.filter((c) => c === 'AR_SAVE_PAGE').length, saveBefore); // 覆盖项不自动写也不自动存
const overrideCheck = document.querySelector('#app input[type="checkbox"]');
assert.ok(overrideCheck, '覆盖项复选框应存在');
overrideCheck.click(); await flush();
await click('确认填充（1）');
await waitFor(() => calls.filter((c) => c === 'AR_FILL').length === 2);
// A new guided run stops when the actual page section changes while paused.
current = '';
await click('按步骤开始'); await waitFor(() => !!button('解析个人信息'));
const before = calls.length;
document.querySelector('nav li.active').classList.remove('active'); document.querySelectorAll('nav li')[2].classList.add('active');
await waitFor(() => !!button('按步骤开始') && !button('按步骤开始').disabled);
assert.equal(button('执行个人信息'), undefined);
assert.equal(calls.slice(before).some((c) => /FILL|SAVE|PARSE/.test(c)), false);
assert.match(document.querySelector('#app').textContent, /上下文|已切换/);
// The automatic entry starts only after an explicit click.
document.querySelector('nav li.active').classList.remove('active'); document.querySelector('nav li').classList.add('active');
document.body.insertAdjacentHTML('beforeend', '<form class="el-form"><input id="name"></form>');
const parseCount = calls.filter((c) => c === 'AR_PARSE_RUN').length;
await click('自动化开始'); await waitFor(() => calls.filter((c) => c === 'AR_PARSE_RUN').length > parseCount);
await waitFor(() => !!button('按步骤开始'));
app.unmount(); dom.window.close();
const content = readFileSync(path.join(root, 'entrypoints/content.ts'), 'utf8');
assert.doesNotMatch(content.slice(content.indexOf('const boot ='), content.indexOf("if (document.readyState")), /parseNow\(/);
console.log('panel startup: idle open/reopen, both mode buttons, parse-then-autofill without execution pause, manual override fill, context invalidation and automatic entry passed');
