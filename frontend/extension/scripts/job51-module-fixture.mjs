// 与浏览器离线验证共用此场景。站点和后台使用合成数据，面板、执行器和回读来自实际构建包。
export async function verifyModules(bundle, manifest) {
  const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
  let root, receive, request, response, stray = 0, fills = 0, dayClicks = 0, wrongSource = false;
  const check = (ok, why) => { if (!ok) throw Error(why+' / '+root?.querySelector('.ar-shell')?.textContent.slice(-290)); };
  const wait = async (predicate, why) => {
    for(let i=0;i<140;i++) { if(predicate()) return; await sleep(40); }
    check(false,why);
  };
  const btn = text => [...root.querySelectorAll('button')].find(n=>n.getAttribute('aria-label')===text || n.textContent.trim().startsWith(text));
  const click = async text => {
    await wait(()=>btn(text) && !btn(text).disabled,'找不到 '+text);
    btn(text).click();
    await sleep(65);
  };
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(options) { root=attach.call(this,options); return root; };
  const records = ['campus','social_practice','project','work','certificates','certificates'].map((section,i)=>({
    section, id:'r'+i, label:'合成条目'+i, sort_order:i,
  }));
  const archive = {ok:true,profileId:'p',records};
  const values = {
    basics:[['self_introduction','擅长梳理需求并验证结果。']],
    campus:[['start_date','2025-07-03'],['end_date','2025-07-18'],['content','组织社团展览']],
    social_practice:[['start_date','2025-07-03'],['end_date','2025-07-18'],['description','参与社区调研']],
    project:[['start_date','2025-07-03'],['end_date','2025-07-18'],['project_description','搭建教学演示平台']],
    certificates:[['certificate_name','合成证书乙'],['obtain_date','2025-07-18']],
  };
  const mock = async req => {
    if(req.type==='AR_GET_STATE') return {...archive,state:{connected:true}};
    if(req.type==='AR_LIST_PROFILES') return {...archive,profiles:[{id:'p',name:'测试'}]};
    if(req.type==='AR_LIST_RECORDS') return archive;
    if(req.type==='AR_RESOLVE') {
      request=req;
      const section=req.sectionScope;
      const results=req.summary.fields.map((f,i)=>{
        const [key,value]=values[section][i];
        return {field_id:f.fieldId,status:'resolved',confidence:'high',value:{type:'string',value},
          source:{field_key:wrongSource?'basics.self_introduction':section+'.'+key,
            record_id:req.bindings?.[f.groupId]??null,match_method:'alias'}};
      });
      return {...archive,resolve:{schema_version:1,profile_revision:1,session_id:'demo',
        expires_at:new Date(Date.now()+60000).toISOString(),results,group_bindings:[],warnings:[]}};
    }
    if(req.type==='AR_FILL') {
      fills++;
      response=await new Promise(resolve=>receive(req,{},resolve));
      return {...response,report:{session_id:'demo',stats:{filled:response.items?.length}}};
    }
    stray++;
    return {ok:false,error:'不应请求其他操作'};
  };
  const runtime={id:'fixture',getManifest:()=>manifest,onMessage:{addListener:f=>{receive=f;}},
    sendMessage:(req,callback)=>{void mock(req).then(callback);}};
  window.chrome ??= {};
  window.chrome.runtime=runtime;
  window.browser={runtime,storage:{local:{get:async()=>({})}}};
  const row=(label,control)=>'<div class="el-form-item"><label class="el-form-item__label">'+label+
    '</label><div class="el-form-item__content">'+control+'</div></div>';
  const day='<div class="el-date-editor el-date-editor--date"><input></div>';
  const mod=(title,id,action='添加')=>'<div class="resume-module common" id="'+id+'"><div class="resume-module-header">'+
    '<span class="title">'+title+'</span><div class="right"><span class="custom-button">'+action+
    '</span></div></div><div class="common-item"></div></div>';
  document.body.innerHTML='<main class="resume-content">'+mod('自我评价','evaluation','编辑')+
    mod('在校实践经验','practice')+mod('获得证书','cert')+mod('导师评价','foreign','编辑')+'</main>';
  function prepare(id,html) {
    const area=document.getElementById(id);
    area.querySelector('.custom-button').onclick=()=>{
      const target=area.querySelector('.common-item');
      target.innerHTML='<form class="el-form basic-wrapper">'+html+'<button type="button">保存</button></form>';
      target.querySelector('button').onclick=()=>stray++;
      target.querySelectorAll('.el-date-editor input').forEach(editor=>editor.onfocus=()=>{
        const popup=document.createElement('div');
        popup.className='el-picker-panel el-date-picker el-popper custom-picker-popper';
        popup.innerHTML='<div class="el-date-picker__header"><span class="el-date-picker__header-label">2025 年</span>'+
          '<span class="el-date-picker__header-label">7 月</span></div><table class="el-date-table"><tbody><tr></tr></tbody></table>';
        for(const d of ['03','18']) {
          const cell=document.createElement('td');
          cell.className='available';
          cell.innerHTML='<div><span>'+Number(d)+'</span></div>';
          cell.onclick=()=>{ dayClicks++; editor.value='2025-07-'+d; popup.remove(); editor.dispatchEvent(new Event('change',{bubbles:true})); };
          popup.querySelector('tr').append(cell);
        }
        document.body.append(popup);
      });
    };
  }
  prepare('evaluation',row('自我评价','<textarea></textarea>')+row('导师评价','<textarea></textarea>'));
  prepare('practice',row('开始日期',day)+row('结束日期',day)+row('项目描述','<textarea></textarea>'));
  prepare('cert',row('证书名称','<input>')+row('获得时间',day));
  (0,eval)(bundle);
  await sleep(50);
  await click('简');
  check(btn('选择自我评价') && btn('选择在校实践经验') && btn('选择获得证书') && !btn('选择导师评价'),'模块入口或边界错误');
  const picker=()=>root.querySelector('#ar-job51-record');
  async function select(id) {
    picker().value=id;
    picker().dispatchEvent(new Event('change'));
    await sleep(45);
  }
  async function confirm(count) {
    response=null;
    await click('确认填充');
    await wait(()=>response,'未收到回读');
    check(response.ok && response.items.length===count && response.items.every(r=>r.status==='filled'&&r.verified),'填写或回读失败 '+JSON.stringify(response.items));
    await wait(()=>!btn('切换模块').disabled,'没有结束');
    await click('切换模块');
  }
  await click('选择自我评价');
  await click('编辑自我评价');
  await wait(()=>btn('解析并匹配'),'编辑展开后应自动进入自我评价');
  check(!picker(),'自我评价不需要绑定');
  await click('解析并匹配');
  check(request.sectionScope==='basics' && request.summary.fields.length===1 && !request.summary.fields[0].groupId,'评价范围有误');
  await confirm(1);
  const notes=document.querySelectorAll('#evaluation textarea');
  check(notes[0].value==='擅长梳理需求并验证结果。' && !notes[1].value,'评价误填');
  await click('选择在校实践经验');
  await click('新增在校实践经验');
  for(const [id,section,description] of [['r1','social_practice','参与社区调研'],['r0','campus','组织社团展览'],['r2','project','搭建教学演示平台']]) {
    document.querySelectorAll('#practice input,#practice textarea').forEach(n=>n.value='');
    if (id!=='r1') await click('选择在校实践经验');
    await wait(()=>picker() && picker().options.length===4,'应自动进入对应实践表单');
    check([...picker().options].map(o=>o.value).join(',')===',r0,r1,r2' && btn('解析并匹配').disabled,'未限定实践来源');
    await select(id);
    await click('解析并匹配');
    check(request.sectionScope===section && request.bindings['g-form-1']===id && request.summary.fields.length===3 &&
      request.summary.fields.every(f=>f.section===section && f.groupId==='g-form-1'),'实践记录未绑定或混用来源');
    if(section==='social_practice') await click('再次解析');
    check(request.sectionScope===section && request.bindings['g-form-1']===id,'重新解析丢失来源');
    await confirm(3);
    check([...document.querySelectorAll('#practice input,#practice textarea')].map(n=>n.value).join(',')==='2025-07-03,2025-07-18,'+description,'实践值不完整');
  }
  document.querySelectorAll('#practice input,#practice textarea').forEach(n=>n.value='');
  await click('选择在校实践经验');
  await select('r0');
  wrongSource=true;
  await click('解析并匹配');
  await click('确认填充');
  check(fills===4 && !document.querySelector('#practice textarea').value,'跨区段来源必须拦截');
  wrongSource=false;
  await click('切换模块');
  await click('选择获得证书');
  await click('新增获得证书');
  await wait(()=>picker() && picker().options.length===3,'新增展开后应自动进入证书');
  check([...picker().options].map(o=>o.value).join(',')===',r4,r5' && !root.querySelector('.ar-jobs input[type=checkbox]'),'无备注的证书表不得提供其他选项');
  await select('r5');
  await click('解析并匹配');
  check(request.sectionScope==='certificates' && request.bindings['g-form-1']==='r5','证书记录错误');
  await confirm(2);
  check([...document.querySelectorAll('#cert input')].map(n=>n.value).join(',')==='合成证书乙,2025-07-18','证书值有误');
  check(dayClicks===7 && fills===5 && !stray && notes[0].value==='擅长梳理需求并验证结果。','日历、跨表或自动保存异常');
  // 另一个模块，工具栏新增和原卡编辑并存。每次保存后重建整个列表。
  const area=document.querySelector('#cert .common-item');
  const header=document.querySelector('#cert .right');
  let saves=0, adds=0, edits=0, wrong=false;
  const certificates=[['已存凭证','2022-01-21']];
  const display=()=>{
    area.innerHTML=certificates.map(([name,date])=>'<div class="field-list-box"><div class="field-list">'+
      '<div class="buttons-box"><span class="custom-button">编辑</span></div>'+
      ['证书名称','获得时间'].map((k,i)=>'<div class="field-item"><span class="field-item-label">'+k+
        '</span><span class="field-item-value">'+(i?date:name)+'</span></div>').join('')+'</div></div>').join('');
    area.querySelectorAll('.custom-button').forEach((el,i)=>el.onclick=()=>open(i));
  };
  function open(i) {
    if (i<0) adds++; else edits++;
    const box=document.createElement('div');
    box.innerHTML='<form class="el-form">'+row('证书名称','<input>')+row('获得时间','<input>')+
      '<div class="btn-wrapper"><button type="button">取消</button><button type="button">保存</button></div></form>';
    if(i>=0) area.children[i].hidden=true;
    area.append(box);
    box.querySelector('button').onclick=()=>stray++;
    box.querySelector('button:last-child').onclick=()=>{
      saves++;
      const vals=[...box.querySelectorAll('input')].map(n=>n.value);
      if (wrong) vals[0]='其他记录';
      if(i<0) certificates.push(vals); else certificates[i]=vals;
      setTimeout(display,75);
    };
  }
  display();
  header.querySelector('.custom-button').onclick=()=>open(-1);
  await click('收起'); await click('简');
  await click('选择获得证书');
  check(!edits&&!adds&&!saves,'选择不应展开网页');
  await click('编辑获得证书');
  const fillCertificate=async()=>{
    await wait(()=>picker()?.options.length===3,'等待绑定证书');
    check(picker().value==='', '切换后必须重新选档案记录');
    await select('r5');
    await click('解析并匹配');
    response=null;
    await click('确认填充');
    await wait(()=>response?.ok && !btn('切换模块')?.disabled,'证书未完成回读');
    check(response.items.length===2 && response.items.every(r=>r.status==='filled'&&r.verified),'切换验证需两项写入成功');
  };
  await fillCertificate();
  const input=area.querySelector('form input');
  check(!saves&&!adds&&edits===1,'填完不能擅自保存');
  const stored=input.value;
  input.value='';
  await click('保存并新增');
  check(!saves&&!adds && root.textContent.includes('证书名称') && root.textContent.includes('手动'),'有空项时必须提示并保留表单');
  input.value=stored;
  area.querySelector('form .el-form-item').classList.add('is-error');
  await click('保存并新增');
  check(!saves&&!adds,'网页校验失败不保存');
  area.querySelector('form .el-form-item').classList.remove('is-error');
  const next=btn('保存并新增');
  next.click(); next.click();
  await wait(()=>adds===1 && picker() && picker().value==='','保存后未自动进入新增');
  check(saves===1 && edits===1 && !stray && certificates[0][0]==='合成证书乙','保存不能连点或错卡');
  await wait(()=>btn('保存并编辑')?.disabled && root.textContent.includes('还没填'),'空白表应提示缺项并禁用保存');
  btn('保存并编辑').click();
  check(saves===1&&edits===1&&adds===1,'空白新增不自动取消或保存');
  values.certificates[0][1]='另一张合成凭证';
  await fillCertificate();
  wrong=true;
  await click('保存并编辑');
  await wait(()=>root.textContent.includes('未核验') || root.textContent.includes('未能核验'),'保存结果不符必须给出明确提示');
  check(saves===2&&edits===1&&adds===1&&!stray,'保存结果异常不得继续编辑或重复保存');
  return {fills,dayClicks,stray,saves,adds,edits};
}
