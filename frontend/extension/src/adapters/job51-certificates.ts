import { job51Target, job51Blocked, parseJob51, job51StillCurrent, type Job51Module } from './job51';
import { certificatePage, job51SaveCheck, openJob51, resumeJob51, saveAndSwitchJob51 } from './job51-switch';
import { certificateBlock, certificateKey, certLabel, dateLabel, otherLabel } from './job51-certificate-rules';
import { requestBackground, type RecordSummary, type FillValue } from '../messaging';
import { activateRun, resolveExpiry, stopRun } from '../panel/autonomous';
import { computeStats } from '../parser/generic';
import { inspectCertificateNames } from '../drivers/panel';
import { verifyReadBack } from '../fill/executor';

export function certificateRecords(records: RecordSummary[]) {
  return records.filter(r => r.section === 'certificates' || r.section === 'awards')
    .sort((a, b) => a.sort_order - b.sort_order);
}

function blankCertificate(mod: Job51Module) {
  const { info } = job51Target(document, mod);
  if (info.section !== 'certificates' || info.forms.length !== 1 || info.forms[0].kind !== '新增') {
    throw new Error('请先处理网页上已打开的编辑表单。');
  }
  const summary = parseJob51(document, info.forms[0].id);
  const name = summary.fields.find(f => certLabel.test(f.label));
  const date = summary.fields.find(f => dateLabel.test(f.label));
  const other = summary.fields.find(f => otherLabel.test(f.label));
  const group = name?.groupId;
  if (!name || !group || !date || name.control.constraints?.job51Category !== 'certificates' ||
      date.control.type !== 'date_panel' || (other && other.control.type !== 'text') ||
      summary.job51?.manual.length || summary.fields.length !== (other ? 3 : 2) ||
      summary.fields.some(f => f.groupId !== group)) throw new Error('证书表单有其他字段，请改用单条匹配。');
  if (summary.fields.some(f => f.current_value?.trim())) throw new Error('网页有未保存的内容，请先手动处理。');
  return { name, other, date, group, summary };
}

export function certificateDraftHint(mod: Job51Module) {
  if (!mod.forms.length) return mod.addKey ? '' : '网页暂时无法新增证书。';
  try { blankCertificate(mod); return ''; }
  catch (e) { return e instanceof Error ? e.message : '请先核对当前表单。'; }
}

// 检测不要求日期为空，但表单、日期、文本和列表必须始终保持不变。
export async function inspectCertificates(mod: Job51Module, signal: AbortSignal) {
  const initial = job51Target(document, mod);
  if (initial.info.section !== 'certificates' || initial.forms.length !== 1) throw new Error('请先展开一张证书表单。');
  const formId = initial.info.forms[0].id;
  const start = parseJob51(document, formId);
  const name = start.fields.find(f => f.control.constraints?.job51Category === 'certificates');
  if (!name || name.current_value?.trim()) throw new Error('请在尚未选择名称的证书表单中检测。');
  const snapshot = () => JSON.stringify(parseJob51(document, formId).fields.map(f => f.current_value));
  const before = snapshot();
  const saved = JSON.stringify(certificatePage(document, mod));
  const stopped = () => signal.aborted || document.hidden || !initial.forms[0].isConnected || job51Blocked(document);
  if (stopped()) throw new Error('请先检查网页状态。');
  const leaves = await inspectCertificateNames(name, stopped);
  if (stopped() || !job51StillCurrent(document, start) || before !== snapshot() ||
      saved !== JSON.stringify(certificatePage(document, mod))) throw new Error('网页已变化，请重新检测。');
  return { leaves, other: start.fields.some(f => otherLabel.test(f.label) && f.control.type === 'text') };
}

function recordSignature(records: RecordSummary[]) {
  return JSON.stringify(certificateRecords(records).map(r => [r.id, r.section, r.label, r.sort_order]));
}

// 一次只操作一张空白新增表。奖项只有经用户逐项选择后才会使用“其他证书”文本框。
export async function runCertificates(
  mod: Job51Module, profile: string, archive: RecordSummary[], picks: RecordSummary[], signal: AbortSignal,
  status: (row: RecordSummary, state: string) => void,
) {
  const run = crypto.randomUUID();
  const signature = recordSignature(archive);
  const names = certificateRecords(archive).map(r => r.label);
  let revision: number | undefined;
  let baseline = certificatePage(document, mod);
  const current = () => {
    if (signal.aborted || document.hidden || job51Blocked(document)) throw new Error('已停止，请核对当前表单。');
    const area = job51Target(document, mod);
    if (JSON.stringify(certificatePage(document, mod)) !== JSON.stringify(baseline)) throw new Error('网页证书列表已变化，请重新核对。');
    return area;
  };
  const freshRecords = async () => {
    const live = await requestBackground({ type: 'AR_LIST_RECORDS' });
    if (!live.ok || !('records' in live) || live.profileId !== profile || !live.records ||
        recordSignature(live.records) !== signature) throw new Error('档案或登录状态有变化，请重新读取。');
    current();
  };
  let locked: (() => boolean) | undefined;
  activateRun(run, () => {
    try { current(); return !locked || locked(); } catch { return false; }
  });
  try {
    await freshRecords();
    for (const pick of picks) {
      const award = pick.section === 'awards';
      if (!certificateRecords(archive).some(r => r.id === pick.id && r.section === pick.section && r.label === pick.label)) {
        throw new Error('所选来源已变化，已停止。');
      }
      const skip = certificateBlock(pick.label, names, baseline);
      if (skip) { status(pick, skip); continue; }
      status(pick, '核对中');
      const page = current();
      const opened = page.forms.length ? resumeJob51(document, page.info, page.info.forms[0].id)
        : await openJob51(document, page.info, '添加', signal);
      current();
      const { summary, name, other, date, group } = blankCertificate(mod);
      if (summary.job51?.formId !== opened.formId) throw new Error('新增表单已切换。');
      const title = award ? other : name;
      if (!title || (award ? name.control.required : other?.control.required)) {
        status(pick, '需手动填写');
        continue;
      }
      const fields = [title, date].map((f, i) => ({
        ...f, section: pick.section,
        label: award ? (i ? '获奖时间' : '奖项名称') : (i ? '获得时间' : '证书名称'),
        keyCandidates: [],
      }));
      const plan = await requestBackground({
        type: 'AR_RESOLVE', sectionScope: pick.section, bindings: { [group]: pick.id },
        summary: { ...summary, fields, stats: computeStats(fields), job51: { ...summary.job51, section: pick.section } },
      });
      if (!plan.ok || !('resolve' in plan) || plan.profileId !== profile || !plan.records ||
          recordSignature(plan.records) !== signature) throw new Error('证书匹配失败或档案已切换。');
      const { results, profile_revision, expires_at, session_id } = plan.resolve;
      revision ??= profile_revision;
      const expires = resolveExpiry(expires_at);
      if (!session_id || !Number.isInteger(revision) || revision !== profile_revision || results.length !== 2) {
        throw new Error('档案版本或证书字段已变化。');
      }
      const wanted = award ? ['awards.award_name', 'awards.award_date'] : ['certificates.certificate_name', 'certificates.obtain_date'];
      const values: Record<string, FillValue> = {};
      for (const [i, field] of fields.entries()) {
        const item = results.find(r => r.field_id === field.fieldId);
        if (item?.status === 'missing') continue;
        if (!item || item.status !== 'resolved' || item.source?.record_id !== pick.id ||
            item.source.field_key !== wanted[i] || !['alias','exact_key','platform_alias'].includes(item.source.match_method ?? '') ||
            item.requires_confirmation || !['high','medium'].includes(item.confidence ?? '') ||
            typeof item.value?.value !== 'string' || !item.value.value.trim() ||
            (i === 0 && item.value.value.trim() !== pick.label.trim())) {
          throw new Error('名称或日期的来源不明确，请单条核对。');
        }
        values[field.fieldId] = item.value;
      }
      const when = values[date.fieldId]?.value;
      if (!values[title.fieldId] || typeof when !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(when) ||
          (award && pick.label.length > Number(title.control.constraints?.maxlength ?? Infinity))) {
        status(pick, '名称或日期待补');
        continue;
      }
      const unchanged = () => {
        const live = current();
        if (live.forms.length !== 1 || live.info.forms[0].id !== opened.formId || !(expires > Date.now()) ||
            !job51StillCurrent(document, summary)) throw new Error('当前表单或方案已失效。');
        return parseJob51(document, opened.formId);
      };
      unchanged();
      blankCertificate(mod);
      locked = () => {
        const live = unchanged();
        const selected = live.fields.find(f => f.fieldId === title.fieldId)?.current_value?.trim();
        return (!selected || certificateKey(selected) === certificateKey(pick.label)) &&
          !live.fields.some(f => f.fieldId !== title.fieldId && f.fieldId !== date.fieldId && f.current_value?.trim());
      };
      const ids = [title.fieldId, date.fieldId];
      status(pick, '填写中');
      const result = await requestBackground({ type: 'AR_FILL', payload: {
        session_id, run_id: run, form_revision: summary.formRevision, selected: ids, overrides: [], values,
      } });
      locked = undefined;
      const after = unchanged();
      if (!result.ok || !('report' in result) || result.report?.session_id !== session_id ||
          result.report.stats.report_error) throw new Error('填写结果未确认，本条未保存。');
      const first = result.items.find(r => r.field_id === title.fieldId);
      if (first?.status === 'failed' && !award && /网页没有同名证书|多项同名证书/.test(first.reason ?? '') &&
          !after.fields.some(f => f.current_value?.trim())) {
        status(pick, '菜单无唯一项');
        continue;
      }
      const verified = () => {
        const now = unchanged();
        return ids.every(id => {
          const field = now.fields.find(f => f.fieldId === id);
          const actual = field?.current_value?.trim();
          if (!field || !actual) return false;
          return id === title.fieldId ? certificateKey(actual) === certificateKey(pick.label) :
            verifyReadBack(field.control, when, actual);
        }) && !now.fields.some(f => !ids.includes(f.fieldId) && f.current_value?.trim());
      };
      if (result.report.stats.failed || result.report.stats.stale || result.items.length !== ids.length ||
          !ids.every(id => result.items.some(r => r.field_id === id && r.status === 'filled' && r.verified)) || !verified()) {
        throw new Error('未确认名称和日期，请在网页核对。本条未保存。');
      }
      const proof = job51SaveCheck(document, summary, expires);
      await freshRecords();
      if (!proof || !verified()) throw new Error('保存条件未满足，已保留当前表单。');
      status(pick, '核验保存中');
      await saveAndSwitchJob51(document, opened, null, proof, signal);
      baseline = certificatePage(document, mod);
      status(pick, '已保存');
    }
  } finally {
    stopRun(run);
  }
}
