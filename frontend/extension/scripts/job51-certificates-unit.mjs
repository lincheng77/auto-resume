import assert from 'node:assert/strict';
import { build } from 'esbuild';

const compiled = await build({ entryPoints: ['src/adapters/job51-certificate-rules.ts'], bundle: true, format: 'esm', write: false });
const { savedCertificate, certificateBlock, certificateOption, certificateKey } =
  await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'));

assert(certificateOption('教育类', '中学教师资格', '中学教师资格'));
assert(certificateOption('园艺技师', '-', '园艺技师'));
assert(!certificateOption('其他', '-', '导游证'));
assert(!certificateOption('语言证书', '英语专业八级', '英语专业四级'));
assert(!certificateOption('金融', '银行业务员', '业务员'));
assert.equal(certificateKey('ＣＥＴ６'), certificateKey('大学英语六级（CET-6）'));
assert.notEqual(certificateKey('大学英语六级（CET-4）'), certificateKey('大学英语六级'));
assert.notEqual(certificateKey('信息系统工程师（高级）'), certificateKey('信息系统工程师'));
assert.equal(certificateBlock('制图员', ['制图员'], ['制图员']), '网页已有');
assert.equal(certificateBlock('制图员', ['制图员'], []), '');
assert.equal(certificateBlock('制图员', ['制图员', '制图员'], []), '档案同名');
assert.equal(certificateBlock('制图员', ['制图员'], ['']), '网页记录待核');
assert.equal(savedCertificate([['其他证书','优秀志愿者'],['获得日期','2023-02-01']]), '优秀志愿者');
assert.equal(savedCertificate([['证书名称','其他'],['其它证书名称','优秀作品奖']]), '优秀作品奖');
assert.equal(savedCertificate([['证书名称','药剂师'],['其他证书','优秀作品奖']]), '');
console.log('15 certificate matching, deletion, ambiguity and card identity assertions passed');
