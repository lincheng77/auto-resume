// P4.1 驱动/适配器纯逻辑单测：node 直跑（无需 jsdom/浏览器）。
// 覆盖：
//   - panel.ts   归一化文本匹配（normalizeOptionText / matchOption / matchOptionText / matchOptionTextLoose）
//   - panel.ts   autocomplete 建议定位（bestSuggestion：精确>前缀>包含，P4.3 fillAutocomplete 纯函数内核）
//   - panel.ts   地区路径拆段与等价（splitRegionPath / regionSegmentEquivalent / regionEquivalent）
//   - panel.ts   日期数值等价（dateEquivalent，FIX-A：executor 回读与 fillZhaopinDate 共用）
//   - panel.ts   月份等价与月份值归一（monthEquivalent / toMonthValue，T11：month_only 字段
//                直填 YYYY-MM、回读按年月相等；.apply-form-date-now / .el-date-editor--month 变体）
//   - generic.ts month_only 判定收窄（T29：--date 变体与无 .el-date-editor 祖先的裸 input 不判
//                month；--month / 无修饰类 + apply-form-date-now 包裹仍判 month；检测序增
//                .apply-form-date-now → date_panel，防 readonly 回退误判 panel_select）
//   - generic.ts 日期重复去重（T30：.apply-form-date-now 同一 form-item 的裸 input
//                （apply-form-date-now__ipt 废节点）与可用 .el-date-editor input 同存时只收
//                editor input；editor 不可用（disabled）或包装内无 editor 时保留裸 input；
//                行控件计数同口径去重 → 唯一真实控件获得行 label 而非 placeholder（d）；
//                嵌套日期包装不误抑制外层裸 input（e））
//   - panel.ts   执行期定位加固（locateInputAnchored，T10 行标签锚定重定位；jsdom 片段：
//                锚定命中 label 带 */括注、locator 命中不走锚定、label 空/纯占位抛原错误、
//                行内无可用 input 抛锚定回退失败）
//   - probe.ts   能力探针纯提取函数（extractSelectOptions / extractCascadeFirstLevel，P4.5：
//                jsdom 弹层片段 → 选项清单，断言 disabled 项/空白文本过滤与页面顺序）
//   - probe.ts   probeFieldCapabilities onProgress 进度回调（任务书 目标1：3 目标字段 → 3 次回调
//                done=1,2,3 / total=3；失败降级也算「完成一个控件」）
//   - marks.ts   可视化标记（P4.5 T1，「有配方」判定集 / 类型短名映射 / 无 .el-form-item 回退；
//                jsdom 片段测 apply/clear 往返零残留与 setMarks 开关入口）
//   - generic.ts 表单即组（T15：可见 .el-form → groupId=g-form-N 文档序 1 起；form 外字段不归组；
//                重复组 g{n}-{i} 优先于表单组；form_revision 不含 groupId）
//   - zhaopin-campus.ts  分区映射（SECTION_MAP / lookupSection / normalizeSectionName）
//   - zhaopin-campus.ts  学习经历行标签映射（EDU_ROW_ALIASES 快照，P4.3 仅常量+注释）
//   - zhaopin-campus.ts  getActiveSectionName 激活分区名识别（T16b，jsdom：项自身/子元素 class
//                        含 active/selected/is-active 判激活；可见性过滤对齐 findSectionItems）
//   - zhaopin-campus.ts  findAddEntryButton icon-box 兜底（T16b，主会话批准 2026-11-08：空分区
//                        「添加」icon-box 入口命中、返回外层 .icon-box 热区、button 类优先次序）
//   - zhaopin-campus.ts  saveForm 提交按钮语义（B，jsdom DOM 流程：编辑已有=「保 存」优先、
//                        新增条目表单提交=「添 加」次之、DIV.icon-box 不命中、两者皆无报错文案不变）
//   - zhaopin-campus.ts  T22 单值字段分区判定（isSingleValueOnlyPartition：全组前缀 ∈
//                        {basics,intention}→true；混记录区段前缀/无 resolve 结果→false）
//   - zhaopin-campus.ts  T27 并列轮换挑卡（pickEditEntryIndex：非并列=文档序第一最高分且
//                        记忆透传；并列=(last+1)%len 循环轮换并写回序号）
//   - zhaopin-campus.ts  parse 分区上下文标注（T18，jsdom：激活「家庭关系」→ 空 section 字段补
//                        family、fieldset legend 既有 section 不覆盖、多候选（个人信息）/无激活项
//                        不标注、form_revision 不含 section）
//   - fill/executor.ts  执行器报告一致性（T18b-②，jsdom：values ⊆ selected 契约下勾 3 漏 1
//                        → 未勾字段不写入且 items 无该字段；全选 4 → 恰 4 条 filled；
//                        values 误含未勾字段 → skipped 不写 DOM；消失字段 → stale 不丢项）
// DOM 交互部分（openPanelSelect / fillAutocomplete / fillDateInput / fillRegionCascade / enterEdit /
// probeFieldCapabilities 的开弹层流程等）是依赖真实浏览器事件时序与布局的薄壳，按任务书不做 DOM 单测，
// 由主会话在 tests/fixtures/forms/zhaopin-like/ 夹具上验证（见 expectations.json driverExpectations /
// probeExpectations）。
// 用法：cd apps/extension && npm run test:drivers （或 node scripts/drivers-unit.mjs）

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..'); // apps/extension
const outDir = path.join(extensionRoot, '.output/unit');
mkdirSync(outDir, { recursive: true });

// TS→JS 打包（panel.ts 依赖类型、zhaopin-campus.ts 依赖 generic 解析器，bundle 一次带齐；
// 类型检查由 vue-tsc 负责）
const build = async (entry, outfile) => {
  const result = await esbuild.build({
    entryPoints: [path.join(extensionRoot, entry)],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    logLevel: 'silent',
  });
  writeFileSync(path.join(outDir, outfile), result.outputFiles[0].text);
  return import(pathToFileURL(path.join(outDir, outfile)).href);
};

const panel = await build('src/drivers/panel.ts', 'panel.unit.mjs');
const zhaopin = await build('src/adapters/zhaopin-campus.ts', 'zhaopin-campus.unit.mjs');
const probe = await build('src/parser/probe.ts', 'probe.unit.mjs');
const marks = await build('src/parser/marks.ts', 'marks.unit.mjs');
const generic = await build('src/parser/generic.ts', 'generic.unit.mjs'); // T15 表单即组回归
const executor = await build('src/fill/executor.ts', 'executor.unit.mjs'); // T18b-② 报告一致性
const rowAnchor = await build('src/drivers/rowAnchor.ts', 'row-anchor.unit.mjs'); // T46 执行期行锚

// jsdom 环境（仅用于 probe 纯提取函数的弹层片段构造；无布局，提取函数按结构过滤、不做可见性判定）
const dom = new JSDOM('<!doctype html><html><body></body></html>');
const domDocument = dom.window.document;
/** HTML 片段 → Element（取片段根元素） */
function frag(html) {
  const host = domDocument.createElement('div');
  host.innerHTML = html.trim();
  return host.firstElementChild;
}

// ---------------------------------------------------------------------------
// 极简断言
// ---------------------------------------------------------------------------

let pass = 0;
const failures = [];

function check(name, cond) {
  if (cond) {
    pass += 1;
  } else {
    failures.push(`  - ${name}`);
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual ?? null);
  const b = JSON.stringify(expected ?? null);
  if (a === b) {
    pass += 1;
  } else {
    failures.push(`  - ${name}: 期望 ${b}，实际 ${a}`);
  }
}

// ---------------------------------------------------------------------------
// 1) 归一化文本匹配（openPanelSelect 选项匹配的核心）
// ---------------------------------------------------------------------------

eq('normalizeOptionText 去内部空格「取 消」', panel.normalizeOptionText('取 消'), '取消');
eq('normalizeOptionText 去首尾空白', panel.normalizeOptionText('  男  '), '男');
eq('normalizeOptionText NFKC 全角转半角', panel.normalizeOptionText('ＭＡＬＥ１２３'), 'male123');
eq('normalizeOptionText 全角空格(U+3000)也去除', panel.normalizeOptionText('取\u3000消'), '取消');
eq('normalizeOptionText 空串', panel.normalizeOptionText(''), '');
eq('normalizeOptionText null 容错', panel.normalizeOptionText(undefined ?? ''), '');

check('matchOptionText 精确相等', panel.matchOptionText('男', '男'));
check('matchOptionText 空白差异仍相等', panel.matchOptionText('保 存', '保存'));
check('matchOptionText 全半角等价', panel.matchOptionText('ＡＢＣ', 'abc'));
check('matchOptionText 不同文本不相等', !panel.matchOptionText('男', '女'));
check('matchOptionText 包含不算精确', !panel.matchOptionText('报名中', '名'));
check('matchOptionText 空候选不匹配', !panel.matchOptionText('男', ''));
check('matchOptionTextLoose 候选包含目标', panel.matchOptionTextLoose('河南', '河南省'));
check('matchOptionTextLoose 目标包含候选', panel.matchOptionTextLoose('河南省', '河南'));
check(
  'matchOptionTextLoose 不做子序列匹配（那是 regionSegmentEquivalent 的职责）',
  !panel.matchOptionTextLoose('郑州高新技术产业开发区', '高新区'),
);
check('matchOptionTextLoose 仍要求有关联', !panel.matchOptionTextLoose('男', '女'));

// matchOption（任务书签名：数组中按归一化文本匹配，返回命中的选项原文或 null）
const GENDER_OPTS = ['男', '女'];
const ETHNIC_OPTS = ['汉族', '回族', '满族', '壮族'];
eq('matchOption 精确命中', panel.matchOption('男', GENDER_OPTS), '男');
eq('matchOption 空白/全半角差异命中', panel.matchOption('  男\u3000', GENDER_OPTS), '男');
eq('matchOption 宽松命中（候选包含目标）', panel.matchOption('汉', ETHNIC_OPTS), '汉族');
eq('matchOption 宽松命中（目标包含候选）', panel.matchOption('群众人士', ['中共党员', '群众']), '群众');
eq('matchOption 无命中 → null', panel.matchOption('不存在的选项', GENDER_OPTS), null);
eq('matchOption 空目标 → null', panel.matchOption('', GENDER_OPTS), null);
eq('matchOption 空数组 → null', panel.matchOption('男', []), null);
eq('matchOption 精确优先于宽松', panel.matchOption('满族', ['满族人', '满族']), '满族');

// ---------------------------------------------------------------------------
// 1b) autocomplete 建议定位（bestSuggestion，P4.3：归一化后 精确 > 前缀 > 包含，同轮按数组序；
//     fillAutocomplete 的纯函数内核，无命中 null——不静默取近似值）
// ---------------------------------------------------------------------------

const SCHOOL_OPTS = ['郑州大学', '郑州轻工业大学', '郑州财经学院', '郑州航空工业管理学院', '郑州师范学院'];

// 精确（≥6 用例中的核心路径：键入全称 → 同名建议命中）
eq('bestSuggestion 精确命中', panel.bestSuggestion('郑州轻工业大学', SCHOOL_OPTS), '郑州轻工业大学');
eq('bestSuggestion 精确命中不受位置影响（精确赢过靠前的前缀项）', panel.bestSuggestion('河南大学', ['河南大学（郑州校区）', '河南大学']), '河南大学');
eq('bestSuggestion 归一化空白后精确命中', panel.bestSuggestion('郑州 轻工业大学', ['郑州大学', '郑州轻工业大学']), '郑州轻工业大学');
eq('bestSuggestion 全角归一化后精确命中', panel.bestSuggestion('ＺＺＵ', ['zzu', '郑州大学']), 'zzu');
// 前缀（一方以另一方开头：键入前缀出全称 / 站点带后缀变体）
eq('bestSuggestion 前缀命中（目标为建议前缀，键入「郑州」）', panel.bestSuggestion('郑州', SCHOOL_OPTS), '郑州大学');
eq('bestSuggestion 前缀命中（建议为目标加后缀变体，校区括注）', panel.bestSuggestion('郑州轻工业大学', ['郑州轻工业大学（科学校区）', '郑州大学']), '郑州轻工业大学（科学校区）');
eq('bestSuggestion 前缀轮优先于包含轮', panel.bestSuggestion('郑州大学', ['新郑州大学（独立学院）', '郑州大学（南校区）']), '郑州大学（南校区）');
// 包含（宽松兜底：括注/简称差异）
eq('bestSuggestion 包含命中（建议包含目标片段）', panel.bestSuggestion('轻工业', ['河南农业大学', '郑州轻工业大学']), '郑州轻工业大学');
eq('bestSuggestion 包含命中（目标含建议，目标带括注）', panel.bestSuggestion('郑州轻工业大学（郑州）', ['轻工业大学']), '轻工业大学');
// 无命中 / 边界
eq('bestSuggestion 无命中 → null', panel.bestSuggestion('清华大学', SCHOOL_OPTS), null);
eq('bestSuggestion 空目标 → null', panel.bestSuggestion('', SCHOOL_OPTS), null);
eq('bestSuggestion 空建议数组 → null', panel.bestSuggestion('郑州大学', []), null);
eq('bestSuggestion 空白建议项跳过', panel.bestSuggestion('郑州大学', ['  ', '郑州大学']), '郑州大学');

// ---------------------------------------------------------------------------
// 2) 地区路径拆段（fillRegionCascade 两种格式都接受）
// ---------------------------------------------------------------------------

eq('splitRegionPath 全名斜杠格式', panel.splitRegionPath('河南省/郑州市/郑州高新技术产业开发区'), [
  '河南省',
  '郑州市',
  '郑州高新技术产业开发区',
]);
eq('splitRegionPath 简称横杠格式', panel.splitRegionPath('河南-郑州-高新区'), ['河南', '郑州', '高新区']);
eq('splitRegionPath 去段两端空白', panel.splitRegionPath(' 河南省 / 郑州市 / 中原区 '), [
  '河南省',
  '郑州市',
  '中原区',
]);
eq('splitRegionPath 全角斜杠', panel.splitRegionPath('河南省／郑州市'), ['河南省', '郑州市']);
eq('splitRegionPath 全角横杠', panel.splitRegionPath('河南－郑州－高新区'), ['河南', '郑州', '高新区']);
eq('splitRegionPath 单段（无分隔符）', panel.splitRegionPath('北京市'), ['北京市']);
eq('splitRegionPath 丢弃空段', panel.splitRegionPath('河南省//郑州市/'), ['河南省', '郑州市']);
eq('splitRegionPath 空串', panel.splitRegionPath(''), []);
eq('splitRegionPath null 容错', panel.splitRegionPath(undefined ?? ''), []);
eq('splitRegionPath 斜杠优先于横杠', panel.splitRegionPath('河南省/郑州-高新区'), ['河南省', '郑州-高新区']);

// ---------------------------------------------------------------------------
// 3) 地区段等价（回读比较 / 级联最终断言）
// ---------------------------------------------------------------------------

check(
  'regionEquivalent 全名路径 ≈ 简称组合（高新区 为 郑州高新技术产业开发区 的子序列）',
  panel.regionEquivalent('河南省/郑州市/郑州高新技术产业开发区', '河南-郑州-高新区'),
);
check('regionEquivalent 完全一致', panel.regionEquivalent('河南省/郑州市/中原区', '河南省/郑州市/中原区'));
check('regionEquivalent 省市后缀差容忍（包含）', panel.regionEquivalent('北京市/朝阳区', '北京-朝阳区'));
// T23（2026-11-11 CC424774210 实测放宽为前缀等价）：短路径逐段等价于长路径前缀 → 等价
check('regionEquivalent 前缀等价：2 段值 ≈ 3 段目标', panel.regionEquivalent('河南省/周口市/淮阳区', '河南-周口'));
check('regionEquivalent 前缀等价反向：参数顺序无关', panel.regionEquivalent('河南-周口', '河南省/周口市/淮阳区'));
check('regionEquivalent 前缀不等价：首段不同仍拒绝', !panel.regionEquivalent('河南省/郑州市', '湖北-武汉-江汉区'));
check('regionEquivalent 同位段不等仍拒绝', !panel.regionEquivalent('河南省/郑州市', '河南省/周口市/淮阳区'));
check('regionEquivalent 不同地区不等价', !panel.regionEquivalent('湖北省/武汉市/武昌区', '河南-郑州-高新区'));
check('regionEquivalent 空串不等价', !panel.regionEquivalent('', '河南-郑州-高新区'));
check('regionSegmentEquivalent 相等', panel.regionSegmentEquivalent('中原区', '中原区'));
check('regionSegmentEquivalent 子序列（≥2字）', panel.regionSegmentEquivalent('高新区', '郑州高新技术产业开发区'));
check('regionSegmentEquivalent 单字不算子序列等价', !panel.regionSegmentEquivalent('区', '郑州高新技术产业开发区'));
check('regionSegmentEquivalent 无关段不等价', !panel.regionSegmentEquivalent('海淀区', '郑州高新技术产业开发区'));

// ---------------------------------------------------------------------------
// 4) 日期数值等价（FIX-A：executor.verifyReadBack 对 date/date_panel 的回读比较，
//    与 fillZhaopinDate 直填/面板回读共用；容忍分隔符与补零差异，解析失败一律不等价）
// ---------------------------------------------------------------------------

check('dateEquivalent 相同格式相等', panel.dateEquivalent('1998-07-15', '1998-07-15'));
check('dateEquivalent 横杠 ≈ 斜杠（真站 1998/7/15 显示场景）', panel.dateEquivalent('1998-07-15', '1998/7/15'));
check('dateEquivalent 横杠 ≈ 年月日中文格式', panel.dateEquivalent('1998-07-15', '1998年7月15日'));
check('dateEquivalent 横杠 ≈ 点分隔', panel.dateEquivalent('1998-07-15', '1998.7.15'));
check('dateEquivalent 月日单位数（补零差异）', panel.dateEquivalent('1998-7-5', '1998-07-05'));
check('dateEquivalent 首尾空白容忍', panel.dateEquivalent(' 1998-7-15 ', '1998/07/15'));
check('dateEquivalent 年份不同不等价', !panel.dateEquivalent('1998-07-15', '1999-07-15'));
check('dateEquivalent 月份不同不等价', !panel.dateEquivalent('1998-07-15', '1998-08-15'));
check('dateEquivalent 日不同不等价', !panel.dateEquivalent('1998-07-15', '1998-07-16'));
check('dateEquivalent 带时间后缀解析失败不等价', !panel.dateEquivalent('1998-07-15 00:00', '1998-07-15'));
check('dateEquivalent 非日期文本不等价', !panel.dateEquivalent('1998年7月', '1998-07-15'));
check('dateEquivalent 空串不等价', !panel.dateEquivalent('', '1998-07-15'));
check('dateEquivalent 月份越界(13月)不等价', !panel.dateEquivalent('1998-13-01', '1998-12-01'));
check('dateEquivalent 日越界(32日)不等价', !panel.dateEquivalent('1998-07-32', '1998-07-15'));

// ---------------------------------------------------------------------------
// 4a) 月份等价 + 月份值归一（T11：month_only 字段（.apply-form-date-now / .el-date-editor--month）
//     直填 YYYY-MM，回读按「年月相等」判据；drivers/panel.ts fillZhaopinMonthDate 共用）
// ---------------------------------------------------------------------------

check('monthEquivalent 2021-07-01 ≈ 2021-07（日忽略）', panel.monthEquivalent('2021-07-01', '2021-07'));
check('monthEquivalent 对称：2021-07 ≈ 2021-07-01', panel.monthEquivalent('2021-07', '2021-07-01'));
check('monthEquivalent 年月日中文格式（日忽略）', panel.monthEquivalent('2021年7月15日', '2021-07'));
check('monthEquivalent 斜杠/点分隔（补零差异容忍）', panel.monthEquivalent('2021/7', '2021.07'));
check('monthEquivalent 完全相等', panel.monthEquivalent('2021-07', '2021-07'));
check('monthEquivalent 月份不同不等价（2021-07 ≠ 2021-08）', !panel.monthEquivalent('2021-07', '2021-08'));
check('monthEquivalent 年份不同不等价', !panel.monthEquivalent('2020-07', '2021-07'));
check('monthEquivalent 非法串 false', !panel.monthEquivalent('abc', '2021-07'));
check('monthEquivalent 空串 false', !panel.monthEquivalent('', '2021-07'));
check('monthEquivalent 月越界(13月) false', !panel.monthEquivalent('2021-13-01', '2021-07'));
check('monthEquivalent 非年月文本 false', !panel.monthEquivalent('1998年7月15日', '1999-01'));

eq('toMonthValue YYYY-MM-DD 截断为 YYYY-MM', panel.toMonthValue('2019-09-01'), '2019-09');
eq('toMonthValue 已是 YYYY-MM 原样', panel.toMonthValue('2021-07'), '2021-07');
eq('toMonthValue 单位数月补零（2021-7-1 → 2021-07）', panel.toMonthValue('2021-7-1'), '2021-07');
eq('toMonthValue 首尾空白容忍', panel.toMonthValue(' 2020-02-29 '), '2020-02');
eq('toMonthValue 无法解析原样返回（不伪造值）', panel.toMonthValue('abc'), 'abc');
eq('toMonthValue 空串容错返回空串', panel.toMonthValue(undefined ?? ''), '');

// ---------------------------------------------------------------------------
// 4a-2) T29 month_only 判定收窄（2026-11-11 中国航空集团站 CC424774210 实测：该站所有日期
//     控件都套 .apply-form-date-now 前缀（语义=带至今快捷的通用日期控件，弹出完整日期面板
//     job_date_end 实证）但要求完整 YYYY-MM-DD、站点校验拒绝缺日值——旧逻辑「apply-form-
//     date-now 包裹 → month_only」误判致只填年月、回读 monthEquivalent 假阳性、保存被拦）：
//     a. .el-date-editor 带 --month → month_only=true（T11 原证据 2 保留）；
//     b. 带 --date（apply-form-date-now 包裹）→ 不判 month（T29 主修复路径，走完整日期直填）；
//     c. editor 无变体修饰类 + apply-form-date-now 包裹 → month_only=true（T11 旧证据防回归，
//        CC120896810 合同起止时间实测场景）；
//     d. 无 .el-date-editor 祖先的裸 input（本站 input0 废节点）→ 不判 month；检测序增
//        .apply-form-date-now → date_panel（防 readonly 回退误判 panel_select）。
// ---------------------------------------------------------------------------
{
  const t29Root = domDocument.createElement('div');
  t29Root.id = 't29-root';
  t29Root.innerHTML = `
  <form class="el-form">
    <div class="el-form-item"><label for="t29-month">合同开始时间</label>
      <div class="apply-form-date-now"><div class="apply-form-date-now__inner"><div class="el-date-editor el-date-editor--month"><input id="t29-month" type="text" readonly /></div></div></div>
    </div>
    <div class="el-form-item"><label for="t29-date">实习单位的离职时间</label>
      <div class="apply-form-date-now"><div class="apply-form-date-now__inner"><div class="el-date-editor el-date-editor--date"><input id="t29-date" type="text" readonly /></div></div></div>
    </div>
    <div class="el-form-item"><label for="t29-plain">入职时间</label>
      <div class="apply-form-date-now"><div class="apply-form-date-now__inner"><div class="el-date-editor"><input id="t29-plain" type="text" readonly /></div></div></div>
    </div>
    <div class="el-form-item"><label for="t29-bare">实习单位的入职时间</label>
      <div class="apply-form-date-now"><div class="apply-form-date-now__inner"><div class="el-input apply-form-date-now__ipt"><input id="t29-bare" type="text" readonly /></div></div></div>
    </div>
    <div class="el-form-item"><label for="t29-ro-text">普通只读下拉</label>
      <div><input id="t29-ro-text" type="text" readonly /></div>
    </div>
  </form>`;
  domDocument.body.appendChild(t29Root);
  const t29 = generic.parseGenericForm(domDocument, { visibilityCheck: false });
  const t29Field = (id) => t29.fields.find((f) => f.locator.selector === `#${id}`);
  const t29MonthOnly = (id) => t29Field(id)?.control?.constraints?.month_only;
  check('T29-a --month 变体（apply-form-date-now 包裹）→ month_only=true', t29MonthOnly('t29-month') === true);
  check('T29-b --date 变体（apply-form-date-now 包裹，CC424774210 主修复）→ 不判 month', t29MonthOnly('t29-date') === undefined);
  eq('T29-b --date 变体仍为 date_panel（走完整日期直填路径）', t29Field('t29-date')?.control?.type, 'date_panel');
  check('T29-c editor 无修饰类 + apply-form-date-now 包裹 → month_only=true（T11 旧证据防回归）', t29MonthOnly('t29-plain') === true);
  check('T29-d 裸 input 无 editor 祖先 → 不判 month（month_only 缺省）', t29MonthOnly('t29-bare') === undefined);
  eq('T29-d 裸 input（apply-form-date-now__ipt 内 readonly）→ date_panel（防 panel_select 误判）', t29Field('t29-bare')?.control?.type, 'date_panel');
  eq('T29 detectCustomControlType 直测：apply-form-date-now 包裹的裸 input → date_panel', generic.detectCustomControlType(domDocument.getElementById('t29-bare')), 'date_panel');
  eq('T29 回归：apply-form-date-now 外的 readonly 文本 input 仍走回退启发 → panel_select', generic.detectCustomControlType(domDocument.getElementById('t29-ro-text')), 'panel_select');
  domDocument.body.removeChild(t29Root);
}

// ---------------------------------------------------------------------------
// 4a-3) T30 日期重复去重（2026-11-11 真站 .apply-form-date-now 实测：同一 form-item 渲染两个
//     可见 input——外层 .apply-form-date-now__ipt 的裸 input（废节点）与 .el-date-editor 内
//     真实编辑器 input，解析出两个重复字段）。collectControls 去重规则：
//     a. 裸 input + 同一日期包装内可用 editor input 同存 → 裸 input 抑制、只收 editor input；
//     b. editor input 不可用（disabled 资格过滤）→ 裸 input 保留（可用性回退兼容）；
//     c. 包装内仅裸 input（无 editor）→ 裸 input 保留（T29-d input0 变体兼容防回归）。
// ---------------------------------------------------------------------------
{
  const t30Root = domDocument.createElement('div');
  t30Root.id = 't30-root';
  t30Root.innerHTML = `
  <form class="el-form">
    <div class="el-form-item"><label for="t30-editor">合同结束时间</label>
      <div class="apply-form-date-now">
        <div class="el-input apply-form-date-now__ipt"><input id="t30-bare" type="text" /></div>
        <div class="apply-form-date-now__inner"><div class="el-date-editor el-date-editor--date"><input id="t30-editor" type="text" readonly /></div></div>
      </div>
    </div>
    <div class="el-form-item"><label for="t30-keep-bare">实习单位的入职时间</label>
      <div class="apply-form-date-now">
        <div class="el-input apply-form-date-now__ipt"><input id="t30-keep-bare" type="text" readonly /></div>
        <div class="apply-form-date-now__inner"><div class="el-date-editor el-date-editor--date"><input id="t30-disabled-editor" type="text" readonly disabled /></div></div>
      </div>
    </div>
    <div class="el-form-item"><label for="t30-only-bare">入职时间</label>
      <div class="apply-form-date-now"><div class="apply-form-date-now__inner"><div class="el-input apply-form-date-now__ipt"><input id="t30-only-bare" type="text" readonly /></div></div></div>
    </div>
  </form>`;
  domDocument.body.appendChild(t30Root);
  const t30 = generic.parseGenericForm(domDocument, { visibilityCheck: false });
  const t30Field = (id) => t30.fields.find((f) => f.locator.selector === `#${id}`);
  eq('T30-a 裸 input 与可用 editor input 同存 → 裸 input 不再解析为字段', t30Field('t30-bare') ?? null, null);
  eq('T30-a 同一 form-item 只收真实 editor input（date_panel）', t30Field('t30-editor')?.control?.type, 'date_panel');
  eq('T30-b editor input disabled（不可用）→ 裸 input 保留（date_panel 兼容路径）', t30Field('t30-keep-bare')?.control?.type, 'date_panel');
  eq('T30-b disabled editor input 本身也不解析（isEligibleControl 资格过滤不变）', t30Field('t30-disabled-editor') ?? null, null);
  eq('T30-c 包装内仅裸 input 无 editor → 裸 input 保留（T29-d 兼容防回归）', t30Field('t30-only-bare')?.control?.type, 'date_panel');
  eq('T30 三行各恰一字段（重复废节点不产多余字段）', t30.stats.fieldCount, 3);
  domDocument.body.removeChild(t30Root);

  // d) 真实形态（2026-11-11 真站实测）：无 label[for]、双 input、行 label 在 .el-form-item__label——
  //    去重后行内唯一真实控件（countEligibleControls 口径=1）须获得行 label「实习单位的离职时间」，
  //    而非退化为 placeholder「请选择您实习单位的离职时间」（后者在工作卡误匹配 internship.end_date，
  //    未绑定时错值）
  const t30LbRoot = domDocument.createElement('div');
  t30LbRoot.id = 't30-lb-root';
  t30LbRoot.innerHTML = `
  <form class="el-form">
    <div class="el-form-item">
      <label class="el-form-item__label">实习单位的离职时间</label>
      <div class="el-form-item__content">
        <div class="apply-form-date-now">
          <div class="el-input apply-form-date-now__ipt"><input id="t30-lb-bare" type="text" placeholder="请选择您实习单位的离职时间" /></div>
          <div class="apply-form-date-now__inner"><div class="el-date-editor el-date-editor--date"><input id="t30-lb-editor" type="text" readonly /></div></div>
        </div>
      </div>
    </div>
  </form>`;
  domDocument.body.appendChild(t30LbRoot);
  const t30Lb = generic.parseGenericForm(domDocument, { visibilityCheck: false });
  const t30LbField = (id) => t30Lb.fields.find((f) => f.locator.selector === `#${id}`);
  eq('T30-d 双 input 行只解析真实 editor input（裸废节点不产字段）', t30LbField('t30-lb-bare') ?? null, null);
  eq('T30-d 唯一真实控件获得行 label「实习单位的离职时间」（非 placeholder）', t30LbField('t30-lb-editor')?.label, '实习单位的离职时间');
  eq('T30-d labelSource = form-item-label（行控件数按去重口径）', t30LbField('t30-lb-editor')?.labelSource, 'form-item-label');
  domDocument.body.removeChild(t30LbRoot);

  // e) 嵌套日期包装边界：外层包装的裸 input 不被内层（嵌套）包装里的 editor input 误抑制——
  //    editor input 自身 closest('.apply-form-date-now') 必须等于裸 input 的同一 wrapper
  const t30NestRoot = domDocument.createElement('div');
  t30NestRoot.id = 't30-nest-root';
  t30NestRoot.innerHTML = `
  <form class="el-form">
    <div class="el-form-item"><label for="t30-nest-bare">外层日期</label>
      <div class="apply-form-date-now">
        <div class="el-input apply-form-date-now__ipt"><input id="t30-nest-bare" type="text" /></div>
        <div class="apply-form-date-now"><div class="apply-form-date-now__inner"><div class="el-date-editor el-date-editor--date"><input id="t30-nest-editor" type="text" readonly /></div></div></div>
      </div>
    </div>
  </form>`;
  domDocument.body.appendChild(t30NestRoot);
  const t30Nest = generic.parseGenericForm(domDocument, { visibilityCheck: false });
  const t30NestField = (id) => t30Nest.fields.find((f) => f.locator.selector === `#${id}`);
  eq('T30-e 外层裸 input 不被内层嵌套包装的 editor 误抑制（字段保留 date_panel）', t30NestField('t30-nest-bare')?.control?.type, 'date_panel');
  eq('T30-e 内层包装 editor input 照常收集（date_panel）', t30NestField('t30-nest-editor')?.control?.type, 'date_panel');
  eq('T30-e 嵌套场景两字段并存（fieldCount=2）', t30Nest.stats.fieldCount, 2);
  domDocument.body.removeChild(t30NestRoot);
}

// ---------------------------------------------------------------------------
// 4b) 能力探针纯提取函数（P4.5 probe.ts：jsdom 弹层片段 → 选项清单。
//     只按结构过滤 disabled / 空白文本；「传入本次新弹出的可见弹层」由探针 DOM 流程保证）
// ---------------------------------------------------------------------------

// el-select 弹层（真站/夹具结构：.el-select-dropdown.el-popper > __list > __item），
// 覆盖：正常项、.is-disabled、disabled 属性、纯空白项、首尾+内部空白、选中态项保留
const SELECT_POPPER = frag(`
<div class="el-select-dropdown el-popper" x-placement="bottom-start" style="display: block;">
  <ul class="el-select-dropdown__list">
    <li class="el-select-dropdown__item">专科</li>
    <li class="el-select-dropdown__item is-disabled">中职（不可选）</li>
    <li class="el-select-dropdown__item" disabled="disabled">停用学历</li>
    <li class="el-select-dropdown__item">   </li>
    <li class="el-select-dropdown__item">  硕士 研究生  </li>
    <li class="el-select-dropdown__item selected">博士研究生</li>
  </ul>
</div>`);
eq(
  'extractSelectOptions 枚举按页面顺序 + 跳过 disabled（类/属性）/空白项，内部空白折叠',
  probe.extractSelectOptions(SELECT_POPPER),
  [
    { value: '专科', label: '专科' },
    { value: '硕士 研究生', label: '硕士 研究生' },
    { value: '博士研究生', label: '博士研究生' },
  ],
);
eq('extractSelectOptions value=label=选项文本', probe.extractSelectOptions(SELECT_POPPER)[2], {
  value: '博士研究生',
  label: '博士研究生',
});
eq('extractSelectOptions 空弹层（结构不符）→ []', probe.extractSelectOptions(frag('<div class="el-select-dropdown"></div>')), []);
eq('extractSelectOptions null 容错 → []', probe.extractSelectOptions(null), []);

// s-cascader 弹层（笔记 §2.3 结构：__first/second-level 各含 s-scrollbar__wrap，
// 选项 .s-cascader__option 文本取 .s-cascader__option-content）——面板整体入参时
// 只取首层（省），二层级选项不得混入
const CASCADE_PANEL = frag(`
<div class="s-cascader__panel" style="display: flex;">
  <div class="s-cascader__first-level">
    <div class="s-scrollbar__wrap">
      <div class="s-cascader__option"><span class="s-cascader__option-content">河南省</span><i class="s-cascader__option-icon">›</i></div>
      <div class="s-cascader__option is-disabled"><span class="s-cascader__option-content">河北省（不可选）</span><i class="s-cascader__option-icon">›</i></div>
      <div class="s-cascader__option"><span class="s-cascader__option-content">   </span><i class="s-cascader__option-icon">›</i></div>
      <div class="s-cascader__option" disabled="disabled"><span class="s-cascader__option-content">安徽省</span><i class="s-cascader__option-icon">›</i></div>
      <div class="s-cascader__option"><span class="s-cascader__option-content"> 湖 北 省 </span><i class="s-cascader__option-icon">›</i></div>
      <div class="s-cascader__option"><span class="s-cascader__option-content">广东省</span><i class="s-cascader__option-icon">›</i></div>
    </div>
  </div>
  <div class="s-cascader__second-level">
    <div class="s-scrollbar__wrap">
      <div class="s-cascader__option"><span class="s-cascader__option-content">郑州市（二级，不应计入）</span><i class="s-cascader__option-icon">›</i></div>
    </div>
  </div>
</div>`);
const EXPECTED_PROVINCES = [
  { value: '河南省', label: '河南省' },
  { value: '湖 北 省', label: '湖 北 省' },
  { value: '广东省', label: '广东省' },
];
eq(
  'extractCascadeFirstLevel 面板整体入参 → 仅首层省名（跳过 disabled/空白，二级不混入）',
  probe.extractCascadeFirstLevel(CASCADE_PANEL),
  EXPECTED_PROVINCES,
);
eq(
  'extractCascadeFirstLevel 首层容器直接入参（探针 DOM 流程按级容器定位）',
  probe.extractCascadeFirstLevel(CASCADE_PANEL.querySelector('.s-cascader__first-level')),
  EXPECTED_PROVINCES,
);
eq(
  'extractCascadeFirstLevel 无级容器兜底（.s-cascader__option 直接在入参内）',
  probe.extractCascadeFirstLevel(frag(`
<div class="s-cascader__popup">
  <div class="s-cascader__option"><span class="s-cascader__option-content">北京市</span></div>
  <div class="s-cascader__option"><span class="s-cascader__option-content">上海市</span></div>
</div>`)),
  [
    { value: '北京市', label: '北京市' },
    { value: '上海市', label: '上海市' },
  ],
);
eq(
  'extractCascadeFirstLevel 无 option-content 时退化为整个 option 的文本',
  probe.extractCascadeFirstLevel(frag(`
<div class="s-cascader__first-level">
  <div class="s-cascader__option">天津市<i class="s-cascader__option-icon">›</i></div>
</div>`)),
  [{ value: '天津市', label: '天津市' }],
);
eq('extractCascadeFirstLevel 空面板 → []', probe.extractCascadeFirstLevel(frag('<div class="s-cascader__panel"></div>')), []);
eq('extractCascadeFirstLevel null 容错 → []', probe.extractCascadeFirstLevel(null), []);

// 4b-2) probeFieldCapabilities onProgress 进度回调（任务书 目标1：面板「选项探查 done/total」数据源）。
// jsdom/node 无真实弹层（closeAllPoppers 依赖全局 document，node 环境缺失 → 每个控件走失败降级路径），
// 但失败/成功/预算跳过都算「完成一个控件」→ 3 个目标字段必须恰好回调 3 次：done=1,2,3、total=3。
{
  const progressRoot = domDocument.createElement('div');
  progressRoot.id = 'probe-progress-root';
  progressRoot.innerHTML = `
  <div>
    <input id="pj-1" type="text" />
    <input id="pj-2" type="text" />
    <input id="pj-3" type="text" />
  </div>`;
  domDocument.body.appendChild(progressRoot);
  const probeTarget = (fieldId, type, selector) => ({
    fieldId,
    label: fieldId,
    keyCandidates: [],
    control: { type, required: false },
    locator: { strategy: 'css', selector, framePath: [] },
    current_value: null,
    labelSource: 'id',
  });
  const PROGRESS_FIELDS = [
    probeTarget('f_p001', 'panel_select', '#pj-1'),
    probeTarget('f_p002', 'region_cascade', '#pj-2'),
    probeTarget('f_p003', 'panel_select', '#pj-3'),
  ];
  const calls = [];
  const origWarn = console.warn;
  console.warn = () => {}; // 探查失败降级告警在本用例属预期（无真实弹层），静音保持输出干净
  try {
    await probe.probeFieldCapabilities(PROGRESS_FIELDS, domDocument, (done, total) => calls.push([done, total]));
  } finally {
    console.warn = origWarn;
  }
  eq('probeFieldCapabilities onProgress 回调 3 次（3 目标字段各一次）', calls.length, 3);
  eq('onProgress 参数序列 done=1,2,3 / total=3', calls, [[1, 3], [2, 3], [3, 3]]);
  check(
    '探查失败降级：options 保持空数组且 probe.ok=false（失败也算完成、照常回调）',
    PROGRESS_FIELDS.every(
      (f) => Array.isArray(f.control.options) && f.control.options.length === 0 && f.control.probe?.ok === false,
    ),
  );
  domDocument.body.removeChild(progressRoot);
}

// ---------------------------------------------------------------------------
// 4c) 可视化标记（P4.5 T1 marks.ts：pipeline-spec §4.3。
//     「有配方」判定集 / 类型短名映射为纯函数；apply/clear/setMarks 用 jsdom 片段测
//     DOM 往返零残留——jsdom 无布局，样式断言只看注入的 <style> 文本内容）
// ---------------------------------------------------------------------------

// 「有配方」判定集 = 驱动支持集（与 fill/executor.ts 分派一致）
const RECIPE_YES = ['text', 'textarea', 'select', 'radio', 'checkbox-group', 'date', 'number', 'tel', 'email', 'date_panel', 'panel_select', 'region_cascade', 'search_select'];
const RECIPE_NO = ['select-multiple', 'url', 'time', 'month', 'datetime-local', 'checkbox', 'file', 'unknown_custom', ''];
for (const t of RECIPE_YES) check(`hasRecipe 支持集内 ${t} → true`, marks.hasRecipe(t) === true);
for (const t of RECIPE_NO) check(`hasRecipe 支持集外 ${JSON.stringify(t)} → false`, marks.hasRecipe(t) === false);
eq('hasRecipe 覆盖 13 个支持类型', RECIPE_YES.length, 13);

// 类型短名映射（角标显示）
eq('typeShortName region_cascade → region', marks.typeShortName('region_cascade'), 'region');
eq('typeShortName panel_select → select', marks.typeShortName('panel_select'), 'select');
eq('typeShortName date_panel → date', marks.typeShortName('date_panel'), 'date');
eq('typeShortName search_select → search', marks.typeShortName('search_select'), 'search');
eq('typeShortName checkbox-group → check', marks.typeShortName('checkbox-group'), 'check');
eq('typeShortName 其余用原名（text/tel/email）', [marks.typeShortName('text'), marks.typeShortName('tel'), marks.typeShortName('email')], ['text', 'tel', 'email']);
eq('typeShortName 未知类型原样透传', marks.typeShortName('mystery'), 'mystery');

// DOM 片段：a/b 在 .el-form-item 行内（标行）、c 无行容器（回退标 input 本身）、
// d 为 file（无配方不标记）、missing 为 locator 未命中（不标记）
const marksRoot = domDocument.createElement('div');
marksRoot.id = 'marks-test-root';
marksRoot.innerHTML = `
<div class="el-form">
  <div class="el-form-item" id="row-a">
    <label class="el-form-item__label" for="mk-a">姓名</label>
    <div class="el-form-item__content"><input id="mk-a" type="text" /></div>
  </div>
  <div class="el-form-item" id="row-b">
    <label for="mk-b">籍贯</label>
    <div class="el-form-item__content"><input id="mk-b" type="text" readonly /></div>
  </div>
  <div id="row-c"><input id="mk-c" type="text" /></div>
  <div class="el-form-item" id="row-d">
    <div class="el-form-item__content"><input id="mk-d" type="file" /></div>
  </div>
</div>`;
domDocument.body.appendChild(marksRoot);

function markField(fieldId, type, selector) {
  return {
    fieldId,
    label: fieldId,
    keyCandidates: [],
    control: { type, required: false },
    locator: { strategy: 'css', selector, framePath: [] },
    current_value: null,
    labelSource: 'id',
  };
}
const MARK_FIELDS = [
  markField('f_0001', 'text', '#mk-a'),
  markField('f_0002', 'region_cascade', '#mk-b'),
  markField('f_0003', 'search_select', '#mk-c'),
  markField('f_0004', 'file', '#mk-d'), // 无配方：不标记
  markField('f_0005', 'text', '#mk-missing'), // locator 未命中：不标记
];

/** 标记痕迹全集（类 + data-* + 注入 style）——零残留断言用 */
function markResidue() {
  return {
    classes: domDocument.querySelectorAll('.ar-mark-ok').length,
    attrs: domDocument.querySelectorAll('[data-ar-field], [data-ar-type]').length,
    style: domDocument.getElementById('ar-marks-style') ? 1 : 0,
  };
}

const byId = (id) => domDocument.getElementById(id);

eq('applyFieldMarks 返回标记数（3 = 2 行 + 1 回退 input；file/未命中不计）', marks.applyFieldMarks(MARK_FIELDS, domDocument), 3);
check('行内 input 标在 closest .el-form-item（#row-a 带标记类）', byId('row-a').classList.contains('ar-mark-ok'));
check('行内 input 本身不带标记类', !byId('mk-a').classList.contains('ar-mark-ok'));
eq('data-ar-field = fieldId', byId('row-a').getAttribute('data-ar-field'), 'f_0001');
eq('data-ar-type = 类型短名（text）', byId('row-a').getAttribute('data-ar-type'), 'text');
eq('data-ar-type = 类型短名（region_cascade → region）', byId('row-b').getAttribute('data-ar-type'), 'region');
check('无 .el-form-item 回退标 input 本身（#mk-c 带标记类）', byId('mk-c').classList.contains('ar-mark-ok'));
eq('回退标记 data-ar-type（search_select → search）', byId('mk-c').getAttribute('data-ar-type'), 'search');
check('file（无配方）不标记', !byId('row-d').classList.contains('ar-mark-ok') && !byId('mk-d').classList.contains('ar-mark-ok'));
check('样式注入 head 且含 counter 角标配方', (() => {
  const s = domDocument.getElementById('ar-marks-style');
  return !!s && /counter-reset:\s*ar-mark/.test(s.textContent) && /counter-increment/.test(s.textContent) && /attr\(data-ar-type\)/.test(s.textContent);
})());
check('marksVisible = true（有标记）', marks.marksVisible(domDocument) === true);
check('标记不改表单值（红线：input value 仍为空）', byId('mk-a').value === '' && byId('mk-b').value === '');

// 重新解析 = 先清旧再加新（旧字段集残留清零）
eq('重新 apply（字段集变小）返回新标记数', marks.applyFieldMarks([MARK_FIELDS[0]], domDocument), 1);
check('上一轮的 #row-b / #mk-c 无残留', !byId('row-b').classList.contains('ar-mark-ok') && !byId('mk-c').classList.contains('ar-mark-ok'));

// clear 往返零残留
marks.clearFieldMarks(domDocument);
eq('clear 后无任何标记痕迹（类/data-*/style 全移除）', markResidue(), { classes: 0, attrs: 0, style: 0 });
check('clear 不动页面原结构（#row-a 仍是 el-form-item）', byId('row-a').classList.contains('el-form-item'));
check('clear 后 marksVisible = false', marks.marksVisible(domDocument) === false);
marks.clearFieldMarks(domDocument); // 幂等
eq('clear 幂等（重复调用无异常无副作用）', markResidue(), { classes: 0, attrs: 0, style: 0 });

// setMarks 开关统一入口
eq('setMarks(false, fields) → false 且清空', marks.setMarks(false, MARK_FIELDS, domDocument), false);
eq('setMarks(true, null) → no-op false（无样式注入）', marks.setMarks(true, null, domDocument), false);
eq('setMarks(true, []) → no-op false', marks.setMarks(true, [], domDocument), false);
eq('no-op 后页面仍零残留', markResidue(), { classes: 0, attrs: 0, style: 0 });
eq('setMarks(true, fields) → true（标记已加）', marks.setMarks(true, MARK_FIELDS, domDocument), true);
check('setMarks(true) 后标记存在', marks.marksVisible(domDocument) === true);
eq('setMarks(false) → false（收尾清理）', marks.setMarks(false, null, domDocument), false);
eq('收尾后页面零残留', markResidue(), { classes: 0, attrs: 0, style: 0 });
domDocument.body.removeChild(marksRoot);

// ---------------------------------------------------------------------------
// 4d) T15 表单即组（generic 解析器）：可见 .el-form 一个组（groupId=g-form-N，文档序 1 起），
//     同 form 内字段共享；.el-form 外字段不归组；重复组（g{n}-{i}，条目级）优先于表单组；
//     groupId 不参与 form_revision 哈希（jsdom 无布局，visibilityCheck:false 全文档解析）
// ---------------------------------------------------------------------------

// A) 基本规则：两个 .el-form → g-form-1/g-form-2；form 外字段 groupId 缺省
const t15Root = domDocument.createElement('div');
t15Root.id = 't15-root';
t15Root.innerHTML = `
<form class="el-form" id="t15-form-a">
  <div class="el-form-item"><label for="t15-a-school">学校名称</label><input id="t15-a-school" type="text" /></div>
  <div class="el-form-item"><label for="t15-a-start">入学时间</label><input id="t15-a-start" type="text" /></div>
</form>
<form class="el-form" id="t15-form-b">
  <div class="el-form-item"><label for="t15-b-company">公司名称</label><input id="t15-b-company" type="text" /></div>
</form>
<div><input id="t15-outside" type="text" aria-label="表单外字段" /></div>`;
domDocument.body.appendChild(t15Root);
const t15Summary = generic.parseGenericForm(domDocument, { visibilityCheck: false });
const t15Field = (id) => t15Summary.fields.find((f) => f.locator.selector === `#${id}`);
eq('T15 表单 A 字段 groupId = g-form-1', t15Field('t15-a-school')?.groupId ?? null, 'g-form-1');
eq('T15 表单 A 同组字段共享 groupId', t15Field('t15-a-start')?.groupId ?? null, 'g-form-1');
eq('T15 表单 B 字段 groupId = g-form-2（文档序编号）', t15Field('t15-b-company')?.groupId ?? null, 'g-form-2');
eq('T15 .el-form 外字段不归组（groupId 缺省）', t15Field('t15-outside')?.groupId ?? null, null);
eq('T15 groupCount = 不同 groupId 个数（2 个表单组）', t15Summary.stats.groupCount, 2);
domDocument.body.removeChild(t15Root);

// B) 优先级：同构条目重复组（g1-1/g1-2）优先——同一 .el-form 内的两条同构条目不再叠加表单组
const t15RepRoot = domDocument.createElement('div');
t15RepRoot.id = 't15-rep-root';
t15RepRoot.innerHTML = `
<form class="el-form" id="t15-form-r">
  <div class="entry"><input id="t15-r1-school" type="text" aria-label="学校一" /><input id="t15-r1-start" type="text" aria-label="入学一" /></div>
  <div class="entry"><input id="t15-r2-school" type="text" aria-label="学校二" /><input id="t15-r2-start" type="text" aria-label="入学二" /></div>
</form>`;
domDocument.body.appendChild(t15RepRoot);
const t15Rep = generic.parseGenericForm(domDocument, { visibilityCheck: false });
const t15RepField = (id) => t15Rep.fields.find((f) => f.locator.selector === `#${id}`);
eq('T15 同构条目 1 走重复组 g1-1（优先于表单组）', t15RepField('t15-r1-school')?.groupId ?? null, 'g1-1');
eq('T15 同构条目 2 走重复组 g1-2（优先于表单组）', t15RepField('t15-r2-school')?.groupId ?? null, 'g1-2');
eq('T15 重复组优先时 groupCount = 2（无 g-form 叠加）', t15Rep.stats.groupCount, 2);
domDocument.body.removeChild(t15RepRoot);

// C) form_revision 不含 groupId：同一字段（同 locator/label/type）带组/不带组两次解析 revision 相同
const t15RevA = domDocument.createElement('div');
t15RevA.id = 't15-rev-a';
t15RevA.innerHTML = `<form class="el-form"><input id="t15-rev-x" type="text" aria-label="字段X" /></form>`;
domDocument.body.appendChild(t15RevA);
const t15WithGroup = generic.parseGenericForm(domDocument, { visibilityCheck: false });
domDocument.body.removeChild(t15RevA);
const t15RevB = domDocument.createElement('div');
t15RevB.id = 't15-rev-b';
t15RevB.innerHTML = `<input id="t15-rev-x" type="text" aria-label="字段X" />`;
domDocument.body.appendChild(t15RevB);
const t15NoGroup = generic.parseGenericForm(domDocument, { visibilityCheck: false });
domDocument.body.removeChild(t15RevB);
check(
  'T15 对照前提成立：带组解析产出 g-form-1、不带组解析 groupId 缺省',
  t15WithGroup.fields[0]?.groupId === 'g-form-1' && (t15NoGroup.fields[0]?.groupId ?? null) === null,
);
eq('T15 form_revision 不含 groupId（两次解析 revision 相同）', t15WithGroup.formRevision, t15NoGroup.formRevision);

// ---------------------------------------------------------------------------
// 5) SECTION_MAP 分区映射（zhaopin-campus 适配器）
// ---------------------------------------------------------------------------

const sectionNames = (m) => (m && m.sections ? m.sections : null);
eq('个人信息 → basics+intention', sectionNames(zhaopin.lookupSection('个人信息')), ['basics', 'intention']);
eq('学习经历 → education', sectionNames(zhaopin.lookupSection('学习经历')), ['education']);
eq(
  '学生团体、社会实践或工作经历 → campus+social_practice+internship+work',
  sectionNames(zhaopin.lookupSection('学生团体、社会实践或工作经历')),
  ['campus', 'social_practice', 'internship', 'work'],
);
eq('奖励荣誉 → awards', sectionNames(zhaopin.lookupSection('奖励荣誉')), ['awards']);
eq('语言能力 → language', sectionNames(zhaopin.lookupSection('语言能力')), ['language']);
eq('家庭成员 → family', sectionNames(zhaopin.lookupSection('家庭成员')), ['family']);
eq('本行内亲属 → family[application]', zhaopin.lookupSection('本行内亲属'), {
  sections: ['family'],
  applicationLevel: true,
});
eq('附件 → null（不支持）', zhaopin.lookupSection('附件'), null);
eq('应聘者申明 → null（不支持，application 级不代勾）', zhaopin.lookupSection('应聘者申明'), null);
eq('未知分区 → undefined', zhaopin.lookupSection('不存在的分区'), undefined);
eq('空串 → undefined', zhaopin.lookupSection(''), undefined);

check('分区名带顿号差异可命中（无顿号变体）', sectionNames(zhaopin.lookupSection('学生团体社会实践或工作经历')) !== null);
check('分区名带空白可命中', sectionNames(zhaopin.lookupSection('个人 信息')) !== null);

// SECTION_MAP 全量快照：新键/键序变化必须显式更新本用例
// （2026-11-07 新增：监控中心模板分区别名——教育背景/教育经历/全日制教育/在职教育/
//  工作简历/家庭主要成员/照片；2026-11-08 新增：CC120896810 模板——家庭关系/求职意向/实习工作经历/自我评价/技能爱好；
//  2026-11-30 新增：银联 cid=10150073 模板——个人基本信息/社团经历/计算机证书/计算机能力/英语能力/科研成果）
eq(
  'SECTION_MAP 全量快照',
  zhaopin.SECTION_MAP,
  {
    个人信息: { sections: ['basics', 'intention'] },
    学习经历: { sections: ['education'] },
    教育背景: { sections: ['education'] },
    教育经历: { sections: ['education'] },
    全日制教育: { sections: ['education'] },
    在职教育: { sections: ['education'] },
    工作简历: { sections: ['work', 'internship'] },
    家庭主要成员: { sections: ['family'] },
    家庭关系: { sections: ['family'] },
    主要家庭成员: { sections: ['family'] },
    求职意向: { sections: ['intention'] },
    '项目/课题名称': { sections: ['project'] },
    项目经历: { sections: ['project'] },
    '实习/工作经历': { sections: ['internship', 'work'] },
    自我评价: { sections: ['basics'] },
    '技能/爱好': { sections: ['skills'] },
    照片: null,
    '学生团体、社会实践或工作经历': { sections: ['campus', 'social_practice', 'internship', 'work'] },
    奖励荣誉: { sections: ['awards'] },
    语言能力: { sections: ['language'] },
    家庭成员: { sections: ['family'] },
    本行内亲属: { sections: ['family'], applicationLevel: true },
    附件: null,
    应聘者申明: null,
    个人基本信息: { sections: ['basics', 'intention'] },
    社团经历: { sections: ['campus', 'social_practice'] },
    计算机证书: { sections: ['certificates'] },
    计算机能力: { sections: ['skills'] },
    英语能力: { sections: ['language'] },
    科研成果: { sections: ['papers', 'patents'] },
  },
);

// 2026-11-30 银联模板（cid=10150073）批次：新别名映射与包含容错
eq('个人基本信息 → basics+intention', sectionNames(zhaopin.lookupSection('个人基本信息')), ['basics', 'intention']);
eq('附加教育经历 → education（子串容错命中教育经历）', sectionNames(zhaopin.lookupSection('附加教育经历')), ['education']);
eq('社团经历 → campus+social_practice', sectionNames(zhaopin.lookupSection('社团经历')), ['campus', 'social_practice']);
eq('计算机证书 → certificates', sectionNames(zhaopin.lookupSection('计算机证书')), ['certificates']);
eq('计算机能力 → skills', sectionNames(zhaopin.lookupSection('计算机能力')), ['skills']);
eq('英语能力 → language（不与语言能力互含，靠显式键）', sectionNames(zhaopin.lookupSection('英语能力')), ['language']);
eq('其他语言能力 → language（子串容错命中语言能力）', sectionNames(zhaopin.lookupSection('其他语言能力')), ['language']);
eq('科研成果 → papers+patents', sectionNames(zhaopin.lookupSection('科研成果')), ['papers', 'patents']);

// 每个键归一化后仍能自查（normalizeSectionName 与键空间一致性）
for (const key of Object.keys(zhaopin.SECTION_MAP)) {
  check(`SECTION_MAP 键自洽：${key}`, zhaopin.lookupSection(key) !== undefined);
}

// ---------------------------------------------------------------------------
// 6) EDU_ROW_ALIASES 学习经历编辑态行标签映射（P4.3，笔记 §6 表格；仅常量，匹配走通用 resolver）
// ---------------------------------------------------------------------------

// 全量快照：真站行标签新增/变化必须显式更新本用例
eq(
  'EDU_ROW_ALIASES 全量快照',
  zhaopin.EDU_ROW_ALIASES,
  {
    学校名称: 'education.school_name',
    入学时间: 'education.start_date',
    毕业时间: 'education.end_date',
    学制时间: 'education.schooling_years',
    受教育类型: 'education.education_mode',
    学位: 'education.degree',
    学历: 'education.education_level',
    研究方向: 'education.research_direction',
    院系: 'education.department',
    专业: 'education.major',
    专业课程: 'education.courses',
    是否有补考情况: 'education.failed_courses_count',
  },
);
check('EDU_ROW_ALIASES 覆盖笔记 §6 的 13 行中除 application 级外的全部映射行', Object.keys(zhaopin.EDU_ROW_ALIASES).length === 12);
check('EDU_ROW_ALIASES 所有 key 均映射到 education.*', Object.values(zhaopin.EDU_ROW_ALIASES).every((v) => v.startsWith('education.')));
check('EDU_ROW_ALIASES 不含应届生超长标签（application 级不映射）', !Object.keys(zhaopin.EDU_ROW_ALIASES).some((k) => k.includes('应届')));

// ---------------------------------------------------------------------------
// 7) locateInputAnchored 行标签锚定重定位（T10：执行期定位加固，jsdom）
//    2026-11-03 智联真站 bug：input 无 id/name/aria → locator 走 nth-of-type 位置路径，
//    执行期其他字段校验红字（.el-form-item__error）动态增删兄弟 div → 位置路径错位命中 div。
//    覆盖（任务书）：锚定命中（label 带 * / 括注）、locator 命中时不走锚定、label 空抛错、
//    行内无 input 抛错；另覆盖 hidden/按钮类跳过与包含匹配（页面 label 多全角括注）。
// ---------------------------------------------------------------------------

// node 无 DOM 常量：panel.queryInput 的 instanceof 判据需要 jsdom realm 的 HTMLInputElement
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
// jsdom 无布局（getBoundingClientRect 恒 0）：补最小布局桩使 isDomVisible 视元素为可见
// （不影响探针用例：探针流程仍因 node 无全局 document 在 closeAllPoppers 快速失败降级）
dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
  return { x: 0, y: 0, top: 0, left: 0, right: 120, bottom: 32, width: 120, height: 32 };
};

const anchorRoot = domDocument.createElement('div');
anchorRoot.id = 'anchor-test-root';
// 真站式 Element Plus 行结构；第 3 行为 2026-11-03 bug 字段——label 带全角括注与星号，
// 行内含校验红字 div（执行期动态增删的兄弟节点，令 nth-of-type 位置路径错位）
anchorRoot.innerHTML = `
<div class="el-form">
  <div class="el-form-item" id="row-name">
    <label class="el-form-item__label">姓名 *</label>
    <div class="el-form-item__content">
      <input id="native-name-hidden" type="hidden" />
      <input id="native-name" type="text" />
    </div>
  </div>
  <div class="el-form-item" id="row-jiguan">
    <label class="el-form-item__label">籍 贯 ＊</label>
    <div class="el-form-item__content"><input id="native-jiguan" type="text" /></div>
  </div>
  <div class="el-form-item" id="row-shifou">
    <label class="el-form-item__label">是否在2026年1月1日至2026年12月31日期间落实机关事业单位（如已落实请选择）＊</label>
    <div class="el-form-item__content">
      <div class="el-select"><input id="native-shifou" type="text" placeholder="请选择" /></div>
      <div class="el-form-item__error">请输入此字段</div>
    </div>
  </div>
  <div class="el-form-item" id="row-text-only">
    <label class="el-form-item__label">仅文本行</label>
    <div class="el-form-item__content"><div>没有 input 的行</div></div>
  </div>
  <div class="el-form-item" id="row-btn-only">
    <label class="el-form-item__label">仅按钮行</label>
    <div class="el-form-item__content"><input id="native-btn" type="button" value="上传附件" /></div>
  </div>
</div>`;
domDocument.body.appendChild(anchorRoot);

function anchorField(label, selector, labelSource) {
  return {
    locator: { strategy: 'css', selector, framePath: [] },
    label,
    labelSource: labelSource ?? 'form-item-label',
  };
}

/** 断言 fn 抛错且 message 匹配 re（并可含 notRe 时不得匹配） */
function throwsWith(fn, re, notRe) {
  try {
    fn();
    return false;
  } catch (e) {
    if (!re.test(e.message)) return false;
    if (notRe && notRe.test(e.message)) return false;
    return true;
  }
}

const BUG_LABEL = '是否在2026年1月1日至2026年12月31日期间落实机关事业单位';
// 错位位置路径（真站同形：nth-of-type 链）——现命中红字 div 而非 input（bug 复现前提；
// 行内 div 依次为 .el-select 与 .el-form-item__error，红字增删改变后者序号）
const MISALIGNED_SELECTOR = '.el-form > div:nth-of-type(3) > div:nth-of-type(1) > div:nth-of-type(2)';
eq(
  'bug 复现前提：错位位置路径 querySelector 命中 .el-form-item__error div（非 input）',
  anchorRoot.querySelector(MISALIGNED_SELECTOR)?.className,
  'el-form-item__error',
);
eq(
  '锚定命中：位置路径错位（命中红字 div）→ 按 label 包含匹配回退锚定到行内 input',
  panel.locateInputAnchored(anchorField(BUG_LABEL, MISALIGNED_SELECTOR), domDocument).id,
  'native-shifou',
);
check(
  '锚定返回值是 HTMLInputElement 实例',
  panel.locateInputAnchored(anchorField(BUG_LABEL, MISALIGNED_SELECTOR), domDocument) instanceof
    dom.window.HTMLInputElement,
);

// 锚定命中：label 带 * 与内部空白（「籍 贯 ＊」≈「籍贯*」，归一化精确匹配第一轮命中）
eq(
  '锚定命中：label 去星/去空白后归一化精确匹配',
  panel.locateInputAnchored(anchorField('籍贯*', '#row-missing'), domDocument).id,
  'native-jiguan',
);
// 行内跳过 hidden/按钮类，取第一个可用 input
eq('锚定命中：行内 hidden input 跳过，取第一个可用 input', panel.locateInputAnchored(anchorField('姓名', '#row-missing'), domDocument).id, 'native-name');

// locator 命中时不走锚定：label 指向别的行也不影响（locator 优先，原行为不变）
eq('locator 命中：直接返回 locator 命中的 input（label 指向别行不生效）', panel.locateInputAnchored(anchorField('姓名', '#native-jiguan'), domDocument).id, 'native-jiguan');
eq('locator 命中：label 无匹配行也直接返回（不进锚定扫描）', panel.locateInputAnchored(anchorField('不存在的标签', '#native-name'), domDocument).id, 'native-name');

// label 空 / 纯占位：无法锚定，抛原错误（诚实失败，无「行标签锚定回退失败」文案）
check('label 为空：抛原错误', throwsWith(() => panel.locateInputAnchored(anchorField('', '#missing-el'), domDocument), /输入框未找到或不是 input（selector=#missing-el）/, /行标签锚定/));
check('label 为空白：抛原错误', throwsWith(() => panel.locateInputAnchored(anchorField('   ', '#missing-el'), domDocument), /输入框未找到或不是 input/, /行标签锚定/));
check('label 为纯占位「请选择」：抛原错误（诚实失败）', throwsWith(() => panel.locateInputAnchored(anchorField('请选择', '#missing-el'), domDocument), /输入框未找到或不是 input/, /行标签锚定/));
check('label 无匹配行：抛「行标签锚定回退失败」', throwsWith(() => panel.locateInputAnchored(anchorField('没有这行的标签', '#missing-el'), domDocument), /selector=#missing-el.*行标签锚定回退失败/));

// 行内无可用 input：命中行但无 input / 只有按钮类 input → 抛锚定回退失败
check('锚定失败：命中行但行内无 input', throwsWith(() => panel.locateInputAnchored(anchorField('仅文本行', '#missing-el'), domDocument), /行标签锚定回退失败.*label「仅文本行」/));
check('锚定失败：命中行但行内只有按钮类 input（不可作为填写目标）', throwsWith(() => panel.locateInputAnchored(anchorField('仅按钮行', '#missing-el'), domDocument), /行标签锚定回退失败/));
check('锚定失败：错误带原 selector 与 label 上下文', throwsWith(() => panel.locateInputAnchored(anchorField('仅文本行', '#gone'), domDocument), /selector=#gone.*labelSource=form-item-label/));

domDocument.body.removeChild(anchorRoot);
delete globalThis.HTMLInputElement; // 用例自清理，不污染后续用例环境

// ---------------------------------------------------------------------------
// 8) T16b getActiveSectionName 激活分区名识别（jsdom：激活判定=分区项自身/子元素 class 含
//    active/selected/is-active；选择器与可见性过滤对齐 findSectionItems——jsdom 无布局，
//    按 section 7 先例补 getClientRects 可见性桩）
// ---------------------------------------------------------------------------

const elementProto = dom.window.Element.prototype;
const origGetClientRects = elementProto.getClientRects;
elementProto.getClientRects = function () {
  return [{}];
};
{
  const navRoot = domDocument.createElement('div');
  navRoot.id = 't16b-nav-root';
  navRoot.innerHTML = `
  <ul>
    <li id="t16b-li-basics">个人信息</li>
    <li id="t16b-li-work" class="active">工作简历</li>
  </ul>`;
  domDocument.body.appendChild(navRoot);
  eq('getActiveSectionName 激活项文本（li.active）', zhaopin.getActiveSectionName(domDocument), '工作简历');

  // 激活判定含子元素 class（is-active 挂内层链接/路由高亮场景）
  const workLi = domDocument.getElementById('t16b-li-work');
  workLi.removeAttribute('class');
  workLi.innerHTML = '<span class="nav-link is-active">工作简历</span>';
  eq('getActiveSectionName 激活判定含子元素 class（is-active）', zhaopin.getActiveSectionName(domDocument), '工作简历');
  // selected 变体（Element Plus 选中态）
  workLi.querySelector('.nav-link').setAttribute('class', 'nav-link selected');
  eq('getActiveSectionName selected 变体', zhaopin.getActiveSectionName(domDocument), '工作简历');
  // 无激活项 → null
  workLi.querySelector('.nav-link').setAttribute('class', 'nav-link');
  eq('getActiveSectionName 无激活项 → null', zhaopin.getActiveSectionName(domDocument), null);
  // 激活项不可见 → null（可见性过滤对齐 findSectionItems）
  workLi.querySelector('.nav-link').setAttribute('class', 'nav-link is-active');
  elementProto.getClientRects = origGetClientRects; // 恢复 jsdom 默认空实现（不可见）
  eq('getActiveSectionName 激活项不可见 → null', zhaopin.getActiveSectionName(domDocument), null);
  elementProto.getClientRects = function () {
    return [{}];
  };
  // 文本空白折叠后返回（进一步归一化交给 lookupSection/normalizeSectionName）
  workLi.querySelector('.nav-link').innerHTML = '工作 简历';
  eq('getActiveSectionName 文本含空白折叠后返回（归一化交给 lookupSection）', zhaopin.getActiveSectionName(domDocument), '工作 简历');
  domDocument.body.removeChild(navRoot);
}

// 2026-11-30 银联模板（cid=10150073）：detect 结构证据别名——个人基本信息 + 教育经历 即命中
{
  const upNav = domDocument.createElement('div');
  upNav.id = 't16b-nav-unionpay';
  upNav.innerHTML = `<ul>
    <li class="active">个人基本信息</li>
    <li>教育经历</li>
    <li>科研成果</li>
  </ul>`;
  domDocument.body.appendChild(upNav);
  eq('detect 证据：个人基本信息+教育经历 命中（银联模板）', zhaopin.hasSectionListEvidence(domDocument), true);
  upNav.innerHTML = `<ul>
    <li class="active">个人基本信息</li>
    <li>科研成果</li>
  </ul>`;
  eq('detect 证据：缺教育分区 → false', zhaopin.hasSectionListEvidence(domDocument), false);
  domDocument.body.removeChild(upNav);
}

// ---------------------------------------------------------------------------
// 9) saveForm 提交按钮语义（B：编辑已有条目=「保 存」优先，新增条目表单提交按钮=「添 加」次之；
//    DIV.icon-box 天然不命中（不误点分区头部添加图标）；两者皆无维持现有报错文案；
//    点「添 加」后的退出判定与「保 存」相同=轮询编辑表单退出。jsdom 直测 DOM 流程：
//    可见性桩 + globalThis.document 切换 + 点击处理器同步移除表单模拟编辑态退出）
// ---------------------------------------------------------------------------

/** 断言 promise 拒绝且 message 匹配 re（异步版 throwsWith） */
async function rejectsWith(promise, re) {
  try {
    await promise;
    return false;
  } catch (e) {
    return re.test(e.message);
  }
}

const realDocument = globalThis.document;
globalThis.document = domDocument; // saveForm 内部引用裸 document，node 下切到 jsdom 文档
{
  // 用例 A：两者都在 → 优先「保 存」（编辑已有条目语义不变）
  let clicked = '';
  const rootA = domDocument.createElement('div');
  rootA.id = 'saveform-test-root-a';
  rootA.innerHTML = `
  <div class="el-form" id="sf-form-a">
    <div class="el-form-item"><label>公司名称</label><input id="sf-input-a" type="text" /></div>
    <button type="button" id="sf-btn-save" class="el-button">保 存</button>
    <button type="button" id="sf-btn-add" class="el-button">添 加</button>
  </div>`;
  domDocument.body.appendChild(rootA);
  const formA = domDocument.getElementById('sf-form-a');
  domDocument.getElementById('sf-btn-save').addEventListener('click', () => {
    clicked = '保 存';
    formA.remove(); // 模拟提交成功：编辑态退出（表单消失回只读卡片）
  });
  domDocument.getElementById('sf-btn-add').addEventListener('click', () => {
    clicked = '添 加';
    formA.remove();
  });
  await zhaopin.saveForm();
  eq('saveForm 两者都在时优先点「保 存」（编辑已有条目语义不变）', clicked, '保 存');
  domDocument.body.removeChild(rootA);

  // 用例 B：仅「添 加」（新增条目表单）→ 点「添 加」且表单退出=保存成功信号同「保 存」；
  // 同页 DIV.icon-box「添加」（分区头部添加图标）不得命中
  clicked = '';
  let iconClicked = false;
  const rootB = domDocument.createElement('div');
  rootB.id = 'saveform-test-root-b';
  rootB.innerHTML = `
  <div class="el-form" id="sf-form-b">
    <div class="el-form-item"><label>公司名称</label><input id="sf-input-b" type="text" /></div>
    <button type="button" id="sf-btn-add-b" class="el-button">添 加</button>
  </div>
  <div class="icon-box" id="sf-icon-add"><span class="icon-text">添加</span></div>`;
  domDocument.body.appendChild(rootB);
  const formB = domDocument.getElementById('sf-form-b');
  domDocument.getElementById('sf-btn-add-b').addEventListener('click', () => {
    clicked = '添 加';
    formB.remove();
  });
  domDocument.getElementById('sf-icon-add').addEventListener('click', () => {
    iconClicked = true;
  });
  await zhaopin.saveForm();
  eq('saveForm 无「保 存」时点「添 加」（新增条目表单提交=添加），退出判定同「保 存」', clicked, '添 加');
  check('saveForm 添加查找不命中 DIV.icon-box（不误点分区头部添加图标）', !iconClicked);
  domDocument.body.removeChild(rootB);

  // 用例 C：两者皆无 → 维持现有报错文案（不因尝试过「添 加」而改变）
  const rootC = domDocument.createElement('div');
  rootC.id = 'saveform-test-root-c';
  rootC.innerHTML = `
  <div class="el-form" id="sf-form-c">
    <div class="el-form-item"><label>公司名称</label><input id="sf-input-c" type="text" /></div>
  </div>`;
  domDocument.body.appendChild(rootC);
  check(
    'saveForm 无保存/添加按钮：维持现有报错文案（未找到「保 存」按钮）',
    await rejectsWith(zhaopin.saveForm(), /未找到「保 存」按钮/),
  );
  domDocument.body.removeChild(rootC);

  // 用例 D（T16b 兜底，主会话批准 2026-11-08）：空分区 icon-box「添加」入口（DIV.icon-box >
  // SPAN.icon-text，无 button 语义）→ 兜底命中并返回外层 .icon-box 完整热区
  const rootD = domDocument.createElement('div');
  rootD.id = 'addentry-test-root-d';
  rootD.innerHTML = `<div class="icon-box" id="ae-icon"><span class="icon-text">添加</span></div>`;
  domDocument.body.appendChild(rootD);
  const iconHit = zhaopin.findAddEntryButton(domDocument);
  eq('findAddEntryButton 兜底命中空分区 icon-box「添加」入口', iconHit?.id ?? null, 'ae-icon');
  check(
    'findAddEntryButton icon-box 兜底返回外层 .icon-box（热区，内含 .icon-text）',
    !!iconHit && iconHit.classList.contains('icon-box') && !!iconHit.querySelector('.icon-text'),
  );
  let iconAddClicked = false;
  iconHit?.addEventListener('click', () => {
    iconAddClicked = true;
  });
  iconHit?.click();
  check('findAddEntryButton 兜底返回元素可直接触发 click（T16b pointer 三连的目标）', iconAddClicked);
  domDocument.body.removeChild(rootD);

  // 用例 E：button 类「添加」与 icon-box「添加」并存 → 优先 button（icon-box 兜底次之）
  const rootE = domDocument.createElement('div');
  rootE.id = 'addentry-test-root-e';
  rootE.innerHTML = `
  <div class="icon-box" id="ae-icon-e"><span class="icon-text">添加</span></div>
  <button type="button" id="ae-btn-e" class="el-button">添加</button>`;
  domDocument.body.appendChild(rootE);
  eq(
    'findAddEntryButton 优先命中 button 类「添加」（icon-box 兜底次之）',
    zhaopin.findAddEntryButton(domDocument)?.id ?? null,
    'ae-btn-e',
  );
  domDocument.body.removeChild(rootE);
}
globalThis.document = realDocument; // 用例自清理，不污染后续用例环境

// ---------------------------------------------------------------------------
// 10) T18 分区上下文标注（adapter.parse 后处理，annotateActiveSection）：右侧导航激活分区
//     单候选（家庭关系→family）时给 section 为空的字段补 field.section，协议 groups[]
//     .section_candidates 由此非空（后端 section_scope 组内消解的前提）；覆盖（任务书）：
//     无 section 字段 + 激活项「家庭关系」→ family 标注；已有 section（fieldset legend）不覆盖；
//     多候选（个人信息→basics+intention）不标注；无激活项不标注；
//     form_revision 不含 section（adapter.parse 与 generic 原始解析 revision 一致）
//     （getClientRects 可见性桩沿用第 8 节——jsdom 无布局，parse/getActiveSectionName 需可见性通过）
// ---------------------------------------------------------------------------
{
  /** T18 用例脚手架：nav（激活项文本，null=无激活项）+ 家庭关系式编辑表单（亲属姓名/关系/工作单位/职位，
   *  withFieldset 时「工作单位」包进 fieldset+legend 模拟既有 section） */
  const buildT18 = (rootId, activeText, withFieldset) => {
    const root = domDocument.createElement('div');
    root.id = rootId;
    const navHtml =
      activeText === null
        ? '<ul><li>个人信息</li><li>家庭关系</li></ul>'
        : `<ul><li>个人信息</li><li class="active">${activeText}</li></ul>`;
    const unitHtml = withFieldset
      ? `<fieldset id="${rootId}-fs"><legend>家庭备注块</legend><div class="el-form-item"><label for="${rootId}-unit">工作单位</label><input id="${rootId}-unit" type="text" /></div></fieldset>`
      : `<div class="el-form-item"><label for="${rootId}-unit">工作单位</label><input id="${rootId}-unit" type="text" /></div>`;
    root.innerHTML = `${navHtml}
    <form class="el-form">
      <div class="el-form-item"><label for="${rootId}-name">亲属姓名</label><input id="${rootId}-name" type="text" /></div>
      <div class="el-form-item"><label for="${rootId}-relation">关系</label><input id="${rootId}-relation" type="text" /></div>
      ${unitHtml}
      <div class="el-form-item"><label for="${rootId}-position">职位</label><input id="${rootId}-position" type="text" /></div>
    </form>`;
    domDocument.body.appendChild(root);
    return root;
  };
  const t18Sections = (summary) => summary.fields.map((f) => f.section ?? null);
  const t18Field = (summary, id) => summary.fields.find((f) => f.locator.selector === `#${id}`);

  // A) 激活项「家庭关系」（真站装饰文本：必填星号前缀 + 未完成后缀）→ 4 字段全标 family
  const rootA = buildT18('t18-root-a', '* 家庭关系 未完成', false);
  const sA = zhaopin.parse(domDocument);
  eq('T18 激活「家庭关系」→ 4 字段 section 全标 family', t18Sections(sA), ['family', 'family', 'family', 'family']);
  check(
    'T18 同 .el-form 字段共享 groupId=g-form-1（组 section_candidates 将为唯一 [family]）',
    sA.fields.every((f) => f.groupId === 'g-form-1'),
  );
  eq(
    'T18 form_revision 不受标注影响（adapter.parse ≡ generic 原始解析的 revision）',
    sA.formRevision,
    generic.parseGenericForm(domDocument, { visibilityCheck: true }).formRevision,
  );
  domDocument.body.removeChild(rootA);

  // B) 已有 section 优先：「工作单位」在 fieldset（legend=家庭备注块）→ 保留 legend section 不覆盖
  const rootB = buildT18('t18-root-b', '家庭关系', true);
  const sB = zhaopin.parse(domDocument);
  eq('T18 fieldset legend 既有 section 不被覆盖', t18Field(sB, 't18-root-b-unit')?.section ?? null, '家庭备注块');
  eq('T18 其余无 section 字段仍标注 family', t18Sections(sB), ['family', 'family', '家庭备注块', 'family']);
  domDocument.body.removeChild(rootB);

  // C) 多候选（个人信息→basics+intention）不标注
  const rootC = buildT18('t18-root-c', '个人信息', false);
  const sC = zhaopin.parse(domDocument);
  eq('T18 多候选分区（个人信息）不标注（section 保持为空）', t18Sections(sC), [null, null, null, null]);
  domDocument.body.removeChild(rootC);

  // D) 无激活项不标注
  const rootD = buildT18('t18-root-d', null, false);
  const sD = zhaopin.parse(domDocument);
  eq('T18 无激活分区项不标注（section 保持为空）', t18Sections(sD), [null, null, null, null]);
  domDocument.body.removeChild(rootD);
}

// 可见性桩恢复（getClientRects 桩仅本批用例需要）
if (typeof origGetClientRects === 'function') {
  elementProto.getClientRects = origGetClientRects;
} else {
  delete elementProto.getClientRects;
}

// ---------------------------------------------------------------------------
// 11) T18b-② 执行器报告一致性（executeFill，2026-11-08 智联新站实测：勾 3 报 1 写 4）
//     面板契约（App.vue confirmFill）：values ⊆ selected——values 只含勾选字段的值。
//     执行器不变式：items 与「实际尝试写入的字段」一一对应（values 的每字段恰好一条
//     filled/skipped/failed/stale）；selected 外字段：values 不含 → 不写入且无 item；
//     values 误含未勾字段 → skipped「用户取消勾选」且不写 DOM（防御路径）。
//     jsdom 直测 DOM 写入与 items 集合（text 控件走 native 驱动）。
// ---------------------------------------------------------------------------
{
  // native 驱动用裸 document 与 instanceof/Event 判据：切到 jsdom 文档与 realm（用例自清理）
  const execRealDocument = globalThis.document;
  const execRealEvent = globalThis.Event; // node 内置 Event（undici）在 jsdom 元素上 dispatch 会抛
  globalThis.document = domDocument;
  globalThis.Event = dom.window.Event;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;

  const FILL_LABELS = ['称谓', '姓名', '工作单位', '职位'];
  const buildFillDom = () => {
    const root = domDocument.createElement('div');
    root.id = 'fill-exec-root';
    root.innerHTML = FILL_LABELS.map(
      (l, i) =>
        `<div class="el-form-item"><label for="fx-${i + 1}">${l}</label><input id="fx-${i + 1}" type="text" /></div>`,
    ).join('');
    domDocument.body.appendChild(root);
    return root;
  };
  const execField = (i) => ({
    fieldId: `f-fill-${i}`,
    label: FILL_LABELS[i - 1],
    keyCandidates: [],
    control: { type: 'text', required: false },
    locator: { strategy: 'css', selector: `#fx-${i}`, framePath: [] },
    current_value: null,
    labelSource: 'id',
  });
  const execDescriptors = () => [execField(1), execField(2), execField(3), execField(4)];
  const execResult = (i, v) => ({ field_id: `f-fill-${i}`, status: 'resolved', value: { type: 'string', value: v } });
  const baseOpts = (selected) => ({
    skipNonEmpty: true,
    selected: new Set(selected),
    overrides: new Set(),
    adhocValues: new Map(),
  });

  // A) 面板契约（values ⊆ selected）：勾 3 漏 1（「职位」未勾）→ 未勾字段不写入、items 无该字段
  {
    const root = buildFillDom();
    const items = await executor.executeFill(
      execDescriptors(),
      [execResult(1, '父亲'), execResult(2, '王小明'), execResult(3, '国网河南电力')],
      baseOpts(['f-fill-1', 'f-fill-2', 'f-fill-3']),
    );
    eq('T18b-② A 勾 3 → items 恰 3 条（与尝试写入一一对应）', items.length, 3);
    eq('T18b-② A items = values（无未勾字段条目）', items.map((x) => x.field_id).sort(), [
      'f-fill-1',
      'f-fill-2',
      'f-fill-3',
    ]);
    check('T18b-② A 3 条全部 filled（verified=真实回读）', items.every((x) => x.status === 'filled' && x.verified === true));
    eq('T18b-② A 未勾字段「职位」未被写入', domDocument.getElementById('fx-4').value, '');
    check('T18b-② A 勾选字段已写入', ['fx-1', 'fx-2', 'fx-3'].every((id) => domDocument.getElementById(id).value !== ''));
    domDocument.body.removeChild(root);
  }

  // B) 4 字段全选 → 恰 4 条 items（每字段恰好一条 filled）
  {
    const root = buildFillDom();
    const items = await executor.executeFill(
      execDescriptors(),
      [execResult(1, '父亲'), execResult(2, '王小明'), execResult(3, '国网河南电力'), execResult(4, 'Java全栈开发工程师')],
      baseOpts(['f-fill-1', 'f-fill-2', 'f-fill-3', 'f-fill-4']),
    );
    eq('T18b-② B 全选 4 → items 恰 4 条', items.length, 4);
    check('T18b-② B 4 条全部 filled', items.every((x) => x.status === 'filled' && x.verified === true));
    eq('T18b-② B 第 4 字段已写入', domDocument.getElementById('fx-4').value, 'Java全栈开发工程师');
    domDocument.body.removeChild(root);
  }

  // C) 防御：values 误含未勾字段（⊆ 契约被破坏时）→ skipped「用户取消勾选」且不写 DOM
  {
    const root = buildFillDom();
    const items = await executor.executeFill(
      execDescriptors(),
      [execResult(1, '父亲'), execResult(4, 'Java全栈开发工程师')],
      baseOpts(['f-fill-1']),
    );
    eq('T18b-② C items 恰 2 条（values 每字段恰好一条）', items.length, 2);
    const f4 = items.find((x) => x.field_id === 'f-fill-4');
    eq('T18b-② C 未勾字段 skipped 且原因=用户取消勾选', [f4?.status, f4?.reason], ['skipped', '用户取消勾选']);
    eq('T18b-② C 未勾字段未被写入', domDocument.getElementById('fx-4').value, '');
    domDocument.body.removeChild(root);
  }

  // D) stale：values 引用已从 DOM 消失的字段 → 恰一条 stale（报告完整性，不静默丢项）
  {
    const root = buildFillDom();
    const items = await executor.executeFill(
      execDescriptors(),
      [execResult(1, '父亲'), execResult(5, '幽灵字段')],
      baseOpts(['f-fill-1', 'f-fill-5']),
    );
    eq('T18b-② D items 恰 2 条', items.length, 2);
    const f5 = items.find((x) => x.field_id === 'f-fill-5');
    eq('T18b-② D 消失字段 → stale', f5?.status, 'stale');
    domDocument.body.removeChild(root);
  }

  globalThis.document = execRealDocument;
  if (execRealEvent === undefined) delete globalThis.Event;
  else globalThis.Event = execRealEvent;
  delete globalThis.HTMLInputElement;
  delete globalThis.HTMLTextAreaElement;
  delete globalThis.HTMLSelectElement;
}

// ---------------------------------------------------------------------------
// T22/T27（2026-11-11 CC424774210 多分区实测批次）：面板逻辑的纯函数内核（zhaopin-campus.ts
// 新增导出，App.vue sectionShortages / enterEdit 复用）。
// T22 isSingleValueOnlyPartition——单值字段分区护栏（「技能/爱好」分区唯一字段解析为
//   basics.hobbies，但按 skills 资料记录数 14 误算缺口 → 误补 4 张空爱好卡）：
//   a. 全部组前缀 ∈ {basics,intention} → true（不参与补条目缺口）；
//   b. 任一组混入记录区段前缀 → false（照常补）；
//   c. 全部组无 resolve 结果（空数组/纯空组）→ false（维持现状口径）；
//   d. basics/intention 本身互混仍 true（都是单值区段）。
// T27 pickEditEntryIndex——emptyScore 并列轮换挑卡（两卡全满恒开同一张、第二张卡的字段
//   覆盖够不着）：
//   a. 非并列：文档序第一个最高分（与原 reduce 行为一致），lastTiePickIdx 原样透传；
//   b. 并列：首挑 (−1+1)%len=0 → 记 0；再挑 1 → 记 1；再挑回 0（循环轮换）；
//   c. 并列集合前后变化：记忆序号按取模落在新集合内（不越界）。
// ---------------------------------------------------------------------------

{
  eq('T22-a 全部组前缀 ∈ {basics,intention} → true', zhaopin.isSingleValueOnlyPartition([['basics'], ['basics', 'intention']]), true);
  eq('T22-b 混入记录区段前缀 → false', zhaopin.isSingleValueOnlyPartition([['basics'], ['skills']]), false);
  eq('T22-b 单组混记录区段前缀 → false', zhaopin.isSingleValueOnlyPartition([['education', 'basics']]), false);
  eq('T22-c 全部组无 resolve 结果（空数组）→ false', zhaopin.isSingleValueOnlyPartition([[], []]), false);
  eq('T22-c 入参为空 → false', zhaopin.isSingleValueOnlyPartition([]), false);
  eq('T22-d basics/intention 互混 → true', zhaopin.isSingleValueOnlyPartition([['intention', 'basics']]), true);
  eq('T22-边界 单组纯 basics.hobbies 场景（真站缺陷形态）→ true', zhaopin.isSingleValueOnlyPartition([['basics']]), true);
}

{
  // a) 非并列：文档序第一个最高分，lastTiePickIdx 透传不变
  eq('T27-a 非并列取最高分文档序第一', zhaopin.pickEditEntryIndex([3, 5, 4], -1), { index: 1, nextLastTiePickIdx: -1 });
  eq('T27-a 非并列记忆值原样透传（含历史值）', zhaopin.pickEditEntryIndex([5, 3], 1), { index: 0, nextLastTiePickIdx: 1 });
  eq('T27-a 全并列退化单元素 → 该元素', zhaopin.pickEditEntryIndex([7], 0), { index: 0, nextLastTiePickIdx: 0 });

  // b) 并列轮换：两卡全满（真站缺陷形态 [0,0]）——首挑 0 → 再挑 1 → 再挑回 0
  const tie2 = [0, 0];
  eq('T27-b 两卡并列首挑（last=-1）→ 文档序第一', zhaopin.pickEditEntryIndex(tie2, -1), { index: 0, nextLastTiePickIdx: 0 });
  eq('T27-b 两卡并列次挑（last=0）→ 第二张卡', zhaopin.pickEditEntryIndex(tie2, 0), { index: 1, nextLastTiePickIdx: 1 });
  eq('T27-b 两卡并列三挑（last=1）→ 循环回第一张', zhaopin.pickEditEntryIndex(tie2, 1), { index: 0, nextLastTiePickIdx: 0 });

  // 三卡并列同样循环
  const tie3 = [2, 2, 2];
  eq('T27-b 三卡并列 last=0 → 第 2 张', zhaopin.pickEditEntryIndex(tie3, 0), { index: 1, nextLastTiePickIdx: 1 });
  eq('T27-b 三卡并列 last=2 → 循环回第 1 张', zhaopin.pickEditEntryIndex(tie3, 2), { index: 0, nextLastTiePickIdx: 0 });

  // c) 并列集合变化：记忆序号取模落在新集合内不越界（前轮 3 卡记 2 → 本轮 2 卡取 (2+1)%2=1）
  eq('T27-c 并列集合变化按取模落位不越界', zhaopin.pickEditEntryIndex([4, 4], 2), { index: 1, nextLastTiePickIdx: 1 });

  // 并列 + 最高分判定耦合：并列只在「最高分」内轮换，低分卡不参与
  //（scores=[1,5,5,3] 最高 5 并列于下标 1/2；last=1 → 取 (1+1)%2=0 → 下标 1）
  eq('T27-边界 低分卡不参与并列轮换', zhaopin.pickEditEntryIndex([1, 5, 5, 3], 1), { index: 1, nextLastTiePickIdx: 0 });
}

// ---------------------------------------------------------------------------
// Part T41. enterEdit 空分区兜底：无「编辑」按钮且无表单时点「添加」开首表单（2026-11-30 用户指示）
// jsdom 直测：可见性桩 + document 切换 + 添加点击处理器同步插入 .el-form（pollUntil 真实定时器）
// ---------------------------------------------------------------------------
{
  const protoT41 = dom.window.Element.prototype;
  const prevRectsT41 = protoT41.getClientRects;
  protoT41.getClientRects = function () {
    return [{}];
  };
  const prevDocT41 = globalThis.document;
  const prevGlobalsT41 = {};
  for (const name of ['PointerEvent', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement']) {
    prevGlobalsT41[name] = globalThis[name];
    if (!globalThis[name] && dom.window[name]) globalThis[name] = dom.window[name];
  }
  if (!globalThis.PointerEvent) {
    // node 无 PointerEvent，桩一个最小实现供 enterEdit 派发
    globalThis.PointerEvent = class PointerEvent extends dom.window.Event {
      constructor(type, init = {}) {
        super(type, init);
        this.clientX = init.clientX ?? 0;
        this.clientY = init.clientY ?? 0;
      }
    };
  }
  globalThis.document = domDocument;
  try {
    const root = domDocument.createElement('div');
    root.id = 't41-add-root';
    root.innerHTML = `<button type="button" id="t41-add-btn" class="el-button">添加</button>`;
    domDocument.body.appendChild(root);
    let addClicks = 0;
    document.getElementById('t41-add-btn').addEventListener('click', () => {
      addClicks += 1;
      root.insertAdjacentHTML('beforeend', '<form class="el-form"><input id="t41-input"></form>');
    });
    await zhaopin.enterEdit();
    check('T41 enterEdit 空分区兜底：点「添加」开首表单（不再报未找到编辑按钮）',
      addClicks === 1 && !!domDocument.querySelector('#t41-add-root .el-form'));
    // 表单已开复用：再次 enterEdit 早退，不重复点添加
    await zhaopin.enterEdit();
    eq('T41 enterEdit 表单已开直接复用（不重复点添加）', addClicks, 1);
    domDocument.body.removeChild(root);
  } finally {
    globalThis.document = prevDocT41;
    for (const name of Object.keys(prevGlobalsT41)) {
      if (prevGlobalsT41[name] === undefined) delete globalThis[name];
      else globalThis[name] = prevGlobalsT41[name];
    }
    protoT41.getClientRects = prevRectsT41;
  }
}

// ---------------------------------------------------------------------------
// T43. splitValueCandidates 多候选值优先级（2026-11-30 用户需求：统招优先，非定向次之）
// ---------------------------------------------------------------------------
eq('T43-a 单值不受影响', executor.splitValueCandidates('非定向'), ['非定向']);
eq('T43-b 候选链按序拆分', executor.splitValueCandidates('统招|非定向'), ['统招', '非定向']);
eq('T43-c 空白候选剔除', executor.splitValueCandidates('统招 |  非定向'), ['统招', '非定向']);
eq('T43-d 空串回退空元素（原行为）', executor.splitValueCandidates(''), ['']);
eq('T43-e 末尾分隔符不产生空候选', executor.splitValueCandidates('统招|'), ['统招']);

// ---------------------------------------------------------------------------
// T46. 执行期行锚（2026-12-02 用户反馈「统招反复填」）：选「学历」后站点插入院系/专业/专业课程三行，
//      其后字段的旧位置路径整体后移、指到别的字段——学位类别的旧路径落到培养方式，其下拉被反复打开后放弃。
//      覆盖：填充开始记录行锚 / 无行锚复现错位 / 漂移按行锚找回 / 锚行移除如实抛错 / 未漂移零改动 /
//      同名行按序号区分 / executeFill（原生 text）填充中途插入行仍写对字段、不写插入行
// ---------------------------------------------------------------------------
{
  // jsdom 无布局：getClientRects 恒空 → 行锚可见性判定需补桩（用例内生效，finally 恢复）
  const t46RealInput = globalThis.HTMLInputElement;
  const t46RealElement = globalThis.HTMLInputElement ? undefined : globalThis.HTMLInputElement;
  const t46RealRects = dom.window.Element.prototype.getClientRects;
  dom.window.Element.prototype.getClientRects = function () {
    return [{}];
  };
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  try {
    const row = (id, label) =>
      `<div class="el-form-item"><label class="el-form-item__label">${label}</label><div class="el-form-item__content"><input id="${id}" type="text" /></div></div>`;
    const root = domDocument.createElement('div');
    root.innerHTML = `<div class="el-form" id="t46-form">${row('t46-a', '学历 *')}${row('t46-b', '培养方式')}${row('t46-c', '学习形式')}${row('t46-d', '学位类别')}</div>`;
    domDocument.body.appendChild(root);
    const sel = (n) => `#t46-form > div:nth-of-type(${n}) > div:nth-of-type(1) > input:nth-of-type(1)`;
    const field = (fieldId, n, label) => ({
      fieldId,
      label,
      labelSource: 'form-item-label',
      keyCandidates: [],
      control: { type: 'text', required: false },
      locator: { strategy: 'css', selector: sel(n), framePath: [] },
      current_value: null,
    });
    const fields = [field('a', 1, '学历'), field('b', 2, '培养方式'), field('c', 3, '学习形式'), field('d', 4, '学位类别')];
    const anchors = new Map(fields.map((f) => [f.fieldId, rowAnchor.captureRowAnchor(f.locator, domDocument)]));
    check('T46-a 填充开始为行内字段记录行锚（行标签去星号/空白）', anchors.get('a')?.label === '学历' && anchors.get('d')?.label === '学位类别');
    eq('T46-a2 行锚记录同标签行序号 / 控件标签 / 行内控件序号', [anchors.get('d')?.ordinal, anchors.get('d')?.tag, anchors.get('d')?.index], [1, 'input', 1]);

    // 上游选择「学历」后：站点在其后插入院系 / 专业 / 专业课程 三行
    root.querySelector('#t46-form').children[0].insertAdjacentHTML(
      'afterend',
      row('t46-x1', '院系') + row('t46-x2', '专业') + row('t46-x3', '专业课程'),
    );
    // 复现（无行锚 = 修复前行为）：旧路径命中的是插入行，不是本字段
    eq('T46-b 复现：无行锚时「学位类别」旧路径命中插入行「专业课程」', panel.locateInputAnchored(fields[3], domDocument).id, 't46-x3');
    eq('T46-b2 复现：无行锚时「培养方式」旧路径命中插入行「院系」', panel.locateInputAnchored(fields[1], domDocument).id, 't46-x1');
    // 修复：有行锚 → 路径命中不在锚行，按行锚找回
    const anchored = (f) => ({ ...f, rowAnchor: anchors.get(f.fieldId) });
    eq('T46-c 有行锚：「学位类别」旧路径漂移 → 找回学位类别', panel.locateInputAnchored(anchored(fields[3]), domDocument).id, 't46-d');
    eq('T46-c2 有行锚：「培养方式」旧路径漂移 → 找回培养方式', panel.locateInputAnchored(anchored(fields[1]), domDocument).id, 't46-b');
    eq('T46-d 未漂移字段（学历）仍返回路径命中', panel.locateInputAnchored(anchored(fields[0]), domDocument).id, 't46-a');
    // 锚行被移除（条件收起）：路径命中别的行且按行锚找不回 → 如实抛错，不返回别的字段
    root.querySelector('#t46-d').closest('.el-form-item').remove();
    check(
      'T46-e 锚行已移除：抛「位置路径已漂移」，不返回别的字段',
      throwsWith(() => panel.locateInputAnchored(anchored(fields[3]), domDocument), /位置路径已漂移.*学位类别/),
    );
    eq('T46-e2 纯函数：锚行找不回返回 null', rowAnchor.findByRowAnchor(anchors.get('d'), domDocument), null);
    domDocument.body.removeChild(root);

    // 同名行（多成员表单）：两个「姓名」行各自有独立行锚（按同标签行序号区分）
    const dup = domDocument.createElement('div');
    dup.innerHTML = `<div class="el-form" id="t46-dup">${row('t46-m1', '姓名')}${row('t46-r1', '关系')}${row('t46-m2', '姓名')}</div>`;
    domDocument.body.appendChild(dup);
    const dupSel = (n) => `#t46-dup > div:nth-of-type(${n}) > div:nth-of-type(1) > input:nth-of-type(1)`;
    const m1 = rowAnchor.captureRowAnchor({ strategy: 'css', selector: dupSel(1), framePath: [] }, domDocument);
    const m2 = rowAnchor.captureRowAnchor({ strategy: 'css', selector: dupSel(3), framePath: [] }, domDocument);
    eq('T46-f 同名行：第 1/2 个「姓名」行的行锚序号', [m1?.ordinal, m2?.ordinal], [1, 2]);
    eq('T46-f2 同名行：按行锚各自找回', [rowAnchor.findByRowAnchor(m1, domDocument)?.id, rowAnchor.findByRowAnchor(m2, domDocument)?.id], ['t46-m1', 't46-m2']);
    check(
      'T46-f3 同名行：第 2 个「姓名」行的路径命中第 1 个「姓名」行 → 判定漂移',
      rowAnchor.matchesRowAnchor(dup.querySelector('#t46-m1'), m2, domDocument) === false,
    );
    domDocument.body.removeChild(dup);

    // executeFill（原生 text 控件）：填第一个字段时站点在其后插入条件行——其后字段仍写对，不写插入行
    const t46RealDocument = globalThis.document;
    const t46RealEvent = globalThis.Event;
    globalThis.document = domDocument;
    globalThis.Event = dom.window.Event;
    globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
    globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
    try {
      const eroot = domDocument.createElement('div');
      eroot.innerHTML = `<div class="el-form" id="t46-ef">${row('t46-e1', '是否有证明人')}${row('t46-e2', '证明人姓名')}${row('t46-e3', '证明人电话')}</div>`;
      domDocument.body.appendChild(eroot);
      const esel = (n) => `#t46-ef > div:nth-of-type(${n}) > div:nth-of-type(1) > input:nth-of-type(1)`;
      const efields = [
        { ...field('e1', 0, '是否有证明人'), locator: { strategy: 'css', selector: esel(1), framePath: [] } },
        { ...field('e2', 0, '证明人姓名'), locator: { strategy: 'css', selector: esel(2), framePath: [] } },
        { ...field('e3', 0, '证明人电话'), locator: { strategy: 'css', selector: esel(3), framePath: [] } },
      ];
      // 上游字段写入（input 事件）后站点插入条件行「所在部门」
      eroot.querySelector('#t46-e1').addEventListener('input', () => {
        if (eroot.querySelector('#t46-x')) return;
        eroot.querySelector('#t46-e1').closest('.el-form-item').insertAdjacentHTML('afterend', row('t46-x', '所在部门'));
      });
      const eresult = (id, v) => ({ field_id: id, status: 'resolved', value: { type: 'string', value: v } });
      const items = await executor.executeFill(
        efields,
        [eresult('e1', '是'), eresult('e2', '张三'), eresult('e3', '13800000000')],
        { skipNonEmpty: true, selected: new Set(['e1', 'e2', 'e3']), overrides: new Set(), adhocValues: new Map() },
      );
      check('T46-g executeFill：条件行插入后 3 字段全部 filled', items.length === 3 && items.every((x) => x.status === 'filled' && x.verified === true));
      eq('T46-g2 插入行「所在部门」未被写入', eroot.querySelector('#t46-x').value, '');
      eq('T46-g3 「证明人姓名」写对字段', eroot.querySelector('#t46-e2').value, '张三');
      eq('T46-g4 「证明人电话」写对字段', eroot.querySelector('#t46-e3').value, '13800000000');
      domDocument.body.removeChild(eroot);
    } finally {
      globalThis.document = t46RealDocument;
      if (t46RealEvent === undefined) delete globalThis.Event;
      else globalThis.Event = t46RealEvent;
      delete globalThis.HTMLTextAreaElement;
      delete globalThis.HTMLSelectElement;
    }
  } finally {
    dom.window.Element.prototype.getClientRects = t46RealRects;
    if (t46RealInput === undefined) delete globalThis.HTMLInputElement;
    else globalThis.HTMLInputElement = t46RealInput;
  }
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------


if (failures.length) {
  console.error(`FAIL（${failures.length} 处不一致）\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: ${pass} 项断言全部通过（纯逻辑：文本匹配 / bestSuggestion / 地区拆段与等价 / 日期数值等价 / 月份等价与归一 T11 / T29 month_only 判定收窄 / T30 日期重复去重 / probe 选项提取 / marks 可视化标记 / T15 表单即组 / SECTION_MAP / EDU_ROW_ALIASES / T10 行标签锚定定位 / T16b 激活分区名 / findAddEntryButton icon-box 兜底 / saveForm 提交语义 B / T18 分区上下文标注 / T18b-② 执行器报告一致性 / T22 单值字段分区判定 / T27 并列轮换挑卡 / T43 多候选值拆分 / T46 执行期行锚：条件字段插入后旧路径漂移找回、锚行移除如实报错、同名行序号、executeFill 中途插行写对字段）`);
console.log('说明：DOM 薄壳（openPanelSelect/fillAutocomplete/fillDateInput/fillRegionCascade/probeFieldCapabilities 开弹层流程等）不在本脚本覆盖（enterEdit 空分区「添加」兜底已入 Part T41），');
console.log('      由主会话在 tests/fixtures/forms/zhaopin-like/ 夹具上验证（见 expectations.json driverExpectations / probeExpectations / marksExpectations）。');
