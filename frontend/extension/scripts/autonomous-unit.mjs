import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.output/unit');
mkdirSync(out, { recursive: true });
async function load(entry) {
  const built = await esbuild.build({ entryPoints: [path.join(root, entry)], bundle: true, format: 'esm', platform: 'neutral', write: false });
  const file = path.join(out, path.basename(entry) + '.autonomous.mjs');
  writeFileSync(file, built.outputFiles[0].text);
  return import(pathToFileURL(file).href);
}
const { verifySavedCard } = await load('src/panel/savedCard.ts');
const { parseGenericForm } = await load('src/parser/generic.ts');
const { decideForm, requiresRecordBinding, matchesConfirmedRecord } = await load('src/panel/decision.ts');
const { runAutonomous, activateRun, stopRun, isRunActive, resolveExpiry, blockerSummary } = await load('src/panel/autonomous.ts');
assert.equal(resolveExpiry('2026-11-11T07:42:00'), Date.parse('2026-11-11T07:42:00Z'));
assert.equal(resolveExpiry('2026-11-11T15:42:00+08:00'), Date.parse('2026-11-11T07:42:00Z'));
assert.equal(resolveExpiry('2026-11-11T07:42:00Z'), Date.parse('2026-11-11T07:42:00Z'));
assert.equal(Number.isNaN(resolveExpiry('invalid')), true);
const { suggestIdentityBindings, suggestRemainingBinding, bindPendingRecord, selectPendingRecord } = await load('src/panel/identityBinding.ts');
const { executeFill } = await load('src/fill/executor.ts');
const { findSaveConfirmDialogButton, lookupSection, findAddEntryButton } = await load('src/adapters/zhaopin-campus.ts');
const rec = { id: 'father', section: 'family', sort_order: 0, label: '合成父亲', relation: '父亲' };
function field(id, label, value = null, groupId = 'g') {
  return { fieldId: id, groupId, label, labelSource: 'label-for', section: 'family', keyCandidates: [], current_value: value,
    control: { type: 'text', required: true }, locator: { strategy: 'css', selector: `#${id}`, framePath: [] } };
}
function response(fields, target = '父亲', record = rec.id) {
  return { profile_revision: 1, expires_at: new Date(Date.now() + 60000).toISOString(), results: fields.map((f) => ({
    field_id: f.fieldId, status: 'resolved', confidence: 'high', value: { type: 'string', value: target },
    source: { field_key: 'family.relation', record_id: record, match_method: 'alias', reason: '规则匹配' },
  })) };
}
// 一张表的普通教育字段与独立高中阶段共存。校验来源不依赖显示文案或用户值。
const mainSchool = { id:'college', section:'education', education_level:'本科' };
const secondarySchool = { id:'secondary', section:'education', education_level:'高中' };
const mixedRecords = [mainSchool, secondarySchool];
const sourceField = { ...field('stage','来自站点的显示名'), section:'education' };
const stageSource = { field_key:'education.start_date', record_id:'secondary', record_slot:'edu_high_school',
  match_method:'alias', reason:'任意说明文字' };
const approved = (source, rows = mixedRecords, binding = 'college', section = 'education', f = sourceField) =>
  matchesConfirmedRecord(source, f, binding, rows, section);
for (const name of ['school_name','start_date','end_date']) {
  assert.equal(approved({...stageSource,field_key:'education.' + name}),true);
}
assert.equal(approved({...stageSource,record_slot:null,record_id:'college'}),true);
assert.equal(approved({...stageSource,record_slot:undefined,reason:'槽位匹配：高中'}),false);
assert.equal(approved({...stageSource,field_key:'education.major'}),false);
assert.equal(approved({...stageSource,match_method:'exact_key'}),false);
assert.equal(approved({...stageSource,record_id:'college'}),false);
assert.equal(approved({...stageSource,record_id:null}),false);
assert.equal(approved({...stageSource,record_slot:'unregistered'}),false);
assert.equal(approved(stageSource,[mainSchool]),false);
assert.equal(approved(stageSource,[secondarySchool]),false);
assert.equal(approved(stageSource,[mainSchool,{...secondarySchool,section:'family'}]),false);
assert.equal(approved(stageSource,[...mixedRecords,{...secondarySchool,id:'other',education_level:'普通高中'}]),false);
assert.equal(approved(stageSource,mixedRecords,''),false);
assert.equal(approved(stageSource,mixedRecords,'college','work'),false);
assert.equal(approved(stageSource,mixedRecords,'college','education',{...sourceField,groupId:null}),false);
assert.equal(approved(stageSource,mixedRecords,'college','education',{...sourceField,section:'work'}),false);
let f = field('f', '关系');
assert.deepEqual(decideForm([f], response([f]), { g: rec.id }, [rec]).selected, ['f']);
assert.equal(decideForm([f], response([f]), {}, [rec]).items[0].action, 'blocked');
assert.equal(decideForm([f], response([f], '父亲', 'other'), { g: rec.id }, [rec]).items[0].action, 'blocked');
assert.equal(decideForm([{ ...f, current_value: '父亲' }], response([f]), { g: rec.id }, [rec]).items[0].action, 'keep');
assert.deepEqual(decideForm([{ ...f, current_value: '母亲' }], response([f]), { g: rec.id }, [rec]).overrides, ['f']);
// 个人信息直接使用当前档案；同页教育汇总字段不制造经历绑定要求。
for (const key of ['basics.full_name', 'basics.marital_status', 'intention.expected_salary', 'education.has_overseas_study_experience']) {
  const personal = { ...field('personal', '个人字段', '旧值'), section: 'basics' };
  const resolved = response([personal], '新值', null);
  resolved.results[0].source.field_key = key;
  assert.equal(requiresRecordBinding(resolved.results[0].source), false);
  assert.deepEqual(decideForm([personal], resolved, {}, []).overrides, ['personal']);
}
assert.equal(requiresRecordBinding(response([f]).results[0].source), true);
const degreeField = { ...field('degree-date', '预计取得毕业证、学位证时间'), groupId: 'g-form-1', section: 'basics' };
const degreeResponse = response([degreeField]);
degreeResponse.results[0].source.field_key = 'education.degree_cert_date';
degreeResponse.results[0].source.record_id = 'education-record';
const educationRecord = { id: 'education-record', section: 'education', sort_order: 0, label: '本科' };
const projectionKey = new Set(['education.degree_cert_date']);
assert.equal(decideForm([degreeField], degreeResponse, {}, [educationRecord], projectionKey).items[0].action, 'fill');
assert.deepEqual(decideForm([degreeField], degreeResponse, { 'g-form-1': educationRecord.id }, [educationRecord], projectionKey).selected, ['degree-date']);
assert.equal(decideForm([degreeField], degreeResponse, {}, [], projectionKey).items[0].action, 'blocked');
const noEducationIdentity = response([degreeField]);
noEducationIdentity.results[0].source.field_key = 'education.degree_cert_date';
noEducationIdentity.results[0].source.record_id = null;
assert.equal(decideForm([degreeField], noEducationIdentity, {}, [educationRecord], projectionKey).items[0].action, 'blocked');
const personalDegreeField = { ...degreeField, section: undefined };
assert.deepEqual(decideForm([personalDegreeField], degreeResponse, {}, [educationRecord], projectionKey).selected, ['degree-date']);
const wrongProjectionRecord = { ...educationRecord, id: 'other', section: 'work' };
assert.equal(decideForm([personalDegreeField], degreeResponse, {}, [wrongProjectionRecord], projectionKey).items[0].action, 'blocked');
const regularEducationField = { ...degreeField, groupId: 'education-group', section: 'education' };
const regularEducationResponse = response([regularEducationField]);
regularEducationResponse.results[0].source.field_key = 'education.degree_cert_date';
regularEducationResponse.results[0].source.record_id = educationRecord.id;
assert.equal(decideForm([regularEducationField], regularEducationResponse, {}, [educationRecord]).items[0].action, 'blocked');
assert.equal(decideForm([regularEducationField], regularEducationResponse, { 'education-group': educationRecord.id }, [educationRecord]).items[0].action, 'fill');
const low = response([f]); low.results[0].confidence = 'low';
assert.equal(decideForm([f], low, { g: rec.id }, [rec]).items[0].action, 'blocked');
assert.equal(decideForm([{ ...f, label: '本人承诺' }], response([f]), { g: rec.id }, [rec]).items[0].action, 'blocked');
const missing = response([f]); missing.results[0] = { field_id: 'f', status: 'missing', reason: '未知' };
assert.equal(decideForm([f], missing, {}, [rec]).blockers.length, 1);
assert.equal(decideForm([{ ...f, control: { type: 'text', required: false } }], missing, {}, [rec]).blockers.length, 0);
assert.equal(suggestIdentityBindings([field('r', '关系', '父亲')], [rec], ['family']).g.recordId, rec.id);
assert.deepEqual(suggestIdentityBindings([field('r', '关系', '父亲'), field('n', '姓名', '他人')], [rec], ['family']), {});
assert.equal(bindPendingRecord([f], rec, [rec], ['family']).g.recordId, rec.id);
assert.deepEqual(bindPendingRecord([field('r', '关系', '母亲')], rec, [rec], ['family']), {});
assert.deepEqual(bindPendingRecord([f, { ...f, fieldId: 'f2', groupId: 'g2' }], rec, [rec], ['family']), {});
assert.equal(selectPendingRecord([rec, { ...rec, id: 'mother', sort_order: 1 }], new Set(['father']), ['family']).id, 'mother');

// 同一轮启动，字段展开并更换 groupId 后由当前关系重新识别，不由测试逐项选择执行。
let stage = 0; let saves = 0; let writes = 0;
const form = () => stage === 0 ? [field('relation', '关系')] : [field('relation', '关系', '父亲', 'new-g'), field('name', '姓名', stage > 1 ? rec.label : null, 'new-g')];
const result = await runAutonomous({
  valid: () => true,
  parse: async () => ({ fields: form() }),
  resolve: async (s) => {
    const binding = stage === 0 ? bindPendingRecord(s.fields, rec, [rec], ['family']) : suggestIdentityBindings(s.fields, [rec], ['family']);
    const res = response(s.fields);
    res.results.forEach((r) => { if (r.field_id === 'name') r.value.value = rec.label; });
    return { response: res, bindings: Object.fromEntries(Object.entries(binding).map(([g, b]) => [g, b.recordId])), records: [rec] };
  },
  execute: async (_s, _r, p) => { writes++; stage++; return [{ field_id: p.selected[0], status: 'filled', verified: true }]; },
  save: async () => { saves++; },
});
assert.equal(result.state, 'saved'); assert.equal(writes, 2); assert.equal(saves, 1);

// 分步方案暂停期间不执行；继续后重解析，页面、资料版本或有效期变化均不能写入。
for (const changed of ['none', 'value', 'revision', 'expired', 'stop', 'group', 'section', 'required']) {
  let parsed = 0; let writes = 0; let saves = 0; let reviewed = false;
  let resume;
  const waiting = new Promise((accept) => { resume = accept; });
  const running = runAutonomous({
    valid: () => true,
    parse: async () => {
      parsed++;
      const changedField = field('f', '关系', reviewed && changed === 'value' ? '已修改' : null, reviewed && changed === 'group' ? 'new-group' : 'g');
      if (reviewed && changed === 'section') changedField.section = 'education';
      if (reviewed && changed === 'required') changedField.control.required = false;
      return { formRevision: 'form', fields: [changedField] };
    },
    resolve: async (summary) => {
      const r = response(summary.fields);
      if (reviewed && changed === 'revision') r.profile_revision = 2;
      if (reviewed && changed === 'expired') r.expires_at = '2000-01-01';
      return { response: r, bindings: { g: rec.id, 'new-group': rec.id }, records: [rec] };
    },
    review: async () => { reviewed = true; return waiting; },
    execute: async () => { writes++; return [{ field_id: 'f', status: 'failed', verified: false }]; },
    save: async () => { saves++; },
  });
  await new Promise((accept) => setTimeout(accept, 0));
  assert.equal(reviewed, true); assert.equal(writes, 0); assert.equal(saves, 0);
  resume(changed !== 'stop');
  const outcome = await running;
  assert.equal(writes, changed === 'none' ? 1 : 0); assert.equal(saves, 0);
  assert.equal(parsed, changed === 'stop' ? 1 : 2);
  if (['value', 'group', 'section', 'required'].includes(changed)) assert.match(outcome.reason, /页面已变化/);
  if (changed === 'revision') assert.match(outcome.reason, /资料版本/);
  if (changed === 'expired') assert.match(outcome.reason, /过期/);
  if (changed === 'stop') assert.equal(outcome.state, 'stopped');
}

async function runCase({ stopAt = '', report, unchanged = false, revision = false, expired = false, limit = 5 } = {}) {
  let active = true; let parsed = 0; let saved = 0; let executed = 0;
  const res = await runAutonomous({
    valid: () => active,
    parse: async () => { parsed++; if (stopAt === 'parse') active = false; return { fields: [field('f', '关系', unchanged ? '父亲' : null)] }; },
    resolve: async (s) => {
      if (stopAt === 'resolve') active = false;
      const r = response(s.fields); if (revision) r.profile_revision = parsed; if (expired) r.expires_at = '2000-01-01';
      return { response: r, bindings: { g: rec.id }, records: [rec] };
    },
    execute: async () => { executed++; if (stopAt === 'execute') active = false; return report ?? [{ field_id: 'f', status: 'filled', verified: true }]; },
    save: async () => { saved++; },
  }, limit);
  return { res, saved, executed };
}
for (const stopAt of ['parse', 'resolve', 'execute']) {
  const c = await runCase({ stopAt }); assert.equal(c.res.state, 'stopped'); assert.equal(c.saved, 0);
}
for (const status of ['failed', 'stale', 'skipped']) {
  const c = await runCase({ report: [{ field_id: 'f', status, verified: false }] }); assert.equal(c.res.state, 'blocked'); assert.equal(c.saved, 0);
}
assert.equal((await runCase({ unchanged: true })).res.state, 'unchanged');
assert.match((await runCase()).res.reason, /未取得进展/);
assert.match((await runCase({ revision: true })).res.reason, /资料版本/);
assert.match((await runCase({ expired: true })).res.reason, /过期/);
assert.match((await runCase({ limit: 1 })).res.reason, /轮数上限/);
const blockedPlan = { blockers: Array.from({ length: 5 }, (_, i) => `项目${i + 1}：记录身份未确定，禁止使用默认记录`),
  items: Array.from({ length: 5 }, (_, i) => ({ fieldId: `p${i + 1}`, action: 'blocked', reason: '记录身份未确定，禁止使用默认记录' })) };
assert.match(blockerSummary(blockedPlan), /5 项未执行，未保存/);
assert.ok(blockerSummary(blockedPlan).length < 80);
assert.doesNotMatch(blockerSummary(blockedPlan), /项目1|项目2|项目3/);
activateRun('a'); stopRun('a'); assert.equal(isRunActive('a'), false);
activateRun('b'); stopRun('a'); assert.equal(isRunActive('b'), true); stopRun('b');

// 停止后执行器不写入下一字段；保存确认只认已授权的学校校验弹窗。
const dom = new JSDOM('<input id="f"><input id="f2">');
for (const key of ['document', 'Element', 'Node', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLFormElement', 'HTMLLabelElement', 'HTMLButtonElement', 'HTMLFieldSetElement', 'HTMLLegendElement', 'HTMLTableCellElement', 'Event', 'HTMLElement']) globalThis[key] = key === 'document' ? dom.window.document : dom.window[key];
const stopped = await executeFill([f], response([f]).results, { selected: new Set(['f']), overrides: new Set(), skipNonEmpty: true, adhocValues: new Map(), shouldStop: () => true });
assert.deepEqual(stopped, []); assert.equal(dom.window.document.querySelector('#f').value, '');
dom.window.Element.prototype.getClientRects = () => [{}];
const doc = dom.window.document;
// 截图中的空项目页：识别大项后选定项目，再由插件点击添加。
const projectSections = lookupSection('项目/课题名称').sections;
assert.deepEqual(projectSections, ['project']);
const project = { id: 'synthetic-project', section: 'project', sort_order: 0, label: '合成项目' };
assert.equal(selectPendingRecord([rec, project], new Set(), projectSections).id, project.id);
assert.equal(lookupSection('项目经历').sections[0], 'project');
doc.body.innerHTML = `<form class="el-form">
  <h2>项目/课题名称</h2>
  <label for="project-name">项目/课题名称</label><input id="project-name" required>
  <label for="project-start">项目开始时间</label><input id="project-start" type="date" required>
  <label for="project-end">项目结束时间</label><input id="project-end" type="date">
  <label for="project-role">职务</label><input id="project-role" required>
  <label for="project-description">项目简述</label><textarea id="project-description" required></textarea>
</form>`;
const projectSummary = parseGenericForm(doc, { visibilityCheck: false });
assert.equal(projectSummary.fields.length, 5);
assert.equal(new Set(projectSummary.fields.map((item) => item.groupId)).size, 1);
assert.ok(projectSummary.fields.every((item) => item.section === undefined));
const projectFields = projectSummary.fields.map((item) => ({ ...item, groupId: 'g-form-1', section: 'project' }));
const projectSourceByLabel = {
  '项目/课题名称': 'project.project_name', '项目开始时间': 'project.start_date', '项目结束时间': 'project.end_date',
  职务: 'project.project_role', 项目简述: 'project.project_description',
};
const projectValues = new Map(projectFields.map((item) => [item.fieldId,
  item.label === '项目/课题名称' ? project.label : item.label.includes('时间') ? '2025-12-30' : '合成项目值',
]));
let projectWrites = 0; let projectSaves = 0;
const projectAutonomous = await runAutonomous({
  valid: () => true,
  parse: async () => {
    for (const item of projectFields) {
      const control = doc.querySelector(item.locator.selector);
      if (control) item.current_value = control.value || null;
    }
    return { ...projectSummary, fields: projectFields };
  },
  resolve: async (s) => {
    const identity = suggestIdentityBindings(s.fields, [project], ['project']);
    const taken = new Set(Object.values(identity).map((suggestion) => suggestion.recordId));
    for (const item of s.fields) {
      if (identity[item.groupId]) continue;
      const remaining = suggestRemainingBinding(s.fields.filter((field) => field.groupId === item.groupId), [project], taken, ['project']);
      if (remaining) identity[item.groupId] = remaining;
    }
    const results = s.fields.map((item) => ({
      field_id: item.fieldId, status: 'resolved', confidence: 'high',
      value: { type: 'string', value: projectValues.get(item.fieldId) },
      source: { field_key: projectSourceByLabel[item.label], record_id: project.id, match_method: 'alias', reason: '合成项目规则' },
    }));
    return { response: { profile_revision: 1, expires_at: new Date(Date.now() + 60000).toISOString(), results }, bindings: Object.fromEntries(Object.entries(identity).map(([groupId, suggestion]) => [groupId, suggestion.recordId])), records: [project] };
  },
  execute: async (_summary, _resolved, plan) => {
    projectWrites++;
    const fieldId = plan.selected[0];
    const item = projectFields.find((field) => field.fieldId === fieldId);
    const control = item && doc.querySelector(item.locator.selector);
    if (control) control.value = projectValues.get(fieldId);
    return [{ field_id: fieldId, status: 'filled', verified: true }];
  },
  save: async () => { projectSaves++; },
});
assert.equal(projectAutonomous.state, 'saved');
assert.equal(projectWrites, 5);
assert.equal(projectSaves, 1);
let ambiguousProjectWrites = 0; let ambiguousProjectSaves = 0;
const ambiguousProject = { ...project, id: 'synthetic-project-2', label: '另一个合成项目' };
const ambiguousCandidates = [project, ambiguousProject];
const ambiguousAutonomous = await runAutonomous({
  valid: () => true,
  parse: async () => ({ ...projectSummary, fields: projectFields.map((item) => ({ ...item, current_value: null })) }),
  resolve: async (s) => {
    const identity = suggestIdentityBindings(s.fields, ambiguousCandidates, ['project']);
    const taken = new Set(Object.values(identity).map((suggestion) => suggestion.recordId));
    for (const item of s.fields) {
      if (identity[item.groupId]) continue;
      const remaining = suggestRemainingBinding(s.fields.filter((field) => field.groupId === item.groupId), ambiguousCandidates, taken, ['project']);
      if (remaining) identity[item.groupId] = remaining;
    }
    const results = s.fields.map((item) => ({ field_id: item.fieldId, status: 'resolved', confidence: 'high', value: { type: 'string', value: '合成项目值' },
      source: { field_key: projectSourceByLabel[item.label], record_id: project.id, match_method: 'alias', reason: '合成项目规则' } }));
    return { response: { profile_revision: 1, expires_at: new Date(Date.now() + 60000).toISOString(), results }, bindings: Object.fromEntries(Object.entries(identity).map(([groupId, suggestion]) => [groupId, suggestion.recordId])), records: ambiguousCandidates };
  },
  execute: async () => { ambiguousProjectWrites++; return []; },
  save: async () => { ambiguousProjectSaves++; },
});
assert.equal(ambiguousAutonomous.state, 'blocked');
assert.equal(ambiguousProjectWrites, 0);
assert.equal(ambiguousProjectSaves, 0);
doc.body.innerHTML = '<a id="add-project">添加</a>';
let projectOpened = false;
doc.querySelector('#add-project').addEventListener('click', () => { projectOpened = true; });
findAddEntryButton(doc).click();
assert.equal(projectOpened, true);
doc.body.innerHTML = '<div role="dialog">请确认立即投递<button>确认</button></div>';
assert.equal(findSaveConfirmDialogButton(doc), null);
doc.body.innerHTML = '<div role="dialog">请您确认学校名称是否正确？<button>确认</button></div>';
assert.equal(findSaveConfirmDialogButton(doc)?.textContent, '确认');
doc.body.innerHTML = '<div role="dialog">请确认学校名称是否正确并同意承诺<button>确认</button></div>';
assert.equal(findSaveConfirmDialogButton(doc), null);
// 嵌套弹窗不能共用文案或借用确认按钮，兄弟弹窗也不能互借证据。
for (const html of [
  '<div role="dialog">学校名称是否正确？<div role="dialog">其他确认<button>确认</button></div></div>',
  '<div role="dialog"><button>确认</button><div role="dialog">学校名称是否正确？</div></div>',
  '<div role="dialog">学校名称是否正确？</div><div role="dialog"><button>确认</button></div>',
]) {
  doc.body.innerHTML = html;
  assert.equal(findSaveConfirmDialogButton(doc), null);
}
for (const disabled of ['disabled', 'aria-disabled="true"', 'class="is-disabled"']) {
  doc.body.innerHTML = `<div role="dialog">学校名称是否正确？<button ${disabled}>确认</button></div>`;
  assert.equal(findSaveConfirmDialogButton(doc), null);
}
doc.body.innerHTML = '<div class="el-dialog"><div class="el-message-box">学校名称是否正确？<button id="school-confirm">确认</button></div></div>';
assert.equal(findSaveConfirmDialogButton(doc)?.id, 'school-confirm');
assert.equal(verifySavedCard(['合成父亲 2020年07月01日 核心开发'], { identity: '合成父亲', values: ['2020-07-01', '核心开发'] }), true);
assert.equal(verifySavedCard(['其他人 核心开发', '合成父亲 旧值'], { identity: '合成父亲', values: ['核心开发'] }), false);
assert.equal(verifySavedCard(['合成父亲'], { identity: '合成父亲', values: [] }), false);
let contextValid = true;
activateRun('context', () => contextValid); contextValid = false; assert.equal(isRunActive('context'), false); stopRun('context');

// DOM 集成：一次启动后由解析器发现条件字段、规则决策、原生驱动填写并真实回读。
for (const key of ['Element', 'Node', 'HTMLFormElement', 'HTMLLabelElement', 'HTMLButtonElement', 'HTMLFieldSetElement', 'HTMLLegendElement', 'HTMLTableCellElement']) globalThis[key] = dom.window[key];
globalThis.window = dom.window;
globalThis.location = dom.window.location;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
doc.body.innerHTML = '<form><label for="gate">是否有经历</label><input id="gate" required></form>';
const gate = doc.querySelector('#gate');
gate.addEventListener('input', () => {
  if (gate.value === '是' && !doc.querySelector('#detail')) doc.querySelector('form').insertAdjacentHTML('beforeend', '<label for="detail">自我评价</label><textarea id="detail" required></textarea>');
});
let domSaved = 0;
const domResult = await runAutonomous({
  valid: () => true,
  parse: async () => parseGenericForm(doc, { visibilityCheck: false }),
  resolve: async (s) => ({
    response: { profile_revision: 1, expires_at: new Date(Date.now() + 60000).toISOString(), results: s.fields.map((f) => ({
      field_id: f.fieldId, status: 'resolved', confidence: 'high', value: { type: 'string', value: f.locator.selector === '#gate' ? '是' : '合成评价' },
      source: { field_key: f.locator.selector === '#gate' ? 'work.has_experience' : 'basics.self_evaluation', record_id: null, match_method: 'alias', reason: '合成规则' },
    })) }, bindings: {}, records: [],
  }),
  execute: async (s, resolved, plan) => executeFill(s.fields, resolved.response.results.filter((r) => plan.selected.includes(r.field_id)), {
    selected: new Set(plan.selected), overrides: new Set(plan.overrides), skipNonEmpty: true, adhocValues: new Map(),
  }),
  save: async () => { domSaved++; },
});
assert.equal(domResult.state, 'saved');
assert.equal(domSaved, 1);
assert.equal(doc.querySelector('#gate').value, '是');
assert.equal(doc.querySelector('#detail').value, '合成评价');
assert.equal(domResult.items.length, 2);
console.log('PASS: 自主规则、身份绑定、DOM 条件展开与真实驱动回读、停止、无进展、过期与保存弹窗回归');
