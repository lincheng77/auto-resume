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
// jsdom 26 无 PointerEvent：面板 tapAddButton 的 pointer 三连需要（drivers-unit 同款打桩）
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = class PointerEvent extends dom.window.MouseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  };
}
dom.window.Element.prototype.getClientRects = () => [{}];
dom.window.Element.prototype.getBoundingClientRect = () => ({ height: 30, width: 100, top: 0, left: 0, bottom: 30, right: 100, x: 0, y: 0 });
const calls = [];
const reqLog = [];
let current = '';
/** 教育经历场景（T44/T45 回归）：null = 基础场景（单字段 name，无记录） */
let edu = null;
const eduSummary = () => ({
  url: location.href,
  title: '学习经历',
  formRevision: 'edu',
  parsedAt: new Date().toISOString(),
  fields: [
    {
      fieldId: 'school', label: '学校名称', labelSource: 'label-for', section: 'education', groupId: 'g1', keyCandidates: [],
      current_value: edu.value || null, control: { type: 'text', required: true },
      locator: { strategy: 'css', selector: '#school', framePath: [] },
    },
  ],
  stats: { fieldCount: 1, groupCount: 1, requiredCount: 1, prefilledCount: edu.value ? 1 : 0 },
});
/** resolver 桩：按首组绑定回显记录（值=记录标签）；未绑定 → missing */
const eduResolve = (req) => {
  const rec = edu.records.find((r) => r.id === (req.bindings?.g1 ?? '')) ?? null;
  return {
    schema_version: 1, request_id: 'r', profile_revision: 1, session_id: 's',
    expires_at: new Date(Date.now() + 60000).toISOString(), group_bindings: [], warnings: [],
    results: [
      rec
        ? { field_id: 'school', status: 'resolved', confidence: 'high', value: { type: 'string', value: rec.label },
            source: { field_key: 'education.school_name', record_id: rec.id, match_method: 'alias', reason: '规则' } }
        : { field_id: 'school', status: 'missing', confidence: 'low', reason: '未绑定记录', source: null },
    ],
  };
};
const field = () => ({ fieldId: 'name', label: '姓名', labelSource: 'label-for', section: 'basics', keyCandidates: [], current_value: current || null, control: { type: 'text', required: true }, locator: { strategy: 'css', selector: '#name', framePath: [] } });
const summary = () => ({ url: location.href, title: '个人信息', formRevision: 'one', parsedAt: new Date().toISOString(), fields: [field()], stats: { fieldCount: 1, groupCount: 0, requiredCount: 1, prefilledCount: current ? 1 : 0 } });
globalThis.__panelBrowser = { runtime: { sendMessage(req, callback) { void respond(req).then(callback); } } };
async function respond(req) {
  calls.push(req.type);
  reqLog.push(req);
  switch (req.type) {
    case 'AR_GET_STATE': return { ok: true, state: { connected: true, exp: Date.now() + 60000 }, profileId: 'profile' };
    case 'AR_LIST_PROFILES': return { ok: true, profiles: [{ id: 'profile', name: '测试档案', is_default: true }], selectedProfileId: 'profile' };
    case 'AR_LIST_RECORDS': return { ok: true, records: edu ? edu.records : [] };
    case 'AR_PARSE_SNAPSHOT': case 'AR_PARSE_RUN': return { ok: true, summary: edu ? eduSummary() : summary() };
    case 'AR_RESOLVE': if (edu) return { ok: true, profileId: 'profile', records: edu.records, resolve: eduResolve(req) };
      return { ok: true, profileId: 'profile', records: [], resolve: { schema_version: 1, request_id: 'r', profile_revision: 1, session_id: 's', expires_at: new Date(Date.now() + 60000).toISOString(), group_bindings: [], warnings: [], results: [{ field_id: 'name', status: 'resolved', confidence: 'high', value: { type: 'string', value: '合成姓名' }, source: { field_key: 'basics.full_name', record_id: null, match_method: 'alias', reason: '规则' } }] } };
    case 'AR_FILL':
      if (edu) {
        edu.value = req.payload.values.school.value;
        return { ok: true, items: [{ field_id: 'school', status: 'filled', verified: true }], report: { stats: { filled: 1, skipped: 0, failed: 0, stale: 0 } } };
      }
      current = '合成姓名';
      // confirmFill 以 report.stats 判定是否自动保存（真实 background 响应带 report）
      return { ok: true, items: [{ field_id: 'name', status: 'filled', verified: true }], report: { stats: { filled: 1, skipped: 0, failed: 0, stale: 0 } } };
    case 'AR_SAVE_PAGE':
      if (edu) {
        document.querySelector('#page .el-form')?.remove();
        document.body.insertAdjacentHTML('beforeend', `<div class="content-box">${edu.value} 2017-09-01 2021-06-30<span class="icon-box"><span class="icon-text">编辑</span></span></div>`);
        return { ok: true, saved: true };
      }
      document.querySelector('.el-form')?.remove(); document.body.insertAdjacentHTML('beforeend', '<div class="content-box"><div class="icon-box"><span class="icon-text">编辑</span></div>合成姓名</div>'); return { ok: true, saved: true };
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
const parseBtn = (label) => [...document.querySelectorAll('#app button')].find((b) => b.textContent.trim().startsWith(label));

await click('按步骤开始');
await waitFor(() => !!parseBtn('解析「个人信息」'));
assert.deepEqual(calls.filter((c) => /PARSE|RESOLVE|FILL|SAVE/.test(c)), []);
document.body.insertAdjacentHTML('beforeend', '<form class="el-form"><input id="name"></form>');
await click(parseBtn('解析「个人信息」').textContent.trim());

// 2026-12-01 用户决策：解析完成不得自动填写——只出方案；未点「确认填充」前页面一字未写、不保存
await waitFor(() => !!button('下一个大项') && !button('下一个大项').disabled);
assert.deepEqual(calls.filter((c) => /FILL|SAVE/.test(c)), [], '解析后不得自动填写/保存');
assert.equal(current, '', '未点「确认填充」前页面未被写入');
assert.match(document.querySelector('#app').textContent, /解析完成：未写入页面/);
assert.ok(button('确认填充（1）'), '解析后落在方案视图，空字段默认勾选');
assert.equal(button('按步骤开始'), undefined);
assert.equal(button('自动化开始'), undefined);
assert.ok(button('退出分步'));
assert.equal(button('执行个人信息'), undefined);
assert.equal(calls.filter((c) => c === 'AR_PARSE_RUN').length, 1);
assert.equal(calls.filter((c) => c === 'AR_PARSE_SNAPSHOT').length, 0); // 分步只做一次交互解析 + 一次匹配
assert.equal(calls.filter((c) => c === 'AR_RESOLVE').length, 1);
await click('确认填充（1）');
await waitFor(() => calls.includes('AR_SAVE_PAGE')); // 确认填充 → 写入 → failed=0 且 stale=0 自动保存
assert.equal(calls.filter((c) => c === 'AR_FILL').length, 1);
// 第二轮（会话内「下一个大项」→ 手动切到学习经历模拟适配器切换生效）：
// 页面已有值 → 方案判为覆盖 → 分步不自动写，直接落在方案视图等用户勾选执行
current = '张三';
await click('下一个大项');
document.querySelector('nav li.active').classList.remove('active'); document.querySelectorAll('nav li')[1].classList.add('active');
await waitFor(() => !!parseBtn('解析「学习经历」'));
const saveBefore = calls.filter((c) => c === 'AR_SAVE_PAGE').length;
document.body.insertAdjacentHTML('beforeend', '<form class="el-form"><input id="name"></form>');
await click(parseBtn('解析「学习经历」').textContent.trim());
await waitFor(() => !!button('确认填充（0）'));
assert.equal(button('执行个人信息'), undefined);
assert.match(document.querySelector('#app').textContent, /覆盖 1 项未勾选/);
assert.equal(calls.filter((c) => c === 'AR_SAVE_PAGE').length, saveBefore); // 覆盖项不自动写也不自动存
const overrideCheck = document.querySelector('#app input[type="checkbox"]');
assert.ok(overrideCheck, '覆盖项复选框应存在');
overrideCheck.click(); await flush();
await click('确认填充（1）');
await waitFor(() => calls.filter((c) => c === 'AR_FILL').length === 2);
await waitFor(() => calls.includes('AR_SAVE_PAGE'));
await flush();
// 会话期间手动在页面切换大项：观察器感知并复位方案（不产生任何写入）
current = '';
const before = calls.length;
document.querySelector('nav li.active').classList.remove('active'); document.querySelectorAll('nav li')[2].classList.add('active');
await waitFor(() => !!button('下一个大项'));
await waitFor(() => /检测到大项已切换/.test(document.querySelector('#app').textContent));
assert.equal(calls.slice(before).some((c) => /FILL|SAVE|PARSE/.test(c)), false);
// 新一轮 fresh start：退出分步后入口恢复；清遗留表单；大项在暂停期间被切走 → 复位且不写入
await click('退出分步');
assert.ok(button('按步骤开始')); assert.ok(button('自动化开始'));
document.querySelectorAll('.el-form').forEach((f) => f.remove());
await click('按步骤开始');
await waitFor(() => !!parseBtn('解析「项目经历」'));
document.querySelector('nav li.active').classList.remove('active'); document.querySelector('nav li').classList.add('active');
await waitFor(() => !!button('退出分步'));
assert.equal(button('执行个人信息'), undefined);
assert.equal(calls.slice(before + 1).some((c) => /FILL|SAVE|PARSE/.test(c)), false);
assert.match(document.querySelector('#app').textContent, /上下文|已切换/);
// 不支持控件（如 search）如实列在方案视图：解析后不写页面，逐字段可见，不跳报告
{
  current = '';
  await click('退出分步');
  assert.ok(button('按步骤开始'), '退出分步后开始入口应恢复');
  document.body.insertAdjacentHTML('beforeend', '<form class="el-form"><input id="name"></form>');
  await click('按步骤开始'); await waitFor(() => !!parseBtn('解析「个人信息」'));
  // 劫持一次 resolve：来源 record_id 与绑定不一致 → decide 必然阻塞
  const respondHijack = async function (req, cb) {
    if (req.type === 'AR_RESOLVE') {
      const base = await respond(req);
      if (base && 'resolve' in base) {
        // 模拟「学校」类搜索控件：unsupported → decide 阻塞 → 整轮 blocked
        for (const r of base.resolve.results) {
          r.status = 'unsupported';
          r.reason = '控件类型 search 暂不支持自动填写';
          delete r.value;
          r.source = null;
        }
      }
      calls.push('AR_RESOLVE');
      return base;
    }
    calls.push(req.type);
    return respond(req);
  };
  const realSend = globalThis.__panelBrowser.runtime.sendMessage;
  globalThis.__panelBrowser.runtime.sendMessage = function (req, cb) { void respondHijack(req).then(cb); };
  await click(parseBtn('解析「个人信息」').textContent.trim());
  await waitFor(() => !!button('下一个大项') && !button('下一个大项').disabled);
  assert.match(document.querySelector('#app').textContent, /不支持/);
  assert.equal(current, '', '不支持的控件不得被写入');
  // 断言落在方案视图：确认填充按钮在、报告的「再次解析」不在
  // 方案视图标记：确认填充按钮 + 绑定区；报告视图标记「执行摘要已上报」必须不存在
  assert.ok([...document.querySelectorAll('#app button')].some((b) => b.textContent.includes('确认填充')), '阻塞时应落在方案视图（确认填充可见）');
  assert.equal(/执行摘要已上报/.test(document.querySelector('#app').textContent), false, '阻塞时不得跳报告视图');
  globalThis.__panelBrowser.runtime.sendMessage = realSend;
}
// The automatic entry starts only after an explicit click.
await click('退出分步');
document.querySelector('nav li.active').classList.remove('active'); document.querySelector('nav li').classList.add('active');
document.body.insertAdjacentHTML('beforeend', '<form class="el-form"><input id="name"></form>');
const parseCount = calls.filter((c) => c === 'AR_PARSE_RUN').length;
await click('自动化开始'); await waitFor(() => calls.filter((c) => c === 'AR_PARSE_RUN').length > parseCount);
await waitFor(() => !!button('按步骤开始'));
// ---------------------------------------------------------------------------
// T44/T45（2026-12-01 用户反馈）：分步会话「重复组绑定」——
//  ① UI 只有一处（解析按钮下方，解析前即可选，解析后常驻）；
//  ② 改选只重新匹配：绝不点页面「取 消」/「添加」、绝不重新解析；
//     解析完成不自动填写——点「确认填充」才写入并保存（2026-12-01 用户决策）；
//  ③ 解析前选定的记录决定开哪张表单（页面有该记录的卡→其「编辑」；没有→「添加」）
// ---------------------------------------------------------------------------
{
  document.querySelectorAll('.el-form, .content-box, #page').forEach((n) => n.remove());
  edu = {
    records: [
      { id: 'rec-master', section: 'education', sort_order: 0, label: '中国人民解放军网络空间部队信息工程大学', start_date: '2024-09-01', end_date: '2027-06-30' },
      { id: 'rec-bachelor', section: 'education', sort_order: 1, label: '郑州轻工业大学', start_date: '2017-09-01', end_date: '2021-06-30' },
    ],
    value: '',
  };
  const clicks = { edit: 0, add: 0, cancel: 0 };
  const page = document.createElement('div');
  page.id = 'page';
  // 硕士只读卡 + 隐形「编辑」占位（把 collectEditEntries 的卡片边界钉在 #edu-card）+ 页面「添加」入口
  page.innerHTML = `
    <div id="edu-card">中国人民解放军网络空间部队信息工程大学 2024-09-01 2027-06-30 硕士研究生<span class="icon-box"><span class="icon-text">编辑</span></span></div>
    <span style="display:none">编辑</span>
    <button id="edu-add" type="button">添加</button>`;
  document.body.append(page);
  const openForm = () => {
    if (document.querySelector('#page .el-form')) return;
    const f = document.createElement('form');
    f.className = 'el-form';
    f.innerHTML = `<input id="school" value="${edu.value ?? ''}"><button class="edu-cancel" type="button">取 消</button>`;
    page.append(f);
    f.querySelector('.edu-cancel').addEventListener('click', () => {
      clicks.cancel += 1;
      f.remove();
    });
  };
  page.querySelector('#edu-card .icon-box').addEventListener('click', () => {
    clicks.edit += 1;
    openForm();
  });
  page.querySelector('#edu-add').addEventListener('click', () => {
    clicks.add += 1;
    openForm();
  });
  document.querySelector('nav li.active').classList.remove('active');
  document.querySelectorAll('nav li')[1].classList.add('active');
  const prebind = () => document.querySelector('#ar-prebind-select');
  const choose = async (value) => {
    const s = prebind();
    assert.ok(s, '重复组绑定下拉应存在');
    s.value = value;
    s.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await flush();
  };
  const count = (type) => calls.filter((c) => c === type).length;
  const panelText = () => document.querySelector('#app').textContent;

  // ② 已打开的本科表单（有值）→ 按步骤开始 → 解析 → 方案视图 → 改选「硕士」
  //    修复前：applyResolve → T16 autoAddMissingEntries 算出条目缺口 → 点「添加」→ load(true) 重解析 → startResolve
  edu.value = '郑州轻工业大学';
  openForm();
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「学习经历」'));
  await click(parseBtn('解析「学习经历」').textContent.trim());
  await waitFor(() => !!button('下一个大项') && !button('下一个大项').disabled);
  assert.ok(prebind(), '解析后重复组绑定下拉仍在（常驻）');
  assert.equal(prebind().value, 'rec-bachelor');
  const runBefore = count('AR_PARSE_RUN');
  const savesBefore = calls.filter((c) => /FILL|SAVE/.test(c)).length;
  const addBefore = clicks.add;
  const cancelBefore = clicks.cancel;
  await choose('rec-master');
  await waitFor(() => /已按新绑定重新匹配/.test(panelText()));
  await new Promise((r) => setTimeout(r, 2600)); // 越过 autoAdd 的取消等待(1200ms)与补条目稳定等待(800ms)
  assert.equal(count('AR_PARSE_RUN'), runBefore, '改选绑定不得重新解析页面');
  assert.equal(clicks.add, addBefore, '改选绑定不得点页面「添加」');
  assert.equal(clicks.cancel, cancelBefore, '改选绑定不得点页面「取 消」');
  assert.equal(calls.filter((c) => /FILL|SAVE/.test(c)).length, savesBefore, '改选绑定不得填写/保存');
  assert.equal(prebind().value, 'rec-master');
  assert.equal(/执行摘要已上报/.test(panelText()), false, '改选后仍停方案视图');
  assert.equal(document.querySelectorAll('#app .ar-bind select').length, 0, '分步会话内绑定下拉只应有一处');

  // ①③ 退出分步清场（仅留硕士卡）→ 重新按步骤开始：未解析就有下拉；选「本科」不发任何消息；
  //     点解析后插件点「添加」开新表单（不编辑硕士卡），并按本科绑定填写、保存
  await click('退出分步');
  document.querySelectorAll('#page .el-form').forEach((f) => f.remove());
  edu.value = '';
  clicks.edit = 0; clicks.add = 0; clicks.cancel = 0;
  const parseBefore = count('AR_PARSE_RUN');
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「学习经历」'));
  assert.ok(prebind(), '首次解析前就应能选择重复组绑定（记录在会话开始时加载，而非解析后）');
  assert.equal(prebind().value, '', '新会话的预选复位为「自动」');
  assert.deepEqual([...prebind().options].map((o) => o.value), ['', 'rec-master', 'rec-bachelor']);
  const callsBefore = calls.length;
  await choose('rec-bachelor');
  await new Promise((r) => setTimeout(r, 1200)); // 越过自动重匹配去抖窗口
  assert.equal(calls.length, callsBefore, '解析前选择不得触发解析/匹配/填写/保存');
  assert.equal(clicks.add, 0, '解析前选择不得点页面「添加」');
  const reqIndex = reqLog.length;
  const fillBefore = count('AR_FILL');
  const saveBefore3 = count('AR_SAVE_PAGE');
  await click(parseBtn('解析「学习经历」').textContent.trim());
  await waitFor(() => !!button('下一个大项') && !button('下一个大项').disabled);
  assert.equal(count('AR_FILL'), fillBefore, '解析后不得自动填写（2026-12-01 用户决策）');
  assert.equal(edu.value, '', '未点「确认填充」前页面未被写入');
  assert.equal(clicks.edit, 0, '预选记录在页面无对应卡：不得点别的卡「编辑」');
  assert.equal(clicks.add, 1, '预选记录在页面无对应卡：点「添加」开新表单');
  const firstResolve = reqLog.slice(reqIndex).find((r) => r.type === 'AR_RESOLVE');
  assert.equal(firstResolve?.bindings?.g1, 'rec-bachelor', '解析前选定记录应作为首组绑定随首个匹配请求发送');
  assert.ok(prebind() && prebind().value === 'rec-bachelor', '解析后下拉常驻且显示当前绑定');
  await click('确认填充（1）');
  await waitFor(() => count('AR_SAVE_PAGE') > saveBefore3); // 确认填充 → 写入 → 按门槛自动保存
  assert.equal(edu.value, '郑州轻工业大学', '确认填充后按本科记录写入');
  await click('退出分步');
  assert.ok(button('按步骤开始'), '退出分步后开始入口恢复');
}
app.unmount(); dom.window.close();
const content = readFileSync(path.join(root, 'entrypoints/content.ts'), 'utf8');
assert.doesNotMatch(content.slice(content.indexOf('const boot ='), content.indexOf("if (document.readyState")), /parseNow\(/);
console.log('panel startup: idle open/reopen, both mode buttons, parse-then-plan without auto-fill, confirm-fill then auto-save, manual override fill, context invalidation, automatic entry, pre-parse binding select (single UI, rematch-only, record-driven form opening) passed');
