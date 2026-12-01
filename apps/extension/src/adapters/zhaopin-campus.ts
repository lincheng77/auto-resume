// 智联校园（xiaoyuan.zhaopin.com）平台适配器（P4.1 建立，P4.2 按真站校准更新，
// docs/adapter-zhaopin-campus.md + docs/adapter-zhaopin-dom-notes.md）。
// 页面结构：右侧分区列表 + 左侧两态卡片（只读⇄编辑）；填写流程 = 选分区 → 点「编辑」→
// 编辑态表单（Element Plus el-form + 自定义控件，驱动见 ../drivers/panel）→ 用户手动「保 存」。
//
// P4.2 真站校准变更（笔记 §2.1/§2.3 + 任务书）：
// - 行定位一律 .el-form-item__label 文本 → 行内 input（placeholder 不可靠：性别 placeholder=当前值、
//   籍贯 placeholder=「请按照要求填写」）；
// - 编辑态表单容器识别用 .el-form（笔记 §1：智联编辑态 = Element Plus el-form）；
// - 「取 消」按钮文本匹配 /^取\s*消$/（按钮内文案带空白）。
// P4.3 学习经历分区（笔记 §6/§7 + 任务书）：
// - 补编辑态行标签映射常量 EDU_ROW_ALIASES（仅常量+注释；匹配走通用 resolver，本适配器不加新匹配路径）。
// P4.4 复盘（用户决策 2026-11-02）：产品方向是「以表单为准」——插件按页面现有表单填，不拿资料
// 条目数反过来要求用户改表单；原 findAddEntryButton/缺口提示链路整体移除。
// T16（用户决策 2026-11-08 放开事故#10「插件不点添加」红线）：恢复 findAddEntryButton 导出
// （新语义：点击动作仅由插件流水线在条目缺口时执行，见函数注释）；点击编排位于面板 App.vue
// autoAddMissingEntries（补足差额后自动重新解析+重新匹配，单分区上限 5、每分区只补一次）。
// T16b/B（2026-11-08 新站 E2E 收尾）：getActiveSectionName 读右侧分区列表激活项文本（空分区
// 引导用，面板编排见 App.vue guideEmptySectionAdd）；findAddEntryButton 增加 .icon-box/.icon-text
// 文本「添加」兜底（空分区入口无 button 语义，主会话批准；原只读定位语义已升级为 T16/T16b 点击
// 流水线定位）；saveForm 提交按钮语义扩展——编辑已有条目=「保 存」，新增条目表单的提交按钮=
// 「添 加」（查找顺序：保 存 → 添 加，点「添 加」后的退出判定与「保 存」相同）。
// T18（2026-11-08 分区上下文匹配）：parse 在 parseGenericForm 之后按右侧导航激活分区
// （getActiveSectionName + lookupSection）给 section 为空的字段补 field.section——仅单候选
// 分区标注、不覆盖既有 section；协议 groups[].section_candidates 由此非空，后端 section_scope
// 组内消解（P2.3）得以限定区段（家庭关系分区「工作单位/职位」不再串到 work.*）。
//
// 红线（adapter-zhaopin-campus.md §2/§6 + architecture.md 安全边界）：
// - 保存由插件在执行校验通过后调用；「预览」「立即投递」永不点击；
// - readCardMissing 只读只读卡片的标签/值文本，不读取隐藏域/密码/验证码；
// - detect 必须有结构证据（路径前缀 + 分区列表），不可仅凭域名判定（§1）。
//
// 纯函数（SECTION_MAP/lookupSection/normalizeSectionName）导出供 scripts/drivers-unit.mjs 单测；
// DOM 交互部分为薄壳，由主会话在 tests/fixtures/forms/zhaopin-like/ 夹具上浏览器验证。

import { parseGenericForm } from '../parser/generic';
import type { ParseSummary } from '../parser/types';
import type { Adapter } from './index';

// ---------------------------------------------------------------------------
// 分区映射（纯函数，单测覆盖）
// ---------------------------------------------------------------------------

/** 分区映射结果：sections=我们的 section 候选；applicationLevel=同时涉及 application 级标记 */
export interface SectionMapping {
  sections: string[];
  applicationLevel?: boolean;
}

/**
 * 智联分区名 → 我们的 section 候选（docs/adapter-zhaopin-campus.md §3 + P4.1 任务书）：
 * - null = 不支持/不代填：附件（文件上传转人工）、应聘者申明（声明勾选不由插件代勾，application 级提示用户手动确认）；
 * - 本行内亲属 = family 记录 + application 级标记（银行/国企特色，适配器层面组合处理）。
 */
export const SECTION_MAP: Record<string, SectionMapping | null> = {
  个人信息: { sections: ['basics', 'intention'] },
  学习经历: { sections: ['education'] },
  // 2026-11-07 真站校准（监控中心 cid=10146014）：同平台不同公司模板的分区名不同
  // （平台模板接口 alias_caption=学习经历 / caption=教育经历，各家再自定义）。
  教育背景: { sections: ['education'] },
  教育经历: { sections: ['education'] },
  全日制教育: { sections: ['education'] },
  在职教育: { sections: ['education'] },
  工作简历: { sections: ['work', 'internship'] },
  家庭主要成员: { sections: ['family'] },
  // 2026-11-08 真站校准（CC120896810 模板）：第三家公司的分区别名批次
  家庭关系: { sections: ['family'] },
  // T31（2026-11-11 主会话空区实测）：真实模板标题「主要家庭成员」（旧键「家庭主要成员」
  // 与「家庭成员」都含「家庭」前缀、不含该标题的语序）→ 空家庭分区 lookupSection 落空 →
  // T16b 空区引导/T16 补条目不触发。「系统亲友」语义不同（亲属外社会关系），刻意不映射
  // family——不制造亲友记录。
  主要家庭成员: { sections: ['family'] },
  求职意向: { sections: ['intention'] },
  '项目/课题名称': { sections: ['project'] },
  项目经历: { sections: ['project'] },
  '实习/工作经历': { sections: ['internship', 'work'] },
  自我评价: { sections: ['basics'] },
  '技能/爱好': { sections: ['skills'] },
  照片: null, // 图片上传，转人工（不支持）
  '学生团体、社会实践或工作经历': {
    sections: ['campus', 'social_practice', 'internship', 'work'],
  },
  奖励荣誉: { sections: ['awards'] },
  语言能力: { sections: ['language'] },
  家庭成员: { sections: ['family'] },
  本行内亲属: { sections: ['family'], applicationLevel: true },
  附件: null, // 文件上传，转人工（不支持）
  应聘者申明: null, // application 级声明，不由插件代勾（不支持）
  // 2026-11-30 真站校准（银联 cid=10150073 模板）：第四家公司的分区别名批次。
  // 「附加教育经历」（含「教育经历」子串）与「其他语言能力」（含「语言能力」子串）
  // 经 matchesSectionName/lookupSection 的包含容错自动命中，无需单列键。
  个人基本信息: { sections: ['basics', 'intention'] },
  社团经历: { sections: ['campus', 'social_practice'] },
  计算机证书: { sections: ['certificates'] },
  计算机能力: { sections: ['skills'] },
  英语能力: { sections: ['language'] },
  科研成果: { sections: ['papers', 'patents'] },
};

/** 分区名归一化：NFKC → 去空白/顿号/逗号/间隔号（「学生团体社会实践或工作经历」≈「学生团体、社会实践或工作经历」）→ 小写 */
export function normalizeSectionName(name: string): string {
  return (name ?? '').normalize('NFKC').replace(/[\s、，,·]/g, '').toLowerCase();
}

/** 查分区映射：返回 null 表示已知但不支持；未知分区返回 undefined。
 *  键与输入都过 normalizeSectionName（分区名顿号/空白差异可命中），再做包含容错。 */
export function lookupSection(name: string): SectionMapping | null | undefined {
  const key = normalizeSectionName(name);
  if (!key) return undefined;
  for (const [rawKey, mapping] of Object.entries(SECTION_MAP)) {
    const nk = normalizeSectionName(rawKey);
    if (key === nk || key.includes(nk) || nk.includes(key)) return mapping;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// T22/T27 面板逻辑的纯函数内核（App.vue sectionShortages / enterEdit 复用；
// 纯函数导出供 scripts/drivers-unit.mjs 单测，与本文件既有导出同约定）
// ---------------------------------------------------------------------------

/** PROFILE_JSON 单值区段（与 apps/api app/services/resolver/pipeline.py 的
 *  PROFILE_JSON_SECTIONS 同口径）：这些区段的字段直存 profile JSON，没有「条目」概念。 */
export const PROFILE_JSON_SECTIONS: ReadonlySet<string> = new Set(['basics', 'intention']);

/**
 * T22（2026-11-11 智联 CC424774210「技能/爱好」分区误补 4 张空爱好卡实测）：
 * 分区是否「只含单值字段」的纯函数判定。
 * - 入参 groupsKeyPrefixes = 本次解析各解析组的 resolved field_key 前缀集合（数组形式，
 *   每组一个 string[]；调用方=App.vue sectionShortages，数据源为 resolve 结果
 *   item.source?.field_key 的首段前缀，按字段 groupId 聚合）；
 * - 全部组都有 resolve 结果、且每组前缀全属 PROFILE_JSON_SECTIONS → true：该分区是
 *   单值字段表单（如「技能/爱好」唯一字段解析为 basics.hobbies），无条目概念，面板
 *   不得再按「have=0 且激活分区包含该区段」规则参与补条目缺口计算（否则按 skills
 *   资料记录数 14 误算缺口 → 连点「添加」补空卡）；
 * - 任一组混入记录区段前缀（education/work…），或全部组无 resolve 结果（含入参空）→
 *   false：维持现状口径（有 resolve 结果才可判单值，判不了不改变行为）。
 */
export function isSingleValueOnlyPartition(groupsKeyPrefixes: ReadonlyArray<readonly string[]>): boolean {
  const groups = (groupsKeyPrefixes ?? []).filter((ps) => (ps ?? []).length > 0);
  if (!groups.length) return false;
  return groups.every((ps) => ps.every((p) => PROFILE_JSON_SECTIONS.has(p)));
}

/**
 * T27（2026-11-11 教育经历两卡并列全满实测）：emptyScore 最高并列时的轮换挑卡纯函数。
 * - 入参 emptyScores = collectEditEntries 结果的 emptyScore 序列（文档序）；
 *   lastTiePickIdx = 上一轮并列挑选后写回的记忆（初始 -1）。
 * - 并列（最高分 ≥2 项）：取 (lastTiePickIdx+1) % 并列数 对应项（循环轮换——两卡全满时
 *   原实现恒取文档序第一，第二张卡的字段覆盖永远够不着），nextLastTiePickIdx = 本次所选
 *   在其并列集合中的序号；
 * - 非并列：文档序第一个最高分（与原 reduce 取「严格更大才替换」的行为一致），
 *   nextLastTiePickIdx 原样透传（非并列路径完全不变）。
 * 返回 index 指向 entries 下标（调用方保证 entries 非空；空数组防御性返回 0）。
 */
export function pickEditEntryIndex(
  emptyScores: readonly number[],
  lastTiePickIdx: number,
): { index: number; nextLastTiePickIdx: number } {
  let max = -Infinity;
  for (const s of emptyScores) if (s > max) max = s;
  const tie: number[] = [];
  (emptyScores ?? []).forEach((s, i) => {
    if (s === max) tie.push(i);
  });
  if (tie.length <= 1) return { index: tie[0] ?? 0, nextLastTiePickIdx: lastTiePickIdx };
  const pos = (lastTiePickIdx + 1) % tie.length;
  return { index: tie[pos] ?? 0, nextLastTiePickIdx: pos };
}

// ---------------------------------------------------------------------------
// P4.3 学习经历编辑态行标签映射（docs/adapter-zhaopin-dom-notes.md §6 表格，任务书指定 key）
// ---------------------------------------------------------------------------

/**
 * 学习经历编辑态行标签（.el-form-item__label 文本）→ 资料侧字段 key（education.*，field-catalog v1）。
 * 仅常量+注释：行匹配走通用 resolver（按 label 文本/别名匹配，本适配器不加新匹配代码路径）；
 * 本常量是「真站行标签 ↔ 我们字段」的对照记录，供 resolver 别名接入与人工核对。
 *
 * 控件类型对照（笔记 §6）：学校名称=search_select（Element Plus autocomplete）、
 * 入学/毕业时间=date_panel（el-date-editor）、学制时间/受教育类型/学位/学历/是否有补考情况=
 * panel_select（el-input--suffix）、研究方向/院系/专业课程=text（el-input）、
 * 专业疑似 search_select（P4.3 后实测确认，暂不列入）。
 *
 * 不映射的行（笔记 §6，application 级语义，由面板提示用户自行确认）：
 * 「本教育阶段是否为2027年应届毕业生（…含时间窗的超长标签…）」—— application 级标记，
 * 不属于单条 education 记录，不映射到 education.*。
 */
export const EDU_ROW_ALIASES: Record<string, string> = {
  学校名称: 'education.school_name',
  入学时间: 'education.start_date',
  毕业时间: 'education.end_date',
  // 学制时间为下拉选值（笔记 §6 el-input--suffix）：若选值为「四年」类文本需先映射枚举
  // （资料侧 schooling_years 的取值/单位待真站确认）再接入 resolver，暂记 key 占位。
  学制时间: 'education.schooling_years',
  受教育类型: 'education.education_mode',
  学位: 'education.degree',
  学历: 'education.education_level',
  研究方向: 'education.research_direction',
  院系: 'education.department',
  专业: 'education.major',
  专业课程: 'education.courses',
  // 是否有补考情况为下拉（笔记 §6）：资料侧语义（有无/次数）与选值枚举待真站确认后接入 resolver。
  是否有补考情况: 'education.failed_courses_count',
};

// ---------------------------------------------------------------------------
// DOM 薄壳（浏览器路径，主会话夹具验证；不做 DOM 单测）
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 100;
const PANEL_TIMEOUT_MS = 3000;
/** 智联表单页路径前缀（docs §1：/scrd/resume 前缀，resume2 等变体同命中） */
const PATH_PREFIX_RE = /^\/scrd\/resume/;
/** 只读卡片缺失值信号：一个或两个横线类字符（"--"） */
const MISSING_VALUE_RE = /^[-—–－]{1,2}$/;
const STAR_RE = /[*＊✱]/;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil<T>(probe: () => T | null | undefined, timeoutMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = probe();
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await sleep(POLL_INTERVAL_MS);
  }
}

function isVisible(el: Element): boolean {
  try {
    return el.getClientRects().length > 0;
  } catch {
    return false;
  }
}

const SECTION_ITEM_SELECTOR =
  'nav li, nav a, ul li, aside li, [data-role="section-item"], [data-role="section-nav"] li, [data-role="section-nav"] a';

/** 已知分区名的单段等价比较（用于把页面分区项文本对回 SECTION_MAP 键） */
function matchesSectionName(text: string, sectionName: string): boolean {
  const t = normalizeSectionName(text);
  const n = normalizeSectionName(sectionName);
  if (!t || !n) return false;
  return t === n || t.includes(n) || n.includes(t);
}

/** 分区名结构证据：分区列表里能同时看到个人信息（个人信息/个人基本信息）与教育分区（docs §1）。
 *  2026-11-30 起不再作为 detect 的命中门槛（模板分区名差异不应阻断识别），仅用于分区发现、
 *  定位与诊断。选择器沿用 nav/ul/aside 的 li/a 文本启发，同时命中两个分区名降低误判。 */
export function hasSectionListEvidence(doc: Document): boolean {
  // 2026-11-07 校准：教育分区名各公司模板不同（学习经历/教育背景/教育经历），任一命中即算
  const eduAliases = ['学习经历', '教育背景', '教育经历'];
  // 2026-11-30 校准（银联 cid=10150073）：个人信息分区名模板差异（个人信息/个人基本信息）
  const basicsAliases = ['个人信息', '个人基本信息'];
  let hasEdu = false;
  let hasBasics = false;
  doc.querySelectorAll(SECTION_ITEM_SELECTOR).forEach((raw) => {
    if (!isVisible(raw)) return;
    const text = raw.textContent ?? '';
    if (basicsAliases.some((a) => matchesSectionName(text, a))) hasBasics = true;
    if (eduAliases.some((a) => matchesSectionName(text, a))) hasEdu = true;
  });
  return hasBasics && hasEdu;
}

/** detect：URL 判定（2026-11-30 用户决策）。
 *  域名 xiaoyuan.zhaopin.com 由 content script 匹配与 host_permissions 保证，此处校验路径前缀；
 *  分区名结构证据不再作为适配器命中门槛——同平台各公司模板分区名差异大（个人信息/个人基本信息…），
 *  结构误判会阻断整站识别（银联模板实测）。hasSectionListEvidence 仅用于分区发现与定位。 */
export function detect(): boolean {
  try {
    return PATH_PREFIX_RE.test(window.location.pathname);
  } catch {
    return false;
  }
}

/** 右侧分区项（按文档序；data-section 属性优先，其次项文本包含已知分区名） */
export function findSectionItems(doc: Document): HTMLElement[] {
  const out: HTMLElement[] = [];
  const keys = Object.keys(SECTION_MAP);
  doc.querySelectorAll(SECTION_ITEM_SELECTOR).forEach((raw) => {
    const el = raw as HTMLElement;
    if (!isVisible(el)) return;
    const dataSection = el.getAttribute('data-section') ?? '';
    const text = el.textContent ?? '';
    const hit = keys.some(
      (k) =>
        (dataSection && matchesSectionName(dataSection, k)) || matchesSectionName(text, k),
    );
    if (hit) out.push(el);
  });
  return out;
}

/** 激活态 class 信号：分区项自身或其子元素 class 含 active/selected 之一
 *  （is-active/router-link-active 等均含 active 子串； Element Plus 选中态用 selected/is-active） */
const ACTIVE_CLASS_RE = /active|selected/i;

/**
 * T16b：右侧分区列表「当前激活项」的分区名文本（空记录分区引导用——解析 0 字段时据此
 * 定位当前分区名，面板再经 lookupSection 得 section 候选，见 App.vue guideEmptySectionAdd）。
 * 激活判定：分区项自身或其子元素的 class 含 active/selected/is-active（站点高亮惯例）；
 * 选择器与可见性过滤对齐 findSectionItems（data-section 优先、已知分区名文本命中、getClientRects 可见）。
 * 取不到（无激活项 / 激活项不可见 / 文本为空）返回 null。纯 DOM 读取，不点击、不改页面状态。
 */
export function getActiveSectionName(doc: Document): string | null {
  for (const el of findSectionItems(doc)) {
    const selfClass = el.getAttribute('class') ?? '';
    const childActive = Array.from(el.querySelectorAll('[class]')).some((child) =>
      ACTIVE_CLASS_RE.test(child.getAttribute('class') ?? ''),
    );
    if (!ACTIVE_CLASS_RE.test(selfClass) && !childActive) continue;
    const text = (el.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      // 2026-11-08 真站校准（CC120896810）：激活项文本带装饰——必填星号前缀「* 家庭关系 未完成」，
      // 需剥掉星号与完成态后缀才能过 lookupSection（否则引导前提恒失败）。
      .replace(STAR_RE, '')
      .replace(/(未完成|已完成|✓|√)/g, '')
      .trim();
    if (!text) continue;
    return text;
  }
  return null;
}

/** 点右侧第 index 个分区项（0 起）。分区切换完成信号待真站验证后补等待（夹具为同步切换）。 */
export async function enterSection(index: number): Promise<void> {
  const items = findSectionItems(document);
  if (index < 0 || index >= items.length) {
    throw new Error(`[zhaopin] 分区序号越界：index=${index}，页面识别到 ${items.length} 个分区项`);
  }
  (items[index] as HTMLElement).click();
}

/** 页面可见的按钮类元素（按钮/a/[role=button]；文本精确归一化匹配） */
function findClickableByText(doc: Document, text: string): HTMLElement | null {
  const nodes = doc.querySelectorAll<HTMLElement>(
    'button, a, [role="button"], input[type="button"], input[type="submit"], [data-role="edit"], [data-role="cancel"]',
  );
  for (const el of Array.from(nodes)) {
    if (!isVisible(el)) continue;
    if (el.hasAttribute('disabled')) continue;
    const normalized = (el.textContent ?? el.getAttribute('value') ?? '')
      .normalize('NFKC')
      .replace(/\s+/g, '');
    if (normalized === text) return el;
  }
  // P4.2 真站兜底：智联「编辑」入口 = DIV.icon-box > SPAN.icon-text（无按钮语义的 span），
  // 点击目标取外层 .icon-box 以获得完整热区；仅限 icon-box/icon-text 结构，避免误伤任意 span。
  const iconNodes = doc.querySelectorAll<HTMLElement>('.icon-box, .icon-text');
  for (const el of Array.from(iconNodes)) {
    if (!isVisible(el)) continue;
    const normalized = (el.textContent ?? '').normalize('NFKC').replace(/\s+/g, '');
    if (normalized !== text) continue;
    if (el.classList.contains('icon-text') && el.parentElement?.classList.contains('icon-box')) {
      return el.parentElement;
    }
    return el;
  }
  return null;
}

// ---------------------------------------------------------------------------
// P4.2 编辑态识别与行定位（真站校准，docs/adapter-zhaopin-dom-notes.md §1/§2.1/§2.3）
// ---------------------------------------------------------------------------

/** 编辑态表单容器：可见 .el-form 且其中含表单控件（笔记 §1：智联编辑态 = Element Plus el-form）。
 * T20g（2026-11-11 多卡分区实测）起导出：面板 autoAddMissingEntries 的「取消退出编辑」
 * 门槛由 isEditing 改用本函数——多卡分区进编辑态时另一张卡的「编辑」按钮仍可见，
 * isEditing（=「无『编辑』按钮 && 有表单」）恒 false → 取消步骤被跳过 → 「添加」点击落在
 * 编辑态（.icon-box-disabled）→ 5s 超时报错；hasEditForm 只看可见表单控件（saveForm
 * 同款可靠信号），与卡数量无关。 */
export function hasEditForm(doc: Document): boolean {
  for (const form of Array.from(doc.querySelectorAll('.el-form'))) {
    if (!isVisible(form)) continue;
    if (form.querySelector('input, select, textarea')) return true;
  }
  return false;
}

/** 是否已在编辑态：无「编辑」按钮且存在可见 .el-form（P4.2：容器识别用 .el-form） */
export function isEditing(doc: Document): boolean {
  return !findClickableByText(doc, '编辑') && hasEditForm(doc);
}

/** 行标签归一化：NFKC → 去红星 → 去空白（「籍 贯 *」≈「籍贯」） */
function normalizeFormLabelText(text: string): string {
  return (text ?? '').normalize('NFKC').replace(STAR_RE, '').replace(/\s+/g, '');
}

/** 行内不允许作为填写目标的 input 类型（按钮类/选择类/红线类型） */
const ROW_INPUT_EXCLUDED_TYPES = new Set([
  'hidden',
  'password',
  'submit',
  'button',
  'reset',
  'image',
  'checkbox',
  'radio',
  'file',
]);
const CAPTCHA_KEY_RE = /(captcha|verif?y[-_]?code|验证码)/i;

/**
 * 按 .el-form-item__label 文本定位行内 input（P4.2 笔记 §2.1/§2.3：placeholder 不可靠——
 * 已选值 select 的 placeholder=当前值、籍贯 placeholder=「请按照要求填写」，不可作定位器）。
 * 返回第一个「可见行」中第一个未禁用、非按钮/选择/红线类型的 input；无命中返回 null。
 * 用途：真站 DOM 重绘后按行标签重定位（resolveTarget 语义）；locator 仍以解析器产出为准。
 */
export function findRowInputByLabel(doc: Document, labelText: string): HTMLInputElement | null {
  const wanted = normalizeFormLabelText(labelText);
  if (!wanted) return null;
  for (const row of Array.from(doc.querySelectorAll<HTMLElement>('.el-form-item'))) {
    if (!isVisible(row)) continue;
    const label = normalizeFormLabelText(row.querySelector('.el-form-item__label')?.textContent ?? '');
    if (!label || label !== wanted) continue;
    for (const input of Array.from(row.querySelectorAll<HTMLInputElement>('input'))) {
      if (input.hasAttribute('disabled')) continue;
      const type = (input.getAttribute('type') ?? 'text').toLowerCase();
      if (ROW_INPUT_EXCLUDED_TYPES.has(type)) continue;
      // 红线：疑似验证码字段不读不写
      if (CAPTCHA_KEY_RE.test(`${input.getAttribute('name') ?? ''} ${input.id ?? ''}`)) continue;
      return input;
    }
  }
  return null;
}

/**
 * T18g（2026-11-10 多卡分区实测）：收集全部可见「编辑」入口（按钮语义 + icon-box 兜底，
 * 与 findClickableByText 同款双段查找），并给出所属卡片的「未完成分」——
 * 卡片边界 = 从按钮向上找「textContent 恰含 1 个『编辑』的最大祖先」（再往上一层就会
 * 包含 ≥2 张卡）；未完成分 = 卡内 '--' 占位数（只读态空字段展示，越多越没填完）。
 * T20c：返回值增加 cardText = 卡片边界元素的 textContent（函数内已算好的 card 元素），
 * 供面板消除法占用判定（computeOccupiedRecordIds）取只读卡文本——编辑态表单容器无
 * 「编辑」按钮，天然不入集合（打开的表单文本不会混入）。
 * 导出（T20c）：面板 App.vue 直接 import（面板与 content 同 bundle，marks.ts/getActiveSectionName 先例）。
 * 模板无关（不依赖 .apply-module__form 等站点类名）。
 */
export function collectEditEntries(
  doc: Document,
): Array<{ btn: HTMLElement; emptyScore: number; cardText: string }> {
  const editRe = /^编\s*辑$/;
  const seen = new Set<HTMLElement>();
  const out: Array<{ btn: HTMLElement; emptyScore: number; cardText: string }> = [];
  const consider = (el: HTMLElement): void => {
    if (seen.has(el) || !isVisible(el) || el.hasAttribute('disabled')) return;
    if (!editRe.test((el.textContent ?? '').normalize('NFKC').replace(/\s+/g, ''))) return;
    seen.add(el);
    // 卡片边界：向上扩展到仍只含 1 个「编辑」的最大祖先
    let card: HTMLElement = el;
    let up: HTMLElement | null = el.parentElement;
    while (up && (up.textContent ?? '').split('编辑').length - 1 === 1) {
      card = up;
      up = up.parentElement;
    }
    const cardText = card.textContent ?? '';
    const emptyScore = (cardText.match(/--/g) ?? []).length;
    out.push({ btn: el, emptyScore, cardText });
  };
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>('button, a, [role="button"], input[type="button"], input[type="submit"], [data-role="edit"], [data-role="cancel"]'))) {
    consider(el);
  }
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>('.icon-box, .icon-text'))) {
    if (el.classList.contains('icon-text') && el.parentElement?.classList.contains('icon-box')) continue; // 点外层热区
    consider(el);
  }
  return out;
}

/** 点当前分区卡片「编辑」按钮（文本精确「编辑」）；已在编辑态则直接返回。
 * 2026-11-07 真站校准（新公司模板 cid=10146014 实测）：裸 .click() 不触发进入编辑，
 *  需完整 pointer 三连（pointerdown/pointerup + click）——与主会话手动验证手法一致。
 * T18g 多卡分区（2026-11-10 实测）：多张卡时不再固定点第一张（会把已完成的卡反复打开、
 *  后面的卡永远够不着）——改点「未完成分」最高的卡（卡内 '--' 占位最多），并列取文档序第一。
 * T27（2026-11-11 教育经历两卡并列全满实测）：「并列取文档序第一」在两卡全满时恒开同一张，
 *  第二张卡的字段覆盖（如本科毕业时间改错值）够不着——并列改轮换：模块级 lastTiePickIdx
 *  记录上次并列挑选序号，本次取其下一个（循环；纯函数判定见 pickEditEntryIndex，单测覆盖）。
 *  状态放适配器模块级而非 App.vue：enterEdit 由 content 侧解析链路（load(true)→AR_PARSE_RUN）
 *  调用，App.vue 不直接触达，模块级变量在 content bundle 内即会话级持久。非并列路径
 *  （emptyScore 唯一最高）行为完全不变。 */
let lastTiePickIdx = -1; // T27 会话级并列轮换记忆（-1=尚无记录；仅并列挑选路径读写）

export async function enterEdit(): Promise<void> {
  // T38：早退门槛 isEditing → hasEditForm——isEditing 在多卡分区因另一张卡「编辑」按钮可见
  // 恒 false，表单已开时重入会空转消耗轮换序号（主卡被反复打开）。表单开着直接复用，
  // 真实开卡路径轮换语义不变。
  if (hasEditForm(document)) return;
  const entries = collectEditEntries(document);
  let openedBy = '编辑';
  if (entries.length) {
    const picked = pickEditEntryIndex(
      entries.map((e) => e.emptyScore),
      lastTiePickIdx,
    );
    lastTiePickIdx = picked.nextLastTiePickIdx;
    const btn = entries[picked.index]!.btn;
    const r = btn.getBoundingClientRect();
    const px = r.x + Math.min(10, r.width / 2);
    const py = r.y + Math.min(10, r.height / 2);
    btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, clientX: px, clientY: py }));
    btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, clientX: px, clientY: py }));
    btn.click(); // 编辑=进入编辑态，非提交类按钮（红线只禁保存/投递/预览）
  } else {
    // T41（用户指示 2026-11-30）：空分区只有「添加」没有「编辑」——先点添加开首表单。
    // 新表单的记录绑定仍由面板/决策层把关（未绑定记录字段阻断、多候选停下，不盲绑）；
    // 表单已开时本兜底不触发（上方 hasEditForm 早退），无重复添加循环。
    const addBtn = findAddEntryButton(document);
    if (!addBtn) {
      throw new Error('[zhaopin] 未找到「编辑」/「添加」按钮且当前无可见表单控件，无法进入编辑态');
    }
    openedBy = '添加';
    const r = addBtn.getBoundingClientRect();
    const px = r.x + Math.min(10, r.width / 2);
    const py = r.y + Math.min(10, r.height / 2);
    addBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, clientX: px, clientY: py }));
    addBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, clientX: px, clientY: py }));
    addBtn.click();
  }
  const appeared = await pollUntil(() => (hasEditForm(document) ? true : null), PANEL_TIMEOUT_MS);
  if (!appeared) {
    throw new Error(`[zhaopin] 点击「${openedBy}」后编辑表单（.el-form）未出现（等待 ${PANEL_TIMEOUT_MS}ms）`);
  }
  // 2026-11-07 真站校准（监控中心模板 cid=10146014）：控件逐个懒挂载——第一个 input 出现
  // 时其余还在队列，立即 parse 会抓空并缓存 0 字段。加稳定窗口：可见控件数连续两次采样
  // （150ms 间隔）一致且 >0 才放行；窗口计入总超时，防慢页误杀。
  const deadline = Date.now() + PANEL_TIMEOUT_MS;
  let prev = -1;
  for (;;) {
    const n = countVisibleControls(document);
    if (n > 0 && n === prev) break;
    if (Date.now() >= deadline) {
      // 超时但确有表单：按现状放行（诚实交给 parse/回读判定），不误杀慢页
      break;
    }
    prev = n;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** 可见编辑表单内的控件计数（enterEdit 稳定窗口用；T44b 起导出：面板按预选记录开表单后同款等稳定） */
export function countVisibleControls(doc: Document): number {
  let n = 0;
  for (const form of Array.from(doc.querySelectorAll('.el-form'))) {
    if (!isVisible(form)) continue;
    for (const el of Array.from(form.querySelectorAll('input, select, textarea'))) {
      if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
        if (isVisible(el)) n += 1;
      }
    }
  }
  return n;
}

/** 「取 消」按钮：文本匹配 /^取\s*消$/（NFKC 后校验，P4.2 真站按钮内文案带空白） */
function findCancelButton(doc: Document): HTMLElement | null {
  const cancelRe = /^取\s*消$/;
  const nodes = doc.querySelectorAll<HTMLElement>('button, a, [role="button"], .el-button');
  for (const el of Array.from(nodes)) {
    if (!isVisible(el) || el.hasAttribute('disabled')) continue;
    if (cancelRe.test((el.textContent ?? '').normalize('NFKC').trim())) return el;
  }
  return null;
}

/** 点「取 消」退出编辑态。仅供主会话验证异常时回退使用；正常流程保存由用户手动点（红线）。 */
export async function exitEditCancel(): Promise<void> {
  const btn = findCancelButton(document);
  if (!btn) {
    throw new Error('[zhaopin] 未找到「取 消」按钮（/^取\\s*消$/）');
  }
  btn.click(); // 取消=放弃编辑退回只读态，非提交类按钮（红线只禁保存/投递/预览）
  const closed = await pollUntil(() => (hasEditForm(document) ? null : true), PANEL_TIMEOUT_MS);
  if (!closed) {
    throw new Error(`[zhaopin] 点击「取 消」后编辑态未退出（等待 ${PANEL_TIMEOUT_MS}ms）`);
  }
}

/**
 * 「添加」入口（学习经历等多条目分区，笔记 §6：重复条目新增按钮文本=「添加」）。
 * 文本精确匹配 /^添加$/（NFKC 归一化后，容忍按钮内空白）；查找顺序：
 * ①可见且未禁用的 button/a/[role=button]/.el-button（编辑态表单内的补条目按钮，T16 用）；
 * ②可见 .icon-box/.icon-text 兜底（T16b 用，主会话批准 2026-11-08：空记录分区只有「添加」
 *   icon-box 入口、无 button 语义——与「编辑」入口同构 DIV.icon-box > SPAN.icon-text，
 *   兜底手法与 findClickableByText 同构，命中 SPAN.icon-text 时返回外层 .icon-box 完整热区）。
 * 返回第一个可见命中元素。供 T16/T16b 点击流水线定位使用，点击动作仅由插件流水线执行
 * （面板 App.vue：T16 autoAddMissingEntries 补条目差额、T16b guideEmptySectionAdd 空分区
 * 开首表单）——依据用户决策 2026-11-08 放开事故#10「插件不点添加」红线；
 * 「保 存」「取 消」「预览」「立即投递」仍绝不点击（红线不变）。
 */
export function findAddEntryButton(doc: Document): HTMLElement | null {
  const addRe = /^添加$/;
  const nodes = doc.querySelectorAll<HTMLElement>('button, a, [role="button"], .el-button');
  for (const el of Array.from(nodes)) {
    if (!isVisible(el) || el.hasAttribute('disabled')) continue;
    if (addRe.test((el.textContent ?? '').normalize('NFKC').trim())) return el;
  }
  const iconNodes = doc.querySelectorAll<HTMLElement>('.icon-box, .icon-text');
  for (const el of Array.from(iconNodes)) {
    if (!isVisible(el)) continue;
    if (!addRe.test((el.textContent ?? '').normalize('NFKC').trim())) continue;
    if (el.classList.contains('icon-text') && el.parentElement?.classList.contains('icon-box')) {
      return el.parentElement;
    }
    return el;
  }
  return null;
}

interface CardRow {
  label: string;
  value: string;
}

/** 读只读卡片的「标签+值」行：优先 data-role="card-row" 约定（夹具），回退 dl>dt/dd（真站结构待验证后固化） */
function readCardRows(doc: Document): CardRow[] {
  const out: CardRow[] = [];
  const clean = (s: string): string => (s ?? '').replace(/[*＊✱]/g, '').replace(/\s+/g, '').trim();
  const rows = doc.querySelectorAll('[data-role="card-row"]');
  if (rows.length) {
    rows.forEach((row) => {
      const labelEl = row.querySelector('[data-role="card-label"]');
      const valueEl = row.querySelector('[data-role="card-value"]');
      const label = clean(labelEl?.textContent ?? '');
      if (!label) return;
      out.push({ label, value: clean(valueEl?.textContent ?? '') });
    });
    return out;
  }
  doc.querySelectorAll('dl').forEach((dl) => {
    const dts = Array.from(dl.querySelectorAll('dt'));
    const dds = Array.from(dl.querySelectorAll('dd'));
    const n = Math.min(dts.length, dds.length);
    for (let i = 0; i < n; i += 1) {
      const label = clean(dts[i]?.textContent ?? '');
      if (!label) continue;
      out.push({ label, value: clean(dds[i]?.textContent ?? '') });
    }
  });
  return out;
}

/** 读只读卡片值为「--」的标签集合（缺失信号；填充后回到只读态对比 -- 是否消失可作分区级 verify 依据） */
export async function readCardMissing(): Promise<Set<string>> {
  const missing = new Set<string>();
  for (const row of readCardRows(document)) {
    if (MISSING_VALUE_RE.test(row.value)) missing.add(row.label);
  }
  return missing;
}

/**
 * T18 分区上下文标注（2026-11-08 CC120896810 实测）：generic 解析的 field.section 只认
 * fieldset legend / 重复组标题（generic.ts §2.2/§2.6），智联编辑态 .el-form 无这些结构 →
 * section 恒空 → 协议 groups[].section_candidates 空 → 后端 section_scope 组内消解无从生效
 * （「家庭关系」分区实测：「工作单位」撞 work.company_name 别名、「职位」匹配 work.position
 * → 组投票 work → 绑定下拉只出 work 记录、串数据风险）。适配器本就知道当前分区
 * （getActiveSectionName 右侧导航激活项），据此补标注：
 * - 仅单候选分区标注（SECTION_MAP mapping.sections.length === 1：家庭关系→family、
 *   教育经历→education、自我评价→basics）；多候选（个人信息→basics+intention、
 *   工作简历→work+internship）不标——区段歧义留给既有组投票（P2.3）消解；
 *   null（附件/应聘者申明，不支持）与未知分区（undefined）都不标；
 * - 只标 section 为空的字段：fieldset legend / 重复组标题等既有 section 优先，不覆盖；
 * - form_revision 不受影响：computeFormRevision 只哈希 locator+label+type（generic.ts §1），
 *   field.section 不参与——同一页面两次 parse revision 一致（drivers-unit T18 用例断言），
 *   staleness 判定（协议 §4）不受本标注影响。
 */
function annotateActiveSection(doc: Document, summary: ParseSummary): ParseSummary {
  const active = getActiveSectionName(doc);
  if (!active) return summary;
  const mapping = lookupSection(active);
  if (!mapping || mapping.sections.length !== 1) return summary;
  const section = mapping.sections[0];
  for (const field of summary.fields) {
    if (!field.section) field.section = section;
  }
  return summary;
}

/** 解析当前分区编辑态表单：content 已在编辑态时复用 generic 解析（任务书），本适配器不做结构例外；
 *  T18：解析后按右侧导航激活分区给 section 为空的字段补标注（见 annotateActiveSection） */
export function parse(ctx?: Document): ParseSummary {
  const doc = ctx ?? document;
  const summary = parseGenericForm(doc, { visibilityCheck: true });
  return annotateActiveSection(doc, summary);
}

/**
 * 新增条目表单的提交按钮查找（B：2026-11-08 新站实测语义）：可见「添 加」（/^添\s*加$/，
 * NFKC 归一化后容忍按钮内空白），query 范围与 findAddEntryButton 一致（button/a/[role=button]/.el-button）
 * ——DIV.icon-box 天然不命中，不会误点分区头部的添加图标。返回第一个可见且未禁用的命中元素。
 */
function findAddSubmitButton(doc: Document): HTMLElement | null {
  const addRe = /^添\s*加$/;
  const nodes = doc.querySelectorAll<HTMLElement>('button, a, [role="button"], .el-button');
  for (const el of Array.from(nodes)) {
    if (!isVisible(el) || el.hasAttribute('disabled')) continue;
    if (addRe.test((el.textContent ?? '').normalize('NFKC').trim())) return el;
  }
  return null;
}

/**
 * T18f（用户决策 2026-11-10「遇到这种情况点确认」）：保存时站点可能弹确认框（实测 CC120896810：
 * 学校名称不在平台收录范围——「请您确认学校名称是否正确？」[修改][确认]，确认框挂着时表单
 * 不退出、保存请求不发）。只认学校名称核对弹窗自身的文案和按钮，不借用嵌套弹窗证据。
 * 「修改」=回改表单，不属于用户授权的放行路径；投递/预览类弹窗不在任何路径（红线）。
 */
export function findSaveConfirmDialogButton(doc: Document): HTMLElement | null {
  const confirmRe = /^确\s*认$/;
  const dialogSelector = '.el-dialog, .el-message-box, [role="dialog"]';
  const containers = doc.querySelectorAll<HTMLElement>(dialogSelector);
  for (const box of Array.from(containers)) {
    if (!isVisible(box)) continue;
    const ownContent = box.cloneNode(true) as HTMLElement;
    for (const nested of Array.from(ownContent.querySelectorAll(dialogSelector))) nested.remove();
    const text = (ownContent.textContent ?? '').replace(/\s+/g, '');
    if (!/学校名称/.test(text) || !/是否正确|不在.*收录/.test(text) || /投递|预览|承诺|同意|跳转/.test(text)) continue;
    const nodes = box.querySelectorAll<HTMLElement>('button, a, [role="button"], .el-button');
    for (const el of Array.from(nodes)) {
      if (el.closest(dialogSelector) !== box) continue;
      if (!isVisible(el) || el.matches(':disabled, [disabled], [aria-disabled="true"], .is-disabled')) continue;
      if (confirmRe.test((el.textContent ?? '').normalize('NFKC').trim())) return el;
    }
  }
  return null;
}

/**
 * P4.4：提交编辑态（用户决策 2026-11-02：填充全部成功后自动保存；投递/预览仍绝不点击）。
 * B 提交按钮语义（2026-11-08 新站实测）：编辑已有条目的提交按钮=「保 存」；
 * 新增条目表单的提交按钮=「添 加」（用户点添加开表单 / T16b-T16 自动开后由流水线提交）——
 * 查找顺序：①可见「保 存」②可见「添 加」；两者都无 → 维持现有报错文案（转人工）。
 * 点「添 加」后的退出判定与「保 存」相同：轮询编辑态退出（编辑表单消失回只读卡片）。
 * T18f：退出轮询窗口内若出现站点确认框（学校名称不在收录范围等）→ 自动点「确认」放行
 * （上限 2 次：正常一次关闭；第 2 次兜底点击落在关闭动画中失效的情形），继续等表单退出。
 * 前置：调用方（面板）已确认本次填充 failed=0 且 stale=0。
 */
export async function saveForm(shouldStop: () => boolean = () => false): Promise<void> {
  if (shouldStop()) throw new Error('[zhaopin] 任务已停止，未保存');
  // E2E 实测：isEditing()=「无编辑按钮且有表单」在编辑态下仍可能因页面残留"编辑"字样误判，
  // 此处只以「可见编辑表单存在」为前置（提交按钮找不到时报错转人工）。
  if (!hasEditForm(document)) {
    throw new Error('[zhaopin] 当前不在编辑态（无可见 .el-form），无需保存');
  }
  let btn = findClickableByText(document, '保存');
  let label = '保 存';
  if (!btn) {
    btn = findAddSubmitButton(document);
    label = '添 加';
  }
  if (!btn) {
    throw new Error('[zhaopin] 未找到「保 存」按钮（/^保\\s*存$/）');
  }
  btn.click(); // 保存/添加=提交编辑态回只读（用户已确认的既定行为），投递/预览仍绝不点击
  let confirmTaps = 0;
  const closed = await pollUntil(() => {
    if (shouldStop()) throw new Error('[zhaopin] 任务已停止，不再点击确认');
    if (!hasEditForm(document)) return true;
    if (confirmTaps < 2) {
      const confirmBtn = findSaveConfirmDialogButton(document);
      if (confirmBtn) {
        confirmTaps += 1;
        const r = confirmBtn.getBoundingClientRect();
        const px = r.x + Math.min(10, r.width / 2);
        const py = r.y + Math.min(10, r.height / 2);
        confirmBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, clientX: px, clientY: py }));
        confirmBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, clientX: px, clientY: py }));
        confirmBtn.click(); // T18f：保存链路内的站点确认框（用户决策 2026-11-10）；「修改」绝不点击
      }
    }
    return null;
  }, PANEL_TIMEOUT_MS);
  if (!closed) {
    // 表单未退出：多为站点侧校验未过（有必填缺失），交给面板 T12 自动续填/用户手动处理
    throw new Error(`[zhaopin] 点击「${label}」后编辑态未退出——可能有必填项未填或校验未过，请手动检查后保存`);
  }
}

/**
 * T31（2026-11-11 主会话实测）：编辑态未保存时站点弹「跳转提示」模态（标题「跳转提示」+
 * 文案「当前模块还未保存，是否要保存当前模块信息？」，按钮「不保存」「保存并跳转」+ 右上角
 * Close），页面被模态遮罩挡住——面板「取消编辑」点「取 消」落空，流程卡死。
 * 本函数只识别并返回该**确切弹窗**的右上角 Close 按钮，供面板取消编辑前先关掉提示：
 * - 双文本守卫：容器文本同时含「跳转提示」与「当前模块还未保存」——限站点该明确弹窗，
 *   不做泛化自动确认；「不保存」「保存并跳转」不在任何查找路径（两者都有导航/保存语义，
 *   点了即离开本表单，属红线边界）；
 * - Close = 弹窗容器内第一个 .el-dialog__headerbtn（Element Plus 头部关闭钮），
 *   兜底 [aria-label="Close"]（站点若用图标钮无 headerbtn 类时）；
 * - 无匹配（弹窗不存在/文本不全/无关闭钮）返回 null。纯 DOM 读取，不点击。
 */
export function findUnsavedJumpPromptClose(doc: Document): HTMLElement | null {
  // 只匹配实际弹窗边界（.el-dialog / [role=dialog]），不匹配宽 wrapper（[class*=dialog] 的
  // 外层容器可能同时包住多个弹窗，其 textContent 混入他弹窗文本、querySelector 会拿到
  // 别的弹窗的 Close——主会话最终审查收紧项）
  const containers = doc.querySelectorAll<HTMLElement>('.el-dialog, [role="dialog"]');
  for (const box of Array.from(containers)) {
    if (!isVisible(box)) continue;
    const text = (box.textContent ?? '').replace(/\s+/g, '');
    if (!text.includes('跳转提示') || !text.includes('当前模块还未保存')) continue;
    const btn = box.querySelector<HTMLElement>('.el-dialog__headerbtn, [aria-label="Close"], [aria-label="close"]');
    if (!btn || btn.hasAttribute('disabled')) continue;
    // 关闭钮必须归属本弹窗边界（closest 回到 box 自身），防止嵌套/同层他弹窗的按钮误命中
    if (btn.closest('.el-dialog, [role="dialog"]') !== box) continue;
    if (!isVisible(btn)) continue;
    return btn;
  }
  return null;
}

export const zhaopinAdapter: Adapter = {
  id: 'zhaopin-campus',
  detect,
  parse,
  enterSection,
  enterEdit,
  exitEditCancel,
  saveForm,
  readCardMissing,
};
