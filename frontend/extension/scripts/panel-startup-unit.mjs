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
for (const key of ['window', 'document', 'Document', 'ShadowRoot', 'location', 'Element', 'Node', 'SVGElement', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLFormElement', 'HTMLLabelElement', 'HTMLButtonElement', 'HTMLFieldSetElement', 'HTMLLegendElement', 'HTMLTableCellElement', 'Event', 'MutationObserver']) globalThis[key] = dom.window[key];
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
/** 动态表单场景（T47/T48 回归）：解析结果按 #dyn 下的 .el-form-item 行生成，资料值按字段 key 给。
 *  values: 字段 key → 资料值；autoKey: 标签 → key（标签匹配到目录）；afterFill(label, value): 写入后的页面反应（如展开条件字段） */
let dyn = null;
/** T49 登录过期自动跳转桩：recordsExpired=true 时下一次 AR_LIST_RECORDS 返回 AUTH_EXPIRED；
 *  connectResult=null 表示 AR_CONNECT 成功，否则原样返回（模拟用户关掉授权页等失败） */
let recordsExpired = false;
let connectResult = null;
/** T49：resolveExpired=true 时下一次 AR_RESOLVE 返回 AUTH_EXPIRED */
let resolveExpired = false;
const dynSummary = () => {
  const rows = [...document.querySelectorAll('#dyn .el-form-item')];
  return {
    url: location.href, title: '个人信息', formRevision: 'dyn', parsedAt: new Date().toISOString(),
    fields: rows.map((row, i) => {
      const input = row.querySelector('input');
      return {
        fieldId: `f_${String(i + 1).padStart(4, '0')}`,
        label: (row.querySelector('.el-form-item__label')?.textContent ?? '').trim(),
        labelSource: 'form-item-label', section: 'basics', groupId: null, keyCandidates: [],
        current_value: input?.value || null, control: { type: 'text', required: !!input?.required },
        locator: { strategy: 'css', selector: `#${input?.id ?? ''}`, framePath: [] },
      };
    }),
    stats: { fieldCount: rows.length, groupCount: 0, requiredCount: 0, prefilledCount: rows.filter((r) => r.querySelector('input')?.value).length },
  };
};
/** resolver 桩：key_candidates[0]（用户指定/裁决）优先，其次标签→key（autoKey）；标签匹配不到 → missing 且无字段 key */
const dynResolve = (req) => ({
  schema_version: 1, request_id: 'r', profile_revision: 1, session_id: 's',
  expires_at: new Date(Date.now() + (dyn.expired ? -1000 : 60000)).toISOString(), group_bindings: [], warnings: [],
  results: (req.summary.fields ?? []).map((f) => {
    const chosen = f.keyCandidates?.[0] ?? null;
    const key = chosen || dyn.autoKey[f.label] || null;
    const value = key ? dyn.values[key] : undefined;
    if (key && value !== undefined) {
      return { field_id: f.fieldId, status: 'resolved', confidence: 'high', value: { type: 'string', value },
        requires_confirmation: dyn.review === key, review_reason: dyn.review === key ? '需核对原始资料' : null,
        source: { field_key: key, record_id: null, match_method: chosen ? 'exact_key' : 'alias', reason: '规则' } };
    }
    return { field_id: f.fieldId, status: 'missing', confidence: 'low', missing_field_key: key,
      reason: key ? `资料缺失：${key}` : `未匹配 · 标签「${f.label}」未匹配到资料字段`, source: null };
  }),
});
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
    case 'AR_CONNECT': return connectResult ?? { ok: true, state: { connected: true, exp: Date.now() + 60000 } };
    case 'AR_LIST_RECORDS':
      if (recordsExpired) {
        recordsExpired = false;
        return { ok: false, error: '扩展令牌已失效，请重新连接', code: 'AUTH_EXPIRED' };
      }
      return { ok: true, records: edu ? edu.records : [] };
    case 'AR_PARSE_SNAPSHOT':
      if (dyn?.snapshot === 'error') return { ok: false, reason: '快照失败' };
      if (dyn?.snapshot === 'empty') return { ok: true, summary: { ...dynSummary(), fields: [] } };
      return { ok: true, summary: dyn ? dynSummary() : edu ? eduSummary() : summary() };
    case 'AR_PARSE_RUN': return { ok: true, summary: dyn ? dynSummary() : edu ? eduSummary() : summary() };
    case 'AR_SAVE_FIELD':
      if (dyn) {
        dyn.savedFields.push(req.payload);
        if (dyn.pendingProfileSave) await dyn.pendingProfileSave;
        if (dyn.rejectProfileSave) return { ok: false, error: '资料保存失败' };
      }
      return { ok: true };
    case 'AR_RESOLVE':
      if (resolveExpired) {
        resolveExpired = false;
        return { ok: false, error: '扩展令牌已失效，请重新连接', code: 'AUTH_EXPIRED' };
      }
      if (dyn) return { ok: true, profileId: 'profile', records: [], resolve: dynResolve(req) };
      if (edu) return { ok: true, profileId: 'profile', records: edu.records, resolve: eduResolve(req) };
      return { ok: true, profileId: 'profile', records: [], resolve: { schema_version: 1, request_id: 'r', profile_revision: 1, session_id: 's', expires_at: new Date(Date.now() + 60000).toISOString(), group_bindings: [], warnings: [], results: [{ field_id: 'name', status: 'resolved', confidence: 'high', value: { type: 'string', value: '合成姓名' }, source: { field_key: 'basics.full_name', record_id: null, match_method: 'alias', reason: '规则' } }] } };
    case 'AR_FILL':
      if (dyn) {
        // 按 values / adhoc 写入对应 input，写入后触发页面反应（afterFill：如展开条件字段）
        const byId = new Map(dynSummary().fields.map((f) => [f.fieldId, f]));
        const items = [];
        const write = (fieldId, value) => {
          const f = byId.get(fieldId);
          const input = f ? document.querySelector(f.locator.selector) : null;
          if (!input) {
            items.push({ field_id: fieldId, status: 'stale', reason: '执行时字段已从 DOM 消失' });
            return;
          }
          input.value = value;
          items.push({ field_id: fieldId, status: 'filled', verified: true });
          dyn.afterFill?.(f.label, value);
        };
        for (const [fieldId, v] of Object.entries(req.payload.values ?? {})) write(fieldId, v.value);
        for (const [fieldId, v] of Object.entries(req.payload.adhoc ?? {})) write(fieldId, v);
        const filled = items.filter((i) => i.status === 'filled').length;
        return { ok: true, items, report: { stats: { filled, skipped: 0, failed: items.length - filled, stale: 0 } } };
      }
      if (edu) {
        edu.value = req.payload.values.school.value;
        return { ok: true, items: [{ field_id: 'school', status: 'filled', verified: true }], report: { stats: { filled: 1, skipped: 0, failed: 0, stale: 0 } } };
      }
      current = '合成姓名';
      // confirmFill 以 report.stats 判定是否自动保存（真实 background 响应带 report）
      return { ok: true, items: [{ field_id: 'name', status: 'filled', verified: true }], report: { stats: { filled: 1, skipped: 0, failed: 0, stale: 0 } } };
    case 'AR_SAVE_PAGE':
      if (dyn) {
        dyn.saves += 1;
        return { ok: true, saved: true };
      }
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
assert.deepEqual(calls, [], '只显示悬浮球时不读取档案或发送后台消息');
const resumeUrl = dom.window.location.href;
for (const url of [
  'https://careers.example.org/scrd/resume',
  'https://xiaoyuan.zhaopin.com.example.org/scrd/resume',
  'http://xiaoyuan.zhaopin.com/scrd/resume',
  'https://xiaoyuan.zhaopin.com/jobs',
]) {
  dom.reconfigure({ url });
  await click('简');
  assert.equal(button('按步骤开始'), undefined, url);
  assert.ok(button('自动化开始'));
  assert.ok(document.getElementById('app').textContent.includes('通用模式'));
  await click('收起');
}
dom.reconfigure({ url: resumeUrl });
await click('简');
assert.ok(calls.includes('AR_GET_STATE') && calls.includes('AR_LIST_PROFILES'));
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
      { id: 'rec-master', section: 'education', sort_order: 0, label: '示例联合学院北岸应用工程大学', start_date: '2024-09-01', end_date: '2027-06-30' },
      { id: 'rec-bachelor', section: 'education', sort_order: 1, label: '南湾示例工业大学', start_date: '2017-09-01', end_date: '2021-06-30' },
    ],
    value: '',
  };
  const clicks = { edit: 0, add: 0, cancel: 0 };
  const page = document.createElement('div');
  page.id = 'page';
  // 硕士只读卡 + 隐形「编辑」占位（把 collectEditEntries 的卡片边界钉在 #edu-card）+ 页面「添加」入口
  page.innerHTML = `
    <div id="edu-card">示例联合学院北岸应用工程大学 2024-09-01 2027-06-30 硕士研究生<span class="icon-box"><span class="icon-text">编辑</span></span></div>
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
  edu.value = '南湾示例工业大学';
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
  assert.equal(edu.value, '南湾示例工业大学', '确认填充后按本科记录写入');
  await click('退出分步');
  assert.ok(button('按步骤开始'), '退出分步后开始入口恢复');

  // 无就读时间，仅有已登记别名的部分卡片。按原页面按钮计数验证没有新增。
  const verifyCard = async (name, shouldEdit) => {
    document.querySelectorAll('#page .el-form').forEach(f => f.remove());
    page.querySelector('#edu-card').firstChild.textContent = name + ' -- ';
    edu.records[0].school_aliases = ['旧港工学院'];
    edu.value = name;
    const before = {...clicks};
    await click('按步骤开始');
    await waitFor(() => !!parseBtn('解析「学习经历」'));
    await choose('rec-master');
    await click(parseBtn('解析「学习经历」').textContent.trim());
    await waitFor(() => shouldEdit ? !!button('下一个大项') && !button('下一个大项').disabled : panelText().includes('归属不明确'));
    assert.equal(clicks.edit,before.edit + Number(shouldEdit));
    assert.equal(clicks.add,before.add);
    assert.equal(clicks.cancel,before.cancel);
    assert.equal(edu.value,name);
    await click('退出分步');
  };
  await verifyCard('旧港工学院',true);
  await verifyCard('异地新校',false);
}
// ---------------------------------------------------------------------------
// T47/T48（2026-12-03 用户决策/反馈）
//  T47 自动接续：「确认填充」写入后表单冒出新字段（上游选择展开条件字段）时，自动再走
//       解析→匹配→只填写新出现的空字段，直到不再冒出，最后才自动保存；新字段填不了 → 留在方案视图、不保存。
//  T48 未匹配到资料字段的标签：当场指定对应的简历字段（走 key_candidates 重匹配）后「存到资料」可用；
//       接续重新解析（字段 id 重排）后指定仍保留。
// ---------------------------------------------------------------------------
{
  const teardown = () => document.querySelectorAll('.el-form, .content-box, #page, #dyn').forEach((n) => n.remove());
  const mountDyn = (rows, values, autoKey, afterFill) => {
    teardown();
    document.querySelector('nav li.active')?.classList.remove('active');
    document.querySelector('nav li').classList.add('active');
    dyn = { values, autoKey, afterFill, saves: 0, savedFields: [] };
    const root = document.createElement('div');
    root.id = 'dyn';
    root.className = 'el-form';
    root.innerHTML = rows
      .map(([label, id]) => `<div class="el-form-item"><label class="el-form-item__label">${label}</label><div class="el-form-item__content"><input id="${id}"></div></div>`)
      .join('');
    document.body.append(root);
    return root;
  };
  const rowHtml = (label, id) => `<div class="el-form-item"><label class="el-form-item__label">${label}</label><div class="el-form-item__content"><input id="${id}"></div></div>`;
  const valueOf = (id) => document.getElementById(id)?.value;
  const fieldEl = (label) =>
    [...document.querySelectorAll('#app .ar-field')].find((el) => (el.querySelector('.ar-label')?.textContent ?? '').trim().startsWith(label));
  const panelText = () => document.querySelector('#app').textContent;

  // 重新指定另一个字段时不提前提交草稿。改掉草稿本身的目标时，不带到新字段。
  mountDyn([['联系渠道', 'dyn-contact'], ['备用联系方式', 'dyn-backup']], {}, {});
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  await click(parseBtn('解析「个人信息」').textContent.trim());
  const mapContact = async (label, key) => {
    const select = fieldEl(label).querySelector('.ar-map-select');
    select.value = key;
    assert.equal(select.value, key);
    const before = calls.filter((type) => type === 'AR_RESOLVE').length;
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => calls.filter((type) => type === 'AR_RESOLVE').length > before);
    await flush();
  };
  await mapContact('联系渠道', 'basics.email');
  const emailDraft = fieldEl('联系渠道').querySelector('.ar-input');
  emailDraft.value = 'draft@example.org';
  emailDraft.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  fieldEl('联系渠道').querySelectorAll('input[type="radio"]')[1].click();
  await flush();
  const beforeRemap = calls.length;
  await mapContact('备用联系方式', 'basics.phone');
  assert.equal(dyn.savedFields.length, 0, '改选另一行只重匹配，未确认的草稿不得入库');
  assert.equal(fieldEl('联系渠道').querySelector('.ar-input').value, 'draft@example.org');
  assert.equal(fieldEl('联系渠道').querySelectorAll('input[type="radio"]')[1].checked, true);
  await mapContact('联系渠道', 'basics.full_name');
  assert.equal(fieldEl('联系渠道').querySelector('.ar-input').value, '', '改变映射后旧草稿不得串字段');
  assert.deepEqual(calls.slice(beforeRemap).filter((c) => ['AR_SAVE_FIELD', 'AR_FILL', 'AR_SAVE_PAGE'].includes(c)), []);
  await click('退出分步');

  // 明确拒绝入库时，不填页面，用户可主动重试。
  mountDyn([['地址补充', 'dyn-address']], {}, {});
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  await click(parseBtn('解析「个人信息」').textContent.trim());
  await mapContact('地址补充', 'basics.home_address');
  const addressRow = fieldEl('地址补充');
  const address = addressRow.querySelector('.ar-input');
  address.value = '示例街道';
  address.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  addressRow.querySelectorAll('input[type="radio"]')[1].click();
  await flush();
  dyn.rejectProfileSave = true;
  const beforeFailure = calls.length;
  await click('确认填充（1）');
  await waitFor(() => panelText().includes('资料保存失败'));
  assert.deepEqual(calls.slice(beforeFailure).filter((c) => ['AR_SAVE_FIELD', 'AR_FILL', 'AR_SAVE_PAGE'].includes(c)), ['AR_SAVE_FIELD']);
  assert.equal(valueOf('dyn-address'), '');
  dyn.rejectProfileSave = false;
  await click('确认填充（1）');
  await waitFor(() => dyn.saves === 1);
  assert.equal(valueOf('dyn-address'), '示例街道');
  assert.equal(dyn.savedFields.length, 2, '仅用户再次确认才重试保存');
  await click('退出分步');

  // 不确定项只允许逐项确认，批量操作不能代替确认。
  mountDyn([['经历确认', 'dyn-review']], { 'work.has_experience': '否' }, { 经历确认: 'work.has_experience' });
  dyn.review = 'work.has_experience';
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  await click(parseBtn('解析「个人信息」').textContent.trim());
  await waitFor(() => panelText().includes('需核对原始资料'));
  const manualCheck = fieldEl('经历确认').querySelector('input[type=checkbox]');
  assert.equal(manualCheck.checked, false);
  await click('全选（含覆盖）');
  assert.equal(manualCheck.checked, false);
  manualCheck.click();
  await flush();
  assert.equal(manualCheck.checked, true);
  await click('取消全选');
  assert.equal(manualCheck.checked, false);
  await click('退出分步');

  // ① 姓名/性别可填；「企业名称」标签匹配不到目录；写入「姓名」后站点展开条件字段「手机号码」
  mountDyn(
    [['姓名', 'dyn-name'], ['性别', 'dyn-gender'], ['企业名称', 'dyn-company']],
    { 'basics.full_name': '沈示例', 'basics.gender': '男', 'basics.mobile': '13000000000' },
    { 姓名: 'basics.full_name', 性别: 'basics.gender', 手机号码: 'basics.mobile' },
    (label) => {
      if (label !== '姓名' || document.getElementById('dyn-mobile')) return;
      document.getElementById('dyn-name').closest('.el-form-item').insertAdjacentHTML('afterend', rowHtml('手机号码', 'dyn-mobile'));
    },
  );
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  await click(parseBtn('解析「个人信息」').textContent.trim());
  await waitFor(() => !!button('确认填充（2）'));

  // T48：未匹配到资料字段的标签 → 「指定对应的简历字段」下拉；指定前没有「仅本次/存到资料」
  const mapSelect = document.querySelector('#app .ar-map-select');
  assert.ok(mapSelect, 'T48 未匹配到资料字段的标签应给出「指定对应简历字段」下拉');
  assert.match(fieldEl('企业名称').textContent, /未匹配到资料字段/);
  assert.equal(fieldEl('企业名称').querySelectorAll('input[type="radio"]').length, 0, 'T48 指定字段前没有「仅本次/存到资料」单选');
  assert.ok([...mapSelect.options].some((o) => o.value === 'basics.email'), 'T48 下拉列出当前大项（个人信息）的字段目录');
  assert.equal([...mapSelect.options].some((o) => o.value === 'work.company_name'), false, 'T48 不列其他区段的字段');
  const mapGroups = [...mapSelect.querySelectorAll('optgroup')];
  // 个人信息大项映射 basics + intention 两个区段 → 两组；分组名取目录区段名（不显示英文 id）
  assert.deepEqual(mapGroups.map((g) => g.label), ['个人信息', '求职意向'], 'T48 按当前大项映射的区段分组，分组名用目录区段名');
  const genderOpt = [...mapSelect.options].find((o) => o.value === 'basics.gender');
  assert.equal(genderOpt.textContent.trim(), '性别（男/女）', 'T48 枚举字段带候选值提示，便于认出对应关系');
  const plainOpt = [...mapSelect.options].find((o) => o.value === 'basics.email');
  assert.equal(plainOpt.textContent.trim(), '邮箱', 'T48 非枚举字段只有名字，不带提示');
  mapSelect.value = 'basics.email';
  mapSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await waitFor(() => fieldEl('企业名称')?.querySelectorAll('input[type="radio"]').length === 2);
  assert.equal(
    reqLog.filter((r) => r.type === 'AR_RESOLVE').at(-1).summary.fields.find((f) => f.label === '企业名称')?.keyCandidates[0],
    'basics.email',
    'T48 指定后以 key_candidates 重新匹配 → 缺失但已知字段，「仅本次/存到资料」出现',
  );
  // 现场补录 + 存到资料
  const adhocInput = fieldEl('企业名称').querySelector('.ar-input');
  adhocInput.value = 'a@b.c';
  adhocInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  fieldEl('企业名称').querySelectorAll('input[type="radio"]')[1].click();
  await flush();
  await waitFor(() => !!button('确认填充（3）'));

  const start = calls.length;
  const reqStart = reqLog.length;
  // 资料接口尚未响应时重复确认，不能再次存资料或再次填表。
  let releaseProfileSave;
  dyn.pendingProfileSave = new Promise((resolve) => { releaseProfileSave = resolve; });
  const confirm = button('确认填充（3）');
  await click('确认填充（3）');
  await waitFor(() => dyn.savedFields.length > 0);
  confirm.click();
  await flush();
  assert.equal(dyn.savedFields.length, 1, '资料写入等待期间重复确认只发一次请求');
  assert.equal(calls.slice(start).includes('AR_FILL'), false);
  releaseProfileSave();
  await waitFor(() => dyn.saves === 1);
  await flush();
  assert.deepEqual(
    calls.slice(start).filter((c) => c !== 'AR_LIST_RECORDS'),
    ['AR_SAVE_FIELD', 'AR_FILL', 'AR_PARSE_SNAPSHOT', 'AR_PARSE_RUN', 'AR_RESOLVE', 'AR_FILL', 'AR_PARSE_SNAPSHOT', 'AR_SAVE_PAGE'],
    'T47 接续时序：存资料→填写→快照发现新字段→解析→匹配→只填新字段→快照无新字段→保存',
  );
  assert.equal(dyn.savedFields[0]?.fieldKey, 'basics.email', 'T48「存到资料」按用户指定的字段保存');
  assert.equal(dyn.savedFields[0]?.value, 'a@b.c');
  assert.deepEqual(
    [valueOf('dyn-name'), valueOf('dyn-gender'), valueOf('dyn-company'), valueOf('dyn-mobile')],
    ['沈示例', '男', 'a@b.c', '13000000000'],
    'T47 首轮字段 + 补录 + 接续的新字段都写入',
  );
  const secondFill = reqLog.slice(reqStart).filter((r) => r.type === 'AR_FILL')[1];
  assert.deepEqual(Object.keys(secondFill.payload.values), ['f_0002'], 'T47 接续轮只填新字段（手机号码插入后为第 2 行）');
  assert.equal(
    reqLog.filter((r) => r.type === 'AR_RESOLVE').at(-1).summary.fields.find((f) => f.label === '企业名称')?.keyCandidates[0],
    'basics.email',
    'T48 接续重新解析（字段 id 重排）后用户指定的字段仍保留',
  );
  assert.match(panelText(), /自动接续/);
  await click('退出分步');

  // ② 冒出的新字段资料里没有值 → 自动接续解析/匹配后留在方案视图，不自动保存
  mountDyn([['姓名', 'dyn-name']], { 'basics.full_name': '沈示例' }, { 姓名: 'basics.full_name' }, (label) => {
    if (label !== '姓名' || document.getElementById('dyn-x')) return;
    document.getElementById('dyn-name').closest('.el-form-item').insertAdjacentHTML('afterend', rowHtml('没有资料值的字段', 'dyn-x'));
  });
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  await click(parseBtn('解析「个人信息」').textContent.trim());
  await waitFor(() => !!button('确认填充（1）'));
  await click('确认填充（1）');
  await waitFor(() => /填不了/.test(panelText()));
  await flush();
  assert.equal(dyn.saves, 0, 'T47 新字段填不了 → 不自动保存');
  assert.ok([...document.querySelectorAll('#app button')].some((b) => b.textContent.includes('确认填充')), 'T47 新字段填不了 → 留在方案视图');
  assert.equal(valueOf('dyn-name'), '沈示例', 'T47 首轮字段已写入');
  assert.equal(valueOf('dyn-x'), '', 'T47 没有资料值的新字段不被写入');
  assert.ok(fieldEl('没有资料值的字段'), 'T48 新冒出的未匹配字段同样可当场指定');
  await click('退出分步');

  // 同一入口验证边界：第 3 轮收敛可以保存，还有第 4 轮字段则停下。
  for (const depth of [3, 4]) {
    const labels = ['选择类别', '选择方向', '选择地区', '选择城市', '选择站点'];
    const keys = labels.map((_, index) => `basics.choice_${index}`);
    const values = Object.fromEntries(keys.map((key, i) => [key, `选项${i}`]));
    const mapping = Object.fromEntries(labels.map((label, i) => [label, keys[i]]));
    const form = mountDyn([[labels[0], 'choice-0']], values, mapping, (label) => {
      const index = labels.indexOf(label) + 1;
      if (index <= depth) form.insertAdjacentHTML('beforeend', rowHtml(labels[index], `choice-${index}`));
    });
    await click('按步骤开始');
    await waitFor(() => !!parseBtn('解析「个人信息」'));
    await click(parseBtn('解析「个人信息」').textContent.trim());
    const before = calls.length;
    await click('确认填充（1）');
    await waitFor(() => dyn.saves > 0 || /接续上限/.test(panelText()));
    assert.equal(dyn.saves, depth === 3 ? 1 : 0, '仍有未处理的新字段时禁止保存');
    assert.equal(calls.slice(before).filter((c) => c === 'AR_FILL').length, 4);
    assert.equal(valueOf('choice-3'), '选项3');
    if (depth === 4) assert.equal(valueOf('choice-4'), '');
    await click('退出分步');
  }

  // 原方案中已存在的必填项也可能阻止保存。已有值应保留。
  for (const existing of ['', '已填写']) {
    mountDyn([['称呼', 'dyn-title'], ['补充说明', 'dyn-note']], { 'basics.title': '示例' }, { 称呼: 'basics.title' });
    const note = document.getElementById('dyn-note');
    note.required = true;
    note.value = existing;
    await click('按步骤开始');
    await waitFor(() => !!parseBtn('解析「个人信息」'));
    await click(parseBtn('解析「个人信息」').textContent.trim());
    await click('确认填充（1）');
    await waitFor(() => dyn.saves > 0 || /必填项/.test(panelText()));
    assert.equal(dyn.saves, existing ? 1 : 0);
    assert.equal(note.value, existing);
    await click('退出分步');
  }

  for (const snapshot of ['error', 'empty']) {
    mountDyn([['工作地点', 'dyn-location']], { 'basics.city': '示例城市' }, { 工作地点: 'basics.city' });
    dyn.snapshot = snapshot;
    await click('按步骤开始');
    await waitFor(() => !!parseBtn('解析「个人信息」'));
    await click(parseBtn('解析「个人信息」').textContent.trim());
    await click('确认填充（1）');
    await waitFor(() => dyn.saves > 0 || /无法核对当前表单/.test(panelText()));
    assert.equal(dyn.saves, 0, '无法获得有效快照时保留现场，禁止保存');
    assert.equal(valueOf('dyn-location'), '示例城市');
    await click('退出分步');
  }

  mountDyn([['称呼', 'dyn-title']], { 'basics.title': '示例' }, { 称呼: 'basics.title' });
  dyn.expired = true;
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  await click(parseBtn('解析「个人信息」').textContent.trim());
  const beforeExpired = calls.length;
  await click('确认填充（1）');
  assert.match(panelText(), /过期/);
  assert.deepEqual(calls.slice(beforeExpired).filter((c) => ['AR_SAVE_FIELD', 'AR_FILL', 'AR_SAVE_PAGE'].includes(c)), []);
  await click('退出分步');
  teardown();
  dyn = null;
}
// ---------------------------------------------------------------------------
// T49 登录过期自动跳转（2026-12-13 用户决策：「提示扩展令牌失效就直接跳转登录」）
//  任一路径收到 AUTH_EXPIRED / NOT_CONNECTED → 自动发起连接流程（AR_CONNECT：打开授权页，未登录先登录、
//  登录后批准）→ 成功后自动重试刚失败的那一步（只读/幂等请求）；用户关掉授权页 → 授权块保留手动
//  「连接资料中心」并显示失败原因，不会反复自动弹授权页。
// ---------------------------------------------------------------------------
{
  const teardown = () => document.querySelectorAll('.el-form, .content-box, #page, #dyn').forEach((n) => n.remove());
  const mountDyn = (rows) => {
    teardown();
    document.querySelector('nav li.active')?.classList.remove('active');
    document.querySelector('nav li').classList.add('active');
    dyn = { values: { 'basics.full_name': '沈示例' }, autoKey: { 姓名: 'basics.full_name' }, afterFill: null, saves: 0, savedFields: [] };
    const root = document.createElement('div');
    root.id = 'dyn';
    root.className = 'el-form';
    root.innerHTML = rows
      .map(([label, id]) => `<div class="el-form-item"><label class="el-form-item__label">${label}</label><div class="el-form-item__content"><input id="${id}"></div></div>`)
      .join('');
    document.body.append(root);
    return root;
  };
  const panelText = () => document.querySelector('#app').textContent;

  // ① 会话开始时列记录被拒（管理端网页登录过期）→ 自动连接 → 重试列记录 → 停在等待解析；会话接着走
  mountDyn([['姓名', 'dyn-name']]);
  recordsExpired = true;
  const start49 = calls.length;
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  assert.deepEqual(
    calls.slice(start49),
    ['AR_LIST_RECORDS', 'AR_CONNECT', 'AR_LIST_PROFILES', 'AR_LIST_RECORDS'],
    'T49 列记录 AUTH_EXPIRED → 自动连接（打开授权页）→ 成功后重试列记录',
  );
  assert.doesNotMatch(panelText(), /已停止/, 'T49 自动续接后不显示「已停止」');
  assert.doesNotMatch(panelText(), /登录已过期/, 'T49 重连成功后面板回到会话视图');
  await click(parseBtn('解析「个人信息」').textContent.trim());
  await waitFor(() => !!button('确认填充（1）'));
  assert.ok(button('确认填充（1）'), 'T49 重连后会话继续：解析 → 方案视图');
  await click('退出分步');
  teardown();
  dyn = null;

  // ② 解析时匹配被拒（AUTH_EXPIRED）→ 自动连接 → 重试匹配 → 方案照常出现
  mountDyn([['姓名', 'dyn-name']]);
  resolveExpired = true;
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  const start49b = calls.length;
  const resolvesBefore = calls.filter((c) => c === 'AR_RESOLVE').length;
  await click(parseBtn('解析「个人信息」').textContent.trim());
  // 上一场景的方案按钮可能仍在，改等「第二次 AR_RESOLVE」发出且方案视图出现
  await waitFor(
    () => calls.filter((c) => c === 'AR_RESOLVE').length >= resolvesBefore + 2 && !!button('全选（含覆盖）'));
  const seq49b = calls.slice(start49b);
  const firstResolve = seq49b.indexOf('AR_RESOLVE');
  assert.deepEqual(
    seq49b.slice(firstResolve, firstResolve + 4),
    ['AR_RESOLVE', 'AR_CONNECT', 'AR_LIST_PROFILES', 'AR_RESOLVE'],
    'T49 匹配 AUTH_EXPIRED → 自动连接（含刷新档案）→ 重试匹配',
  );
  await click('退出分步');
  teardown();
  dyn = null;

  // ③ 用户关掉授权页（连接失败）→ 授权块换「登录已过期」文案 + 失败原因；不反复自动弹；手动「连接资料中心」仍可用
  mountDyn([['姓名', 'dyn-name']]);
  recordsExpired = true;
  connectResult = { ok: false, error: '授权页已关闭，未完成批准' };
  await click('按步骤开始');
  await waitFor(() => !!button('连接资料中心'));
  await flush();
  assert.match(panelText(), /登录已过期，请重新登录/, 'T49 过期触发的授权块换文案');
  assert.match(panelText(), /连接失败：授权页已关闭/, 'T49 连接失败原因可见');
  const connectCalls = calls.filter((c) => c === 'AR_CONNECT').length;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(calls.filter((c) => c === 'AR_CONNECT').length, connectCalls, 'T49 连接失败后不反复自动弹授权页');
  connectResult = null; // 之后手动连接成功
  await click('连接资料中心');
  await waitFor(() => !document.querySelector('#app .ar-auth'));
  assert.doesNotMatch(panelText(), /连接失败/, 'T49 手动连接成功后失败提示清除');
  // 恢复路径：退出分步 → 重新按步骤开始（登录已恢复）→ 正常停在等待解析
  await waitFor(() => !!button('退出分步'));
  await click('退出分步');
  await click('按步骤开始');
  await waitFor(() => !!parseBtn('解析「个人信息」'));
  assert.doesNotMatch(panelText(), /已停止/, 'T49 重新开始后不再显示「已停止」');
  // 走完一轮（解析 → 方案 → 退出分步），会话退出后轮询定时器清理，脚本才能正常结束
  const resolvesBefore2 = calls.filter((c) => c === 'AR_RESOLVE').length;
  await click(parseBtn('解析「个人信息」').textContent.trim());
  await waitFor(() => calls.filter((c) => c === 'AR_RESOLVE').length > resolvesBefore2 && !!button('退出分步'));
  await click('退出分步');
  teardown();
  dyn = null;
  connectResult = null;
}

app.unmount();

// 独立挂载实际 App，检查 BOSS 复用了原有的模块目录和方案样式，不显示通用自动化入口。
{
  dom.reconfigure({ url: 'https://xiaoyuan.zhipin.com/volunteer/index?source=panel' });
  const item = fields => '<div class="group-part-item"><div class="group-part-item-content">' + fields + '</div></div>';
  const row = (label, value = '') => `<div class="form-item"><div class="item-label"><span class="label-text">${label}</span></div>
    <div class="item-content"><div class="field-container"><div class="wrapper"><label><input class="input" value="${value}"></label></div></div></div></div>`;
  const group = (id, title, html) => `<div class="group-part-container" id="${id}">
    <div class="group-part-title"><span class="label-text">${title}</span></div>${html}</div>`;
  document.body.insertAdjacentHTML('beforeend', `<div class="resume-template"><div class="main-container">
    <form class="ui-form"><div class="render-map-container">
    ${group('CONTACT', '联系方式', item(row('邮箱') + row('通信地址')))}
    ${group('BASE_INFO', '个人基本信息', item(row('真实姓名', '网页原值') + row('特长') + row('体重(KG)')))}
    ${group('EDUCATION', '教育经历', item(row('学校名称', '试验学院')) + item(row('学校名称', '实验大学')))}
    ${group('ATTACHMENT', '附件', '')}
    </div></form></div></div>`);
  let located;
  dom.window.HTMLElement.prototype.scrollIntoView = function () { located = this; };
  const messages = [];
  const instance = createApp(App);
  const panel = document.getElementById('app');
  globalThis.__panelBrowser.runtime.sendMessage = (req, callback) => {
    messages.push(req);
    if (req.type === 'AR_LIST_RECORDS') {
      callback({ ok: true, profileId: 'profile', records: [{ id: 'r2', section: 'education', label: '实验大学' }] });
    } else if (req.type === 'AR_RESOLVE') {
      callback({ ok: true, profileId: 'profile', resolve: dynResolve(req), records: [] });
    } else if (req.type === 'AR_FILL') {
      callback({ ok: true, items: req.payload.selected.map(id => ({ field_id: id, status: 'filled', verified: true })) });
    } else void respond(req).then(callback);
  };
  dyn = { autoKey: {}, values: { 'basics.full_name': '不覆盖', 'basics.personal_strengths': '整理资料与编目' } };
  instance.mount(panel);
  await flush();
  await click('简');
  const find = q => panel.querySelector(q);
  const choose = async title => {
    const action = find(`.ar-jobs-list button[aria-label="选择${title}"]`);
    assert.ok(action, title);
    action.click();
    await flush();
  };
  assert.equal(find('.ar-jobs-top b').textContent, 'BOSS');
  assert.equal(find('.ar-jobs-top strong').textContent, '简历模块');
  assert.deepEqual([...panel.querySelectorAll('.ar-jobs-name')].map(el => el.textContent),
    ['联系方式','个人基本信息','教育经历','附件']);
  assert.equal(find('.ar-autonomous, .ar-autonomous-actions, #ar-boss-module, #ar-boss-entry'), null);
  assert.ok(button('自动化开始').disabled);
  assert.equal(panel.querySelectorAll('.ar-jobs-use').length, 3);
  await click('附件');
  assert.equal(located.closest('.group-part-container').id, 'ATTACHMENT');
  assert.ok(find('.ar-jobs-list'));
  const change = async (el, value, type = 'change') => {
    el.value = value;
    el.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
    await flush();
  };
  await choose('教育经历');
  assert.equal(panel.querySelectorAll('.ar-jobs-record').length, 2);
  assert.ok(!button('解析并匹配'));
  panel.querySelectorAll('.ar-jobs-record')[0].click();
  await flush();
  assert.equal(find('#ar-boss-record').value, '');
  assert.ok(button('解析并匹配').disabled);
  panel.querySelectorAll('.ar-jobs-record')[1].click();
  await flush();
  assert.match(find('.ar-target-current').textContent, /实验大学/);
  assert.equal(find('#ar-boss-record').options.length, 2);
  assert.equal(find('#ar-boss-record').value, 'r2');
  assert.ok(!button('解析并匹配').disabled);
  await change(find('#ar-boss-record'), '');
  assert.ok(button('解析并匹配').disabled);
  panel.querySelectorAll('.ar-jobs-record')[0].click();
  await flush();
  assert.equal(find('#ar-boss-record').value, '');
  assert.ok(button('解析并匹配').disabled);
  await click('切换模块');
  await choose('个人基本信息');
  assert.equal(find('#ar-boss-record'), null);
  assert.ok(!messages.some(m => /RESOLVE|FILL|SAVE/.test(m.type)));
  await click('解析并匹配');
  assert.equal(find('.ar-plan-value')?.textContent, '整理资料与编目', panel.textContent);
  assert.equal(panel.querySelectorAll('.ar-check input').length, 1);
  assert.match(panel.textContent, /网页已有值/);
  assert.ok(button('确认填充（0）').disabled);
  await click('全选空白项');
  assert.equal(find('.ar-check input').checked, true);
  await click('取消全选');
  assert.ok(button('确认填充（0）').disabled);
  await click('全选空白项');
  await click('再次解析');
  assert.ok(button('确认填充（0）').disabled);
  assert.ok(!messages.some(m => /FILL|SAVE/.test(m.type)));
  await click('全选空白项');
  await click('确认填充（1）');
  const payload = messages.find(m => m.type === 'AR_FILL').payload;
  assert.deepEqual(Object.values(payload.values).map(v => v.value), ['整理资料与编目']);
  assert.ok(find('.ar-dot-filled'));
  assert.ok(!find('.ar-check'));
  assert.equal(messages.filter(m => m.type === 'AR_SAVE_PAGE').length, 0);
  await click('切换模块');
  assert.ok(find('.ar-jobs-list'));
  // Second template: mixed records, text budgets, AI review and per-profile mapping storage.
  const area = (label, limit) => row(label).replace(/<input [^>]+>/, '<textarea class="input" maxlength="' + limit + '"></textarea>');
  document.querySelector('#BASE_INFO .group-part-item-content').innerHTML =
    row('真实姓名', '原值') + area('特长', 10) + area('社团活动', 20) + row('健康状况') + area('未来成长规划', 60);
  const memory = {};
  globalThis.__panelBrowser.storage = { local: {
    get: async () => ({ ...memory }),
    set: async data => Object.assign(memory, data),
    remove: async key => { delete memory[key]; },
  } };
  let clubCounts, shortening, simulatedDraft;
  const campus = [{ id: 'club1', section: 'campus', label: '绘画协会' }, { id: 'club2', section: 'campus', label: '合唱团' }];
  let seq = 0;
  const oldHandler = globalThis.__panelBrowser.runtime.sendMessage;
  globalThis.__panelBrowser.runtime.sendMessage = (req, callback) => {
    if (req.type === 'AR_LIST_RECORDS') return callback({ ok: true, profileId: 'profile', records: campus });
    if (req.type === 'AR_RESOLVE') {
      messages.push(req);
      const resolve = dynResolve(req);
      resolve.session_id = 'local-' + (++seq);
      const unknown = req.summary.fields.find(f => !f.keyCandidates.length);
      if (unknown) resolve.assist = { form_revision: req.summary.formRevision, section: 'basics',
        fields: [{ field_id: unknown.fieldId, label: unknown.label, control: 'textarea', keys: ['basics.career_plan'] }] };
      const activity = req.summary.fields.find(f => f.label === '社团活动');
      assert.ok(activity && activity.section === 'basics' && !activity.groupId);
      assert.deepEqual(activity.keyCandidates, ['basics.club_activities_summary']);
      const clubResult = resolve.results.find(r => r.field_id === activity.fieldId);
      if (shortening) clubResult.shortening = shortening;
      if (clubCounts === null) clubResult.missing_field_key = null;
      else if (clubCounts) clubResult.club_counts = clubCounts;
      assert.equal(req.bindings, undefined);
      return callback({ ok: true, profileId: 'profile', resolve, records: campus });
    }
    if (req.type === 'AR_SHORTEN') {
      messages.push(req);
      const { session_id, profile_revision, provider, field_id } = req.payload;
      return callback({ ok: true, shortened: { session_id, profile_revision, provider, field_id, text: simulatedDraft } });
    }
    if (req.type === 'AR_ASSIST') {
      messages.push(req);
      return callback({ ok: true, assist: { session_id: req.payload.session_id, profile_revision: 1,
        suggestions: [{ field_id: req.payload.field_ids[0], field_key: 'basics.career_plan', requires_confirmation: true }] } });
    }
    oldHandler(req, callback);
  };
  dyn.values = { 'basics.personal_strengths': '熟悉归档。了解多语言校对。', 'basics.health_status': '健康',
    'basics.career_plan': '学习舞台设计' };
  await choose('个人基本信息');
  assert.equal(find('#ar-boss-campus'), null);
  assert.doesNotMatch(panel.textContent, /选择记录|合唱团|绘画协会/);
  await click('解析并匹配');
  assert.ok(!messages.at(-1).summary.fields.some(f => f.section === 'campus'));
  assert.equal(button('切换记录'), undefined);
  assert.match(panel.textContent, /暂无明确的社团经历/);
  assert.equal(find('[aria-label="社团活动本次草稿"]'), null);
  const summaryKey = 'basics.club_activities_summary';
  const emptyCounts = { included: 0, excluded: 0, pending: 0, incomplete: 0 };
  for (const [stats, explanation] of [
    [{}, /还没有校园经历/], [{ pending: 2 }, /2 条待确认。请手动标记/],
    [{ pending: 4, ai_eligible: 1 }, /4 条待确认。可手动标记，其中 1 条可请求 AI 建议/],
    [{ excluded: 3 }, /3 条已手动排除/], [{ incomplete: 1 }, /1 条缺少内容/],
  ]) {
    clubCounts = { ...emptyCounts, ...stats };
    await click('再次解析');
    assert.match(panel.textContent, explanation);
    const link = find('.ar-club-guide a');
    assert.equal(link.href, 'http://127.0.0.1:8321/profiles/profile?section=campus');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.equal(find('[aria-label="社团活动本次草稿"]'), null);
    assert.doesNotMatch(panel.textContent, /合唱团|绘画协会/);
  }
  clubCounts = null;
  await click('再次解析');
  assert.match(panel.textContent, /服务未识别社团字段/);
  assert.equal(find('.ar-club-guide'), null);
  clubCounts = { ...emptyCounts, included: 2, pending: 1 };
  dyn.values[summaryKey] = '民乐团：筹备演出\n棋艺社：组织交流';
  await click('再次解析');
  const clubBox = () => find('[aria-label="社团活动本次草稿"]');
  assert.equal(clubBox().value, dyn.values[summaryKey]);
  assert.match(panel.textContent, /已纳入 2 条，1 条待确认/);
  assert.match(panel.textContent, /未匹配，可尝试 AI 解析/);
  const clubCheck = () => clubBox().closest('.ar-field').querySelector('input[type=checkbox]');
  assert.ok(!clubCheck().checked && !clubCheck().disabled);
  assert.equal(find('textarea').value, '熟悉归档。');
  assert.match(panel.textContent, /筹备演出/);
  await click('全选空白项');
  assert.ok(!clubCheck().checked);
  assert.ok(!find('.ar-check input').checked);
  assert.ok(button('确认填充（1）'));
  await click('AI 解析（1）');
  assert.ok(!messages.some(m => m.type === 'AR_ASSIST'));
  await click('发送至 DeepSeek（1）');
  assert.deepEqual(Object.keys(messages.at(-1).payload).sort(), ['field_ids', 'form_revision', 'profile_id', 'session_id']);
  const latestForm = messages.filter(m => m.type === 'AR_RESOLVE').at(-1).summary;
  assert.deepEqual(messages.at(-1).payload.field_ids, [latestForm.fields.find(f => f.label === '未来成长规划').fieldId]);
  assert.deepEqual(memory, {});
  find('.ar-assist-row input').click();
  await flush();
  panel.querySelectorAll('.ar-assist-row input')[1].click();
  await flush();
  await click('采用并预览（1）');
  assert.match(panel.textContent, /学习舞台设计/);
  assert.deepEqual(Object.values(memory), ['basics.career_plan']);
  assert.ok(!JSON.stringify(memory).includes('学习舞台设计'));
  assert.ok(button('确认填充（0）').disabled);
  await click('再次解析');
  await waitFor(() => button('忘记映射'));
  await click('忘记映射');
  assert.deepEqual(memory, {});
  await change(find('.ar-assist-row select'), 'basics.career_plan');
  await click('采用并预览（1）');
  assert.equal(messages.filter(m => m.type === 'AR_ASSIST').length, 1);
  assert.deepEqual(memory, {});
  const draftBox = find('.ar-check input');
  draftBox.click(); await flush();
  assert.ok(button('确认填充（1）'));
  await change(find('textarea'), '💡'.repeat(6), 'input');
  assert.ok(draftBox.disabled && !draftBox.checked);
  await change(find('textarea'), '💡'.repeat(5), 'input');
  assert.ok(!draftBox.disabled && !draftBox.checked);
  await change(find('textarea'), '仅此一段。', 'input');
  draftBox.click(); await flush();
  await click('确认填充（1）');
  assert.deepEqual(Object.values(messages.at(-1).payload.values).map(x => x.value), ['仅此一段。']);
  assert.equal(dyn.values['basics.personal_strengths'], '熟悉归档。了解多语言校对。');
  assert.equal(messages.filter(m => m.type.startsWith('AR_SAVE')).length, 0);
  dyn.values[summaryKey] = '民乐团：组织校际音乐交流活动。\n棋艺社：组织交流。';
  await click('再次解析');
  assert.equal(clubBox().value, dyn.values[summaryKey]);
  assert.ok(clubCheck().disabled);
  const originalClubText = dyn.values[summaryKey];
  shortening = { limit: 20, providers: ['local', 'deepseek'], part_lengths: originalClubText.split('\n').map(s => s.length) };
  await click('再次解析');
  await click('AI 精简');
  assert.ok(!messages.some(m => m.type === 'AR_SHORTEN'));
  assert.ok(button('发送至内网模型'));
  simulatedDraft = '过长'.repeat(11) + '\n交流';
  await click('发送至内网模型');
  assert.match(panel.textContent, /建议超长/);
  assert.ok(!button('采用精简稿'));
  assert.equal(clubBox().value, originalClubText);
  simulatedDraft = '民乐团：组织交流\n棋艺社：交流';
  await click('发送至 DeepSeek');
  const sentShort = messages.filter(m => m.type === 'AR_SHORTEN');
  assert.deepEqual(sentShort.map(m => m.payload.provider), ['local', 'deepseek']);
  assert.ok(sentShort.every(m => m.payload.limit === 20 && m.payload.consent && !JSON.stringify(m).includes('民乐团')));
  assert.equal(clubBox().value, originalClubText);
  assert.ok(clubCheck().disabled);
  await click('采用精简稿');
  assert.equal(clubBox().value, simulatedDraft);
  assert.ok(!clubCheck().checked && !clubCheck().disabled);
  clubCheck().click(); await flush();
  assert.ok(button('确认填充（1）'));
  await click('恢复初稿');
  assert.equal(clubBox().value, originalClubText);
  assert.ok(clubCheck().disabled && !clubCheck().checked);
  await change(clubBox(), '民乐团：组织交流', 'input');
  clubCheck().click(); await flush();
  assert.ok(button('确认填充（1）'));
  await change(clubBox(), '民乐团：组织交流活动', 'input');
  assert.ok(!clubCheck().checked);
  clubCheck().click(); await flush();
  await click('确认填充（1）');
  assert.deepEqual(Object.values(messages.at(-1).payload.values).map(x => x.value), ['民乐团：组织交流活动']);
  assert.equal(messages.filter(m => m.type.startsWith('AR_SAVE')).length, 0);
  assert.equal(messages.filter(m => m.type === 'AR_ASSIST').length, 1);
  console.log('BOSS panel: no record picker, editable club summary, AI isolation, remember/forget, draft limits passed');

  await click('切换模块');
  // Multi-row education: an accepted alias is not a rewrite. A degree is independent of the education level.
  const schoolEl = document.querySelectorAll('#EDUCATION .group-part-item-content')[1];
  const choiceRow = (label, value) => row(label).replace(/<input [^>]+>/,
    '<div class="ui-select ui-select-single"><div class="ui-select-selection"><span class="ui-select-selected-value">' +
    value + '</span></div></div>');
  schoolEl.insertAdjacentHTML('beforeend', choiceRow('学历', '本科') + choiceRow('学位', '无') +
    choiceRow('受教育类型', '') + area('主修课程', 80) + choiceRow('年级排名', '前20%'));
  const schoolRecord = { id: 'r2', section: 'education', label: '实验理工大学', school_aliases: ['实验大学'],
    education_level: '大学本科' };
  const otherHandler = globalThis.__panelBrowser.runtime.sendMessage;
  const remembered = [];
  let canRemember = false;
  globalThis.__panelBrowser.runtime.sendMessage = (req, cb) => {
    if (req.type === 'AR_LIST_RECORDS') return cb({ ok: true, profileId: 'profile', records: [schoolRecord] });
    if (req.type === 'AR_SAVE_FIELD') {
      remembered.push(req.payload);
      dyn.values[req.payload.fieldKey] = req.payload.value;
      return cb({ ok: true, revision: 2 });
    }
    if (req.type === 'AR_RESOLVE') {
      messages.push(req);
      const resolve = dynResolve(req);
      assert.deepEqual(Object.values(req.bindings), ['r2']);
      resolve.profile_revision = remembered.length + 1;
      for (const result of resolve.results) {
        if (result.source) result.source.record_id = 'r2';
        if (result.missing_field_key === 'education.overseas_work_study') {
          result.missing_cause = 'no_value';
          result.prompt_to_profile = canRemember;
        }
      }
      return cb({ ok: true, profileId: 'profile', resolve, records: [schoolRecord] });
    }
    return otherHandler(req, cb);
  };
  dyn.values = { 'education.school_name': '实验理工大学', 'education.education_level': '大学本科',
    'education.degree': '学士', 'education.education_mode': '全日制', 'education.courses': '控制理论', 'education.grade_rank': '前10%' };
  // Reload record summaries as on a fresh visit.
  instance.unmount();
  const educationPanel = createApp(App);
  educationPanel.mount(panel);
  await flush();
  await click('简');
  await choose('教育经历');
  panel.querySelectorAll('.ar-jobs-record')[1].click(); await flush();
  assert.equal(find('#ar-boss-record').value, 'r2');
  assert.match(panel.textContent, /已自动匹配/);
  const beforeFill = messages.filter(m => m.type === 'AR_FILL').length;
  await click('解析并匹配');
  const checkFor = label => [...panel.querySelectorAll('.ar-check')].find(el =>
    el.querySelector('.ar-label')?.textContent === label)?.querySelector('input');
  assert.match(panel.textContent, /无 → 学士/);
  assert.equal(checkFor('学位').checked, true);
  assert.equal(checkFor('年级排名').checked, false);
  assert.equal(checkFor('学校名称'), undefined);
  assert.equal(checkFor('学历'), undefined);
  assert.equal(checkFor('受教育类型').checked, true);
  assert.equal(checkFor('主修课程').checked, true);
  assert.ok(button('确认填充（3）'));
  checkFor('主修课程').click(); await flush();
  checkFor('受教育类型').click(); await flush();
  assert.ok(button('确认覆盖（1）'));
  assert.equal(messages.filter(m => m.type === 'AR_FILL').length, beforeFill);
  checkFor('学位').click(); await flush();
  await click('全选空白项');
  assert.ok(!checkFor('学位').checked);
  assert.ok(checkFor('受教育类型').checked && checkFor('主修课程').checked);
  checkFor('受教育类型').click(); await flush();
  await click('确认填充（1）');
  assert.deepEqual(messages.at(-1).payload.overrides, []);
  assert.deepEqual(Object.values(messages.at(-1).payload.values).map(x => x.value), ['控制理论']);
  await click('再次解析');
  await click('取消全选');
  assert.ok(button('确认填充（0）').disabled);
  checkFor('学位').click(); await flush();
  await click('确认覆盖（1）');
  const command = messages.at(-1).payload;
  assert.deepEqual(command.overrides, command.selected);
  assert.deepEqual(Object.values(command.values).map(x => x.value), ['学士']);
  await click('再次解析');
  checkFor('主修课程').click(); await flush();
  checkFor('受教育类型').click(); await flush();
  schoolEl.querySelectorAll('.ui-select-selected-value')[1].textContent = '学士';
  await click('确认覆盖（1）');
  assert.equal(messages.filter(m => m.type === 'AR_FILL').length, beforeFill + 2);
  await click('再次解析');
  assert.equal(checkFor('学位'), undefined);
  assert.match(panel.textContent, /与档案一致/);
  assert.equal(messages.filter(m => m.type.startsWith('AR_SAVE')).length, 0);
  dyn.values['education.admission_category'] = '统招';
  await click('再次解析');
  assert.match(panel.textContent, /全日制统招/);
  assert.doesNotMatch(panel.textContent, /招生类别|是否统招/);
  await click('确认填充（2）');
  const educationValues = messages.at(-1).payload;
  assert.equal(educationValues.selected.length, 2);
  assert.equal(educationValues.selected.some(id => id.startsWith('evidence_')), false);
  assert.deepEqual(educationValues.overrides, []);
  assert.deepEqual(Object.values(educationValues.values).map(v => v.value), ['全日制统招|全日制统分统招|全日制', '控制理论']);
  assert.equal(messages.filter(m => m.type.startsWith('AR_SAVE')).length, 0);
  // Exercise the resolver's enum chain and boolean together, with an existing combined selection.
  dyn.values['education.admission_category'] = '非定向|统招';
  dyn.values['education.is_national_unified_admission'] = true;
  const modeValue = schoolEl.querySelectorAll('.ui-select-selected-value')[2];
  modeValue.textContent = '全日制统分统招';
  await click('再次解析');
  assert.equal(checkFor('受教育类型'), undefined);
  assert.ok(checkFor('主修课程').checked);
  await click('确认填充（1）');
  assert.deepEqual(Object.values(messages.at(-1).payload.values).map(v => v.value), ['控制理论']);
  modeValue.textContent = '非全日制';
  await click('再次解析');
  assert.ok(checkFor('受教育类型').checked);
  await click('确认填充（2）');
  const changedMode = messages.at(-1).payload;
  assert.equal(changedMode.overrides.length, 1);
  assert.equal(changedMode.values[changedMode.overrides[0]].value, '全日制统招|全日制统分统招|全日制');
  assert.equal(messages.filter(m => m.type.startsWith('AR_SAVE')).length, 0);
  console.log('BOSS panel: automatic record, mode, courses, degree, aliases, opt-out, payload and stale preview passed');
  schoolEl.insertAdjacentHTML('beforeend', area('海外工作/学习经历', 120));
  await click('再次解析');
  assert.match(panel.textContent, /本段教育经历补充海外/);
  assert.equal(checkFor('海外工作/学习经历'), undefined);
  const noneAction = '确认无海外经历并记入本段档案';
  assert.equal(button(noneAction), undefined);
  canRemember = true;
  schoolEl.insertAdjacentHTML('beforeend', row('专业').replace(/<input [^>]+>/,
    '<div class="ui-select ui-select-multiple"><div class="ui-select-selection"><div class="ui-tag ui-tag-checked">' +
    '<span class="ui-tag-text">海洋科学</span></div></div></div>'));
  await click('再次解析');
  assert.match(panel.textContent, /网页已选/);
  assert.doesNotMatch(panel.textContent, /专业 · 控件需手填/);
  const priorFills = messages.filter(m => m.type === 'AR_FILL').length;
  const tag = schoolEl.querySelector('.ui-tag-text');
  tag.textContent = '材料物理';
  await click(noneAction);
  assert.equal(remembered.length, 0);
  await click('再次解析');
  checkFor('主修课程').click(); await flush();
  await click(noneAction);
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].fieldKey, 'education.overseas_work_study');
  assert.equal(remembered[0].recordId, 'r2');
  assert.equal(remembered[0].value, '无');
  assert.equal(remembered[0].saveToProfile, true);
  assert.equal(messages.filter(m => m.type === 'AR_FILL').length, priorFills);
  assert.equal(checkFor('主修课程').checked, false);
  assert.equal(checkFor('海外工作/学习经历').checked, true);
  assert.equal(button(noneAction), undefined);
  await click('再次解析');
  assert.equal(checkFor('海外工作/学习经历').checked, true);
  dyn.values['education.overseas_work_study'] = '参加暑期交流课程';
  await click('再次解析');
  assert.equal(checkFor('海外工作/学习经历').checked, true);
  educationPanel.unmount();

  const jobs = [
    { id: 'job', section: 'work', label: '星湾设计院', start_date: '2023-02-15', end_date: '2025-07-10' },
    { id: 'trainee', section: 'internship', label: '星湾设计院', start_date: '2022-03-01', end_date: '2022-05-31' },
  ];
  const asMonth = iso => iso.slice(0, 7).replace('-', '/');
  const jobHtml = job => item(row('公司名称', job.label) + row('在职时间').replace(/<input [^>]+>/,
    '<div class="date-picker-range-wrapper">' + [job.start_date, job.end_date].map(d =>
      '<div class="ui-date-editor-month"><input class="input" readonly value="' + asMonth(d) + '"></div>').join('') +
    '</div>') + choiceRow('工作类型', '') + row('职位名称') + area('工作内容', 250));
  document.querySelector('.render-map-container').insertAdjacentHTML('beforeend',
    group('WORK', '工作/实习经历', jobHtml(jobs[1]) + jobHtml(jobs[0])));
  dyn.values = { 'work.company_name': jobs[0].label, 'internship.company_name': jobs[1].label,
    'work.employment_type': '全职', 'internship.employment_type': '实习',
    'work.position': '平面设计师', 'internship.position': '项目助理' };
  globalThis.__panelBrowser.runtime.sendMessage = (req, cb) => {
    if (req.type === 'AR_LIST_RECORDS') return cb({ ok: true, profileId: 'profile', records: jobs });
    if (req.type === 'AR_RESOLVE') {
      messages.push(req);
      const resolve = dynResolve(req);
      const chosen = jobs.find(j => j.id === Object.values(req.bindings)[0]);
      assert.equal(req.sectionScope, chosen.section);
      for (const result of resolve.results) if (result.source) result.source.record_id = chosen.id;
      return cb({ ok: true, profileId: 'profile', resolve, records: jobs });
    }
    return otherHandler(req, cb);
  };
  const jobPanel = createApp(App);
  jobPanel.mount(panel); await flush();
  await click('简');
  await choose('工作/实习经历');
  for (const [idx, job] of [jobs[1],jobs[0]].entries()) {
    panel.querySelectorAll('.ar-jobs-record')[idx].click(); await flush();
    assert.equal(find('#ar-boss-record').value, job.id);
    assert.ok(!button('解析并匹配').disabled);
    assert.doesNotMatch(panel.textContent, /请先在网页选定/);
    await click('解析并匹配');
    assert.equal(checkFor('工作类型')?.checked, true);
    assert.equal(checkFor('职位名称')?.checked, true);
    await click('确认填充（2）');
    assert.equal(messages.at(-1).type, 'AR_FILL');
    assert.deepEqual(Object.values(messages.at(-1).payload.values).map(x => x.value),
      [dyn.values[job.section + '.employment_type'], dyn.values[job.section + '.position']]);
    await click('切换记录');
  }
  delete dyn.values['work.employment_type'];
  await click('解析并匹配');
  assert.match(panel.textContent, /请补充该条档案的用工性质/);
  assert.equal(checkFor('工作类型'), undefined);
  assert.equal(checkFor('职位名称')?.checked, true);
  assert.ok(button('确认填充（1）'));
  assert.equal(messages.filter(m => m.type.startsWith('AR_SAVE')).length, 0);
  jobPanel.unmount();
  // 具备网页添加入口的多段教育。切换和取消不能进入网页新增路径。
  const schools = [
    { id: 'undergrad', section: 'education', label: '湖畔美术学院' },
    { id: 'postgrad', section: 'education', label: '松岭大学', school_aliases: ['松岭学院'] },
    { id: 'unused', section: 'education', label: '滨海中学' },
  ];
  const schoolRow = name => item(row('学校名称', name) + area('主修课程', 80));
  const groupEl = document.getElementById('EDUCATION');
  groupEl.innerHTML = '<div class="group-part-title"><span class="label-text">教育经历</span>' +
    '<div class="op-text-wrapper"><div class="edit-part">添加</div></div></div>' +
    schoolRow('松岭学院') + schoolRow('湖畔美术学院');
  let additions = 0;
  groupEl.querySelector('.edit-part').onclick = () => {
    additions++;
    groupEl.insertAdjacentHTML('beforeend', schoolRow(''));
  };
  const callsBefore = messages.filter(m => m.type === 'AR_FILL').length;
  dyn.values = { 'education.courses': '色彩构成' };
  globalThis.__panelBrowser.runtime.sendMessage = (req, cb) => {
    if (req.type === 'AR_LIST_RECORDS') return cb({ok: true, profileId: 'profile', records: schools});
    if (req.type === 'AR_RESOLVE') {
      messages.push(req);
      const resolve = dynResolve(req);
      for (const result of resolve.results) if (result.source) result.source.record_id = Object.values(req.bindings)[0];
      return cb({ok: true, profileId: 'profile', resolve, records: schools});
    }
    return otherHandler(req, cb);
  };
  const pickerPanel = createApp(App);
  pickerPanel.mount(panel); await flush();
  await click('简');
  await choose('教育经历');
  const startNew = '＋ 新增记录';
  const confirmAdd = '确认新增网页条目';
  const cards = () => [...panel.querySelectorAll('.ar-jobs-record')];
  assert.equal(cards().length, 2);
  assert.equal(find('#ar-boss-record'), null);
  assert.equal(button('解析并匹配'), undefined);
  assert.ok(cards().at(-1).compareDocumentPosition(button(startNew)) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  for (const [index, id] of ['postgrad', 'undergrad'].entries()) {
    cards()[index].click(); await flush();
    assert.equal(find('#ar-boss-record').value, id);
    assert.equal(button(startNew), undefined);
    assert.equal(button(confirmAdd), undefined);
    assert.equal(cards().length, 0);
    assert.ok(button('切换记录').classList.contains('ar-btn-switch'));
    await click('解析并匹配');
    assert.deepEqual(Object.values(messages.at(-1).bindings), [id]);
    assert.ok(button('切换记录').classList.contains('ar-btn-switch'));
    await click('确认填充（1）');
    assert.match(panel.textContent, /未确认网站保存/);
    assert.ok(button('切换记录').classList.contains('ar-btn-primary'));
    await click('切换记录');
    assert.equal(cards()[index].getAttribute('aria-pressed'), 'true');
    assert.equal(cards().length, 2);
    assert.equal(additions, 0);
  }
  assert.equal(messages.filter(m => m.type === 'AR_FILL').length, callsBefore + 2);
  await click(startNew);
  assert.equal(button('解析并匹配'), undefined);
  assert.equal(find('#ar-boss-record'), null);
  assert.deepEqual([...find('#ar-boss-new-record').options].map(o => o.value), ['', 'unused']);
  assert.ok(button(confirmAdd).disabled);
  await change(find('#ar-boss-new-record'), 'unused');
  await click('返回记录列表');
  assert.equal(additions, 0);
  await click(startNew);
  assert.ok(button(confirmAdd).disabled);
  await change(find('#ar-boss-new-record'), 'unused');
  const send = button(confirmAdd);
  send.click(); send.click();
  await new Promise(resolve => setTimeout(resolve, 130)); await flush();
  assert.equal(additions, 1);
  assert.equal(find('#ar-boss-record')?.value, 'unused', panel.textContent);
  assert.equal(button(confirmAdd), undefined);
  assert.ok(!button('解析并匹配').disabled);
  await click('切换记录');
  assert.equal(button(startNew), undefined);
  assert.equal(cards().length, 3);
  assert.match(panel.textContent, /已有空白记录/);
  assert.equal(messages.filter(m => m.type === 'AR_FILL').length, callsBefore + 2);
  assert.equal(messages.filter(m => m.type === 'AR_SAVE_PAGE').length, 0);
  pickerPanel.unmount();
  console.log('BOSS panel: record switch, separate add confirmation, alias deduplication, cancel and existing blank checks passed');
  console.log('BOSS panel: overseas description, mixed work record binding, type and missing evidence passed');
  console.log('BOSS panel: module navigation, record cards, preview, blank-only selection, report passed');
}
dom.window.close();
const content = readFileSync(path.join(root, 'entrypoints/content.ts'), 'utf8');
assert.doesNotMatch(content.slice(content.indexOf('const boot ='), content.indexOf("if (document.readyState")), /parseNow\(/);
console.log('panel startup: idle open/reopen, both mode buttons, parse-then-plan without auto-fill, confirm-fill then auto-save, manual override fill, context invalidation, automatic entry, pre-parse binding select (single UI, rematch-only, record-driven form opening), auto-continue new fields after confirm-fill, map unknown labels to profile fields, auto reconnect and resume on expired login passed');
