// 对实际 WXT 构建包做离线集成测试。后台返回模拟记录，写入走真实 content 与执行器。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const dir = new URL('../.output/chrome-mv3/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));
const script = readFileSync(new URL(manifest.content_scripts[0].js[0], dir), 'utf8');
const row = (label, control = '<input>') =>
  `<div class="el-form-item is-required"><label class="el-form-item__label">${label}</label><div>${control}</div></div>`;
const form = (inner) => `<form class="el-form">${inner}<button type="button">保存</button></form>`;
const mod = (title, content, action = '编辑') =>
  `<div class="resume-module"><div class="resume-module-header"><span class="title">${title}</span><div class="right"><span class="custom-button">${action}</span></div></div>${content}</div>`;
const input = (key, val = '') => `<input class="${key}" value="${val}">`;
const markup = '<main class="resume-content">' +
  mod('本人承诺', form(row('姓名', input('unrelated')))) +
  mod('教育背景', form(row('学院', input('old'))) + form(row('学院', input('new')) + row('学校', '<div class="el-autocomplete"><input></div>'))) +
  mod('实习经验', '', '添加') +
  mod('个人基本信息', form(
    row('姓名', input('name')) + row('电话', input('phone', '保留')) +
    row('备注', '<textarea></textarea>') + row('类型', '<div class="el-select"><input class="selected" readonly></div>') +
    row('地区', '<div class="jbs_three_layers_input"><input></div>') + row('日期', '<div class="el-date-editor"><input></div>') +
    row('附件', '<input type="file">') + row('验证码') + row('密码', '<input type="password">') +
    row('隐藏', '<input type="hidden">') + row('不可用', '<input disabled>')
  )) + '</main>';
const url = 'https://xyz.51job.com/consumer/pc/resume/index';
const dom = new JSDOM(markup, { url, runScripts: 'outside-only', pretendToBeVisual: true });
const w = dom.window;
const doc = w.document;
const calls = [];
const responses = [];
w.console.table = () => {};
const records = [{ id: 'education-2', section: 'education', label: '第二条', sort_order: 2 },
  { id: 'internship-1', section: 'internship', label: '实习记录', sort_order: 1 }];
let listener, root, educationFixture, assistFixture, aiMode;
const savedMappings = {};
let reviewCount = 0;
const mock = async (req) => {
  calls.push(req);
  switch (req.type) {
    case 'AR_GET_STATE': return { ok: true, state: { connected: true }, profileId: 'p' };
    case 'AR_LIST_PROFILES': return { ok: true, profiles: [{id:'p', name:'示例档案'}], profileId:'p' };
    case 'AR_LIST_RECORDS': return { ok: true, records, profileId: 'p' };
    case 'AR_ASSIST':
      assert.ok(assistFixture);
      return assistFixture(req.payload);
    case 'AR_RESOLVE': {
      const results = req.summary.fields.map((f, i) => ({
        field_id: f.fieldId, status: 'resolved', confidence: 'high', reason: '模拟匹配',
        value: { type: 'string', value: ['示例', '新电话', '说明', '不可选|未列出|选项乙', '2024-02-29', '甲/乙/丙区'][i] },
        source: { field_key: req.sectionScope + '.label', record_id: req.bindings?.[f.groupId] ?? null, match_method: 'alias', reason: '规则' },
      }));
      const assist = educationFixture?.(req,results);
      return { ok: true, profileId: 'p', records, resolve: {
        schema_version: 1, request_id: 'r', profile_revision: 1, session_id: aiMode ? 'review'+(++reviewCount) : 's', assist,
        expires_at: new Date(Date.now() + 60000).toISOString(), results, group_bindings: [], warnings: [],
      } };
    }
    case 'AR_FILL': {
      const result = await new Promise(resolve => listener(req, {}, resolve));
      responses.push(result);
      if (!result.ok) return result;
      return { ...result, report: { session_id: req.payload.session_id, stats: { filled: result.items.filter(x => x.status === 'filled').length } } };
    }
    default: throw Error('意外消息 ' + req.type);
  }
};
w.chrome = w.browser = { runtime: {
  id: 'test', getManifest: () => manifest,
  onMessage: { addListener: (fn) => { listener = fn; } },
  sendMessage: (req, callback) => { void mock(req).then(callback); },
}};
w.browser.storage = { local: {
  get: async keys => Object.fromEntries(keys.map(k => [k,savedMappings[k]])),
  set: async values => Object.assign(savedMappings, values),
  remove: async key => { delete savedMappings[key]; },
}};
w.TextEncoder = TextEncoder;
w.HTMLElement.prototype.scrollIntoView = () => {};
w.Element.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
w.Element.prototype.getBoundingClientRect = () => ({ height: 30, width: 80, top: 10, left: 10, bottom: 40, right: 90 });
w.PointerEvent ??= w.MouseEvent;
const native = w.Element.prototype.attachShadow;
w.Element.prototype.attachShadow = function (options) { root = native.call(this, options); return root; };
const q = (sel) => root.querySelector(sel);
const button = (s) => [...root.querySelectorAll('button')].find(e => e.getAttribute('aria-label') === s || e.textContent.trim().startsWith(s));
const delay = (ms=30) => new Promise(resolve=>setTimeout(resolve,ms));
const click = async (s) => {
  const btn = button(s);
  assert.ok(btn && !btn.disabled, '没有可用的「' + s + '」' + q('.ar-shell')?.textContent.slice(0,220));
  btn.click();
  await delay();
};
const last = (type) => calls.filter(r=>r.type===type).at(-1);
let saves = 0, adds = 0;
doc.querySelectorAll('form button').forEach(b => b.onclick = () => saves++);
doc.querySelectorAll('.custom-button')[2].onclick = () => adds++;
// 模拟 Element 保留同一弹层节点，收起动画期间旧面板仍有尺寸。
// 首选值不在列表中，次选与可见项全等，另有相似文字和禁用项。
const reused = doc.createElement('div');
reused.className = 'el-select-dropdown el-popper';
reused.innerHTML = '<div class="el-select-dropdown__item is-disabled">不可选</div>' +
  '<div class="el-select-dropdown__item">选项乙扩展</div>' +
  '<div class="el-select-dropdown__item">选项乙</div>';
doc.body.append(reused);
let opens = 0, picks = 0;
let closing;
let activeTrigger;
const hideMenu = () => {
  if (reused.style.display === 'none' || closing) return;
  reused.classList.add('el-zoom-in-top-leave-active');
  closing = setTimeout(() => {
    reused.style.display = 'none';
    reused.classList.remove('el-zoom-in-top-leave-active');
    closing = undefined;
  }, 240);
};
doc.body.addEventListener('click', (e) => { if (e.target === doc.body) hideMenu(); });
doc.querySelector('.selected').onclick = (e) => {
  opens++;
  clearTimeout(closing);
  closing = undefined;
  activeTrigger = e.target;
  reused.classList.remove('el-zoom-in-top-leave-active');
  reused.style.display = 'block';
};
reused.onclick = (e) => {
  picks++;
  activeTrigger.value = e.target.textContent.trim();
  hideMenu();
};
try {
  w.eval(script);
  await delay();
  assert.equal(calls.length,0);
  await click('简');
  assert.equal(root.querySelectorAll('.ar-jobs-name').length,4);
  assert.equal(button('编辑本人承诺'),undefined);
  await click('选择实习经验');
  assert.equal(adds,0);
  await click('新增实习经验');
  await click('切换模块');
  assert.equal(adds,1);
  await click('选择教育背景 · 第 2 条');
  const select = q('#ar-job51-record');
  assert.equal(select.options.length,2);
  assert.ok(button('解析并匹配').disabled);
  select.value = 'education-2';
  select.dispatchEvent(new w.Event('change'));
  await delay();
  await click('解析并匹配');
  assert.equal(last('AR_RESOLVE').sectionScope,'education');
  assert.equal(last('AR_RESOLVE').bindings['g-form-1'],'education-2');
  assert.equal(last('AR_RESOLVE').summary.fields.length,1);
  assert.equal(last('AR_RESOLVE').summary.job51.manual[0].reason,'搜索选择');
  assert.equal(last('AR_FILL'),undefined);
  assert.equal(doc.querySelector('.new').value,'');
  const old = doc.querySelector('.new').closest('form');
  old.replaceWith(old.cloneNode(true));
  await click('确认填充');
  assert.equal(last('AR_FILL'),undefined, '同位置表单被替换必须拦截');
  await click('选择个人基本信息');
  await click('解析并匹配');
  const result = last('AR_RESOLVE').summary;
  assert.equal(result.job51.section,'basics');
  assert.equal(result.fields.map(f=>f.label).join('/'),'姓名/电话/备注/类型');
  assert.equal(result.fields.map(f=>f.control.type).join('/'),'text/text/textarea/panel_select');
  assert.equal(result.stats.requiredCount,4);
  assert.equal(result.job51.manual.map(m=>m.reason).join('/'),'级联选择/日期/附件');
  assert.equal(last('AR_FILL'),undefined);
  await click('确认填充');
  for (let i=0;i<100 && !q('.ar-jobs')?.textContent.includes('请在网页核对');i++) await delay();
  assert.equal(opens, 1, '候选链和复用的菜单只应触发一次展开');
  assert.equal(picks, 1, '应当只点击唯一的精确选项');
  assert.equal(responses.length,1);
  assert.equal(responses[0].items.filter(i => i.status === 'filled' && i.verified).length, 3);
  assert.equal(doc.querySelector('.name').value,'示例',q('.ar-shell').textContent.slice(-350));
  assert.equal(doc.querySelector('.phone').value,'保留');
  assert.equal(doc.querySelector('textarea').value,'说明');
  assert.equal(doc.querySelector('.selected').value,'选项乙',q('.ar-shell').textContent.slice(-350));
  for(const key of ['.old','.new','.unrelated']) assert.equal(doc.querySelector(key).value,'');
  assert.equal(saves,0);
  assert.equal(adds,1);
  assert.equal(last('AR_SAVE_PAGE'),undefined);
  // 复用同一份方案检验实际执行器。目标选项缺失、禁用、重名都不允许误选或再次展开。
  const retrySelect = async (text) => {
    const key = result.fields.find(f=>f.control.type==='panel_select').fieldId;
    const resp = await new Promise(resolve => listener({ type: 'AR_FILL', payload: {
      session_id: 's', form_revision: result.formRevision, selected: [key], overrides: [key],
      values: { [key]: { type: 'string', value: text } },
    } }, {}, resolve));
    assert.equal(resp.ok,true,resp.error);
    return resp.items[0];
  };
  const firstValue = doc.querySelector('.selected').value;
  const absent = await retrySelect('不可选|扩展');
  assert.equal(absent.status, 'failed');
  assert.match(absent.reason, /没有匹配/);
  assert.equal(opens,2);
  assert.equal(picks,1);
  const duplicate = reused.lastElementChild.cloneNode(true);
  reused.append(duplicate);
  const ambiguous = await retrySelect('选项乙');
  assert.equal(ambiguous.status,'failed');
  assert.match(ambiguous.reason,/多个同名/);
  assert.equal(opens,3);
  assert.equal(picks,1);
  assert.equal(doc.querySelector('.selected').value, firstValue);
  duplicate.remove();
  // 主候选和次候选同时存在时，仍按档案顺序，并验证归一化与回读。
  const preferred = await retrySelect('选项 乙扩展|选项乙');
  assert.equal(preferred.verified,true);
  assert.equal(opens,4);
  assert.equal(picks,2);
  assert.equal(doc.querySelector('.selected').value,'选项乙扩展');
  await click('切换模块');
  await click('选择个人基本信息');
  await click('解析并匹配');
  dom.reconfigure({ url: url+'?context=changed' });
  const lastPlan = last('AR_RESOLVE').summary;
  const stale = await new Promise(resolve => listener({
    type:'AR_FILL', payload:{session_id:'s', form_revision:lastPlan.formRevision,selected:['f_0001'],
    overrides:['f_0001'],values:{f_0001:{type:'string',value:'禁止串填'}}}
  }, {}, resolve));
  assert.equal(stale.ok,false);
  assert.equal(doc.querySelector('.name').value,'示例');
  // 两种特殊控件仅在确定的组件结构下启用。复用同一表单里的真实执行与回读流程。
  await click('切换模块');
  const personal = doc.querySelector('.name').closest('form');
  personal.insertAdjacentHTML('beforeend',
    row('累计工作年限', input('years')) +
    row('首次参加工作日期','<div class="el-date-editor el-date-editor--date"><input class="career"></div>') +
    row('日期字段','<div class="el-date-editor el-date-editor--date"><input class="day"></div>') +
    row('省市区','<div class="jsb_three_layer_container"><div class="jbs_three_layers_input"><input class="area"></div></div>'));
  const area = doc.querySelector('.area');
  const day = doc.querySelector('.day');
  // 模拟受控日期。输入框有字时表单仍可为空，只有有效日格被点击后才接收日期。
  const career = doc.querySelector('.career');
  const accepted = new Map();
  const canSave = () => accepted.has(day) && accepted.has(career);
  let pickerMode = 'ok';
  let dayClicks = 0;
  let directWrites = 0;
  let pickerOpens = 0;
  for (const editor of [day,career]) {
    editor.addEventListener('input', () => { directWrites++; });
    editor.addEventListener('focus', () => {
      pickerOpens++;
      if (pickerMode === 'no-panel') return;
      const calendar = doc.createElement('div');
      calendar.className = 'el-picker-panel el-date-picker el-popper custom-picker-popper';
      let year = 2026, month = 6;
      const render = () => {
        calendar.innerHTML = '<div class="el-date-picker__header">' +
          '<span class="el-date-picker__header-label">' + year + ' 年</span>' +
          '<span class="el-date-picker__header-label">' + month + ' 月</span></div>' +
          '<table class="el-date-table"><tbody><tr><td class="prev-month"><div><span>29</span></div></td></tr></tbody></table>';
        for (const [name,dy,dm] of [['d-arrow-left',-1,0],['d-arrow-right',1,0],['arrow-left',0,-1],['arrow-right',0,1]]) {
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'el-picker-panel__icon-btn el-icon-' + name;
          btn.onclick = () => { year += dy; month += dm; render(); };
          calendar.firstElementChild.append(btn);
        }
        const tr = calendar.querySelector('tr');
        for (const n of [17,29]) {
          const td = doc.createElement('td');
          td.className = 'available' + (pickerMode === 'disabled' ? ' disabled' : '');
          td.innerHTML = '<div><span>' + n + '</span></div>';
          td.onclick = () => {
            dayClicks++;
            calendar.remove();
            if (pickerMode === 'unchanged') return;
            const text = [year, String(month).padStart(2,'0'), n].join('-');
            accepted.set(editor,text);
            editor.value = text;
            editor.closest('.el-form-item').classList.add('is-success');
            editor.dispatchEvent(new w.Event('change',{bubbles:true}));
            if (pickerMode === 'revert') w.setTimeout(() => { editor.value = ''; accepted.delete(editor); },60);
          };
          tr.append(td);
          if (pickerMode === 'duplicate') tr.append(td.cloneNode(true));
        }
      };
      editor.onkeydown = e => { if(e.key === 'Escape') { calendar.remove(); editor.blur(); } };
      render();
      doc.body.append(calendar);
    });
  }
  const changes = [];
  day.addEventListener('change', () => changes.push('date'));
  const makeColumn = (options, leaf, next) => {
    const list = doc.createElement('ul');
    list.className = 'cascader_panel_menu';
    for (const name of options) {
      const item = doc.createElement('li');
      item.className = 'cascader_panel_item' + (leaf ? ' leaf' : '');
      item.innerHTML = '<div class="func-item"><span class="cascader_item_label">' + name + '</span></div>';
      item.onclick = () => { changes.push(name); next(name); };
      list.append(item);
    }
    return list;
  };
  area.onclick = () => {
    const menu = doc.createElement('div');
    menu.className = 'jbs_select_panel';
    area.closest('.jsb_three_layer_container').append(menu);
    menu.append(makeColumn(['甲北省','甲省'],false, () => {
      menu.append(makeColumn(['乙北市','乙市'],false, () => {
        menu.append(makeColumn(['丙县','丙区'],true, (which) => {
          area.value = '甲省-乙市-' + which;
          menu.remove();
        }));
      }));
    }));
  };
  await click('选择个人基本信息');
  await click('解析并匹配');
  const moved = last('AR_RESOLVE').summary;
  assert.equal(moved.fields.find(x=>x.label==='累计工作年限').control.type,'text');
  assert.equal(moved.fields.find(x=>x.label==='首次参加工作日期').control.type,'date_panel');
  const dateId = moved.fields.find(x=>x.label==='日期字段').fieldId;
  const regionId = moved.fields.find(x=>x.label==='省市区').fieldId;
  assert.equal(moved.fields.find(x=>x.fieldId===regionId).control.type,'region_cascade');
  assert.equal(moved.fields.find(x=>x.fieldId===dateId).control.type,'date_panel');
  const executePart = async (key, value) => {
    const result = await new Promise(resolve=>listener({type:'AR_FILL',payload:{
      session_id:'s', form_revision:moved.formRevision,selected:[key],overrides:[key],
      values:{[key]:{type:'string',value}},
    }},{},resolve));
    assert.ok(result.ok, result.error);
    return result.items[0];
  };
  assert.equal((await executePart(dateId,'2023-02-29')).status,'failed');
  assert.equal((await executePart(dateId,'2024-06')).status,'failed');
  assert.equal(day.value,'');
  assert.equal(pickerOpens,0,'缺日和非法日期不能打开日历');
  assert.equal((await executePart(dateId,'2024/2/29')).verified,true);
  assert.equal(accepted.get(day),'2024-02-29');
  assert.equal(directWrites,0,'不能直接设置输入框来充当日期选择');
  assert.equal(day.value, '2024-02-29');
  assert.equal((await executePart(regionId,'丙区')).status,'failed');
  assert.equal((await executePart(regionId,'甲/乙/丙区')).verified,true);
  assert.deepEqual(changes,['date','甲省','乙市','丙区']);
  assert.equal(area.value,'甲省-乙市-丙区');
  assert.equal(saves,0);
  const careerId = moved.fields.find(x=>x.label==='首次参加工作日期').fieldId;
  const careerDate = '2027-09-17';
  career.value = careerDate;
  assert.equal(canSave(),false,'可见文本不保证表单有日期');
  for (const mode of ['duplicate','disabled']) {
    pickerMode = mode;
    assert.equal((await executePart(careerId,careerDate)).status,'failed');
    assert.equal(dayClicks,1,'不能点选重名或不可用日期');
  }
  pickerMode = 'unchanged';
  assert.equal((await executePart(careerId,careerDate)).status,'failed','旧输入框值相符但日历未接收');
  assert.equal(canSave(),false);
  pickerMode = 'revert';
  assert.equal((await executePart(careerId,careerDate)).status,'failed','异步清空不能算成功');
  assert.equal(canSave(),false);
  pickerMode = 'ok';
  assert.equal((await executePart(careerId,careerDate)).verified,true);
  assert.equal(accepted.get(career),careerDate);
  assert.equal(accepted.get(day),'2024-02-29');
  assert.equal(canSave(),true,'两项都由日历确认后才满足模拟表单条件');
  assert.equal(directWrites,0);
  assert.equal(saves,0);
  // 同一个驱动也用于止于市的表单。省份通过悬停切换，城市点击绑定在内层元素上。
  const areaRoot = area.closest('.jsb_three_layer_container');
  const picked = [];
  const province = '示例省';
  const city = '新城';
  let variant = 'short';
  const hideMenu = () => areaRoot.querySelector('.jbs_select_panel')?.remove();
  area.onclick = () => {
    const menu = doc.createElement('div');
    menu.className = 'jbs_select_panel';
    const provinces = makeColumn(['原省',province],false,()=>picked.push('unexpected branch click'));
    provinces.firstElementChild.classList.add('active');
    const previous = makeColumn([city],true,()=>picked.push('wrong province'));
    menu.append(provinces,previous);
    areaRoot.append(menu);
    provinces.lastElementChild.onmouseenter = () => {
      provinces.firstElementChild.classList.remove('active');
      provinces.lastElementChild.classList.add('active');
      const names = variant === 'duplicate' ? [city,city] : ['新城北',city];
      const cities = makeColumn(names,variant !== 'incomplete',()=>{});
      for (const el of cities.querySelectorAll('.func-item')) {
        el.onclick = () => {
          picked.push(el.textContent);
          area.value = variant === 'wrong' ? '原省-新城' : variant === 'full' ? '示例省-新城市' : el.textContent;
          menu.remove();
        };
      }
      previous.replaceWith(cities);
    };
  };
  const fullArea = '示例省/新城市/学园区';
  area.value = '';
  assert.equal((await executePart(regionId,fullArea)).verified,true,'已核对省份和城市叶节点后接受单独市名');
  assert.equal(area.value,city);
  variant = 'full';
  assert.equal((await executePart(regionId,fullArea)).verified,true,'完整省市回显');
  assert.deepEqual(picked,[city,city]);
  variant = 'duplicate';
  assert.equal((await executePart(regionId,fullArea)).status,'failed');
  hideMenu();
  variant = 'incomplete';
  assert.equal((await executePart(regionId,'示例/新城')).status,'failed','网页要求区县时不能停在市');
  hideMenu();
  assert.deepEqual(picked,[city,city]);
  variant = 'wrong';
  assert.equal((await executePart(regionId,fullArea)).status,'failed','同名市但省份回显不同必须拒绝');
  assert.deepEqual(picked,[city,city,city]);
  assert.equal(saves,0);

  await click('切换模块');
  // 教育联想框的建议可以挂在 body。键入时另一行也有同名建议，只能选取本行的唯一完整项。
  const schoolForm = doc.querySelector('.new').closest('form');
  const suggestion = id => '<div class="jbs_suggest"><div class="el-autocomplete" role="combobox" aria-owns="' +
    id + '"><input type="text" class="' + id + '"></div></div>';
  schoolForm.insertAdjacentHTML('beforeend', row('就读学校',suggestion('uni')) + row('专业名称',suggestion('subject')));
  doc.body.insertAdjacentHTML('beforeend','<ul id="uni" style="display:none"></ul><ul id="subject" style="display:none"></ul>');
  const uni = doc.querySelector('.uni');
  const subject = doc.querySelector('.subject');
  const list = doc.getElementById('uni');
  const other = doc.getElementById('subject');
  let modes = 'exact';
  const chosen = [];
  other.innerHTML = '<li>甲学院</li>';
  other.querySelector('li').onclick = () => chosen.push('wrong list');
  uni.addEventListener('input', () => {
    if (!uni.value) { list.style.display = 'none'; return; }
    list.style.display = 'block';
    list.innerHTML = '<li>甲学院附属学校</li>';
    if (modes === 'legacy' && uni.value !== '旧港综合学校') return;
    const options = modes === 'legacy' ? ['旧港综合学校'] : modes === 'double' ? ['甲学院','甲 学院'] : modes === 'absent' ? [] : ['甲学院'];
    for(const word of options){
      const li = doc.createElement('li');
      li.textContent = word;
      li.onclick = () => {
        chosen.push(word);
        uni.value = modes === 'mismatch' ? '未确认' : word;
        list.style.display = 'none';
      };
      list.append(li);
    }
  });
  subject.addEventListener('input', () => {
    other.style.display = 'block';
    other.innerHTML = '<li>示例专业方向</li><li>示例专业</li>';
    other.lastElementChild.onclick = () => {
      chosen.push('subject');
      subject.value = '示例专业';
      other.style.display = 'none';
    };
  });
  await click('选择教育背景 · 第 2 条');
  q('#ar-job51-record').value = 'education-2';
  q('#ar-job51-record').dispatchEvent(new w.Event('change'));
  await delay();
  await click('解析并匹配');
  const edu = last('AR_RESOLVE').summary;
  assert.equal(edu.fields.filter(f => f.control.type === 'search_select').length,2);
  assert.equal(edu.job51.manual[0].reason,'搜索选择', '没有显式所属列表的联想框仍手工处理');
  const search = async (label,value,schoolNames) => {
    const key = edu.fields.find(f=>f.label===label).fieldId;
    const res = await new Promise(resolve=>listener({type:'AR_FILL',payload:{
      session_id:'s',form_revision:edu.formRevision,selected:[key],overrides:[key],values:{[key]:{type:'string',value,schoolNames}},
    }},{},resolve));
    assert.ok(res.ok,res.error);
    return res.items[0];
  };
  other.style.display = 'block';
  modes = 'double';
  assert.match((await search('就读学校','甲学院')).reason,/多个同名/);
  assert.equal(uni.value,'');
  modes = 'absent';
  assert.equal((await search('就读学校','甲学院')).status,'failed');
  assert.equal(uni.value,'');
  assert.deepEqual(chosen,[]);
  modes = 'exact';
  assert.equal((await search('就读学校','甲学院')).verified,true);
  assert.equal(uni.value,'甲学院');
  other.style.display = 'none';
  assert.equal((await search('专业名称','示例专业')).verified,true);
  assert.deepEqual(chosen,['甲学院','subject']);
  modes = 'legacy';
  const names = ['水岸大学', '旧港综合学校'];
  assert.equal((await search('就读学校',names[0],names)).verified,true,'只有历史名称能搜到时换词后也要选中回读');
  assert.equal(uni.value,names[1]);
  modes = 'mismatch';
  assert.equal((await search('就读学校','甲学院')).status,'failed');
  assert.equal(saves,0);
  await click('切换模块');
  // 从面板确认入口验证同一张表的两段学历，不直接绕过绑定逻辑发送 AR_FILL。
  const mixed = doc.querySelector('.old').closest('form');
  const rows = [
    ['就读学校','school_name','示例学院'], ['入学日期','start_date','2019-09-01'],
    ['毕业日期','end_date','2023-06-30'], ['学院','department','示例学部'],
    ['高中所在学校','school_name','示例中学'], ['高中阶段入学日期','start_date','2016-09-01'],
    ['高级中学毕业时间','end_date','2019-06-30'],
  ];
  mixed.querySelectorAll('.el-form-item').forEach(e=>e.remove());
  mixed.insertAdjacentHTML('afterbegin',rows.map(([label],i)=>row(label,input('mix-' + i))).join(''));
  records.push({id:'secondary',section:'education',label:'示例中学',education_level:'高中',sort_order:3});
  let wrongMain = true;
  educationFixture = (req,results) => {
    assert.equal(req.bindings['g-form-1'],'education-2');
    assert.equal(results.length,rows.length);
    results.forEach((r,i)=>{
      const fixed = i >= 4;
      r.source = {
        field_key:'education.' + rows[i][1], match_method:'alias', reason:'合成记录',
        record_id:fixed || (wrongMain && i === 0) ? 'secondary' : 'education-2',
        record_slot:fixed ? 'edu_high_school' : null,
      };
      r.value = { type:rows[i][1].endsWith('_date') ? 'date' : 'string', value:rows[i][2] };
    });
  };
  const planMixed = async () => {
    await click('选择教育背景 · 第 1 条');
    const sel = q('#ar-job51-record');
    sel.value = 'education-2';
    sel.dispatchEvent(new w.Event('change'));
    await delay();
    await click('解析并匹配');
  };
  const previousCount = calls.filter(r=>r.type==='AR_FILL').length;
  await planMixed();
  assert.ok(root.textContent.includes('高中 · 示例中学'));
  await click('确认填充');
  assert.ok(root.textContent.includes('就读学校的来源记录无法确认'), '普通字段串用高中会提示具体字段');
  assert.equal(calls.filter(r=>r.type==='AR_FILL').length,previousCount,'来源冲突必须在写入之前停止');
  assert.ok([...mixed.querySelectorAll('input')].every(el=>!el.value));
  await click('切换模块');
  wrongMain = false;
  await planMixed();
  await click('确认填充');
  for (let i=0;i<120 && calls.filter(r=>r.type==='AR_FILL').length===previousCount;i++) await delay();
  assert.equal(calls.filter(r=>r.type==='AR_FILL').length,previousCount+1,'全选时允许三项来自唯一高中');
  for (let i=0;i<120 && !mixed.querySelector('.mix-6').value;i++) await delay();
  assert.deepEqual([...mixed.querySelectorAll('input')].map(el=>el.value),rows.map(r=>r[2]));
  assert.equal(saves,0);
  assert.equal(last('AR_SAVE_FIELD'),undefined);
  assert.equal(last('AR_SAVE_PAGE'),undefined);
  await delay(120);
  await click('切换模块');
  // 单独的本科表与已保存的学历卡并存。卡片在鼠标离开时只隐藏按钮容器。
  const card = '<div class="field-list-box"><div class="field-list"><div class="buttons-box">' +
    '<span class="custom-button">删除</span><span class="custom-button">编辑</span></div></div></div>';
  doc.head.insertAdjacentHTML('beforeend','<style>.field-list .buttons-box{display:none}.field-list-box:hover .buttons-box{display:block}</style>');
  doc.querySelector('.resume-content').insertAdjacentHTML('beforeend',
    mod('最高学历','<div class="common-item">' + card + '</div>', '') +
    mod('教育经历','<div class="common-item">' + card + card + '</div>', '') +
    mod('本科学历',form(row('本科阶段专业名称',input('undergrad')) + row('本科成绩单', '<input type="file">')), '') +
    mod('语言能力','') + mod('我的意向志愿','') + mod('IT 技能','','添加') + mod('奖惩情况','') + mod('未登记的模块',''));
  const reloadList = async () => { await click('收起'); await click('简'); };
  await reloadList();
  const hint = title => button(title).closest('li').querySelector(':scope > span')?.textContent;
  await click('选择教育经历');
  const choices = root.querySelectorAll('.ar-jobs-record');
  assert.equal(choices.length,2);
  assert.ok(choices[0].textContent.includes('第 1 条') && choices[1].textContent.includes('第 2 条'));
  assert.equal(button('编辑教育经历'),undefined);
  await click('切换模块');
  assert.equal(hint('未登记的模块'),'暂未适配');
  for (const name of ['语言能力','奖惩情况']) {
    await click('选择' + name);
    assert.ok(button('编辑' + name));
    await click('切换模块');
  }
  for (const name of ['本人承诺','我的意向志愿']) assert.equal(hint(name),'本人填写');
  assert.equal(button('编辑我的意向志愿'),undefined);
  assert.ok(button('选择IT 技能'));
  await click('选择最高学历');
  const actions = [];
  const box = doc.querySelector('.buttons-box');
  box.addEventListener('click',e => actions.push(e.target.textContent));
  assert.equal(w.getComputedStyle(box).display,'none');
  const edit = box.lastElementChild;
  edit.replaceWith(edit.cloneNode(true));
  await click('编辑最高学历');
  assert.deepEqual(actions,[],'记录操作被替换时旧入口失效');
  await click('切换模块');
  box.lastElementChild.setAttribute('aria-disabled','true');
  await reloadList();
  assert.equal(button('选择最高学历'),undefined,'不可用时不能代点');
  assert.equal(button('编辑最高学历'),undefined,'不能显示失效的编辑按钮');
  box.lastElementChild.removeAttribute('aria-disabled');
  await reloadList();
  await click('选择最高学历');
  const twice = button('编辑最高学历');
  twice.click();
  twice.click();
  await delay();
  await click('切换模块');
  assert.deepEqual(actions,['编辑'],'同一张卡不重复点击，也不碰相邻的删除');

  {
  // 带标题添加入口的教育模块，不能跳过卡片上的编辑按钮。
  const host = doc.querySelector('.resume-content');
  const alias = '蓝湾商学院';
  const rec = {id:'alias-ed', section:'education', label:'蓝湾财经大学', school_aliases:[alias], sort_order:7,
    start_date:'2005-09-01', education_level:'专科'};
  const existing = card.replace('<div class="buttons-box">', '<div class="field-item"><div class="field-item-label">毕业学校</div>' +
    '<div class="field-item-value">' + alias + '</div></div><div class="buttons-box">');
  const wrapper = () => '<div class="common-item">' + existing + '</div>';
  host.insertAdjacentHTML('beforeend',mod('学习经历',wrapper(),'添加'));
  const section = host.lastElementChild;
  const clicks = [];
  section.addEventListener('click', e=>clicks.push(e.target.textContent.trim()));
  await reloadList();
  await click('选择学习经历');
  assert.ok(button('新增学习经历') && button('编辑学习经历'));
  assert.deepEqual(clicks, [], '显示两个入口不自动点击');
  await click('编辑学习经历');
  assert.deepEqual(clicks,['编辑']);
  await click('切换模块');
  records.push(rec);
  section.insertAdjacentHTML('beforeend',form(row('毕业学校',input('selected-school','其他')) +
    row('其他学校',input('school-alias',alias)) + row('学院',input('dept'))));
  await reloadList();
  await click('选择学习经历');
  assert.equal(q('#ar-job51-record').value,rec.id,'其他学校中的登记别名自动匹配唯一记录');
  const before = last('AR_RESOLVE');
  await click('解析并匹配');
  assert.equal(last('AR_RESOLVE'),before,'其他卡片上已有相同学校，不继续填写重复记录');
  assert.ok(root.textContent.includes('请在网页编辑已有记录'));
  assert.equal(section.querySelector('.school-alias').value,alias);
  section.querySelector('.field-list-box').remove();
  const originalFixture = educationFixture;
  educationFixture = (req, results) => {
    assert.equal(req.bindings['g-form-1'],rec.id);
    assert.deepEqual(Array.from(req.summary.fields.find(f=>f.label==='其他学校').keyCandidates),['education.school_name']);
    results.forEach(r=>{ r.source.field_key='education.school_name';r.value.value=rec.label; });
  };
  await click('解析并匹配');
  assert.notEqual(last('AR_RESOLVE'),before);
  assert.equal(section.querySelector('.school-alias').value,alias);
  educationFixture = originalFixture;
  assert.deepEqual(clicks,['编辑']);
  await click('切换模块');
  section.remove();
  records.pop();
  await reloadList();
  }

  records.push({id:'graduate', section:'education', label:'本科字样不代表学历', education_level:'硕士研究生', sort_order:4});
  await click('选择本科学历');
  assert.equal(q('#ar-job51-record').options.length,1,'不得从学校名、排序、其他阶段或未知学历猜本科');
  assert.ok(button('解析并匹配').disabled);
  await click('切换模块');
  const degree = {id:'uni-a',section:'education',label:'第一所大学',education_level:'本科',sort_order:5};
  records.push(degree, {...degree,id:'uni-b',label:'第二所大学',sort_order:6});
  educationFixture = (req,results) => {
    assert.equal(req.sectionScope,'education');
    assert.equal(req.bindings['g-form-1'],'uni-b');
    assert.equal(req.summary.fields[0].label,'本科阶段专业名称');
    assert.equal(req.summary.job51.manual[0].reason,'附件');
    results[0].source.field_key = 'education.major';
    results[0].value.value = '示例专业';
  };
  const planDegree = async () => {
    await click('选择本科学历');
    const sel = q('#ar-job51-record');
    assert.deepEqual([...sel.options].map(o=>o.value),['','uni-a','uni-b']);
    assert.ok(button('解析并匹配').disabled);
    sel.value = 'uni-b';
    sel.dispatchEvent(new w.Event('change'));
    await delay();
    await click('解析并匹配');
  };
  await planDegree();
  const currentTitle = doc.querySelector('.undergrad').closest('.resume-module').querySelector('.title');
  const previousFill = last('AR_FILL');
  const degreeSummary = last('AR_RESOLVE').summary;
  const degreeKey = degreeSummary.fields[0].fieldId;
  currentTitle.textContent = '教育背景';
  const staleDegree = await new Promise(resolve => listener({type:'AR_FILL',payload:{
    session_id:'s',form_revision:degreeSummary.formRevision,selected:[degreeKey],overrides:[],
    values:{[degreeKey]:{type:'string',value:'错误来源'}},
  }},{},resolve));
  assert.equal(staleDegree.ok,false);
  assert.match(staleDegree.error,/form_revision/);
  assert.equal(doc.querySelector('.undergrad').value,'','执行端也拦截跨阶段的旧方案');
  await click('确认填充');
  assert.equal(last('AR_FILL'),previousFill,'同一 DOM 切换模块不可复用方案');
  currentTitle.textContent = '本科学历';
  await reloadList();
  await planDegree();
  records.at(-1).education_level = '硕士研究生';
  await click('确认填充');
  assert.equal(last('AR_FILL'),previousFill,'重新核对记录摘要时必须拦住阶段变化');
  assert.ok(root.textContent.includes('所选记录与当前表单不符'));
  records.at(-1).education_level = '本科';
  await click('切换模块');
  await planDegree();
  await click('确认填充');
  for (let i=0;i<100 && !doc.querySelector('.undergrad').value;i++) await delay();
  assert.equal(doc.querySelector('.undergrad').value,'示例专业');
  assert.deepEqual(actions,['编辑']);
  assert.equal(saves,0);
  assert.equal(last('AR_SAVE_FIELD'),undefined);
  assert.equal(last('AR_SAVE_PAGE'),undefined);
  await delay(120);
  await click('切换模块');

  {
    // 多张编辑区并存。使用构建后的真实面板、内容脚本和执行器，后台数据全部合成。
    const category = key => '<div class="jsb_three_layer_container"><div class="jbs_three_layers_input">' +
      input(key) + '</div></div>';
    const area = key => '<textarea class="' + key + '"></textarea>';
    const attachForm = (title, fields) => {
      const m = [...doc.querySelectorAll('.resume-module')].find(el=>el.querySelector('.title').textContent===title);
      m.insertAdjacentHTML('beforeend', form(fields));
    };
    attachForm('语言能力', row('英语水平',category('english')) + row('其他外语',category('fr')) +
      row('其他语言能力',input('manual')) + row('英语水平2',category('english2')));
    attachForm('IT 技能', row('技能',category('skill')) + row('掌握程度',input('level')));
    attachForm('奖惩情况',row('奖惩情况',area('honors')));
    doc.querySelector('.resume-content').insertAdjacentHTML('beforeend',
      mod('父母信息', form(row('父亲姓名',input('father')) + row('父亲年龄',input('father-age')) +
        row('母亲姓名',input('mother')) + row('母亲工作单位',input('mother-unit')) + row('特殊情况',area('family-note')))) +
      mod('其他家庭成员信息',form(row('姓名',input('other-member')) + row('职务',input('other-position')))) +
      mod('资格证书/职称',form(row('职称/资格证书',category('cert')) + row('备注',area('notes')))) +
      mod('其他信息',form(row('是否有亲属任职',input('private-question')) + row('个人特长',area('strengths')) +
        row('自我评价',area('self-review')) + row('其他附件上传','<input type="file">'))));
    doc.querySelectorAll('form button').forEach(b=>b.onclick=()=>saves++);
    records.push(...[
      ['pa','family','成员甲',{relation:'父亲'}],['pb','family','成员乙',{relation:'母亲'}],
      ['sibling','family','姓名丙',{relation:'姐妹',member_name:'姓名丙'}],['unknown','family','未知',{}],
      ['lang','language','考试一',{language:'英语'}],['fr','language','考试二',{language:'法语'}],
      ['cert','certificates','证书甲',{}],['ability','skills','示例软件',{skill_name:'示例软件', proficiency:'熟悉'}],
    ].map(([id,section,label,extra],sort_order)=>({id,section,label,sort_order,...extra})));
    await reloadList();
    const answer = (pairs) => { educationFixture = (req, results) => {
      assert.equal(results.length,pairs.length);
      results.forEach((result,i)=>{
        const [key,value] = pairs[i];
        result.source.field_key = key;
        result.value.value = value;
      });
    }};
    const chooseRecord = async (val,selector='#ar-job51-record') => {
      const sel = q(selector);
      assert.ok(sel);
      sel.value = val;
      sel.dispatchEvent(new w.Event('change'));
      await delay();
    };
    const confirmJob = async () => {
      const before = responses.length;
      await click('确认填充');
      for(let i=0;i<200 && responses.length===before;i++) await delay();
      assert.equal(responses.length,before+1,q('.ar-shell').textContent.slice(0,180));
      await delay(90);
      assert.ok(responses.at(-1).ok,responses.at(-1).error);
      return responses.at(-1).items;
    };
    const clicks = [];
    function cascade(selector, tree, selections = clicks) {
      const field = doc.querySelector(selector);
      const wrap = field.closest('.jsb_three_layer_container');
      field.onclick = () => {
        const panel = doc.createElement('div');
        panel.className = 'jbs_select_panel';
        panel.innerHTML = '<ul class="cascader_panel_menu"></ul><ul class="cascader_panel_menu"></ul>';
        wrap.append(panel);
        const [left,right] = panel.children;
        const option = (column,txt,leaf) => {
          const item = doc.createElement('li');
          item.className = 'cascader_panel_item' + (leaf?' leaf':'');
          item.innerHTML = '<div class="func-item"><span class="cascader_item_label"></span></div>';
          item.querySelector('span').textContent=txt;
          column.append(item);
          return item;
        };
        Object.entries(tree).forEach(([title,children])=>{
          const parent=option(left,title,false);
          parent.firstChild.onclick=()=>{
            left.querySelector('.active')?.classList.remove('active');
            parent.classList.add('active');
            right.replaceChildren();
            for (const leaf of children) {
              const item=option(right,leaf,true);
              item.firstChild.onclick=()=>{
                selections.push([title,leaf]);
                wrap.querySelector('.jbs_three_layers_input input').value=leaf==='-'?title:leaf;
                panel.remove();
              };
            }
          };
        });
        left.firstChild.firstChild.click();
      };
    }
    answer([['family.member_name','姓名甲'],['family.age','49'],['family.member_name','姓名乙'],['family.employer','单位乙']]);
    const beforeParents = last('AR_RESOLVE');
    const beforeFillParents = last('AR_FILL');
    const runtime = w.browser.runtime;
    const send = runtime.sendMessage;
    runtime.sendMessage = (req, done) => {
      if (req.type === 'AR_LIST_RECORDS') throw new Error('Extension context invalidated.');
      send(req, done);
    };
    await click('解析并匹配父母信息');
    assert.match(q('.ar-error').textContent,/未保存.*刷新页面/);
    assert.doesNotMatch(q('.ar-shell').textContent,/暂无符合条件的记录/);
    assert.equal(last('AR_RESOLVE'),beforeParents);
    runtime.sendMessage = send;
    const pa = records.find(r=>r.id==='pa');
    const pb = records.find(r=>r.id==='pb');
    records.push({...pa,id:'another-parent',relation:'父'});
    pb.relation = '';
    await click('解析并匹配父母信息');
    assert.match(q('.ar-error').textContent,/父亲有多条记录.*母亲缺少记录/);
    assert.equal(last('AR_RESOLVE'),beforeParents,'角色均无法确定时不能匹配默认成员');
    records.pop();
    pb.relation = '母亲';
    await click('解析并匹配父母信息');
    assert.equal(q('.ar-jobs select'),null);
    assert.match(q('.ar-jobs').textContent,/按亲属关系自动匹配/);
    assert.equal(last('AR_FILL'),beforeFillParents,'只预览不写入');
    assert.equal(last('AR_RESOLVE').bindings['g-father'],'pa');
    assert.equal(last('AR_RESOLVE').bindings['g-mother'],'pb');
    assert.equal(last('AR_RESOLVE').summary.fields.map(f=>f.groupId).join(','),'g-father,g-father,g-mother,g-mother');
    assert.equal((await confirmJob()).filter(i=>i.verified).length,4);
    assert.equal(doc.querySelector('.father').value,'姓名甲');
    assert.equal(doc.querySelector('.mother').value,'姓名乙');
    assert.equal(doc.querySelector('.family-note').value,'');
    await click('切换模块');
    // 换用另一种标题和亲属称谓，档案顺序与角色相反。缺失或重名的角色不能混入另一人的请求。
    const parentsModule = doc.querySelector('.father').closest('.resume-module');
    parentsModule.querySelector('.title').textContent='父母基本信息';
    for (const input of parentsModule.querySelectorAll('input')) input.value='';
    await reloadList();
    const priorParentResult = last('AR_FILL');
    pa.relation = '母';
    pb.relation = '父';
    records.push({...pb,id:'extra-father',relation:'父亲'});
    answer([['family.member_name','姓名丁'],['family.employer','单位丁']]);
    await click('解析并匹配父母基本信息');
    assert.equal(Object.keys(last('AR_RESOLVE').bindings).join(','),'g-mother');
    assert.equal(last('AR_RESOLVE').bindings['g-mother'],'pa');
    assert.equal(last('AR_RESOLVE').summary.fields.map(f=>f.groupId).join(','),'g-mother,g-mother');
    assert.match(q('.ar-jobs details').textContent,/父亲有多条记录/);
    records.pop();
    pa.relation = null;
    answer([['family.member_name','姓名戊'],['family.age','52']]);
    await click('再次解析');
    assert.equal(last('AR_RESOLVE').bindings['g-father'],'pb');
    assert.equal(Object.keys(last('AR_RESOLVE').bindings).join(','),'g-father');
    assert.equal(last('AR_RESOLVE').summary.fields.map(f=>f.groupId).join(','),'g-father,g-father');
    assert.match(q('.ar-jobs details').textContent,/母亲缺少记录/);
    await click('切换模块');
    pa.relation='母';
    answer([['family.member_name','姓名戊'],['family.age','52'],['family.member_name','姓名丁'],['family.employer','单位丁']]);
    const bothParents = educationFixture;
    educationFixture = (req, results) => {
      bothParents(req,results);
      results[0].source.record_id=req.bindings['g-mother'];
    };
    await click('解析并匹配父母基本信息');
    assert.equal(last('AR_RESOLVE').bindings['g-mother'],'pa');
    assert.equal(last('AR_RESOLVE').bindings['g-father'],'pb');
    await click('确认填充');
    assert.equal(last('AR_FILL'),priorParentResult,'不能把母亲的资料写给父亲');
    assert.match(q('.ar-error').textContent,/来源记录无法确认/);
    await click('切换模块');
    educationFixture = (req,results) => {
      bothParents(req,results);
      records.push({...pb, id:'late-father'});
    };
    await click('解析并匹配父母基本信息');
    assert.match(q('.ar-error').textContent,/父母记录已变化/);
    assert.equal(last('AR_FILL'),priorParentResult);
    assert.equal(button('确认填充'),undefined);
    records.pop();
    pa.relation = '父亲';
    pb.relation = '母亲';
    await reloadList();
    console.log('PASS 51job 父母自动匹配：直接预览、角色唯一、缺失、多条、重解析、来源冲突和插件失效');
    const sibling = records.find(r=>r.id==='sibling');
    const otherBefore = last('AR_RESOLVE');
    const priorMemberWrite = last('AR_FILL');
    sibling.relation = null;
    await click('解析并匹配其他家庭成员信息');
    assert.equal(q('.ar-jobs select'),null);
    assert.match(q('.ar-member-note').textContent,/可跳过/);
    assert.equal(last('AR_RESOLVE'),otherBefore,'仅有父母及关系缺失者不匹配，不补无');
    assert.equal(last('AR_FILL'),priorMemberWrite);
    sibling.relation = '姐妹';
    answer([['basics.full_name','本人'],['family.position','助理']]);
    await click('解析并匹配其他家庭成员信息');
    assert.equal(q('.ar-member-note'),null);
    assert.equal(q('.ar-jobs select'),null);
    assert.equal(last('AR_RESOLVE').bindings['g-form-1'],'sibling');
    assert.equal(last('AR_FILL'),priorMemberWrite);
    const priorFamilyFill = last('AR_FILL');
    await click('确认填充');
    assert.equal(last('AR_FILL'),priorFamilyFill,'即使同名也不能把本人信息写给亲属');
    await click('切换模块');
    answer([['family.member_name','姓名丙'],['family.position','助理']]);
    await click('解析并匹配其他家庭成员信息');
    assert.equal(q('.ar-jobs select'),null);
    assert.equal(last('AR_RESOLVE').bindings['g-form-1'],'sibling');
    await confirmJob();
    assert.equal(doc.querySelector('.other-member').value,'姓名丙');
    assert.equal(doc.querySelector('.other-position').value,'助理');
    await click('切换模块');

    // 多人时既不能默认第一位，也不能把网页上不同人的称谓和姓名拼成同一个人。
    const member = doc.querySelector('.other-member');
    const memberModule = member.closest('.resume-module');
    memberModule.querySelector('.title').textContent='其他家庭成员情况';
    memberModule.querySelector('form').insertAdjacentHTML('afterbegin',row('称谓',input('member-role')));
    const role = doc.querySelector('.member-role');
    member.value = '';
    doc.querySelector('.other-position').value = '';
    await reloadList();
    const afterSingle = last('AR_RESOLVE');
    const afterMemberFill = last('AR_FILL');
    const extra = {...sibling,id:'second',member_name:'成员乙',label:'成员乙'};
    const spouse = {...sibling,id:'partner',relation:'配偶',member_name:'成员甲',label:'成员甲'};
    records.push(extra,spouse);
    const matchMember = () => click('解析并匹配其他家庭成员情况');
    await matchMember();
    assert.match(q('.ar-member-note').textContent,/多位/);
    role.value='姐妹';
    await matchMember();
    assert.match(q('.ar-member-note').textContent,/多位/);
    member.value='成员甲';
    await matchMember();
    assert.match(q('.ar-member-note').textContent,/不符/);
    assert.equal(last('AR_RESOLVE'),afterSingle);
    assert.equal(last('AR_FILL'),afterMemberFill);
    member.value='成员乙';
    answer([['family.relation','姐妹'],['family.member_name','成员乙'],['family.position','工程师']]);
    await matchMember();
    assert.equal(last('AR_RESOLVE').bindings['g-form-1'],'second');
    assert.equal(q('.ar-jobs select'),null);
    member.value='姓名丙';
    await click('确认填充');
    assert.equal(last('AR_FILL'),afterMemberFill,'预览后修改身份字段必须停止');
    assert.equal(doc.querySelector('.other-position').value,'');
    await click('切换模块');
    role.value='配偶';
    member.value='';
    answer([['family.relation','配偶'],['family.member_name','成员甲'],['family.position','工程师']]);
    await matchMember();
    assert.equal(last('AR_RESOLVE').bindings['g-form-1'],'partner');
    await click('切换模块');
    role.value='';
    member.value='成员乙';
    answer([['family.relation','姐妹'],['family.member_name','成员乙'],['family.position','工程师']]);
    await matchMember();
    assert.equal(last('AR_RESOLVE').bindings['g-form-1'],'second');
    await click('切换模块');
    const resolvedMember = educationFixture;
    educationFixture = (req,results) => {
      resolvedMember(req,results);
      records.push({...extra,id:'duplicate-member'});
    };
    await matchMember();
    assert.match(q('.ar-error').textContent,/家庭成员记录已变化/);
    assert.equal(button('确认填充'),undefined);
    assert.equal(last('AR_FILL'),afterMemberFill);
    records.splice(records.indexOf(extra),3);
    await matchMember();
    assert.match(q('.ar-member-note').textContent,/不符/,'仅剩一人仍须核对已填值');
    assert.equal(last('AR_FILL'),afterMemberFill);
    console.log('PASS 51job 其他家庭成员：无记录、唯一、多人、同称谓、已有值冲突、身份改动和返回记录变化');
    const full = '示例奖项甲 · 一等奖\n示例奖项乙 · 二等奖\n长文本末尾 | 必须保留';
    answer([['basics.awards_summary',full]]);
    await click('选择奖惩情况');
    assert.equal(q('#ar-job51-record'),null);
    await click('解析并匹配');
    assert.equal(q('.ar-jobs-preview div').textContent,full);
    await confirmJob();
    assert.equal(doc.querySelector('.honors').value,full);
    await click('切换模块');
    answer([['basics.personal_strengths','协作'],['basics.self_introduction','说明']]);
    await click('选择其他信息');
    await click('解析并匹配');
    assert.equal(last('AR_RESOLVE').summary.job51.manual.length,2);
    await confirmJob();
    assert.equal(doc.querySelector('.strengths').value,'协作');
    assert.equal(doc.querySelector('.private-question').value,'');
    await click('切换模块');

    answer([['language.exam_result','英语 / CET-6 / 512分']]);
    const ranges={'大学英语4级(CET4)':['CET4 400-550分'],'大学英语6级(CET6)':['CET6 420分以下','CET6 420-565分','CET6 565分以上']};
    cascade('.english2',ranges);
    await click('选择语言能力');
    assert.deepEqual([...q('#g-foreign-1').options].map(o=>o.value),['','fr']);
    await chooseRecord('lang','#g-english-2');
    assert.ok(q('#ar-job51-record').options[1].disabled);
    await click('解析并匹配');
    assert.equal(last('AR_RESOLVE').summary.fields[0].label,'英语水平2');
    assert.equal(last('AR_RESOLVE').summary.fields.length,1);
    await confirmJob();
    assert.equal(doc.querySelector('.english2').value,'CET6 420-565分');
    assert.equal(doc.querySelector('.english').value,'');
    await click('切换模块');
    cascade('.english',ranges);
    answer([['language.exam_result','英语 / CET-6 / 565分']]);
    await click('选择语言能力');
    await chooseRecord('lang');
    await click('解析并匹配');
    assert.equal((await confirmJob())[0].status,'failed','分数边界同时属于两项时不点击');
    assert.equal(clicks.length,1);
    await click('切换模块');
    // 两种语种分别唯一时直接预览，缺少资料的栏位不回落到其他记录。
    {
      doc.querySelector('.english2').closest('.el-form-item').remove();
      await reloadList();
      const before = last('AR_FILL');
      answer([['language.exam_result','英语 / CET-6 / 512分'],['language.exam_result','法语 / TCF']]);
      await click('选择语言能力');
      assert.equal(q('#ar-job51-record'),null,'语种唯一直接展示方案');
      assert.equal(last('AR_RESOLVE').bindings['g-english-1'],'lang');
      assert.equal(last('AR_RESOLVE').bindings['g-foreign-1'],'fr');
      assert.equal(last('AR_FILL'),before);
      await click('切换模块');
      const french = records.find(r=>r.id==='fr');
      french.language = '其他';
      answer([['language.exam_result','英语 / CET-6 / 512分']]);
      await click('选择语言能力');
      assert.equal(last('AR_RESOLVE').summary.fields.length,1);
      assert.equal(last('AR_RESOLVE').bindings['g-foreign-1'],undefined);
      assert.ok(root.textContent.includes('没有对应语种'));
      await click('切换模块');
      const previous = last('AR_RESOLVE');
      records.push({id:'another-exam',section:'language',language:'英语',label:'另一门考试',sort_order:70});
      await click('选择语言能力');
      assert.ok(q('#ar-job51-record'),'同语种多条考试时须核对');
      assert.equal(last('AR_RESOLVE'),previous);
      await click('切换模块');
      records.pop();
      french.language='法语';
      assert.equal(last('AR_FILL'),before);
      console.log('PASS 51job 语言自动匹配、缺资料跳过和同语种多条核对');
      // 单独的考试菜单。面板内有临时筛选框，触发器在展开时重绘并获得新 id。
      french.language='其他';
      const picks = [];
      const scores = {'大学英语4级(CET4)':['CET4 380分以下','CET4 380-510分','CET4 510分以上']};
      const english = doc.querySelector('.english');
      english.closest('.jsb_three_layer_container').querySelector('.jbs_select_panel')?.remove();
      const otherForm = doc.createElement('form');
      otherForm.innerHTML = row('英语水平',category('otherEnglish'));
      doc.body.prepend(otherForm);
      english.id='before-open';
      cascade('.english',scores,picks);
      english.addEventListener('click',()=>{
        const parent = english.closest('.jsb_three_layer_container');
        parent.querySelector('.jbs_select_panel').prepend(doc.createElement('input'));
        const next = english.cloneNode(true);
        next.id='during-open';
        english.replaceWith(next);
      }, {once:true});
      answer([['language.exam_result','英语 / CET-4 / 479分']]);
      await click('选择语言能力');
      assert.equal(q('#ar-job51-record'),null);
      const result = (await confirmJob())[0];
      assert.equal(result.status,'filled',result.reason);
      assert.equal(result.verified,true);
      assert.deepEqual(picks,[['大学英语4级(CET4)','CET4 380-510分']]);
      assert.equal(doc.querySelector('.english').value,'CET4 380-510分');
      assert.equal(doc.querySelector('.fr').value,'');
      assert.equal(doc.querySelector('.otherEnglish').value,'','不得读写同名表单的控件');
      otherForm.remove();
      await click('切换模块');
      const active = doc.querySelector('.english');
      active.value='';
      cascade('.english',scores,picks);
      active.addEventListener('click',()=>{
        const root = active.closest('.jsb_three_layer_container');
        const replacement = root.cloneNode(true);
        replacement.querySelector('.jbs_select_panel').remove();
        root.replaceWith(replacement);
      }, {once:true});
      await click('选择语言能力');
      const count = responses.length;
      await click('确认填充');
      for(let i=0;i<120 && responses.length===count;i++) await delay();
      assert.equal(responses.length,count+1);
      assert.equal(responses.at(-1).ok,false);
      assert.match(responses.at(-1).error,/编辑区或控件已变化/);
      assert.equal(picks.length,1,'分类组件已被替换，不能点击新旧组件的选项');
      await click('切换模块');
      french.language='法语';
      console.log('PASS 51job 语言菜单临时输入、触发器重绘、分数回读和整组件更换中止');
    }
    cascade('.skill',{'分析':['示例软件工具'],'开发':['示例软件','开发工具']});
    answer([['skills.skill_name','示例软件'],['skills.proficiency','熟悉']]);
    await click('选择IT 技能');
    assert.equal(q('#ar-job51-record'),null);
    assert.ok(q('.ar-skill-row input').checked);
    await click('单条匹配');
    await confirmJob();
    assert.equal(doc.querySelector('.skill').value,'示例软件');
    assert.equal(doc.querySelector('.level').value,'熟悉');
    await click('切换模块');
    doc.querySelector('.skill').value='';
    cascade('.skill',{'分析':['示例软件'],'编程':['示例软件']});
    await click('选择IT 技能');
    assert.equal(q('#ar-job51-record'),null);
    assert.ok(q('.ar-skill-row input').checked);
    await click('单条匹配');
    assert.equal((await confirmJob())[0].status,'failed');
    assert.equal(clicks.length,2);
    await click('切换模块');
    answer([['certificates.certificate_name','证书甲'],['certificates.named_note','证书甲\n中级']]);
    cascade('.cert',{'已收录证书':['-'],'其他':['其他']});
    await click('选择资格证书/职称');
    await chooseRecord('cert');
    q('.ar-jobs input[type=checkbox]').click();
    await delay();
    await click('解析并匹配');
    assert.equal(last('AR_RESOLVE').summary.job51.otherCertificate,true);
    const noteCheck = root.querySelectorAll('.ar-check input[type=checkbox]')[1];
    noteCheck.click();
    await delay();
    const beforeCert = last('AR_FILL');
    await click('确认填充');
    assert.equal(last('AR_FILL'),beforeCert,'证书备注未勾选时不单独填其他');
    noteCheck.click();
    await delay();
    await confirmJob();
    assert.equal(doc.querySelector('.cert').value,'其他');
    assert.equal(doc.querySelector('.notes').value,'证书甲\n中级');
    assert.deepEqual(clicks,[['大学英语6级(CET6)','CET6 420-565分'],['开发','示例软件'],['其他','其他']]);
    assert.equal(saves,0);
    assert.equal(last('AR_SAVE_PAGE'),undefined);
    assert.equal(last('AR_SAVE_FIELD'),undefined);
    await click('切换模块');

    // IT 技能专用队列。所有卡片、表单和按钮均属于当前 JSDOM。
    const host = doc.querySelector('.skill').closest('.resume-module');
    host.querySelector('form').remove();
    const saved = [];
    let opens = 0, levelOpens = 0, wrongSource = false, incompleteCard = false;
    let levels = ['精通','熟练','了解'];
    let savedLevelOverride = '';
    const card = (name, level) => {
      const field = (label, value) => '<div class="field-item"><span class="field-item-label">' + label +
        '</span><span class="field-item-value">' + value + '</span></div>';
      host.insertAdjacentHTML('beforeend','<div class="common-item"><div class="field-list-box"><div class="field-list">' +
        (name ? field('技能名称',name) : '') + field('掌握程度',level) + '</div></div></div>');
    };
    card('示例软件','了解');
    card('','一般');
    const freshForm = () => {
      assert.equal(host.querySelector('form'),null);
      const edit = doc.createElement('form');
      edit.className = 'el-form basic-wrapper';
      edit.innerHTML = row('技能', category('batchSkill')) +
        row('掌握程度', '<div class="el-select"><input type="text" class="batchLevel" readonly></div>') +
        '<div class="btn-wrapper"><button type="button">取消</button><button type="button">保存</button></div>';
      const container = doc.createElement('div');
      container.className = 'common-item';
      container.append(edit);
      host.append(container);
      cascade('.batchSkill',{'语言类':['C','C++','C#'], '其他类':['工具乙','工具丙','工具丁','工具戊','工具己','制图','排版','渲染','建模']});
      const level = edit.querySelector('.batchLevel');
      level.onclick = () => {
        levelOpens++;
        const popup = doc.createElement('div');
        popup.className = 'el-select-dropdown el-popper';
        for (const text of levels) {
          const opt = doc.createElement('div');
          opt.className = 'el-select-dropdown__item';
          opt.textContent = text;
          opt.onclick = () => { level.value = text; popup.remove(); };
          popup.append(opt);
        }
        doc.body.append(popup);
      };
      edit.querySelector('button').onclick = () => saves++;
      edit.querySelector('button:last-child').onclick = () => {
        const name = edit.querySelector('.batchSkill').value;
        saved.push([name,level.value]);
        edit.remove();
        setTimeout(()=>card(incompleteCard ? '' : name,savedLevelOverride || level.value),80);
      };
    };
    host.querySelector('.custom-button').onclick = () => { opens++; freshForm(); };
    const skills = [['C++','精通'],['C#','了解'],['工具乙','熟悉'],['工具','精通'],['工具丙','了解']]
      .map(([skill_name,proficiency],i) => ({section:'skills',id:'batch'+i,label:skill_name,skill_name,proficiency,sort_order:i+10}));
    records.push(...skills);
    educationFixture = (req, results) => {
      assert.equal(req.sectionScope,'skills');
      const item = records.find(r=>r.id===req.bindings['g-form-1']);
      for (const [i, key] of ['skill_name','proficiency'].entries()) {
        results[i].source.field_key = 'skills.'+key;
        results[i].value.value = item[key];
      }
      if (wrongSource) results[1].source.record_id = 'ability';
    };
    const status = () => q('.ar-skill-actions [role=status]')?.textContent;
    const checked = () => root.querySelectorAll('.ar-skill-row input:checked').length;
    const selectSkill = async name => { q('.ar-skill-row input[aria-label="'+name+'"]').click(); await delay(); };
    const runSkills = async () => {
      await click('逐条填写并保存');
      for (let i=0; i<340 && button('停止批量填写'); i++) await delay(50);
      assert.ok(!button('停止批量填写'),status());
    };
    await reloadList();
    await click('选择IT 技能');
    const strictBatch = async () => {
      const auto = q('.ar-skill-skip input');
      assert.ok(auto.checked,'默认先检测，自动跳过网页缺项');
      auto.click();
      await delay();
      assert.equal(auto.checked,false);
    };
    await strictBatch();
    assert.equal(checked(),5);
    assert.match(q('.ar-skills').textContent,/网页为了解/,'同名但等级不合时显示网页实际等级');
    assert.doesNotMatch(q('.ar-skills').textContent,/等级待核/,'尚未检测时不根据固定等级猜测');
    assert.ok(q('.ar-skill-row input').disabled,'网页已有同名技能时禁止重复添加');
    assert.match(q('.ar-skills').textContent,/1 条记录未显示技能名/);
    assert.equal(opens,0,'查看列表不触发添加');
    assert.equal(button('取消等级待核项'),undefined);
    await selectSkill('工具乙');
    assert.equal(checked(),4);
    await click('清空');
    assert.ok(button('逐条填写并保存').disabled);
    await click('全选');
    await selectSkill('工具乙');
    assert.equal(checked(),4);
    await runSkills();
    assert.deepEqual(saved,[['C++','精通'],['C#','了解']],status());
    assert.match(status(),/工具.*未匹配/);
    assert.match(status(),/网页菜单没有同名技能/,'保留分类菜单失败原因');
    assert.equal(opens,3);
    assert.equal(levelOpens,2,'技能不匹配不尝试下一项或下一个等级');
    assert.equal(checked(),2);
    assert.ok(last('AR_FILL').payload.run_id);
    assert.equal(last('AR_FILL').payload.overrides.length,0);
    await click('清空');
    await selectSkill('工具丙');
    const previous = last('AR_FILL');
    const dialog = doc.createElement('div');
    dialog.setAttribute('role','dialog');
    doc.body.append(dialog);
    await runSkills();
    assert.match(status(),/弹窗/);
    dialog.remove();
    host.querySelector('.batchSkill').value = '网页已有值';
    await runSkills();
    assert.match(status(),/已有内容/);
    assert.equal(host.querySelector('.batchSkill').value,'网页已有值');
    host.querySelector('.batchSkill').value = '';
    wrongSource = true;
    await runSkills();
    assert.match(status(),/掌握程度.*未匹配/);
    wrongSource = false;
    assert.equal(last('AR_FILL'),previous);
    await click('逐条填写并保存');
    assert.ok(button('收起').disabled && button('切换模块').disabled);
    await click('停止批量填写');
    await delay(800);
    assert.match(status(),/已停止/);
    assert.equal(saved.length,2);
    host.querySelector('form').remove();
    freshForm();
    await click('清空');
    await selectSkill('工具乙');
    await runSkills();
    assert.match(status(),/掌握程度未匹配/);
    assert.equal(saved.length,2);
    assert.equal(host.querySelector('.batchLevel').value,'');
    host.querySelector('form').remove();
    freshForm();
    doc.querySelectorAll('.el-select-dropdown').forEach(el=>el.remove());
    await click('清空');
    await selectSkill('工具丙');
    await runSkills();
    assert.match(status(),/本次已核验保存 1 条/);
    assert.equal(checked(),0);
    assert.deepEqual(saved.at(-1),['工具丙','了解']);
    assert.equal(host.querySelector('form'),null);
    freshForm();
    skills[2].proficiency = '精通';
    await click('切换模块');
    await click('选择IT 技能');
    await strictBatch();
    await click('清空');
    await selectSkill('工具乙');
    await selectSkill('工具');
    incompleteCard = true;
    await runSkills();
    assert.match(status(),/未核实结果/);
    assert.ok(button('逐条填写并保存').disabled,'回读不确定时禁止自动重试');
    assert.equal(saved.length,4);
    assert.equal(opens,3);
    assert.equal(saves,0,'不能误点其他保存或取消');
    assert.equal(last('AR_SAVE_PAGE'),undefined);
    assert.equal(last('AR_SAVE_FIELD'),undefined);
    console.log('PASS 51job IT 技能批量：全选、排除、连续保存、跳过已有、来源冲突、名单不匹配、等级不匹配、中途停止及卡片缺项');
    await click('切换模块');
    {
      incompleteCard=false;
      const composite='C++ / 工具丁';
      const extras = [[composite,'精通'],['C/C++','精通'],['未列出的独立工具','了解'],['工具丙','熟悉']];
      for(const [i,[skill_name,proficiency]] of extras.entries()){
        records.push({id:'split'+i,section:'skills',label:skill_name,skill_name,proficiency,sort_order:51+i});
      }
      const gradeMismatch = skills[2].proficiency;
      skills[2].proficiency='熟悉';
      const close = e => {
        if (e.key!=='Escape') return;
        host.querySelectorAll('.jbs_select_panel').forEach(el=>el.remove());
        doc.querySelectorAll('.el-select-dropdown').forEach(el=>el.remove());
      };
      doc.addEventListener('keydown',close);
      freshForm();
      await reloadList();
      await click('选择IT 技能');
      const skillBox = name => {
        const boxes = [...root.querySelectorAll('.ar-skill-row input')];
        const box = boxes.find(input=>input.getAttribute('aria-label')===name);
        assert.ok(box, '未渲染目标技能 ' + name + ' / ' + (q('.ar-skills')?.textContent ?? q('.ar-shell').textContent).slice(-350));
        return box;
      };
      assert.ok(skillBox(composite).disabled);
      assert.match(skillBox(composite).closest('label').textContent,/已含 C\+\+/);
      assert.ok(!skillBox('C/C++').disabled,'紧凑斜杠不能自动拆分');
      const before = [saved.length,clicks.length,opens,last('AR_FILL'),last('AR_RESOLVE')];
      await click('检测可填项');
      for(let i=0;i<220 && button('停止检测');i++) await delay();
      assert.match(status(),/已检测/);
      assert.match(q('.ar-skill-menu').textContent,/精通、熟练、了解/);
      assert.match(q('.ar-skill-menu').textContent,/工具丁/);
      assert.deepEqual([saved.length,clicks.length,opens,last('AR_FILL'),last('AR_RESOLVE')],before);
      assert.equal(host.querySelector('.batchSkill').value,'');
      assert.equal(host.querySelector('.batchLevel').value,'');
      assert.equal(skillBox('未列出的独立工具').checked,false);
      assert.match(skillBox('工具乙').closest('label').textContent,/等级不匹配/);
      assert.ok(skillBox('C/C++').disabled);
      assert.equal(button('仅填 C++'),undefined);
      await click('清空');
      await click('仅填 工具丁');
      assert.equal(checked(),1);
      await runSkills();
      assert.deepEqual(saved.at(-1),['工具丁','精通'],status());
      assert.equal(saved.length,before[0]+1);
      assert.equal(last('AR_RESOLVE').bindings['g-form-1'],'split0');
      assert.equal(records.find(r=>r.id==='split0').skill_name,composite);
      assert.equal(saves,0);
      await click('切换模块');
      // 不单独点检测。先遇到技能、等级缺项，再遇到可写项，末条缺项不能额外弹出空表单。
      const batch = [['工具乙外接版','了解'],['工具戊','入门'],['工具己','熟练'],['未上架','精通']];
      for (const [i,[skill_name,proficiency]] of batch.entries()) {
        records.push({id:'scan'+i,section:'skills',label:skill_name,skill_name,proficiency,sort_order:80+i});
      }
      await reloadList();
      await click('选择IT 技能');
      assert.ok(q('.ar-skill-skip input').checked);
      await click('清空');
      for (const [name] of batch) await selectSkill(name);
      // 模拟分类数据滞后到达。只返回首屏分类时不应提前断言技能不存在。
      const deferOptions = event => {
        if (!event.target.matches('.batchSkill')) return;
        host.removeEventListener('click',deferOptions);
        const panel = event.target.closest('.jsb_three_layer_container').querySelector('.jbs_select_panel');
        const left = panel.querySelector('.cascader_panel_menu');
        const late = left.lastElementChild;
        panel.setAttribute('aria-busy','true');
        late.remove();
        setTimeout(()=>{ left.append(late); panel.removeAttribute('aria-busy'); },360);
      };
      host.addEventListener('click',deferOptions);
      const baseline = {adds:opens,saves:saved.length,clicks:clicks.length,requests:calls.length};
      await runSkills();
      assert.match(status(),/本次已核验保存 1 条.*跳过 3 条/);
      assert.equal(opens,baseline.adds+1);
      assert.deepEqual(saved.slice(baseline.saves),[['工具己','熟练']]);
      assert.deepEqual(clicks.slice(baseline.clicks),[['其他类','工具己']]);
      assert.deepEqual(calls.slice(baseline.requests).filter(c=>c.type==='AR_RESOLVE').map(c=>c.bindings['g-form-1']),['scan2']);
      assert.equal(calls.slice(baseline.requests).filter(c=>c.type==='AR_FILL').length,1);
      assert.equal(host.querySelector('form'),null);
      assert.match(skillBox('工具戊').closest('label').textContent,/等级不匹配/);
      assert.match(skillBox('未上架').closest('label').textContent,/无同名技能/);
      await click('全选可填项');
      assert.ok(batch.every(([name])=>skillBox(name).disabled && !skillBox(name).checked));
      await click('切换模块');
      freshForm();
      await reloadList();
      await click('选择IT 技能');
      await click('清空');
      await selectSkill('工具戊');
      await selectSkill('未上架');
      const plan = last('AR_RESOLVE');
      const attempt = last('AR_FILL');
      await runSkills();
      assert.match(status(),/本次已核验保存 0 条.*跳过 2 条/);
      assert.equal(last('AR_RESOLVE'),plan);
      assert.equal(last('AR_FILL'),attempt);
      assert.equal(host.querySelector('.batchSkill').value,'');
      assert.equal(host.querySelector('.batchLevel').value,'');
      assert.equal(checked(),0);
      assert.ok(button('逐条填写并保存').disabled);
      assert.equal(saved.length,baseline.saves+1);
      assert.equal(opens,baseline.adds+1);
      assert.equal(saves,0);
      await click('切换模块');
      await click('选择IT 技能');
      await click('清空');
      await selectSkill('未上架');
      const skillInput = host.querySelector('.batchSkill');
      skillInput.addEventListener('click',()=>{
        const menu = skillInput.closest('.jsb_three_layer_container').querySelector('.jbs_select_panel');
        menu.querySelector('.leaf').classList.remove('leaf');
      }, {once:true});
      await runSkills();
      assert.match(status(),/分类还有下级/,'未知层级不能报告菜单缺项');
      assert.equal(last('AR_RESOLVE'),plan);
      assert.equal(last('AR_FILL'),attempt);
      assert.equal(checked(),1);
      assert.equal(saved.length,baseline.saves+1);
      console.log('PASS 51job IT 技能默认预检，延迟菜单、名称及等级跳过、后续核验保存、全缺不写入、未知层级停止');
      records.splice(-batch.length);
      await click('切换模块');
      host.querySelector('form').remove();
      const priorities = [
        ['制图','熟练|精通'], ['排版','中级|了解|熟练'], ['渲染','专业|普通'], ['建模','精通|熟练'],
      ];
      for (const [i,[skill_name,proficiency]] of priorities.entries()) {
        records.push({id:'priority'+i,section:'skills',label:skill_name,skill_name,proficiency,sort_order:100+i});
      }
      freshForm();
      await reloadList();
      await click('选择IT 技能');
      const levelText = name => skillBox(name).closest('label').textContent;
      assert.match(levelText('排版'),/中级 → 了解 → 熟练/);
      await click('清空');
      for (const [name] of priorities) await selectSkill(name);
      const prior = saved.length;
      await click('检测可填项');
      for(let i=0;i<220 && button('停止检测');i++) await delay();
      assert.match(levelText('制图'),/本页选熟练/);
      assert.match(levelText('排版'),/本页选了解/);
      assert.match(levelText('建模'),/本页选精通/);
      assert.match(levelText('渲染'),/等级不匹配/);
      assert.equal(checked(),3);
      assert.equal(saved.length,prior);
      await runSkills();
      assert.deepEqual(saved.slice(prior),[['制图','熟练'],['排版','了解'],['建模','精通']],status());
      assert.equal(checked(),0);
      assert.deepEqual(records.slice(-priorities.length).map(r=>r.proficiency),priorities.map(row=>row[1]));
      await click('切换模块');
      // 高优先级重名时不能跳到低优先级，网页回读成另一可接受等级也不能算保存成功。
      const renderRecord = records.find(r=>r.id==='priority2');
      renderRecord.proficiency = '专业|普通';
      levels = ['普通','专业','专业'];
      freshForm();
      await reloadList();
      await click('选择IT 技能');
      await click('清空');
      await selectSkill('渲染');
      const beforeDuplicate = last('AR_FILL');
      await runSkills();
      assert.match(levelText('渲染'),/等级重名/);
      assert.equal(last('AR_FILL'),beforeDuplicate);
      assert.equal(saved.length,prior+3);
      await click('切换模块');
      levels = ['普通','专业'];
      savedLevelOverride = '普通';
      await click('选择IT 技能');
      await click('清空');
      await selectSkill('渲染');
      await runSkills();
      assert.deepEqual(saved.at(-1),['渲染','专业']);
      assert.match(status(),/未核实结果/);
      assert.ok(button('逐条填写并保存').disabled);
      savedLevelOverride = '';
      records.splice(-priorities.length);
      console.log('PASS 51job 等级按档案顺序匹配、反向优先级、备选、缺项、重名和保存后等级变化');
      await click('切换模块');
      // 同名等级覆盖。模拟点击卡片内的编辑，站点把旧卡换成带原值的表单。
      const updates = [], editing = [];
      const oldOpens = opens, oldClicks = clicks.length;
      let misdirect = false, extraCard = false;
      function editable(name, old) {
        card(name,old);
        const shell = host.lastElementChild;
        const view = shell.querySelector('.field-list');
        view.insertAdjacentHTML('beforeend','<div class="buttons-box"><span class="custom-button">删除</span>' +
          '<span class="custom-button">编辑</span></div>');
        view.querySelector('.custom-button').onclick=()=>saves++;
        view.querySelector('.custom-button:last-child').onclick=()=>{
          editing.push(name);
          shell.remove();
          freshForm();
          const form = host.querySelector('form');
          const skill = form.querySelector('.batchSkill');
          const grade = form.querySelector('.batchLevel');
          skill.value = misdirect ? '相似名称' : name;
          grade.value = old;
          form.querySelector('button').onclick=()=>{ form.remove(); host.append(shell); };
          form.querySelector('button:last-child').onclick=()=>{
            updates.push([skill.value,grade.value]);
            form.remove();
            editable(skill.value,grade.value);
            if (extraCard) card('其他意外新增',old);
          };
        };
        return shell;
      }
      levels = ['独立使用','了解','熟练'];
      const cases = [
        ['排版设计','熟练|了解'], ['数据处理','独立使用'], ['并行处理','了解'],
        ['图表','熟练'], ['工具组','高级|了解'], ['向量运算','独立使用'], ['模型构建','独立使用'],
      ];
      for(const [i,[skill_name,proficiency]] of cases.entries()){
        records.push({id:'edit'+i,section:'skills',label:skill_name,skill_name,proficiency,sort_order:150+i});
        editable(i===0?'办公类/排版设计':skill_name,'了解');
      }
      editable('图表','熟练');
      await reloadList();
      await click('选择IT 技能');
      assert.match(levelText('排版设计'),/了解 → 熟练/);
      assert.ok(!skillBox('排版设计').disabled && skillBox('排版设计').checked,'首选比原等级高时预选覆盖');
      assert.ok(skillBox('并行处理').disabled && skillBox('图表').disabled,'同等级或同名多卡不可覆盖');
      assert.ok(!skillBox('数据处理').checked,'无法判断自定义等级与当前等级的高低时不预选');
      assert.ok(button('仅新增并保存') && button('覆盖等级并保存'),'新增和覆盖分别可用');
      assert.equal(editing.length,0,'默认勾选不能打开编辑区');
      await click('取消覆盖');
      assert.ok(!skillBox('数据处理').checked && !skillBox('排版设计').checked);
      assert.ok(checked()>0,'取消覆盖不影响新增项');
      await click('全选新增和升级');
      assert.ok(!skillBox('数据处理').checked && skillBox('排版设计').checked);
      await click('清空');
      assert.equal(checked(),0);
      await selectSkill('数据处理');
      assert.equal(button('逐条填写并保存'),undefined);
      assert.equal(checked(),1);
      await click('取消覆盖');
      assert.equal(editing.length,0);
      await selectSkill('数据处理');
      await selectSkill('排版设计');
      assert.equal(checked(),2);
      const updateBatch = async (name='覆盖等级并保存')=>{
        await click(name);
        for(let i=0;i<340 && button('停止批量填写');i++) await delay(50);
        assert.ok(!button('停止批量填写'),status());
      };
      const cut = calls.length;
      await updateBatch();
      assert.deepEqual(updates,[['办公类/排版设计','熟练'],['数据处理','独立使用']],status());
      assert.match(status(),/本次已核验更新等级 2 条/);
      assert.deepEqual(editing,['办公类/排版设计','数据处理']);
      const attempts = calls.slice(cut).filter(c=>c.type==='AR_FILL');
      assert.equal(attempts.length,2);
      for (const {payload} of attempts) {
        assert.deepEqual(Array.from(payload.selected),['f_0002']);
        assert.deepEqual(Array.from(payload.overrides),['f_0002']);
        assert.deepEqual(Object.keys(payload.values),['f_0002']);
      }
      assert.equal(opens,oldOpens);
      assert.equal(clicks.length,oldClicks,'不得重新选择技能名');
      assert.equal(saves,0);
      assert.ok(skillBox('数据处理').disabled);
      const beforeSkip = last('AR_FILL');
      await selectSkill('工具组');
      await updateBatch();
      assert.equal(last('AR_FILL'),beforeSkip,'只有原等级可选时不再次写入');
      assert.equal(updates.length,2);
      assert.equal(host.querySelector('form'),null);
      await click('切换模块');
      freshForm();
      const draft = host.querySelector('form');
      draft.querySelector('button').onclick=()=>draft.remove();
      await click('选择IT 技能');
      await click('清空');
      await selectSkill('向量运算');
      draft.querySelector('.batchLevel').value='临时输入';
      const editsBefore = editing.length;
      await updateBatch('关闭空表，覆盖等级并保存');
      assert.match(status(),/已有内容|发生变化/);
      assert.ok(draft.isConnected);
      assert.equal(editing.length,editsBefore);
      draft.querySelector('.batchLevel').value='';
      await selectSkill('向量运算');
      await updateBatch('关闭空表，覆盖等级并保存');
      assert.deepEqual(updates.at(-1),['向量运算','独立使用'],status());
      assert.ok(!draft.isConnected);
      const lastFill = last('AR_FILL');
      misdirect=true;
      await selectSkill('模型构建');
      await updateBatch();
      assert.match(status(),/原等级不符/);
      assert.equal(last('AR_FILL'),lastFill);
      assert.equal(updates.length,3);
      host.querySelector('form button').click();
      misdirect=false;
      await click('切换模块');
      await click('选择IT 技能');
      await click('清空');
      await selectSkill('模型构建');
      extraCard=true;
      await updateBatch();
      assert.match(status(),/未核实结果/,'总数异常时禁止继续');
      assert.equal(opens,oldOpens);
      assert.equal(clicks.length,oldClicks);
      assert.equal(saves,0);
      assert.equal(last('AR_SAVE_PAGE'),undefined);
      records.splice(-cases.length);
      console.log('PASS 51job 手动勾选覆盖等级、多条原卡编辑、只改等级、同值重名、空表保护、错卡和保存异常');
      await click('切换模块');
      extraCard=false;
      const promotionCases = [
        ['排程','精通','熟练'], ['图像处理','熟练','精通'], ['版本管理','精通|了解','熟练'],
        ['外语排版','精通|熟练','熟练'], ['检测工具','独立操作|辅助操作','辅助操作'],
        ['分析库','熟练','熟练'], ['自定义工具','一级认证','实践中'],
      ];
      for(const [i,[skill_name,proficiency,current]] of promotionCases.entries()){
        records.push({id:'promote'+i,section:'skills',label:skill_name,skill_name,proficiency,sort_order:210+i});
        editable(skill_name,current);
      }
      levels = ['了解','熟练','辅助操作','独立操作'];
      freshForm();
      await reloadList();
      await click('选择IT 技能');
      const promotionBefore = {edits:editing.length, updates:updates.length, fills:last('AR_FILL'), plans:last('AR_RESOLVE')};
      assert.match(levelText('排程'), /将升级.*熟练 → 精通/);
      assert.ok(skillBox('排程').checked && skillBox('版本管理').checked && skillBox('外语排版').checked);
      assert.ok(skillBox('检测工具').checked,'档案中的自定义等级可按指定顺序匹配');
      assert.ok(!skillBox('图像处理').checked && !skillBox('自定义工具').checked);
      assert.ok(skillBox('分析库').disabled);
      await selectSkill('检测工具');
      await click('检测可填项');
      for(let i=0;i<220 && button('停止检测');i++) await delay();
      assert.match(status(),/已检测/);
      assert.ok(!skillBox('检测工具').checked,'手动取消优先于重新检测');
      assert.ok(!skillBox('版本管理').checked,'首选不存在时不能默认降到低于网页原值的备选');
      assert.ok(!skillBox('外语排版').checked && skillBox('外语排版').disabled,'网页已经是可用首选');
      assert.ok(!skillBox('排程').checked && skillBox('排程').disabled,'菜单没有可用目标不预选');
      assert.equal(last('AR_FILL'),promotionBefore.fills);
      assert.equal(last('AR_RESOLVE'),promotionBefore.plans);
      assert.equal(editing.length,promotionBefore.edits);
      host.querySelector('form').remove();
      await click('切换模块');
      await click('选择IT 技能');
      // 不手动检测。实测菜单缺少首选时，保留原等级，仅保存唯一实际升级。
      await selectSkill('排程');
      const newPicks = [...root.querySelectorAll('.ar-skill-row:not(.ar-skill-update) input:checked')].length;
      assert.ok(newPicks>0);
      await updateBatch();
      assert.deepEqual(updates.slice(promotionBefore.updates),[['检测工具','独立操作']],status());
      assert.equal(checked(),newPicks,'覆盖后保留原本勾选的新增项，不重新勾选跳过项');
      assert.equal(opens,oldOpens);
      assert.equal(clicks.length,oldClicks);
      assert.equal(saves,0);
      levels=['熟练','精通','了解'];
      await click('切换模块');
      await click('选择IT 技能');
      assert.ok(skillBox('排程').checked && skillBox('版本管理').checked && skillBox('外语排版').checked);
      assert.ok(!skillBox('图像处理').checked && !skillBox('检测工具').checked);
      await updateBatch();
      assert.deepEqual(updates.slice(-3),[['排程','精通'],['版本管理','精通'],['外语排版','精通']],status());
      assert.equal(opens,oldOpens);
      assert.equal(clicks.length,oldClicks);
      assert.equal(saves,0);
      records.splice(-promotionCases.length);
      console.log('PASS 51job 默认勾选等级升级，取消后重检、备选不降级、自定义优先级、新增与覆盖隔离');
      doc.removeEventListener('keydown',close);
      skills[2].proficiency=gradeMismatch;
      records.splice(-extras.length);
      await click('切换模块');
      console.log('PASS 51job IT 技能菜单检测不写值、不保存，组合判重、等级冲突和明确选定分项');
    }
    // 同一构建包测试两步确认、已有值保护、字段白名单、本机记忆和撤销。
    doc.querySelector('.resume-content').insertAdjacentHTML('beforeend',
      mod('工作经历',form(row('日常承担的业务',area('ai-example')) + row('部门',input('ai-existing','原有内容')))));
    records.push({id:'office',section:'work',sort_order:1,label:'示例工作'});
    aiMode=true;
    const key = 'work.work_description';
    educationFixture = (req,results) => {
      const first = req.summary.fields[0];
      results[1].source.field_key = 'work.department';
      results[1].value.value='新部门';
      if (first.keyCandidates?.[0]===key) {
        results[0].source.field_key=key;
        results[0].value.value='已核对的工作内容';
        return null;
      }
      results[0]={field_id:first.fieldId,status:'missing',reason:'未匹配'};
      return {section:'work',form_revision:req.summary.formRevision,
        fields:[{field_id:first.fieldId,label:first.label,control:first.control.type,keys:[key]}]};
    };
    const aiBefore=last('AR_FILL');
    const askCount=()=>calls.filter(c=>c.type==='AR_ASSIST').length;
    await reloadList();
    await click('选择工作经历');
    await chooseRecord('office');
    await click('解析并匹配');
    await click('再次解析');
    assert.equal(askCount(),0);
    assert.equal(doc.querySelector('.ai-example').value,'');
    await click('AI 解析');
    assert.match(q('.ar-assist').textContent,/日常承担的业务/);
    assert.equal(askCount(),0);
    assert.doesNotMatch(q('.ar-assist').textContent,/原有内容|新部门/);
    const aiReply = (p,k) => ({ok:true,assist:{session_id:p.session_id,profile_revision:1,
      suggestions:[{field_id:p.field_ids[0],field_key:k,requires_confirmation:true}]}});
    assistFixture=()=>({ok:false,error:'服务端未配置密钥'});
    await click('发送至 DeepSeek');
    assert.match(q('.ar-assist').textContent,/未配置/);
    assistFixture=p=>aiReply(p,'education.school_name');
    await click('发送至 DeepSeek');
    assert.match(q('.ar-assist').textContent,/超出/);
    assert.equal(button('采用并预览'),undefined);
    assistFixture=p=>aiReply(p,key);
    await click('发送至 DeepSeek');
    assert.deepEqual(Object.keys(last('AR_ASSIST').payload).sort(),['field_ids','form_revision','profile_id','session_id']);
    assert.equal(last('AR_ASSIST').payload.field_ids.length,1);
    assert.equal(button('采用并预览').disabled,true);
    q('.ar-assist-row input').click();
    await delay();
    q('.ar-assist-row label + label input').click();
    await delay();
    await click('采用并预览');
    await delay(90);
    assert.equal(last('AR_RESOLVE').summary.fields[0].keyCandidates[0],key);
    assert.equal(last('AR_FILL'),aiBefore);
    assert.equal(doc.querySelector('.ai-example').value,'');
    assert.equal(q('.ar-tag-ai')?.textContent.trim(),'AI 建议 · 已采用');
    assert.equal(Object.values(savedMappings).length,1);
    assert.equal(Object.values(savedMappings)[0],key);
    assert.doesNotMatch(JSON.stringify(savedMappings),/已核对的工作内容|原有内容/);
    await click('再次解析');
    assert.match(q('.ar-assist').textContent,/已记住/);
    await click('忘记映射');
    assert.equal(askCount(),3);
    assert.equal(Object.keys(savedMappings).length,0);
    await click('发送至 DeepSeek');
    q('.ar-assist-row input').click();
    await delay();
    await click('采用并预览');
    assert.equal(Object.keys(savedMappings).length,0);
    await confirmJob();
    assert.equal(doc.querySelector('.ai-example').value,'已核对的工作内容');
    assert.equal(doc.querySelector('.ai-existing').value,'原有内容');
    assert.equal(saves,0);
    assert.equal(last('AR_SAVE_FIELD'),undefined);
    assert.equal(last('AR_SAVE_PAGE'),undefined);
    console.log('PASS 51job AI：主动发送、候选校验、采用与确认分离、映射复用及删除、已有值保护');

  }
  await click('收起');
  for (const other of [url.replace('xyz.', 'other.'), url.replace('https:', 'http:'), url + '-copy']) {
    dom.reconfigure({ url: other });
    await click('简');
    assert.equal(q('.ar-jobs'),null);
    await click('收起');
  }
  console.log('PASS 51job 构建包：站点边界、分表选择、指定记录、方案失效、文本/多行/下拉/教育联想、家庭分组、语言分段、技能重名、奖项、证书、申请说明、保留已有值、普通匹配未触发保存');
} finally {
  w.close();
}
