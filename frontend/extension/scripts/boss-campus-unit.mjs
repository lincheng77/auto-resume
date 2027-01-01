import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/adapters/boss-campus-rules.ts'], bundle: true, write: false, platform: 'node', format: 'esm',
});
const {
  BOSS_GROUP_ID, bossFieldKey, bossFormId, bossMonth, bossMonths, bossModuleDefinition,
  bossRecordIssue, matchingBossRecord, bossRegionParts, bossRegionWord, bossSourceMatches, bossWorkTypeCheck, isBossCampusUrl, uniqueBossOption,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

let count = 0;
const run = (name, test) => { test(); count++; console.log(`ok ${count} - ${name}`); };
const record = (id, section, extra = {}) => ({ id, section, label: '示例', sort_order: 0, ...extra });

run('域名及路径须完整命中，查询参数不决定识别', () => {
  assert(isBossCampusUrl(new URL('https://xiaoyuan.zhipin.com/volunteer/index?x=1')));
  for (const url of [
    'http://xiaoyuan.zhipin.com/volunteer/index', 'https://xiaoyuan.zhipin.com.evil.test/volunteer/index',
    'https://xiaoyuan.zhipin.com/volunteer/index/other', 'https://xiaoyuan.zhipin.com/volunteer/preview',
    'https://www.zhipin.com/volunteer/index', 'https://xiaoyuan.zhipin.com:9443/volunteer/index',
  ]) assert.equal(isBossCampusUrl(new URL(url)), false);
  assert.equal(bossFormId('boss:42:opaque'), 42);
  assert.equal(bossFormId('j51:42:opaque'), undefined);
});

run('模块以结构码和标题双重核验，未知模板手填', () => {
  assert.equal(bossModuleDefinition('WORK', '工作／实习经历')?.section, 'work');
  assert.equal(bossModuleDefinition('EDUCATION', '教育经历（意向）'), undefined);
  assert.equal(bossModuleDefinition('ATTACHMENT', '附件'), undefined);
  assert.equal(bossModuleDefinition('group-new', '报名声明'), undefined);
});

run('同样的网页字段按模块各自对应，敏感与含义不确定的字段无规则', () => {
  assert.equal(bossFieldKey('BASE_INFO', 'basics', '＊ 身高（ＣＭ）：'), 'basics.height');
  assert.equal(bossFieldKey('FAMILY', 'family', '出生日期'), 'family.birth_date');
  assert.equal(bossFieldKey('WORK', 'internship', '工作内容'), 'internship.internship_description');
  assert.equal(bossFieldKey('WORK', 'work', '在职时间'), 'work.date_range');
  assert.equal(bossFieldKey('WORK', 'internship', '在职时间'), 'internship.date_range');
  assert.equal(bossFieldKey('WORK', 'education', '公司名称'), undefined);
  assert.equal(bossFieldKey('BASE_INFO', 'basics', '高考前户口所在地'), undefined);
  assert.equal(bossFieldKey('EDUCATION', 'education', '海外工作/学习经历'), undefined);
  assert.equal(bossFieldKey('CERTIFICATE', 'certificates', '证书等级或分数'), undefined);
  assert.equal(bossFieldKey('ENGLISH', 'basics', '英语证书附件'), undefined);
  assert.equal(bossFieldKey('BASE_INFO', 'basics', '真实姓名确认'), undefined);
});

run('年月输入接受日级精度并核验月份、日期和区间顺序', () => {
  assert.equal(bossMonth('2000/2/29'), '2000-02');
  assert.equal(bossMonth('2025-1'), '2025-01');
  assert.equal(bossMonth('1900-02-29'), undefined);
  assert.equal(bossMonth('2024-13-01'), undefined);
  assert.equal(bossMonth('2024'), undefined);
  assert.deepEqual(bossMonths('2018-09-01 ~ 2022-06-15', 2), ['2018-09', '2022-06']);
  assert.deepEqual(bossMonths('2018年9月 至 2022年6月', 2), ['2018-09', '2022-06']);
  assert.equal(bossMonths('2022/06 ~ 2018/09', 2), undefined);
  assert.equal(bossMonths('2022/06 ~ 至今', 2), undefined);
});

run('地区路径只识别明确分段，保留真实末级并拒绝无依据的地域推断', () => {
  assert.deepEqual(bossRegionParts('广东省／佛山市／顺德区'), ['中国', '广东省', '佛山市', '顺德区']);
  assert.deepEqual(bossRegionParts('海外 / 墨西哥'), ['海外', '墨西哥']);
  assert.equal(bossRegionParts('佛山市/顺德区'), undefined);
  assert.equal(bossRegionParts('中国//湖北'), undefined);
  assert.equal(bossRegionParts('海外'), undefined);
  assert.equal(bossRegionWord('广西壮族自治区'), '广西');
  assert.notEqual(bossRegionWord('朝阳区'), bossRegionWord('朝阳市'));
});

run('选择按资料优先级及当栏通用等价，全等歧义停止', () => {
  assert.equal(uniqueBossOption('education.education_level', ['硕士研究生', '本科'], ['本科', '硕士']), 1);
  assert.equal(uniqueBossOption('basics.english_level', ['大学英语六级'], ['CET4', 'CET6']), 1);
  assert.equal(uniqueBossOption('language.exam_type', ['CET-4'], ['CET4']), 0);
  assert.equal(uniqueBossOption('education.education_mode', ['全日制'], ['全日制统分统招']), undefined);
  assert.equal(uniqueBossOption('education.school_name', ['示例大学'], ['示例大学附属学院']), undefined);
  assert.throws(() => uniqueBossOption('education.education_level', ['专科', '本科'], ['专科', '大专', '本科']));
});

run('教育同名用本档案完整别名、学历、同精度日期和唯一性核对', () => {
  const edu = record('e1', 'education', { label: '示例理工大学', school_aliases: ['示例理工学院'],
    education_level: '硕士研究生', start_date: '2020-09-01', end_date: '2023-06-30' });
  const other = { ...edu, id: 'e2', education_level: '本科', start_date: '2016-09-01', end_date: '2020-06-30' };
  const current = { occupied: true, section: 'education', name: '示例理工学院', level: '硕士', start: '2020/09' };
  assert.equal(bossRecordIssue(current, [], edu, [edu, other]), undefined);
  assert.equal(matchingBossRecord(current, [], [other, edu]), edu);
  assert.equal(matchingBossRecord({ ...current, level: '', start: '', end: '' }, [], [edu, other]), undefined);
  assert.equal(matchingBossRecord(current, [current], [edu]), undefined);
  assert.equal(matchingBossRecord({ ...current, start: '2021/09' }, [], [edu]), undefined);
  assert.equal(matchingBossRecord({ occupied: false, section: 'education' }, [], [edu]), undefined);
  assert(bossRecordIssue({ ...current, level: '', start: '' }, [], edu, [edu, other]));
  assert(bossRecordIssue({ ...current, name: '示例理工学院附属机构' }, [], edu, [edu, other]));
  assert(bossRecordIssue({ ...current, start: '2020/08' }, [], edu, [edu, other]));
  assert(bossRecordIssue({ occupied: false, section: 'education' }, [current], edu, [edu, other]));
  assert.equal(bossRecordIssue({ occupied: false, section: 'education' }, [{ ...current, level: '本科' }], edu, [edu, other]), undefined);
});

run('工作类型冲突、无身份占用与家庭同名关系拒绝错误绑定', () => {
  const work = record('w1', 'work', { label: '示例公司' });
  assert.equal(bossWorkTypeCheck('全职', '兼职'), 'conflict');
  assert.equal(bossWorkTypeCheck('兼职', '兼职'), 'matched');
  assert.equal(bossWorkTypeCheck('全职', '劳动合同'), 'unverified');
  assert.equal(bossWorkTypeCheck('兼职'), 'unverified');
  assert(bossRecordIssue({ occupied: false, section: 'internship' }, [], work, [work]));
  assert(bossRecordIssue({ occupied: false, section: 'work' }, [{ occupied: true, section: 'work' }], work, [work]));
  const family = record('f1', 'family', { member_name: '示例姓名', relation: '兄长' });
  const duplicate = { ...family, id: 'f2', relation: '配偶' };
  assert.equal(bossRecordIssue({ occupied: true, section: 'family', name: '示例姓名', relation: '兄长' }, [], family, [family, duplicate]), undefined);
  assert(bossRecordIssue({ occupied: true, section: 'family', name: '示例姓名' }, [], family, [family, duplicate]));
  assert.equal(matchingBossRecord({ occupied: true, section: 'family', name: '示例姓名', relation: '兄长' }, [], [duplicate, family]), family);
});

run('按正式解析协议检查记录来源，禁止错区段、默认记录或待核对结果', () => {
  const page = { fieldId: 'f_0001', label: '在职时间', section: 'internship',
    groupId: BOSS_GROUP_ID, keyCandidates: ['internship.date_range'] };
  const reply = { field_id: 'f_0001', status: 'resolved', value: { type: 'string', value: '2022-02-01 ~ 2022-05-01' },
    source: { field_key: 'internship.date_range', record_id: 'i1', record_slot: null, match_method: 'exact_key', reason: '派生' } };
  assert(bossSourceMatches(page, reply, 'i1'));
  assert.equal(bossSourceMatches(page, reply, 'i2'), false);
  assert.equal(bossSourceMatches(page, reply), false);
  assert.equal(bossSourceMatches(page, { ...reply, requires_confirmation: true }, 'i1'), false);
  assert.equal(bossSourceMatches(page, { ...reply, source: { ...reply.source, field_key: 'work.date_range' } }, 'i1'), false);
  assert.equal(bossSourceMatches(page, { ...reply, source: { ...reply.source, record_slot: 'edu_high_school' } }, 'i1'), false);
  const personal = { fieldId: 'f_0002', section: 'basics', keyCandidates: ['basics.email'] };
  const email = { ...reply, field_id: 'f_0002', source: { ...reply.source, field_key: 'basics.email', record_id: null } };
  assert(bossSourceMatches(personal, email));
  assert.equal(bossSourceMatches(personal, { ...email, source: { ...email.source, record_id: 'w1' } }), false);
});

// 内存中的最小 DOM 子树，不启动网站、浏览器或服务。
const { JSDOM } = await import('jsdom');
const fixtureBundle = await build({
  stdin: { contents: `
    export { admissionEvidence, readAdmissionEvidence } from './src/panel/boss-education';
    export { excerpt, previewRow } from './src/panel/boss-preview';
    export { armBossFill, bossModules, bossSnapshot, checkBossRecord, readBossForm } from './src/adapters/boss-campus';
    export { executeBossFill } from './src/adapters/boss-campus-fill';
  `, resolveDir: process.cwd() },
  bundle: true, write: false, platform: 'node', format: 'esm',
});
const fixtureDir = new URL('../.output/unit/', import.meta.url);
mkdirSync(fixtureDir, { recursive: true });
const fixturePath = new URL('boss-campus-dom.unit.mjs', fixtureDir);
writeFileSync(fixturePath, fixtureBundle.outputFiles[0].text);
const { admissionEvidence, readAdmissionEvidence, excerpt, previewRow, armBossFill, bossModules, bossSnapshot, checkBossRecord, readBossForm, executeBossFill } = await import(fixturePath.href);

const select = value => `<div class="ui-select ui-select-single"><div class="ui-select-selection">${value
  ? `<span class="ui-select-selected-value">${value}</span>` : '<span class="ui-select-placeholder">请选择</span>'}</div></div>`;
const months = (start, end) => `<div class="date-picker-range-wrapper">${[start, end].map(value =>
  `<div class="ui-date-editor-month"><input class="input" readonly value="${value}"></div>`).join('')}</div>`;
const row = (label, control) => `<div class="form-item"><div class="item-label"><span class="label-text required">${label}</span></div>
  <div class="item-content"><div class="field-container"><div class="wrapper">${control}</div></div></div></div>`;
const text = (id, value = '', type = 'text') => `<div class="input-wrap input-wrap-text"><label><input class="input" id="${id}" type="${type}" value="${value}" maxlength="20"></label></div>`;
const item = (key, items) => `<div class="group-part-item" data-case="${key}"><div class="group-part-item-content">${items.join('')}</div></div>`;
const module = (id, title, items) => `<section id="${id}" class="group-part-container"><div class="group-part-title"><span class="label-text">${title}</span></div>${items.join('')}</section>`;
const workItem = (key, date) => item(key, [
  row('公司名称', text(`${key}-company`, '浮丘工坊')),
  row('在职时间', months(date, date)),
  row('职位名称', text(`${key}-role`)),
  row('工作类型', select('实习')),
  row('工作内容', `<label><textarea class="input" id="${key}-details"></textarea></label>`),
]);
const web = new JSDOM(`<div class="resume-template"><div class="main-container"><form class="ui-form"><div class="render-map-container">
  ${module('BASE_INFO', '个人基本信息', [item('person', [
    row('真实姓名', text('person-name')),
    row('性别', select('')),
    row('特长', text('password-control', '', 'password')),
    row('健康状况', '<div hidden><input class="input" type="text"></div>'),
  ])])}
  ${module('WORK', '工作/实习经历', [workItem('first', '2011/04'), workItem('second', '2014/12')])}
  ${module('group-unknown', '报名声明', [item('decl', [row('真实姓名', text('statement'))])])}
  </div><button type="submit">下一步</button></form></div></div>`, { url: 'https://xiaoyuan.zhipin.com/volunteer/index?unit=separate' });
const win = web.window;
const doc = win.document;
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Event']) globalThis[key] = win[key];
win.Element.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [this.getBoundingClientRect()]; };
let submits = 0;
doc.querySelector('form').addEventListener('submit', event => { submits++; event.preventDefault(); });
const site = bossModules(doc);
const personal = site.find(module => module.title === '个人基本信息');
const work = site.find(module => module.title === '工作/实习经历');
const first = work.entries[0].id;
const second = work.entries[1].id;
const value = id => doc.getElementById(id).value;
const field = (snapshot, label) => snapshot.summary.fields.find(field => field.label === label);

run('限字草稿按完整分句处理，不截断数字、首句和代理对', () => {
  assert.equal(excerpt('设计。编目。翻译。', 6), '设计。编目。');
  assert.equal(excerpt('策划12场讲座。另有作品。', 4), '策划12场讲座。另有作品。');
  assert.equal(excerpt('💡创作；展览活动', 5), '💡创作；');
  assert.equal(excerpt('报告内容没有分隔', 3), '报告内容没有分隔');
  assert.equal(excerpt('首行\n第二行资料', 4), '首行');
});

run('条件日期、独立地区、社团和已有上传需同时依据控件与条目判断', () => {
  const content = doc.querySelector('#BASE_INFO .group-part-item-content');
  const holder = doc.createElement('div');
  const region = value => '<div class="ui-cascader2"><input class="input" readonly value="' + value + '"></div>';
  holder.innerHTML = [
    row('政治面貌', select('共青团员')),
    row('入党／团时间', '<div class="ui-date-editor-month"><input class="input" readonly></div>'),
    row('高考前户籍所在地', region('甲省/乙市/丙区')), row('出生地', region('')),
    row('社团活动', '<textarea class="input" maxlength="24"></textarea>'),
    row('在岗主要任务', '<textarea class="input"></textarea>'),
    row('联系地址及介绍', '<textarea class="input"></textarea>'),
    row('证件照片', '<div class="file-upload"><div class="preview-img-container"><img class="preview-img" src="local.jpg"></div></div>'),
    row('补充附件', '<input type="file">'), row('其他区域', region('甲市')),
  ].join('');
  content.append(holder);
  try {
    const read = () => readBossForm(doc, personal.entries[0].id);
    const original = read();
    assert.deepEqual(field(original, '入党/团时间').keyCandidates, ['basics.league_join_date']);
    assert.deepEqual(field(original, '出生地').keyCandidates, ['basics.birth_region']);
    assert.deepEqual(field(original, '高考前户籍所在地').keyCandidates, ['basics.pre_exam_hukou_region']);
    assert.ok(field(original, '高考前户籍所在地').current_value);
    assert.equal(field(original, '社团活动').section, 'basics');
    assert.equal(field(original, '社团活动').groupId, undefined);
    assert.deepEqual(field(original, '社团活动').keyCandidates, ['basics.club_activities_summary']);
    assert.equal(field(original, '社团活动').control.constraints.maxlength, 24);
    assert.deepEqual(field(original, '在岗主要任务').keyCandidates, []);
    assert.equal(field(original, '联系地址及介绍'), undefined);
    const manual = original.summary.bossCampus.manual.map(f => f.label);
    assert.ok(manual.includes('补充附件') && !manual.includes('证件照片') && !manual.includes('其他区域'));
    holder.querySelector('.ui-select-selected-value').textContent = '中共预备党员';
    const changed = read();
    assert.deepEqual(field(changed, '入党/团时间').keyCandidates, ['basics.party_join_date']);
    assert.notEqual(changed.summary.formRevision, original.summary.formRevision);
    holder.querySelector('.ui-select-selected-value').textContent = '群众';
    assert.equal(field(read(), '入党/团时间'), undefined);
    const beforeLengthChange = read().summary.formRevision;
    holder.querySelector('textarea').maxLength = 19;
    assert.notEqual(read().summary.formRevision, beforeLengthChange);
  } finally { holder.remove(); }
});

run('社团活动仅接收个人汇总，错绑、已有值、无上限及编辑后清空均独立核对', () => {
  const field = { fieldId: 'f_club', label: '社团活动', section: 'basics', current_value: null,
    keyCandidates: ['basics.club_activities_summary'], control: { type: 'textarea' } };
  const item = { field_id: field.fieldId, status: 'resolved', confidence: 'high',
    source: { field_key: field.keyCandidates[0], match_method: 'exact_key', record_id: null },
    value: { type: 'string', value: '甲社团：交流研讨\\n乙社团：户外活动' } };
  const row = previewRow(field, item);
  assert.ok(row.ready && row.editable && row.clubSummary && !row.defaultSelected);
  assert.equal(row.draft, item.value.value);
  assert.ok(!previewRow(field, item, undefined, '  ').ready);
  assert.ok(!previewRow(field, { ...item, source: { ...item.source, record_id: 'first' } }).ready);
  assert.ok(!previewRow(field, { ...item, source: { ...item.source, field_key: 'campus.content' } }).ready);
  assert.ok(!previewRow({ ...field, current_value: item.value.value }, item).ready);
  const old = previewRow({ ...field, current_value: '旧内容' }, item);
  assert.ok(old.override && old.editable && !old.defaultSelected);
});

run('超长汇总保留各条完整开头，兼容多行正文与 UTF-16 字数限制', () => {
  const field = { fieldId: 'activity', label: '社团活动', section: 'basics', current_value: null,
    keyCandidates: ['basics.club_activities_summary'], control: { type: 'textarea', constraints: { maxlength: 200 } } };
  const parts = ['海洋社：筹备船模展。\n' + '组织公开课。'.repeat(40), '舞蹈社：参与巡演。\n' + '参加排练。'.repeat(48)];
  const full = parts.join('\n');
  assert.equal(full.length, 502);
  const item = { field_id: field.fieldId, status: 'resolved', confidence: 'high',
    source: { field_key: field.keyCandidates[0], match_method: 'exact_key', record_id: null },
    value: { type: 'string', value: full },
    shortening: { limit: 200, providers: ['local'], part_lengths: parts.map(p => p.length) } };
  const row = previewRow(field, item);
  assert.ok(row.draft.length <= 200 && row.ready && !row.defaultSelected);
  assert.ok(row.draft.includes('海洋社：筹备船模展。') && row.draft.includes('舞蹈社：参与巡演。'));
  assert.equal(row.text, full);
  assert.ok(!previewRow(field, item, undefined, '💡'.repeat(101)).ready);
  assert.ok(previewRow(field, item, undefined, '💡'.repeat(100)).ready);
  assert.equal(previewRow(field, { ...item, shortening: { ...item.shortening, part_lengths: [3, 4] } }).draft, full);
  const old = previewRow(field, { ...item, shortening: undefined });
  assert.ok(old.ready && old.draft.includes('舞蹈社'));
});

run('BOSS DOM 识别 label 内原生输入、单选和双年月，略过隐藏及未知模块', () => {
  assert.equal(site.length, 3);
  assert.equal(site.find(module => module.title === '报名声明').section, undefined);
  assert.equal(work.entries.length, 2);
  assert.notEqual(first, second);
  const sign = readBossForm(doc, personal.entries[0].id);
  assert.equal(field(sign, '真实姓名').control.type, 'text');
  assert.equal(field(sign, '真实姓名').control.required, true);
  assert.equal(field(sign, '性别').control.type, 'panel_select');
  assert.equal(field(sign, '特长'), undefined);
  assert.equal(field(sign, '健康状况'), undefined);
  const existing = readBossForm(doc, first);
  const range = field(existing, '在职时间');
  assert.equal(range.control.type, 'date_panel');
  assert.equal(range.current_value, '2011/04 ~ 2011/04');
  assert.equal(existing.controls.get(range.fieldId).kind, 'range');
  assert.equal(existing.controls.get(range.fieldId).nodes.length, 2);
  assert.equal(field(existing, '公司名称').groupId, BOSS_GROUP_ID);
  assert.equal(field(existing, '公司名称').keyCandidates[0], 'internship.company_name');
  assert.equal(field(readBossForm(doc, second), '在职时间').current_value, '2014/12 ~ 2014/12');
});

function payload(snap, sessionId, fields) {
  const values = Object.fromEntries(Object.entries(fields).map(([label, value]) =>
    [field(snap, label).fieldId, { type: 'string', value }]));
  return { session_id: sessionId, form_revision: snap.summary.formRevision, selected: Object.keys(values), values, overrides: [] };
}

{
  const person = personal.entries[0].id;
  const group = doc.querySelector('#BASE_INFO .group-part-item-content');
  const holder = doc.createElement('div');
  holder.innerHTML = row('社团活动', '<label><textarea class="input" maxlength="120"></textarea></label>') +
    row('婚姻状况', select('').replace('class="ui-select-selection"', 'class="ui-select-selection" tabindex="0"'));
  group.append(holder);
  const area = holder.querySelector('textarea');
  const button = holder.querySelector('.ui-select-selection');
  const widget = button.parentElement;
  const issue = async (id, entries) => {
    const snap = bossSnapshot(doc, person);
    const cmd = payload(snap, id, entries);
    armBossFill(doc, cmd.session_id, cmd.form_revision, snap.snapshot);
    return executeBossFill(doc, person, cmd);
  };
  const events = [];
  const accepted = [];
  let pending;
  let saves = 0;
  // 显示值立即更新，模拟网页延迟处理失焦。过快切换会覆盖上一个待处理字段。
  function accept(name) {
    clearTimeout(pending);
    pending = setTimeout(() => { saves++; accepted.push(name); }, 220);
  }
  let editing = false;
  let changed = false;
  area.onfocus = () => { editing = true; events.push('focus'); };
  area.oninput = () => {
    changed = editing && doc.activeElement === area;
    events.push('input');
  };
  area.onblur = () => {
    editing = false;
    events.push('blur');
    if (changed) accept('text');
  };
  button.onfocus = () => events.push('select-focus');
  button.onblur = () => {
    events.push('select-blur');
    if (!widget.classList.contains('ui-select-visible') && button.querySelector('.ui-select-selected-value')) accept('option');
  };
  let clicks = 0;
  button.scrollIntoView = () => {};
  button.onclick = () => {
    widget.classList.add('ui-select-visible');
    const menu = doc.createElement('div');
    menu.className = 'ui-select-dropdown ui-select-dropdown-transfer resume-field-select';
    menu.innerHTML = '<ul class="ui-dropdown-list"><li class="ui-select-item">已婚</li><li class="ui-select-item">未婚</li></ul>';
    for (const option of menu.querySelectorAll('li')) option.onclick = () => {
      clicks++;
      button.innerHTML = '<span class="ui-select-selected-value">' + option.textContent + '</span>';
      widget.classList.remove('ui-select-visible');
      menu.remove();
    };
    doc.body.append(menu);
  };
  // 未聚焦窗口也可能声称 activeElement 已改变，但页面监听器没有收到任何事件。
  area.focus = () => { Object.defineProperty(doc, 'activeElement', { configurable: true, value: area }); };
  const unfocused = await issue('inactive-document', { 社团活动: '预备活动。', 婚姻状况: '未婚' });
  delete doc.activeElement;
  delete area.focus;
  run('浏览器只变更活动元素却没有派发聚焦时拒绝写入', () => {
    assert.deepEqual(unfocused.map(r => r.status), ['failed', 'stale']);
    assert.match(unfocused[0].reason, /聚焦/);
    assert.equal(area.value, '');
    assert.equal(clicks, 0);
    assert.deepEqual(events, []);
  });
  const report = await issue('commit-both', { 社团活动: '组织图书交流会。', 婚姻状况: '已婚' });
  run('输入与下拉都要完成聚焦、写入、失焦，等待两次延迟处理互不覆盖', () => {
    assert.deepEqual(report.map(i => i.status), ['filled', 'filled'], JSON.stringify(report));
    assert.deepEqual(events, ['focus','input','blur','select-focus','select-blur']);
    assert.deepEqual(accepted, ['text', 'option']);
    assert.equal(clicks, 1);
    assert.equal(saves, 2);
    assert.equal(submits, 0);
  });
  area.value = '';
  area.onblur = () => setTimeout(() => { area.value = ''; }, 150);
  const rolled = await issue('delayed-rejection', { 社团活动: '协助编排志愿活动。', 真实姓名: '不得继续' });
  run('控件失焦后延迟回退，后续字段保持空白', () => {
    assert.deepEqual(rolled.map(i => i.status), ['failed', 'stale'], JSON.stringify(rolled));
    assert.equal(value('person-name'), '');
  });
  area.value = '';
  area.onblur = () => { area.setAttribute('aria-invalid', 'true'); };
  const invalid = await issue('aria-invalid', { 社团活动: '资料整理。' });
  run('网页显示非空但仍标记无效时不能报成功', () => {
    assert.equal(invalid[0].status, 'failed');
    assert.match(invalid[0].reason, /校验/);
  });
  area.removeAttribute('aria-invalid');
  area.value = '';
  area.onfocus = () => { area.value = '聚焦时网页联动带入'; };
  const drift = await issue('focus-drift', { 社团活动: '不要覆盖' });
  run('聚焦后原值变化时禁止写入', () => {
    assert.equal(drift[0].status, 'failed');
    assert.equal(area.value, '聚焦时网页联动带入');
    assert.equal(submits, 0);
  });
  area.value = '';
  area.onfocus = area.onblur = null;
  button.innerHTML = '<span class="ui-select-placeholder">请选择</span>';
  button.onblur = () => setTimeout(() => {
    button.closest('.form-item').classList.add('form-item-error');
  }, 150);
  const rejected = await issue('choice-rejected', { 婚姻状况: '未婚', 社团活动: '不应写入' });
  run('下拉回显正确但后续本行出现错误时停止，不重复点击', () => {
    assert.deepEqual(rejected.map(r => r.status), ['failed','stale'], JSON.stringify(rejected));
    assert.equal(clicks, 2);
    assert.equal(area.value, '');
    assert.equal(submits, 0);
  });
  button.closest('.form-item').classList.remove('form-item-error');
  button.innerHTML = '<span class="ui-select-placeholder">请选择</span>';
  button.onblur = () => { area.value = ''; };
  const linked = await issue('later-reset', { 社团活动: '排练演出。', 婚姻状况: '已婚', 真实姓名: '不应写入' });
  run('后续选择导致前一项被网页清空，修正报告并停止，不重放写入', () => {
    assert.deepEqual(linked.map(r => r.status), ['failed','filled','stale'], JSON.stringify(linked));
    assert.equal(linked[0].verified, false);
    assert.equal(value('person-name'), '');
    assert.equal(clicks, 3);
    assert.equal(submits, 0);
  });
  area.blur = () => {};
  const stuck = await issue('no-blur', { 社团活动: '编写讲义。' });
  delete area.blur;
  area.blur();
  run('控件失焦没有生效时，显示值正确也不能报成功', () => {
    assert.equal(stuck[0].verified, false);
    assert.equal(stuck[0].status, 'failed');
    assert.match(stuck[0].reason, /失焦/);
  });
  holder.remove();
}

{
  const snap = bossSnapshot(doc, first);
  const command = payload(snap, 'dom-unit-one', { 公司名称: '不可覆盖', 职位名称: '装帧助理' });
  armBossFill(doc, command.session_id, command.form_revision, snap.snapshot);
  const report = await executeBossFill(doc, first, command);
  run('BOSS 单条执行仅填空字段，保护已有值与同名相邻条目', () => {
    assert.deepEqual(report.map(row => row.status), ['skipped', 'filled'], JSON.stringify(report));
    assert.equal(report[1].verified, true);
    assert.equal(value('first-company'), '浮丘工坊');
    assert.equal(value('first-role'), '装帧助理');
    assert.equal(value('second-role'), '');
    assert.equal(value('statement'), '');
    assert.equal(submits, 0);
  });
}

{
  const snap = bossSnapshot(doc, first);
  const command = payload(snap, 'dom-unit-two', { 工作内容: '此次确认已过期' });
  armBossFill(doc, command.session_id, command.form_revision, snap.snapshot);
  await assert.rejects(executeBossFill(doc, second, command), /方案已变化/);
  const original = doc.getElementById('first-details');
  original.replaceWith(original.cloneNode());
  await assert.rejects(executeBossFill(doc, first, command), /方案已变化/);
  run('BOSS 相邻相同标签与同位置替换控件不能沿用旧方案', () => {
    assert.equal(value('first-details'), '');
    assert.equal(value('second-details'), '');
  });
}

{
  const snap = bossSnapshot(doc, second);
  const command = payload(snap, 'dom-unit-three', { 职位名称: '展陈助理', 工作内容: '离线回归短句' });
  armBossFill(doc, command.session_id, command.form_revision, snap.snapshot);
  const secondRole = doc.getElementById('second-role');
  const secondDetails = doc.getElementById('second-details');
  secondRole.addEventListener('input', () => secondDetails.replaceWith(secondDetails.cloneNode()), { once: true });
  const report = await executeBossFill(doc, second, command);
  run('当单字段事件替换后续控件时立即停止并保留本轮状态', () => {
    assert.deepEqual(report.map(row => row.status), ['stale', 'stale'], JSON.stringify(report));
    assert.equal(value('second-details'), '');
    assert.equal(value('first-role'), '装帧助理');
    assert.equal(submits, 0);
  });
}


{
  const root = doc.querySelector('.render-map-container');
  root.insertAdjacentHTML('beforeend', module('EDUCATION', '教育经历', [item('school-a', [
    row('学校名称', text('college', '合成学院')), row('学位', select('无')),
    row('主修课程', '<textarea class="input" id="course">保留旧课</textarea>'),
  ]), item('school-b', [row('学校名称', text('other-school','远景学院')), row('学位', select('无'))])]));
  const school = bossModules(doc).find(m => m.title === '教育经历').entries[0].id;
  const snap = () => bossSnapshot(doc, school);
  const d = field(snap(), '学位');
  const course = field(snap(), '主修课程');
  const proposed = { field_id: d.fieldId, status: 'resolved', value: { type: 'string', value: '学士' },
    confidence: 'high', source: { field_key: 'education.degree', record_id: 'e', match_method: 'exact_key' } };
  const compare = (raw, overrides = {}) => previewRow({ ...d, current_value: raw }, { ...proposed, ...overrides }, 'e');
  run('已绑定学位冲突默认选中，同义值、错绑、缺值、低信任和多候选不默认改写', () => {
    for (const old of ['无','硕士','博士学位']) assert.equal(compare(old).defaultOverride, true);
    assert.equal(compare('学士学位').same, true);
    assert.equal(compare('学士').ready, false);
    assert.equal(compare(null).override, false);
    assert.equal(compare(null).defaultSelected, true);
    for (const fieldKey of ['education.education_mode', 'education.courses']) {
      const field = { ...(fieldKey.endsWith('courses') ? course : d), current_value: null, keyCandidates: [fieldKey] };
      const response = { ...proposed, field_id: field.fieldId, value: { type: 'string', value: fieldKey.endsWith('courses') ? '管理学' : '函授' },
        source: { ...proposed.source, field_key: fieldKey } };
      const row = (patch = {}, options = {}) => previewRow({ ...field, ...patch }, { ...response, ...options }, 'e');
      assert.equal(row().defaultSelected, true);
      assert.equal(row({ current_value: '旧值' }).defaultOverride, true);
      assert.equal(row({ current_value: response.value.value }).defaultSelected, false);
      assert.equal(row({}, { confidence: 'low' }).defaultSelected, false);
      assert.equal(row({}, { source: { ...response.source, match_method: 'semantic' } }).defaultSelected, false);
      assert.equal(row({}, { requires_confirmation: true }).defaultSelected, false);
      assert.equal(row({}, { source: { ...response.source, record_id: 'another' } }).defaultSelected, false);
      assert.equal(row({}, { value: { type: 'string', value: '候选一|候选二' } }).defaultSelected, false);
    }
    assert.equal(compare('无',{ status: 'missing', value: null }).ready, false);
    assert.equal(compare('无',{ requires_confirmation: true }).ready, false);
    assert.equal(compare('无',{ value: { type: 'string', value: '学士|硕士' } }).defaultOverride, false);
    assert.equal(previewRow(d, proposed, 'another').ready, false);
    assert.equal(previewRow(d, { ...proposed, source: { ...proposed.source, field_key: 'education.education_level' } }, 'e').ready, false);
  });
  const degreeLabel = doc.querySelector('[data-case=school-a] .ui-select-selected-value');
  const widget = degreeLabel.closest('.ui-select');
  const trigger = widget.querySelector('.ui-select-selection');
  win.HTMLElement.prototype.scrollIntoView = () => {};
  let options = ['无', '学士学位', '硕士'];
  let clicks = 0;
  trigger.onclick = () => {
    widget.classList.add('ui-select-visible');
    const menu = doc.createElement('div');
    menu.className = 'ui-select-dropdown ui-select-dropdown-transfer resume-field-select';
    menu.innerHTML = '<ul class="ui-dropdown-list">' + options.map(o => '<li class="ui-select-item">' + o + '</li>').join('') + '</ul>';
    const close = () => { menu.remove(); widget.classList.remove('ui-select-visible'); };
    menu.querySelectorAll('li').forEach(el => { el.onclick = () => {
      degreeLabel.textContent = el.textContent;
      clicks++; close();
    }; });
    root.querySelector('#EDUCATION .group-part-title .label-text').onclick = close;
    doc.body.append(menu);
  };
  const authorize = (session, values) => {
    const live = snap();
    const cmd = payload(live, session, values);
    cmd.overrides = cmd.selected.slice();
    armBossFill(doc, session, cmd.form_revision, live.snapshot, cmd.values);
    return cmd;
  };
  const noConsent = payload(snap(), 'no-approval', { 学位: '学士' });
  noConsent.overrides = [d.fieldId];
  armBossFill(doc, noConsent.session_id, noConsent.form_revision, snap().snapshot);
  await assert.rejects(executeBossFill(doc, school, noConsent), /方案已变化/);
  const changed = authorize('tampered', { 学位: '学士' });
  changed.values[d.fieldId].value = '博士';
  await assert.rejects(executeBossFill(doc, school, changed), /方案已变化/);
  const old = authorize('old', { 学位: '学士' });
  degreeLabel.textContent = '硕士';
  await assert.rejects(executeBossFill(doc, school, old), /方案已变化/);
  assert.equal(clicks, 0);
  degreeLabel.textContent = '无';
  const approved = authorize('accepted', { 学位: '学士', 主修课程: '统计与概率' });
  const report = await executeBossFill(doc, school, approved);
  run('实际点击唯一学位选项并回读，原生文本覆盖只作用于已确认的同一条目', () => {
    assert.deepEqual(report.map(i => i.status), ['filled','filled'],JSON.stringify(report));
    assert.equal(degreeLabel.textContent,'学士学位');
    assert.equal(doc.querySelector('[data-case=school-b] .ui-select-selected-value').textContent, '无');
    assert.equal(value('course'),'统计与概率');
    assert.equal(clicks, 1);
    assert.equal(submits, 0);
  });
  await assert.rejects(executeBossFill(doc, school, approved), /方案已变化/);
  options = ['硕士学位', '硕士'];
  const ambiguous = await executeBossFill(doc, school, authorize('ambiguous', { 学位: '硕士' }));
  assert.equal(ambiguous[0].status, 'failed');
  assert.equal(clicks, 1);
  const linked = authorize('linked', { 主修课程: '会计', 学位: '硕士' });
  doc.getElementById('course').addEventListener('input', () => { degreeLabel.textContent = '博士'; }, { once: true });
  const linkedReport = await executeBossFill(doc, school, linked);
  run('重复选项不点，联动修改学位后停止，已用过或未经确认的覆盖不能执行', () => {
    assert.deepEqual(linkedReport.map(i => i.status), ['filled','stale'], JSON.stringify(linkedReport));
    assert.equal(degreeLabel.textContent, '博士');
    assert.equal(clicks, 1);
    assert.equal(submits, 0);
  });

  // 复用同一个网站单选控件，切换到另一个教育字段后重新生成整张表的方案。
  const modeLabel = [...doc.querySelectorAll('[data-case=school-a] .label-text')].find(el => el.textContent === '学位');
  modeLabel.textContent = '受教育类型';
  degreeLabel.textContent = '非全日制';
  const mode = field(snap(), '受教育类型');
  const checks = admissionEvidence(snap().summary, 'e');
  const evidence = (f, v) => ({ ...proposed, field_id: f.fieldId, value: { type: typeof v, value: v },
    source: { ...proposed.source, field_key: f.keyCandidates[0] } });
  const missing = f => ({ field_id: f.fieldId, status: 'missing', value: null });
  const unified = evidence(checks[1], true);
  const admitted = evidence(checks[0], '统招');
  const supported = (a, b) => readAdmissionEvidence({ results: [a, b] }, checks, 'e');
  run('受教育类型核对同条招生信息，缺失、疑义、反证和其他记录不能补出统招', () => {
    assert.equal(checks.length, 2);
    assert.deepEqual(admissionEvidence(snap().summary), []);
    assert.equal(supported(missing(checks[0]), missing(checks[1])), false);
    assert.equal(supported(admitted, missing(checks[1])), true);
    assert.equal(supported(missing(checks[0]), unified), true);
    assert.equal(supported(evidence(checks[0], '单招'), unified), false);
    assert.equal(supported(admitted, evidence(checks[1], false)), false);
    assert.equal(supported(admitted, { ...unified, requires_confirmation: true }), false);
    assert.equal(supported(admitted, { ...unified, source: { ...unified.source, record_id: 'other' } }), false);
    assert.equal(supported({ ...admitted, confidence: 'low' }, unified), false);
    assert.equal(supported({ ...admitted, status: 'ambiguous' }, unified), false);
    assert.equal(previewRow(mode, evidence(mode, '全日制'), 'e').modeOptions.length, 0);
    assert.equal(previewRow(mode, evidence(mode, '非全日制'), 'e', undefined, [], true).modeOptions.length, 0);
  });
  run('招生类别按独立候选核验，顺序、留白和重复不改变事实，非定向本身不能证明统招', () => {
    const category = text => evidence(checks[0], text);
    const absent = missing(checks[1]);
    assert.equal(supported(category('非定向 | 统招'), unified), true);
    assert.equal(supported(category('统招|非定向'), absent), true);
    assert.equal(supported(category('统招|统招'), absent), true);
    assert.equal(supported(category('非定向'), unified), true);
    assert.equal(supported(category('非定向'), absent), false);
    for (const other of ['定向', '单招', '非统招', '待确认', '专升本']) {
      assert.equal(supported(category(other + '|统招'), unified), false);
      assert.equal(supported(category('统招|' + other), absent), false);
    }
    assert.equal(supported(category('统招|非定向'), evidence(checks[1], false)), false);
    assert.equal(supported(admitted, { ...absent, missing_cause: 'incompatible' }), false);
    assert.equal(supported({ ...category('统招|非定向'), requires_confirmation: true }, unified), false);
    assert.equal(supported(category('非定向'), { ...unified, source: { ...unified.source, record_id: 'x' } }), false);
  });
  options = ['其他', '全日制统分统招', '非全日制'];
  const preview = previewRow(mode, evidence(mode, '全日制'), 'e', undefined, [], supported(admitted, unified));
  const combined = await executeBossFill(doc, school, authorize('combined', { 受教育类型: preview.modeOptions.join('|') }));
  run('受教育类型唯一合并选项点击回读后不再预选，保留另一条教育记录', () => {
    assert.equal(preview.defaultSelected, true);
    assert.equal(combined[0].status, 'filled');
    assert.equal(degreeLabel.textContent, '全日制统分统招');
    const same = previewRow(field(snap(), '受教育类型'), evidence(mode, '全日制'), 'e', undefined, [], true);
    assert.equal(same.same, true);
    assert.equal(same.defaultSelected, false);
    assert.equal(doc.querySelector('[data-case=school-b] .ui-select-selected-value').textContent, '无');
    assert.equal(submits, 0);
  });

  const clicksBefore = clicks;
  options = ['非全日制', '全日制统招'];
  const unavailable = await executeBossFill(doc, school, authorize('no-mode-choice', {
    受教育类型: '全日制', 主修课程: '材料力学',
  }));
  run('只有学习方式而没有所需合并证据时不猜测，安全收起且表单不变后继续已确认课程', () => {
    assert.deepEqual(unavailable.map(r => r.status), ['skipped', 'filled']);
    assert.match(unavailable[0].reason, /招生类别|是否统招/);
    assert.equal(clicks, clicksBefore);
    assert.equal(degreeLabel.textContent, '全日制统分统招');
    assert.equal(value('course'), '材料力学');
    assert.equal(doc.querySelector('.ui-select-dropdown'), null);
    assert.equal(submits, 0);
  });
  options = ['函授', '函授'];
  const duplicates = await executeBossFill(doc, school, authorize('duplicate-mode', {
    受教育类型: '函授', 主修课程: '数据结构',
  }));
  options = ['定向'];
  trigger.addEventListener('click', () => { degreeLabel.textContent = '其他'; }, { once: true });
  const drift = await executeBossFill(doc, school, authorize('changing-mode', {
    受教育类型: '函授', 主修课程: '大学物理',
  }));
  run('选项歧义或打开期间原值变化仍中止，不能借无匹配继续覆盖', () => {
    assert.deepEqual(duplicates.map(r => r.status), ['failed', 'stale']);
    assert.deepEqual(drift.map(r => r.status), ['stale', 'stale']);
    assert.equal(value('course'), '材料力学');
    assert.equal(clicks, clicksBefore);
    assert.equal(submits, 0);
  });
}
{
  const root = doc.querySelector('.render-map-container');
  const company = '滨河测绘中心';
  const w = record('fw', 'work', { label: company, start_date: '2018-03-21', end_date: '2020-01-31' });
  const i = record('fi', 'internship', { label: company, start_date: '2017-07-03', end_date: '2017-08-24' });
  const all = [i, record('fp', 'project', { label: company }), w];
  const experience = (name, start, end) => item(name, [
    row('公司名称', text(name, company)), row('在职时间', months(start, end)),
    row('工作类型', select('')), row('工作内容', '<textarea class="input" id="' + name + '-body"></textarea>'),
  ]);
  doc.getElementById('WORK').outerHTML = module('WORK', '工作/实习经历', [
    experience('early', '2017/07', '2017/08'), experience('later', '2018/03', '2020/01'),
  ]);
  const entries = () => bossModules(doc).find(m => m.title === '工作/实习经历').entries;
  const [early, later] = entries();
  run('工作类型留空时跨工作、实习按公司与日期唯一绑定，同名同月不推断', () => {
    assert.equal(matchingBossRecord(early.identity, [later.identity], all), i);
    assert.equal(matchingBossRecord(later.identity, [early.identity], all), w);
    assert.equal(matchingBossRecord(early.identity, [], [i, {...w, start_date:i.start_date, end_date:i.end_date}]), undefined);
    assert.equal(matchingBossRecord({...later.identity, start:'', end:''}, [], all), undefined);
    assert.equal(matchingBossRecord(early.identity, [early.identity], all), undefined);
    assert.throws(() => checkBossRecord(doc, early.id, w, all));
    checkBossRecord(doc, later.id, w, all);
    assert.throws(() => readBossForm(doc, early.id));
    assert.equal(field(readBossForm(doc, early.id, 'internship'), '工作类型').keyCandidates[0], 'internship.employment_type');
    assert.equal(field(readBossForm(doc, later.id, 'work'), '工作内容').keyCandidates[0], 'work.work_description');
  });
  const widget = doc.querySelector('[data-case=early] .ui-select');
  const trigger = widget.querySelector('.ui-select-selection');
  const snap = bossSnapshot(doc, early.id, 'internship');
  const cmd = payload(snap, 'typed', { 工作类型: '实习', 工作内容: '整理地形图' });
  const arm = () => armBossFill(doc, cmd.session_id, cmd.form_revision, snap.snapshot, {}, 'internship', cmd.values);
  let clicks = 0;
  trigger.onclick = () => {
    widget.classList.add('ui-select-visible');
    const menu = doc.createElement('div');
    menu.className = 'ui-select-dropdown ui-select-dropdown-transfer resume-field-select';
    menu.innerHTML = '<ul class="ui-dropdown-list"><li class="ui-select-item">兼职</li><li class="ui-select-item">实习</li></ul>';
    for (const option of menu.querySelectorAll('li')) option.onclick = () => {
      trigger.innerHTML = '<span class="ui-select-selected-value">' + option.textContent + '</span>';
      clicks++; menu.remove(); widget.classList.remove('ui-select-visible');
    };
    doc.body.append(menu);
  };
  arm();
  const altered = structuredClone(cmd);
  altered.values[altered.selected[0]].value = '兼职';
  await assert.rejects(executeBossFill(doc, early.id, altered));
  assert.equal(clicks, 0);
  arm();
  const report = await executeBossFill(doc, early.id, cmd);
  run('确认后选择类型并回读，后续描述沿用实习区段，其他条目保持原状', () => {
    assert.deepEqual(report.map(r => r.status), ['filled','filled'], JSON.stringify(report));
    assert.equal(clicks, 1);
    assert.equal(entries()[0].section, 'internship');
    assert.equal(value('early-body'), '整理地形图');
    assert.equal(value('later-body'), '');
    assert.equal(entries()[1].section, undefined);
    assert.equal(submits, 0);
  });
  const blank = bossSnapshot(doc, later.id, 'work');
  const late = payload(blank, 'drift', { 工作内容: '不应填写' });
  armBossFill(doc, late.session_id, late.form_revision, blank.snapshot, {}, 'work', late.values);
  const other = doc.querySelector('[data-case=later] .ui-select-selection');
  other.innerHTML = '<span class="ui-select-selected-value">实习</span>';
  await assert.rejects(executeBossFill(doc, later.id, late));
  other.firstChild.textContent = '其他';
  run('工作类型变更或未知时阻止沿用旧方案', () => {
    assert.equal(value('later-body'), '');
    assert.throws(() => readBossForm(doc, later.id, 'work'));
    assert.equal(matchingBossRecord(entries()[1].identity, [], all), undefined);
  });
  root.querySelector('#EDUCATION').outerHTML = module('EDUCATION', '教育经历', [
    item('one', [row('海外工作／学习经历', '<textarea class="input" maxlength="70"></textarea>')]),
    item('two', [row('境外工作或学习经历', '<textarea class="input"></textarea>')]),
    item('three', [row('海外工作/学习经历', select('')), row('是否有海外学习经历', select(''))]),
  ]);
  const edu = bossModules(doc).find(m => m.title === '教育经历').entries;
  run('海外工作与学习说明只适配教育多行文本，不能代替留学或工作布尔题', () => {
    for (const e of edu.slice(0, 2)) {
      const parsed = readBossForm(doc, e.id).summary.fields[0];
      assert.deepEqual(parsed.keyCandidates, ['education.overseas_work_study']);
      assert.equal(parsed.control.type, 'textarea');
      assert.equal(parsed.groupId, BOSS_GROUP_ID);
    }
    assert.equal(readBossForm(doc, edu[2].id).summary.fields.length, 0);
  });
}
{
  const tag = (label, attr = '') => '<div class="ui-tag ui-tag-checked" ' + attr +
    '><span class="ui-tag-text">' + label + '</span><i>×</i></div>';
  const multi = html => '<div class="ui-select ui-select-multiple"><div class="ui-select-selection">' +
    '<div class="ui-select-inner">' + html + '<input class="ui-select-input" value="检索中"></div></div></div>';
  doc.getElementById('EDUCATION').outerHTML = module('EDUCATION', '教育经历', [
    item('chosen', [row('专业', multi(tag('地理科学') + tag('遥感科学'))), row('学院', text('college-name'))]),
    item('typing', [row('专业', multi(tag('不显示', 'hidden') + tag('  ') + '<span class="ui-tag-text">未确认</span>'))]),
    item('disabled', [row('专业', multi(tag('已禁用', 'aria-disabled="true"')))]),
    item('duplicate', [row('专业', multi(tag('材料'))), row('专业', multi(''))]),
  ]);
  const [chosen, typing, disabled, duplicate] = bossModules(doc).find(m => m.title === '教育经历').entries;
  const before = bossSnapshot(doc, chosen.id);
  run('专业多选的可见已选标签只作已有值，未确认搜索、隐藏、禁用或同名控件不算', () => {
    assert.deepEqual(before.summary.bossCampus.selectedLabels, ['专业']);
    assert.ok(!before.summary.bossCampus.manual.some(m => m.label === '专业'));
    assert.ok(!before.summary.fields.some(f => f.label === '专业'));
    assert.ok(!JSON.stringify(before.summary).includes('地理科学'));
    for (const entry of [typing, disabled, duplicate]) {
      const scope = readBossForm(doc, entry.id).summary.bossCampus;
      assert.ok(scope.manual.some(m => m.label === '专业'));
      assert.deepEqual(scope.selectedLabels, []);
    }
    doc.querySelector('[data-case=chosen] .ui-tag-text').textContent = '地质学';
    assert.notEqual(bossSnapshot(doc, chosen.id).snapshot, before.snapshot);
  });
}
win.close();
console.log(`${count} BOSS 规则与内存 DOM 用例通过`);
