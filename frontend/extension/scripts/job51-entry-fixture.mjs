// 同一个模块可以同时有标题栏「添加」和各条记录的「编辑」。只观察页面实际收到的点击。
export async function verifyEntries(bundle, manifest) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let root;
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (options) { root=attach.call(this, options); return root; };
  const events=[];
  const runtime={id:'fixture',getManifest:()=>manifest,onMessage:{addListener:()=>{}},sendMessage:(req,done)=>{
    if (!['AR_GET_STATE','AR_LIST_PROFILES','AR_LIST_RECORDS'].includes(req.type)) events.push(req.type);
    done({ok:true,profileId:'p',profiles:[{id:'p',name:'示例'}],state:{connected:true},records:[]});
  }};
  window.chrome ??= {};
  window.chrome.runtime=runtime;
  window.browser={runtime,storage:{local:{get:async()=>({})}}};
  const field=(label,value)=>'<div class="field-item"><span class="field-item-label">'+label+
    '</span><span class="field-item-value">'+value+'</span></div>';
  const action=(label,data)=>'<span class="custom-button" data-action="'+data+'">'+label+'</span>';
  const card=(key,fields)=>'<div class="field-list-box"><div class="field-list"><div class="buttons-box">'+
    action('删除','delete')+action('编辑',key)+'</div>'+fields+'</div></div>';
  const mod=(key,title,body,header=action('添加',key+'-add'))=>'<div class="resume-module" id="'+key+'">'+
    '<div class="resume-module-header"><span class="title">'+title+'</span><div class="right">'+header+'</div></div>'+
    '<div class="common-item">'+body+'</div></div>';
  const cert=(key,name)=>card(key,field('证书名称',name)+field('证书编号','不要显示编号'));
  const draft='<form class="el-form"><div class="el-form-item"><label class="el-form-item__label">工作单位</label>'+
    '<input value="未保存内容"></div><button type="button" data-action="save">保存</button></form>';
  document.head.insertAdjacentHTML('beforeend','<style>.buttons-box{display:none}.field-list:hover .buttons-box{display:block}</style>');
  document.body.innerHTML='<main class="resume-content">'+
    mod('campus','在校实践经验',card('campus-edit',field('开始日期','2020-02-04')+field('结束日期','2021-03-05')))+
    mod('cert','获得证书',cert('first','绘图等级')+cert('second','制版认证'))+
    mod('intern','实习经验',card('intern-edit',field('实习单位','实训中心')))+
    mod('job','工作经历',card('job-edit',field('工作单位','样例机构'))+draft)+
    mod('edu','教育经历',card('edu-edit',field('毕业学校','示例学校')))+
    mod('lang','语言能力','',action('编辑','lang-edit')+action('添加','lang-add'))+
    mod('member','其他家庭成员信息','')+
    mod('unsafe','本人承诺',card('unsafe-edit',''))+
    mod('other','未知表单',cert('other-edit','不操作'))+
    '</main>';
  document.body.addEventListener('click',event=>{
    const key=event.target.closest('[data-action]')?.dataset.action;
    if(!key) return;
    events.push(key);
    if (key==='campus-edit') document.querySelector('#campus .common-item').insertAdjacentHTML('beforeend',draft);
  });
  (0,eval)(bundle);
  await sleep(50);
  const find=label=>[...root.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')===label||b.textContent.trim()===label);
  const guard=(pass,why)=>{ if(!pass) throw Error(why+' / '+JSON.stringify(events)); };
  const click=async label=>{
    const b=find(label);
    guard(b && !b.disabled,'缺少可用入口 '+label);
    b.click();
    await sleep(35);
  };
  await click('简');
  guard(find('选择在校实践经验') && !find('编辑在校实践经验') && !find('新增在校实践经验'),'先选表单，列表不直接修改网页');
  guard(!find('选择本人承诺')&&!find('选择未知表单')&&!find('编辑本人承诺')&&!find('新增未知表单'),'不支持模块不得点击');
  guard(find('选择工作经历')&&!find('编辑工作经历')&&!find('新增工作经历'),'已展开时只允许继续原表单');
  await click('在校实践经验');
  await click('选择在校实践经验');
  guard(find('编辑在校实践经验') && find('新增在校实践经验'),'单卡编辑不应被标题添加遮住');
  await click('切换模块');
  await click('选择语言能力');
  guard(find('编辑语言能力') && find('新增语言能力'),'并列的标题入口均可操作');
  await click('切换模块');
  await click('选择其他家庭成员信息');
  guard(find('新增其他家庭成员信息')&&!find('编辑其他家庭成员信息'),'空模块只展示实际存在的入口');
  await click('切换模块');
  await click('选择获得证书');
  const choices=()=>[...root.querySelectorAll('.ar-jobs-record')];
  guard(!events.length && choices().length===2 && find('新增获得证书'),'选模块不代选网页记录');
  guard(choices()[1].textContent.includes('制版认证')&&!root.textContent.includes('不要显示编号'),'多卡区分记录且不展示无关字段');
  const second=document.querySelector('[data-action=second]');
  second.replaceWith(second.cloneNode(true));
  choices()[1].click();
  guard(!events.length,'原编辑按钮失效时不得回退添加或误选第一条');
  await click('切换模块');
  await click('收起');
  await click('简');
  await click('选择获得证书');
  choices()[1].click();
  await sleep(60);
  guard(events.join(',')==='second','应编辑指定的第二条记录');
  await click('切换模块');
  await click('选择实习经验');
  await click('新增实习经验');
  await click('切换模块');
  await click('选择在校实践经验');
  await click('编辑在校实践经验');
  for(let i=0;i<35&&!root.querySelector('#ar-job51-record');i++) await sleep(50);
  guard(root.querySelector('#ar-job51-record') && !find('选择在校实践经验'),'行内展开应直接进入匹配，不再选表单');
  await click('保存并新增');
  guard(events.join(',')==='second,intern-add,campus-edit' && root.textContent.includes('手动'),'没有核验写入不应保存和新开');
  await click('切换模块');
  await click('选择语言能力');
  const dialog=document.createElement('div');
  dialog.setAttribute('role','dialog');
  dialog.textContent='请确认';
  document.body.append(dialog);
  await click('编辑语言能力');
  dialog.remove();
  guard(events.join(',')==='second,intern-add,campus-edit','弹窗不可操作');
  await click('切换模块');
  await click('选择教育经历');
  await click('新增教育经历');
  guard(events.join(',')==='second,intern-add,campus-edit,edu-add','编辑与添加相互独立，禁止其他动作');
  guard(document.querySelector('#job input').value==='未保存内容','不能改动已有编辑');
  return {events};
}
