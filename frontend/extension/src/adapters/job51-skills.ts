import { job51Blocked, job51SkillArea, job51SkillButton, parseJob51, visitJob51 } from './job51';
import { inspectJob51SkillLevels, inspectJob51SkillMenus, normalizeOptionText, preferredOption } from '../drivers/panel';
import { requestBackground, type RecordSummary, type FillValue } from '../messaging';
import { activateRun, isRunActive, resolveExpiry, stopRun } from '../panel/autonomous';

type Area = ReturnType<typeof job51SkillArea>;
type Card = Area['cards'][number];
export interface SkillPick {
  id: string;
  name: string;
  level: string;
  // 仅用户在已检测菜单中明确选择的独立分项。name 保持为原记录，复核来源时不替换。
  component?: string;
  // 预选升级和手动覆盖都要绑定原卡。预选时还要在实际编辑菜单里再次核对方向。
  update?: Pick<Card, 'id' | 'boxId' | 'name' | 'level'> & { automatic: boolean };
}

export function skillKey(name: string): string {
  // 只移除明确的分类路径。保留 C/C++、C# 等名称中的符号。
  return normalizeOptionText(name.replace(/^[^/／]+类(?:\s*[/／-]\s*|\s+)/, ''));
}

export function skillPicks(records: RecordSummary[]): SkillPick[] {
  return records.filter(r => r.section === 'skills').sort((a, b) => a.sort_order - b.sort_order)
    .map(r => ({ id: r.id, name: r.skill_name?.trim() ?? '', level: r.proficiency?.trim() ?? '' }));
}

function levelChoices(level: string) {
  return level.split('|').map(value => value.trim()).filter(Boolean);
}

export function sameLevel(actual: string, expected: string) {
  return !!actual && levelChoices(expected).some(level => normalizeOptionText(level) === normalizeOptionText(actual));
}

// 仅用于判断是否可以默认勾选，不提供任何填写值，也不将不同写法视为同义词。
// 网站选项顺序可能倒排，不能用位置推断高低。不同量表之间只参考本人明确给出的优先级。
const skillScales = [
  ['了解', '一般', '熟练', '精通'],
  ['了解', '熟悉', '掌握', '精通'],
  ['初级', '中级', '高级'],
];

function isUpgrade(current: string, target: string, choices: string[]): boolean {
  const from = normalizeOptionText(current);
  const to = normalizeOptionText(target);
  if (!from || !to || from === to) return false;
  const order = choices.map(normalizeOptionText);
  const preferred = order.indexOf(to);
  const existing = order.indexOf(from);
  if (preferred < 0 || (existing >= 0 && preferred >= existing)) return false;
  for (const scale of skillScales) {
    if (scale.includes(from) && scale.includes(to)) return scale.indexOf(to) > scale.indexOf(from);
  }
  return existing >= 0;
}

export type SkillMenu = Awaited<ReturnType<typeof inspectJob51SkillMenus>>;

// 只接受显式并列分隔符，保留缩写、协议名、编程语言和括号里的斜杠。
export function skillComponents(raw: string) {
  const name = raw.normalize('NFKC');
  if (/[()（）\[\]【】]/.test(name)) return [];
  const parts = name.split(/\s+\/\s+|、/).map(x => x.trim());
  return parts.length > 1 && parts.every(x => x && !x.includes('|')) &&
    new Set(parts.map(skillKey)).size === parts.length ? parts : [];
}

export function inspectSkillPick(pick: SkillPick, cards: Card[], menu?: SkillMenu) {
  const matches = (name: string) => cards.filter(c => c.name && skillKey(c.name) === skillKey(name));
  const saved = matches(pick.name);
  const parts = skillComponents(pick.name);
  const present = parts.filter(p => matches(p).length);
  const available = (name: string) => menu?.names.filter(n => normalizeOptionText(n) === normalizeOptionText(name)).length ?? 0;
  const levels = levelChoices(pick.level);
  const match = menu && preferredOption(levels, menu.levels);
  const matchedLevel = match?.status === 'matched' ? match.label : undefined;
  const levelOk = levels.length > 0 && (!menu || !!matchedLevel);
  const choices = menu && levelOk && !saved.length && !available(pick.name)
    ? parts.filter(p => !matches(p).length && available(p) === 1) : [];
  const existing = saved.length === 1 ? saved[0] : undefined;
  const target = menu ? matchedLevel : levels[0];
  const different = !!existing?.level && !!target && !sameLevel(existing.level, target);
  const update = different && existing?.edit && !pick.name.includes('|')
    ? { id: existing.id, boxId: existing.boxId, name: existing.name, level: existing.level,
      automatic: isUpgrade(existing.level, target, levels) } : undefined;
  let hint = '';
  if (update) hint = '可覆盖';
  else if (saved.length) hint = saved.length > 1 ? '网页多条同名'
    : !saved[0].level ? '网页未显示等级'
    : different && !saved[0].edit ? '网页为' + saved[0].level + '，无编辑入口'
    : !sameLevel(saved[0].level, pick.level) ? '网页为' + saved[0].level : '网页已有';
  else if (!pick.name) hint = '缺技能名称';
  else if (!levels.length) hint = '缺掌握程度';
  else if (pick.name.includes('|')) hint = '请拆分技能候选';
  else if (present.length) hint = '已含 ' + present.join('、');
  else if (menu && available(pick.name) > 1) hint = '网页重名';
  else if (menu && !available(pick.name)) hint = choices.length ? '可选分项' : '无同名技能';
  if (!saved.length && levels.length && !levelOk) {
    hint = [hint, match?.status === 'ambiguous' ? '等级重名' : '等级不匹配'].filter(Boolean).join(' · ');
  }
  return { hint, choices, levels, matchedLevel, update, currentLevel: existing?.level, existing: !!saved.length, partial: !!present.length, eligible: !hint };
}

function cardKey(card: Card) {
  return JSON.stringify([normalizeOptionText(card.name), normalizeOptionText(card.level)]);
}

function fingerprint(cards: Card[]) {
  return JSON.stringify(cards.map(cardKey).sort());
}

function checkSource(records: RecordSummary[] | undefined, pick: SkillPick) {
  const rows = skillPicks(records ?? []).filter(r => r.id === pick.id);
  if (rows.length !== 1 || rows[0].name !== pick.name || rows[0].level !== pick.level) {
    throw new Error('档案中的技能或等级已变化，请重新加载列表');
  }
}

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

async function until<T>(read: () => T | null, reason: string, ms = 4200): Promise<T> {
  const end = Date.now() + ms;
  do {
    const hit = read();
    if (hit !== null) return hit;
    await sleep(120);
  } while (Date.now() < end);
  throw new Error(reason);
}

// 自动保存只接受这个双字段模板。每轮重新取快照，绝不复用上一条表单或方案。
function skillForm(area: Area, editing?: SkillPick['update']) {
  const form = area.forms[0];
  if (!form || area.forms.length !== 1) {
    throw new Error('检测到 ' + area.forms.length + ' 张技能表单，请只保留一张');
  }
  const direct = form.matches('.resume-module > .common-item > form.basic-wrapper');
  const nested = editing && form.matches('.resume-module > .common-item > .field-list-box > form.basic-wrapper, .resume-module > .common-item > .field-list-box > .field-list > form.basic-wrapper');
  // 每次回读都要求这张行内表单仍紧邻启动覆盖时的原卡。新增和预检不能复用编辑区。
  const inline = editing && area.inlineBoxId === editing.boxId;
  if (!direct && !nested && !inline) {
    throw new Error(editing ? '编辑表单与原技能卡位置不符，请核对网页' : '当前不是空白新增表单，请先处理网页上的编辑');
  }
  const summary = parseJob51(document, area.info.forms[0].id);
  const name = summary.fields.find(f => f.control.constraints?.job51Category === 'skills');
  const level = summary.fields.find(f => /^(掌握程度|熟练程度)$/.test(f.label));
  const rows = [...form.querySelectorAll('.el-form-item')].filter(r => r.getClientRects().length);
  if (rows.length !== 2 || summary.fields.length !== 2 || summary.job51?.manual.length ||
      !name || !level || level.control.type !== 'panel_select' || !name.groupId || name.groupId !== level.groupId) {
    throw new Error('技能表单结构已变化，请用单条匹配');
  }
  return { form, summary, name, level, group: name.groupId };
}

export async function inspectSkillForm(moduleId: number, route: number, signal: AbortSignal) {
  const current = () => job51SkillArea(document, moduleId);
  const area = current();
  const { summary, form, name, level } = skillForm(area);
  const baseline = fingerprint(area.cards);
  const check = () => {
    const live = current();
    if (signal.aborted || document.hidden || live.blocked || live.route !== route || live.forms[0] !== form ||
        live.forms.length !== 1 || fingerprint(live.cards) !== baseline) throw new Error('表单或技能记录已变化，检测已停止');
    const latest = skillForm(live);
    if (latest.summary.formRevision !== summary.formRevision ||
        latest.summary.fields.some(f => !!f.current_value?.trim())) throw new Error('请保留一张空白技能表单再检测');
  };
  check();
  const menu = await inspectJob51SkillMenus(name, level, () => {
    try { check(); return false; } catch { return true; }
  });
  check();
  return menu;
}

// 只有两项均未填写、仍是原来那张表单且有唯一取消入口，才允许用户选择关闭空表。
export function blankSkillFormId(area: Area) {
  try {
    const { form, summary } = skillForm(area);
    if (!summary.fields.some(f => f.current_value?.trim()) && job51SkillButton(form, '取消')) {
      return area.info.forms[0].id;
    }
  } catch { /* 未识别的编辑区不能关闭 */ }
  return undefined;
}

function updateCard(area: Area, pick: SkillPick) {
  const update = pick.update;
  const cards = area.cards.filter(c => skillKey(c.name) === skillKey(pick.name));
  const card = cards[0];
  if (!update || pick.component || cards.length !== 1 || !card.edit || card.id !== update.id || card.boxId !== update.boxId ||
      card.name !== update.name || card.level !== update.level || !card.level) {
    throw new Error('原技能卡或编辑入口已变化，请重新选择要覆盖的记录');
  }
  return { card, edit: card.edit };
}

export async function saveSkillBatch(
  moduleId: number, route: number, profileId: string, selected: SkillPick[], signal: AbortSignal,
  progress: (pick: SkillPick, step: 'prepare' | 'checking' | 'skipped' | 'fill' | 'saving' | 'saved' | 'exists') => void,
  options: { skipUnavailable: boolean; onMenu: (menu: SkillMenu) => void; closeBlankId?: number },
) {
  if (!profileId || !selected.length) throw new Error('请核对档案和所选技能');
  const run = crypto.randomUUID();
  const url = document.location.href;
  const valid = () => !signal.aborted && !document.hidden && document.location.href === url;
  const editing = !!selected[0].update;
  if (selected.some(p => !!p.update !== editing)) throw new Error('新增与覆盖等级请分开执行');
  let guardUpdate: (() => boolean) | undefined;
  activateRun(run, () => valid() && !job51Blocked(document) && (!guardUpdate || guardUpdate()));
  const current = () => {
    if (!valid()) throw new Error('已停止，请核对当前表单');
    const area = job51SkillArea(document, moduleId);
    if (area.route !== route || area.blocked || !isRunActive(run)) throw new Error('页面切换或出现弹窗，请先核对网页');
    return area;
  };
  try {
    let baseline = fingerprint(current().cards);
    let revision: number | undefined;
    // 每批只在第一张空表单读取菜单。后续先排除缺项，避免为它们点开新的「添加」。
    let menu: SkillMenu | undefined;
    for (const pick of selected) {
      progress(pick, 'prepare');
      if (!pick.name || !pick.level || pick.name.includes('|')) throw new Error('技能名称或掌握程度不完整');
      const target = pick.component ?? pick.name;
      if (pick.component !== undefined && !skillComponents(pick.name).includes(pick.component)) {
        throw new Error('技能分项不属于当前档案，请重新检测');
      }
      const key = skillKey(target);
      if (!key || selected.filter(x => skillKey(x.component ?? x.name) === key).length !== 1) {
        throw new Error('勾选项中存在同名技能，请只保留一条');
      }
      const unchanged = () => {
        const area = current();
        if (fingerprint(area.cards) !== baseline) throw new Error('网页技能记录已变化，请重新核对');
        return area;
      };
      let expectedLevel: string | undefined;
      const skipPick = () => {
        const cards = unchanged().cards;
        const review = inspectSkillPick(pick, cards, menu);
        if (review.existing || cards.some(c => skillKey(c.name) === key)) {
          progress(pick, 'exists');
          return true;
        }
        // 前一条保存后，后续的组合名也可能已经部分存在。
        if (!pick.component && review.partial && !options.skipUnavailable) {
          throw new Error('组合技能已有部分记录，请先检测可填项并核对分项');
        }
        if (!menu) return false;
        expectedLevel = review.matchedLevel;
        // 只沿用用户明确确认的分项，不自动拆分，也不偷偷换回组合名。
        if (pick.component ? review.choices.includes(pick.component) : review.eligible) return false;
        progress(pick, 'skipped');
        return true;
      };
      if (!editing && skipPick()) continue;
      const fresh = async () => {
        const active = await requestBackground({ type: 'AR_LIST_RECORDS' });
        if (!active.ok || !('records' in active) || active.profileId !== profileId) {
          throw new Error('当前档案已切换或无法读取');
        }
        checkSource(active.records, pick);
      };
      await fresh();
      const original = unchanged().cards;
      const prior = pick.update;
      let siblings = baseline;
      if (prior) {
        const page = unchanged();
        updateCard(page, pick);
        if (page.forms.length) {
          if (!options.closeBlankId || blankSkillFormId(page) !== options.closeBlankId) {
            throw new Error('技能表单已有内容或发生变化，请先手动保存或取消');
          }
          job51SkillButton(page.forms[0], '取消')!.click();
          await until(() => !unchanged().forms.length || null, '空白技能表单没有关闭');
        }
        const ready = unchanged();
        const { card, edit } = updateCard(ready, pick);
        if (ready.forms.length || ready.adding) throw new Error('有其他技能表单正在打开，请稍后重试');
        siblings = fingerprint(ready.cards.filter(c => c.id !== card.id));
        edit.click();
        await until(() => current().forms.length ? true : null, '编辑后未找到技能表单，未尝试新增');
        await sleep(180);
      } else if (!unchanged().forms.length) {
        const area = await until(() => {
          const page = unchanged();
          if (page.forms.length) throw new Error('网页已另行展开表单，请核对');
          return !page.adding && page.info.addKey ? page : null;
        }, '未找到唯一的添加入口，请核对网站条数限制');
        unchanged();
        visitJob51(document, area.info, '添加');
        await until(() => unchanged().forms.length ? true : null, '添加后未找到编辑区，请检查网页');
        await sleep(180);
      }
      // 进入编辑后，站点可能暂时隐藏原卡，也可能保留原卡。其他卡必须保持不变。
      const editingArea = () => {
        const page = current();
        const signature = fingerprint(page.cards);
        if (signature !== baseline && (!prior || signature !== siblings)) {
          throw new Error('网页技能记录已变化，请重新核对');
        }
        return page;
      };
      const { form, summary, name, level, group } = skillForm(editingArea(), prior);
      const reread = () => {
        const now = skillForm(editingArea(), prior);
        if (form !== now.form || now.summary.formRevision !== summary.formRevision) {
          throw new Error('技能编辑区已被替换，请重新核对');
        }
        return now;
      };
      const matchesOriginal = (now: ReturnType<typeof skillForm>) =>
        prior && skillKey(now.name.current_value ?? '') === key &&
        normalizeOptionText(now.level.current_value ?? '') === normalizeOptionText(prior.level);
      const beforeFill = () => {
        const now = reread();
        if (prior) {
          if (!matchesOriginal(now)) throw new Error('编辑框中的技能或原等级不符，未覆盖');
        } else if (now.summary.fields.some(f => !!f.current_value?.trim())) {
          throw new Error('当前表单已有内容，请先在网页核对并保存或取消');
        }
      };
      beforeFill();
      if (prior) {
        progress(pick, 'checking');
        const levels = await inspectJob51SkillLevels(level, () => {
          try { beforeFill(); return false; } catch { return true; }
        });
        beforeFill();
        const choices = levelChoices(pick.level);
        const match = preferredOption(choices, levels);
        if (match.status !== 'matched' || sameLevel(prior.level, match.label) ||
            (prior.automatic && !isUpgrade(prior.level, match.label, choices))) {
          const same = match.status === 'matched' && sameLevel(prior.level, match.label);
          if (match.status !== 'matched' && !options.skipUnavailable) throw new Error('等级无唯一匹配，未覆盖');
          const cancel = job51SkillButton(form, '取消');
          if (!cancel) throw new Error('未更改等级，请手动关闭编辑区');
          cancel.click();
          await until(() => {
            const live = current();
            return !live.forms.length && fingerprint(live.cards) === baseline ? true : null;
          }, '原技能卡没有恢复，请核对网页');
          progress(pick, same ? 'exists' : 'skipped');
          continue;
        }
        expectedLevel = match.label;
      } else if (options.skipUnavailable && !menu) {
        progress(pick, 'checking');
        menu = await inspectSkillForm(moduleId, route, signal);
        beforeFill();
        options.onMenu(menu);
        if (skipPick()) continue;
      }
      // 再按实际表单匹配和回读。预检后出现的变化、填写失败都不能当作缺项忽略。
      const plan = await requestBackground({
        type: 'AR_RESOLVE', summary, bindings: { [group]: pick.id }, sectionScope: 'skills',
      });
      if (!plan.ok || !('resolve' in plan) || plan.profileId !== profileId) throw new Error('匹配失败或档案已切换');
      checkSource(plan.records, pick);
      const { results, session_id, expires_at, profile_revision } = plan.resolve;
      revision ??= profile_revision;
      if (!session_id || !Number.isInteger(profile_revision) || revision !== profile_revision || results.length !== 2) throw new Error('档案版本或字段数量发生变化');
      const checkTime = () => {
        if (!(resolveExpiry(expires_at) > Date.now())) throw new Error('匹配已过期，请重新开始');
      };
      const values: Record<string, FillValue> = {};
      for (const [field, expected, wanted] of [
        [name, 'skills.skill_name', pick.name], [level, 'skills.proficiency', pick.level],
      ] as const) {
        const match = results.find(r => r.field_id === field.fieldId);
        if (!match || match.status !== 'resolved' || !match.value || match.source?.record_id !== pick.id ||
            match.source.field_key !== expected || !['alias', 'exact_key', 'platform_alias'].includes(match.source.match_method ?? '') ||
            match.requires_confirmation || !['high', 'medium'].includes(match.confidence ?? '') ||
            typeof match.value.value !== 'string' || match.value.value.trim() !== wanted) {
          throw new Error(field.label + ' 未匹配到勾选的记录，请手动核对');
        }
        values[field.fieldId] = field === name && pick.component ? { ...match.value, value: target } : match.value;
      }
      beforeFill();
      checkTime();
      progress(pick, 'fill');
      const ids = prior ? [level.fieldId] : [name.fieldId, level.fieldId];
      if (prior) {
        // 后台校验会异步往返。执行器真正点击前仍须命中原表单、同一技能和原等级。
        guardUpdate = () => {
          try {
            const live = job51SkillArea(document, moduleId);
            const now = skillForm(live, prior);
            return live.route === route && now.form === form && now.summary.formRevision === summary.formRevision &&
              !!matchesOriginal(now) && [baseline, siblings].includes(fingerprint(live.cards));
          } catch { return false; }
        };
        delete values[name.fieldId];
        if (!expectedLevel) throw new Error('没有可确认的目标等级，未覆盖');
        values[level.fieldId] = { ...values[level.fieldId], value: expectedLevel };
      }
      const result = await requestBackground({ type: 'AR_FILL', payload: {
        run_id: run, session_id, form_revision: summary.formRevision, selected: ids, overrides: prior ? ids : [], values,
      } });
      guardUpdate = undefined;
      current();
      if (!result.ok || !('report' in result) || result.report?.session_id !== session_id ||
          result.report.stats.report_error || result.report.stats.failed || result.report.stats.stale ||
          result.items.length !== ids.length || !ids.every(id => result.items.some(r =>
            r.field_id === id && r.status === 'filled' && r.verified === true))) {
        const bad = result.ok && 'items' in result ? result.items?.find(i => i.status !== 'filled' || !i.verified) : null;
        if (bad) {
          const label = bad.field_id === level.fieldId ? '掌握程度' : '技能';
          const detail = bad.status === 'stale' ? '控件已变化，请重新检测' : bad.reason || '未能确认网页回读';
          throw new Error(label + '未匹配或回读失败（' + detail + '），本条未保存');
        }
        throw new Error(!result.ok ? result.error : '两项填写结果未全部确认，本条未保存');
      }
      // 方案仍按完整的档案候选顺序校验。写入后锁定本次实际等级，禁止用另一个候选通过保存核验。
      const chosenLevel = reread().level.current_value?.trim() ?? '';
      if (!sameLevel(chosenLevel, expectedLevel ?? pick.level)) {
        throw new Error('掌握程度与本次匹配结果不同，本条未保存');
      }
      const confirm = () => {
        checkTime();
        const freshForm = reread();
        if (skillKey(freshForm.name.current_value ?? '') !== key ||
            normalizeOptionText(freshForm.level.current_value ?? '') !== normalizeOptionText(chosenLevel)) {
          throw new Error('保存前的名称或等级与所选记录不同，本条未保存');
        }
        return job51SkillButton(form, '保存');
      };
      await fresh();
      await until(confirm, '网页校验未通过或保存按钮不可用，本条未保存', 2200);
      await sleep(180);
      const button = confirm();
      if (!button) throw new Error('保存按钮已变化，本条未保存');
      progress(pick, 'saving');
      button.click();
      const verified = await until(() => {
        const area = current();
        if (area.forms.length || area.cards.length !== original.length + (prior ? 0 : 1)) return null;
        const matches = area.cards.filter(r => skillKey(r.name) === key);
        if (matches.length !== 1 || normalizeOptionText(matches[0].level) !== normalizeOptionText(chosenLevel)) return null;
        if (prior && normalizeOptionText(matches[0].name) !== normalizeOptionText(prior.name)) return null;
        return fingerprint(area.cards.filter(c => c !== matches[0])) === siblings ? fingerprint(area.cards) : null;
      }, '已请求保存，未核实技能卡片，请检查网页，勿重复操作', 6000);
      await sleep(220);
      const settled = current();
      if (settled.forms.length || fingerprint(settled.cards) !== verified) throw new Error('保存结果已变化，请核对网页');
      baseline = verified;
      progress(pick, 'saved');
    }
  } finally {
    stopRun(run);
  }
}
