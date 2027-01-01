// 独立合成页。可在 JSDOM 和隔离的 Chromium 中执行，只有档案与扩展后台使用模拟响应。
export async function verifySkillEdit(bundle, manifest) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let root, receive;
  const button = label => [...(root?.querySelectorAll('button') ?? [])].find(b =>
    b.getAttribute('aria-label') === label || b.textContent.trim().startsWith(label));
  const status = () => root?.querySelector('.ar-skills [role=status]')?.textContent ?? '';
  const check = (ok, reason) => { if (!ok) throw Error(reason + ' ' + status()); };
  const wait = async (ready, reason) => {
    for (let i = 0; i < 240; i++) {
      if (ready()) return;
      await sleep(50);
    }
    check(false, reason);
  };
  const click = async label => {
    await wait(() => button(label) && !button(label).disabled, '缺少可用按钮 ' + label + ' / ' + root?.textContent?.slice(-180));
    button(label).click();
    await sleep(50);
  };
  const records = ['绘图工具','编排工具','新工具'].map((skill_name, sort_order) => ({
    section:'skills', id:'entry'+sort_order, label:skill_name, skill_name, sort_order, proficiency:'精通',
  }));
  const archive = { ok:true, profileId:'p', records };
  const trace = { edits:[], saves:[], adds:0, fills:[], other:0, nameClicks:0 };
  const mock = async req => {
    if (req.type === 'AR_GET_STATE') return { ...archive, state:{connected:true} };
    if (req.type === 'AR_LIST_PROFILES') return { ...archive, profiles:[{id:'p',name:'合成档案'}] };
    if (req.type === 'AR_LIST_RECORDS') return archive;
    if (req.type === 'AR_RESOLVE') {
      const row = records.find(r => r.id === req.bindings['g-form-1']);
      const results = req.summary.fields.map((f,i) => {
        const key = ['skill_name','proficiency'][i];
        return { field_id:f.fieldId, status:'resolved', confidence:'high', value:{type:'string',value:row[key]},
          source:{ record_id:row.id, field_key:'skills.'+key, match_method:'alias' } };
      });
      return { ...archive, resolve:{schema_version:1, profile_revision:1, session_id:'s',
        expires_at:new Date(Date.now()+60000).toISOString(), results, group_bindings:[], warnings:[]} };
    }
    if (req.type === 'AR_FILL') {
      trace.fills.push([req.payload.selected,req.payload.overrides,Object.keys(req.payload.values)]);
      const reply = await new Promise(resolve => receive(req,{},resolve));
      return { ...reply, report:{session_id:'s',stats:{filled:reply.items?.length}} };
    }
    trace.other++;
    return {ok:false,error:'未预期操作'};
  };
  const runtime = { id:'fixture', getManifest:()=>manifest, onMessage:{addListener:fn=>{ receive=fn; }},
    sendMessage:(req,callback)=>{ void mock(req).then(callback); } };
  window.chrome ??= {};
  window.chrome.runtime = runtime;
  window.browser = { runtime, storage:{local:{get:async()=>({})}} };
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(options) { root=attach.call(this,options); return root; };

  document.body.innerHTML = '<main class="resume-content"><div class="resume-module common">' +
    '<div class="resume-module-header"><div class="left"><span class="title">IT 技能</span></div>' +
    '<div class="right"><span class="custom-button">添加</span></div></div><div class="common-item"></div></div></main>';
  document.querySelector('.custom-button').onclick = () => trace.adds++;
  const list = document.querySelector('.common-item');
  const row = (label,control) => '<div class="el-form-item"><label class="el-form-item__label">'+label+
    '</label><div class="el-form-item__content">'+control+'</div></div>';
  let mode = 'normal';
  function card(name) {
    const box = document.createElement('div');
    box.className = 'field-list-box';
    box.innerHTML = '<div class="field-list"><div class="buttons-box"><span class="custom-button">编辑</span>'+
      '<span class="custom-button">删除</span></div><div class="field-item"><span class="field-item-label">技能</span>'+
      '<span class="field-item-value">'+name+'</span></div><div class="field-item"><span class="field-item-label">掌握程度</span>'+
      '<span class="field-item-value">熟练</span></div></div>';
    list.append(box);
    list.insertAdjacentHTML('beforeend','<div class="divider"></div>');
    const level = box.querySelector('.field-item:last-child .field-item-value');
    box.querySelector('.custom-button:last-child').onclick = () => trace.other++;
    box.querySelector('.custom-button').onclick = () => {
      trace.edits.push(name);
      const wrapper = document.createElement('div');
      const form = document.createElement('form');
      form.className = 'el-form basic-wrapper el-form--label-top';
      form.innerHTML = row('技能','<div class="jsb_three_layer_container el-tooltip"><div class="jbs_three_layers_input">'+
        '<div><div><div class="el-input"><input class="el-input__inner"></div></div></div></div></div>') +
        row('掌握程度','<div class="el-select el-tooltip"><div class="el-input el-input--suffix">'+
          '<input class="el-input__inner" readonly></div><div class="el-select-dropdown el-popper" hidden></div></div>') +
        '<div class="btn-wrapper"><button type="button">取消</button><button type="button">保存</button></div>';
      const [skill,grade] = form.querySelectorAll('input');
      skill.value = name;
      grade.value = level.textContent;
      skill.onclick = () => trace.nameClicks++;
      const menu = form.querySelector('.el-select-dropdown');
      for (const label of ['一般','熟练','精通']) {
        const opt = document.createElement('div');
        opt.className = 'el-select-dropdown__item';
        opt.textContent = label;
        opt.onclick = () => { grade.value=label; menu.hidden=true; };
        menu.append(opt);
      }
      grade.onclick = () => { menu.hidden=false; };
      const decoy = document.createElement('div');
      const cancel = () => { box.hidden=false; wrapper.remove(); decoy.remove(); };
      form.querySelector('button').onclick = cancel;
      form.querySelector('button:last-child').onclick = () => {
        trace.saves.push([skill.value,grade.value]);
        setTimeout(() => { level.textContent=grade.value; cancel(); },80);
      };
      box.hidden=true;
      wrapper.append(form);
      wrapper.insertAdjacentHTML('beforeend','<div class="el-dialog__wrapper base-dialog center" hidden></div>');
      if (mode==='misplaced') list.append(wrapper);
      else box.after(wrapper);
      if (mode==='multiple') wrapper.append(form.cloneNode(true));
      // 层级、可见值都一样，但紧邻的是另一张隐藏卡。不能只靠标签和选择器放行。
      if (mode==='differentCard') {
        decoy.className = 'field-list-box';
        decoy.hidden = true;
        wrapper.before(decoy);
      }
    };
    return box;
  }
  card('已有工具');
  const target = card('绘图工具');
  card('编排工具');
  card('末尾工具');
  document.addEventListener('keydown',e=>{
    if (e.key==='Escape') document.querySelectorAll('.el-select-dropdown').forEach(n=>n.hidden=true);
  });
  (0,eval)(bundle);
  await click('简');
  await click('选择IT 技能');
  const run = async () => {
    await click('覆盖等级并保存');
    await wait(()=>!button('停止批量填写'),'执行未结束');
  };
  await run();
  check(JSON.stringify(trace.saves)===JSON.stringify([['绘图工具','精通'],['编排工具','精通']]),'行内覆盖未连续保存两条');
  check([...list.querySelectorAll('.field-list-box')].map(b=>b.querySelector('.field-item:last-child .field-item-value').textContent)
    .join(',')==='熟练,精通,精通,熟练','相邻卡片或原等级异常');
  check(trace.fills.length===2 && trace.fills.every(args=>args.every(ids=>ids.length===1 && ids[0]==='f_0002')),'覆盖应只写等级');
  check(!list.querySelector('form') && status().includes('已核验更新等级 2 条'),'保存后未核验');
  await click('切换模块');
  target.querySelector('.field-item:last-child .field-item-value').textContent='熟练';
  target.querySelector('.custom-button').click();
  await click('选择IT 技能');
  const blocked = () => ![...root.querySelectorAll('.ar-skill-row input:checked')].some(n=>n.getAttribute('aria-label')==='绘图工具')
    && ['逐条填写并保存','仅新增并保存','检测可填项','覆盖等级并保存'].every(s=>!button(s)||button(s).disabled);
  check(blocked() && list.querySelector('form') && trace.fills.length===2,'用户已打开的编辑区不能当作新增表单');
  check(list.querySelector('form .el-select input').value==='熟练','未确认的编辑应保留');
  list.querySelector('form button').click();
  for (mode of ['misplaced','multiple','differentCard']) {
    await click('切换模块');
    await click('选择IT 技能');
    await run();
    const expected = mode==='multiple' ? '2 张技能表单' : '与原技能卡位置不符';
    check(status().includes(expected),mode+' 应显示对应的拦截原因');
    check(list.querySelector('form') && trace.fills.length===2 && trace.saves.length===2, mode+' 禁止写入或关闭表单');
    list.querySelector('form button').click();
  }
  check(trace.edits.length===6 && !trace.other && !trace.adds && !trace.nameClicks,'误触其他动作');
  return { verified:trace.saves.length, additions:trace.adds, other:trace.other, blocked:4 };
}
