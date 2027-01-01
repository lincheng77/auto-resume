import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { verifyEntries } from './job51-entry-fixture.mjs';
import { verifyModules } from './job51-module-fixture.mjs';
import { verifySkillEdit } from './job51-inline-fixture.mjs';

const dir = new URL('../.output/chrome-mv3/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json',dir),'utf8'));
const script = readFileSync(new URL(manifest.content_scripts[0].js[0],dir),'utf8');
for (const [name,test] of [
  ['模块单卡编辑、多卡选择、独立添加、已有编辑与过期入口',verifyEntries],
  ['自我评价、在校实践多来源、证书、日历和回读',verifyModules],
  ['行内编辑、连续覆盖、已有编辑保护、错位、多表单和异卡拦截',verifySkillEdit],
]) {
  const {window:w} = new JSDOM('',{url:'https://xyz.51job.com/consumer/pc/resume/index',runScripts:'outside-only',pretendToBeVisual:true});
  w.TextEncoder=TextEncoder;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.Element.prototype.getClientRects = function(){ return this.closest('[hidden]') ? [] : [{}]; };
  w.Element.prototype.getBoundingClientRect = () => ({height:30,width:80,top:10,left:10,bottom:40,right:90});
  w.PointerEvent ??= w.MouseEvent;
  w.console.table = () => {};
  try {
    const result = await w.eval('('+test.toString()+')')(script,manifest);
    console.log('PASS 51job '+name,result);
  } finally { w.close(); }
}
