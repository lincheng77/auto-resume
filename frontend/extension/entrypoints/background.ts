// MV3 service worker：授权、API 调用、消息路由。
// 红线：令牌只存在本文件的 chrome.storage（经 src/api/auth）；content script 只接收
// 本次确认字段的值；任何 locator/DOM 信息不上行（组请求只含字段元信息）。
// 消息白名单：仅处理本扩展内部（sender.id === runtime.id）且 AR_ 前缀的消息。

import { BOSS_ADAPTER_ID, isBossCampusUrl } from '../src/adapters/boss-campus-rules';
import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { connect, getState, getToken } from '../src/api/auth';
import { request, ApiError } from '../src/api/client';
import {
  MSG_PREFIX,
  type AssistResponse,
  type ShortenResponse,
  type BackgroundRequest,
  type BackgroundResponse,
  type ContentResponse,
  type FillCommand,
  type FillResolveResponse,
  type ProfileBrief,
  type RecordSummary,
  type ReportItem,
  type SaveFieldPayload,
} from '../src/messaging';
import type { ParseSummary } from '../src/parser/types';
import { job51ResolveLabel } from '../src/adapters/job51-scope';

const PROFILE_KEY = 'profile_id';
// document_id：本次文档实例（跳转即变）。按页面 URL 记忆，首次见到该 URL 时生成。
const tabDocs = new Map<string, string>();

// 重复组绑定下拉的记录展示名：区段 → 身份字段 key（与 docs/field-catalog-v1.json 一致）
const RECORD_LABEL_KEYS: Record<string, string> = {
  education: 'education.school_name',
  work: 'work.company_name',
  internship: 'internship.company_name',
  project: 'project.project_name',
  campus: 'campus.organization_name',
  social_practice: 'social_practice.organization_name',
  skills: 'skills.skill_name',
  language: 'language.exam_type',
  certificates: 'certificates.certificate_name',
  family: 'family.member_name',
  awards: 'awards.award_name',
  patents: 'patents.patent_name',
  papers: 'papers.paper_title',
  training: 'training.course_name',
};

export default defineBackground(() => {
  // 用户点扩展图标时，可在两类校园简历的原标签恢复内容脚本，保留网页草稿。
  const restoring = new Set<number>();
  browser.action?.onClicked?.addListener(async tab => {
    const id = tab.id;
    if (id == null || !tab.url || restoring.has(id)) return;
    const url = new URL(tab.url);
    const job51 = url.origin === 'https://xyz.51job.com' && /^\/consumer\/pc\/resume\/index\/?$/.test(url.pathname);
    if (!job51 && !isBossCampusUrl(url)) return;
    restoring.add(id);
    try {
      const current = await browser.tabs.sendMessage(id, { type: 'AR_PANEL_PING' }, { frameId: 0 }).catch(() => null);
      if (current?.alive) return;
      const script = browser.runtime.getManifest().content_scripts?.find(s => s.js?.includes('content-scripts/content.js'));
      if (script?.js?.length && (await browser.tabs.get(id)).url === tab.url) {
        await browser.scripting.executeScript({ target: { tabId: id, frameIds: [0] }, files: ['/content-scripts/content.js'] });
      }
    } catch { /* 页面未授权或已导航，保留现场。 */ }
    finally { restoring.delete(id); }
  });
  browser.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
    if (!isPluginMessage(msg)) return; // 非本插件消息：不接管
    if (sender.id && sender.id !== browser.runtime.id) return; // 命令白名单：仅本扩展内部

    route(msg as BackgroundRequest, sender)
      .then((res) => sendResponse(res))
      .catch((e: unknown) => {
        sendResponse({
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        } satisfies BackgroundResponse);
      });
    return true; // 异步 sendResponse
  });
});

function isPluginMessage(msg: unknown): msg is { type: string } {
  return (
    !!msg &&
    typeof msg === 'object' &&
    typeof (msg as { type?: unknown }).type === 'string' &&
    (msg as { type: string }).type.startsWith(MSG_PREFIX)
  );
}

export async function route(msg: BackgroundRequest, sender?: unknown): Promise<BackgroundResponse> {
  switch (msg.type) {
    case 'AR_CONNECT': {
      const state = await connect();
      // T49 登录过期自动重连（2026-12-13）：授权页关闭后把用户送回发起连接的标签页（面板所在页）
      const tabId = (sender as { tab?: { id?: number } } | undefined)?.tab?.id;
      if (typeof tabId === 'number') await browser.tabs.update(tabId, { active: true }).catch(() => {});
      return { ok: true, state };
    }
    case 'AR_GET_STATE': {
      const state = await getState();
      const { profile_id: profileId } = await browser.storage.local.get(PROFILE_KEY);
      return {
        ok: true,
        state: { connected: state.connected, exp: state.exp },
        profileId: state.connected && typeof profileId === 'string' ? profileId : null,
      };
    }
    case 'AR_SHORTEN':
    case 'AR_ASSIST': {
      const token = await getToken();
      if (!token || await ensureProfileId(token) !== msg.payload.profile_id) {
        return { ok: false, error: '登录状态或档案已变化，请重新解析。' };
      }
      try {
        const shortened = msg.type === 'AR_SHORTEN';
        const reply = await request<ShortenResponse | AssistResponse>(shortened ? '/fill/shorten' : '/fill/assist', {
          method: 'POST', body: msg.payload, token, signal: AbortSignal.timeout(25000),
        });
        if (await currentSelection(token) !== msg.payload.profile_id) {
          return { ok: false, error: '当前档案已切换，请重新解析。' };
        }
        if (shortened && 'text' in reply) return { ok: true, shortened: reply };
        if (!shortened && 'suggestions' in reply) return { ok: true, assist: reply };
        return { ok: false, error: 'AI 响应格式有误，请手动处理。' };
      } catch (e) {
        return { ok: false, error: e instanceof ApiError && e.status > 0 ? e.message : 'AI 请求未完成，请检查本机服务。' };
      }
    }
    case 'AR_RESOLVE':
      return await handleResolve(msg.summary, msg.bindings, msg.sectionScope);
    case 'AR_SAVE_FIELD':
      return await handleSaveField(msg.payload as SaveFieldPayload);
    case 'AR_LIST_PROFILES':
      return await handleListProfiles();
    case 'AR_SELECT_PROFILE':
      return await handleSelectProfile((msg.payload as { profileId: string }).profileId);
    case 'AR_LIST_RECORDS':
      return await handleListRecords();
    case 'AR_FILL':
      return await handleFill(msg.payload as FillCommand, sender);
    case 'AR_SAVE_PAGE':
      // P4.4：自动点页面「保 存」（填充全部成功后触发；投递/预览仍绝不点击）
      return await forwardToTab(msg, sender);
    case 'AR_PARSE_GET':
    case 'AR_PARSE_SNAPSHOT':
    case 'AR_PARSE_RUN':
      // 优先回源标签页（sender.tab）：active+currentWindow 在多窗口/授权弹窗残留时定位错（E2E 实测事故）
      return await forwardToTab(msg, sender);
    default:
      return { ok: false, error: `未知消息类型：${(msg as { type: string }).type}` };
  }
}

// ---------------------------------------------------------------------------
// resolve：组请求 → POST /fill/resolve
// 二次 resolve（P2.3）：面板回传 bindings（groupId → recordId）写入 groups[].bound_record_id；
// 同一 document_id/form_revision 复用（docIdFor 按 URL 记忆），request_id 每次重新生成。
// ---------------------------------------------------------------------------

async function handleResolve(
  summary: ParseSummary,
  bindings?: Record<string, string>,
  sectionScope?: string | null,
): Promise<BackgroundResponse> {
  const token = await getToken();
  if (!token) {
    return { ok: false, error: '尚未连接资料中心，请先在面板中连接', code: 'NOT_CONNECTED' };
  }
  try {
    const profileId = await ensureProfileId(token);
    const body = buildResolveBody(summary, profileId, bindings, sectionScope);
    const resolve = await request<FillResolveResponse>('/fill/resolve', {
      method: 'POST',
      token,
      body,
    });
    // 资料记录摘要：重复组绑定下拉的选项（失败不致命，面板退化为仅建议项）
    const records = await fetchRecordSummaries(token, profileId).catch(() => [] as RecordSummary[]);
    if (await currentSelection(token) !== profileId) return { ok: false, error: '档案已变化，请重新解析' };
    return { ok: true, resolve, profileId, records };
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      return { ok: false, error: '扩展令牌已失效，请重新连接', code: 'AUTH_EXPIRED' };
    }
    throw e;
  }
}

/** 该档案全部资料记录摘要（id/section/排序/展示名），供面板组绑定下拉使用。
 * T20c：附带 start_date/end_date（content_json 的 `${section}.start_date` 等），面板消除法
 * 占用判定用（只读卡 label+日期双证据区分同名公司记录；取不到为 null）。 */
async function fetchRecordSummaries(token: string, profileId: string): Promise<RecordSummary[]> {
  const rows = await request<
    Array<{ id: string; section: string; sort_order: number; content: Record<string, unknown> }>
  >(`/fill/profiles/${encodeURIComponent(profileId)}/records`, { token });
  const textOf = (r: { section: string; content?: Record<string, unknown> }, suffix: string): string | null => {
    const raw = r.content?.[`${r.section}.${suffix}`];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  };
  return rows.map((r) => {
    const labelKey = RECORD_LABEL_KEYS[r.section];
    const raw = labelKey ? r.content?.[labelKey] : undefined;
    const label = typeof raw === 'string' && raw.trim() ? raw.trim() : `第 ${r.sort_order + 1} 条`;
    return {
      id: r.id,
      section: r.section,
      sort_order: r.sort_order,
      label,
      start_date: textOf(r, 'start_date'),
      end_date: textOf(r, 'end_date'),
      ...(r.section === 'skills' ? { skill_name: textOf(r, 'skill_name'), proficiency: textOf(r, 'proficiency') } : {}),
      ...(r.section === 'language' ? { language: textOf(r, 'language') } : {}),
      ...(r.section === 'family' ? { relation: textOf(r, 'relation'), member_name: textOf(r, 'member_name') } : {}),
      ...(r.section === 'education' ? {
        education_level: textOf(r, 'education_level'),
        school_aliases: Array.isArray(r.content?.['education.school_aliases'])
          ? r.content['education.school_aliases'].filter((s): s is string => typeof s === 'string' && !!s.trim())
          : [],
      } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// save-field：missing 现场补录「存到资料」→ POST /fill/save-field（P2.3）
// ---------------------------------------------------------------------------

async function currentSelection(token: string): Promise<string> {
  const { profile_id: selected } = await browser.storage.local.get(PROFILE_KEY);
  if (!selected || typeof selected !== 'string' || await getToken() !== token) {
    throw new Error('已切换账号或档案，请重新解析');
  }
  return selected;
}

async function handleSaveField(payload: SaveFieldPayload): Promise<BackgroundResponse> {
  const token = await getToken();
  if (!token) {
    return { ok: false, error: '尚未连接资料中心，请先在面板中连接', code: 'NOT_CONNECTED' };
  }
  const profileId = await currentSelection(token);
  try {
    const res = await request<{ ok: boolean; revision: number }>('/fill/save-field', {
      method: 'POST',
      token,
      body: {
        profile_id: profileId,
        session_id: payload.sessionId,
        form_revision: payload.formRevision,
        field_id: payload.fieldId,
        field_key: payload.fieldKey,
        record_id: payload.recordId ?? null,
        value: payload.value,
      },
    });
    return { ok: true, revision: res.revision };
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.status === 401) {
        return { ok: false, error: '扩展令牌已失效，请重新连接', code: 'AUTH_EXPIRED' };
      }
      if (e.status === 409) {
        return { ok: false, error: `保存冲突（资料已被其他会话修改）：${e.message}`, code: 'CONFLICT' };
      }
      return { ok: false, error: e.message };
    }
    throw e;
  }
}

/** 该用户全部档案简要（id/名称/是否默认），面板切换下拉与档案选择校验共用 */
async function fetchProfileBriefs(token: string): Promise<ProfileBrief[]> {
  const rows = await request<Array<{ id: string; name: string; is_default: boolean }>>('/fill/profiles', { token });
  if (await getToken() !== token) throw new Error('已切换账号，请重新读取档案');
  return rows.map((p) => ({ id: p.id, name: p.name, is_default: p.is_default }));
}

// ---------------------------------------------------------------------------
// 档案切换：面板下拉列出档案 / 记住选择（此前档案选择一旦记住就无法更换）
// ---------------------------------------------------------------------------

async function handleListProfiles(): Promise<BackgroundResponse> {
  const token = await getToken();
  if (!token) {
    return { ok: false, error: '尚未连接资料中心，请先在面板中连接', code: 'NOT_CONNECTED' };
  }
  try {
    const profiles = await fetchProfileBriefs(token);
    const { profile_id: stored } = await browser.storage.local.get(PROFILE_KEY);
    // 记住的选择已被删除时不回传，避免面板下拉停在被删档案上；
    // 无有效选择时与 resolve 的 ensureProfileId 一致：回退默认档案（无默认取第一个）并记住
    let profileId: string | null = null;
    if (typeof stored === 'string' && profiles.some((p) => p.id === stored)) {
      profileId = stored;
    } else if (profiles.length) {
      const chosen = profiles.find((p) => p.is_default) ?? profiles[0]!;
      await browser.storage.local.set({ [PROFILE_KEY]: chosen.id });
      profileId = chosen.id;
    } else if (stored && await getToken() === token) {
      await browser.storage.local.remove(PROFILE_KEY);
    }
    if (await getToken() !== token) return { ok: false, error: '账号已变化，请刷新列表' };
    return { ok: true, profiles, profileId };
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      return { ok: false, error: '扩展令牌已失效，请重新连接', code: 'AUTH_EXPIRED' };
    }
    throw e;
  }
}

async function handleSelectProfile(profileId: string): Promise<BackgroundResponse> {
  const token = await getToken();
  if (!token) {
    return { ok: false, error: '尚未连接资料中心，请先在面板中连接', code: 'NOT_CONNECTED' };
  }
  try {
    const profiles = await fetchProfileBriefs(token);
    if (!profiles.some((p) => p.id === profileId)) {
      return { ok: false, error: '档案不存在或已被删除' };
    }
    await browser.storage.local.set({ [PROFILE_KEY]: profileId });
    if (await getToken() !== token) return { ok: false, error: '账号已变化，请刷新列表' };
    return { ok: true, profiles, profileId };
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      return { ok: false, error: '扩展令牌已失效，请重新连接', code: 'AUTH_EXPIRED' };
    }
    throw e;
  }
}

/** T16b：当前档案全部记录摘要（空分区引导前置——records 原本只在 resolve 成功后填充，
 *  扩展重载/新会话引导时 resolve 尚未发生，需独立取一次；主会话直执 2026-11-08） */
async function handleListRecords(): Promise<BackgroundResponse> {
  const token = await getToken();
  if (!token) {
    return { ok: false, error: '尚未连接资料中心，请先在面板中连接', code: 'NOT_CONNECTED' };
  }
  try {
    const profileId = await ensureProfileId(token);
    const records = await fetchRecordSummaries(token, profileId);
    if (await currentSelection(token) !== profileId) return { ok: false, error: '档案已变化，请重新解析' };
    return { ok: true, records, profileId };
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      return { ok: false, error: '扩展令牌已失效，请重新连接', code: 'AUTH_EXPIRED' };
    }
    throw e;
  }
}

/** 从 storage 记住的选择取 profile_id；选择已失效/被删则回退默认档案并记住（否则 resolve 404） */
async function ensureProfileId(token: string): Promise<string> {
  const profiles = await fetchProfileBriefs(token);
  if (!profiles.length) {
    throw new Error('资料中心还没有档案，请先在管理站创建档案');
  }
  const { profile_id: stored } = await browser.storage.local.get(PROFILE_KEY);
  if (typeof stored === 'string' && profiles.some((p) => p.id === stored)) return stored;
  const chosen = profiles.find((p) => p.is_default) ?? profiles[0]!;
  await browser.storage.local.set({ [PROFILE_KEY]: chosen.id });
  return chosen.id;
}

/** export 仅为 scripts/background-routing-unit.mjs 可导入（T26：fields[].key_candidates
 *  透传断言，2026-11-11 歧义裁决多轮消解排查）；函数体零改动。 */
export function buildResolveBody(
  summary: ParseSummary,
  profileId: string,
  bindings?: Record<string, string>,
  sectionScope?: string | null,
) {
  const fields = summary.fields.map((f) => ({
    field_id: f.fieldId,
    ...(f.groupId ? { group_id: f.groupId } : {}),
    label: summary.job51 && sectionScope === summary.job51.section && f.groupId && bindings?.[f.groupId]
      ? job51ResolveLabel(summary.job51, f.label) : f.label ?? '',
    key_candidates: f.keyCandidates ?? [],
    control: {
      type: f.control.type,
      required: f.control.required === true,
      options: (f.control.options ?? []).map((o) => ({ value: o.value, label: o.label })),
      options_truncated: false,
      ...(typeof f.control.constraints?.maxlength === 'number'
        ? { max_length: f.control.constraints.maxlength }
        : {}),
    },
    // 隐私边界：只传已有值状态枚举，不传原值
    current_value: { state: f.current_value ? 'non_empty' : 'empty' },
    depends_on: [],
  }));

  // 重复组：聚合 groupId → section 候选（页面侧标题文本）
  const groups: Array<Record<string, unknown>> = [];
  const seen = new Map<string, number>();
  for (const f of summary.fields) {
    if (!f.groupId || seen.has(f.groupId)) continue;
    const members = summary.fields.filter((x) => x.groupId === f.groupId);
    seen.set(f.groupId, groups.length + 1);
    groups.push({
      group_id: f.groupId,
      section_candidates: [...new Set(members.map((m) => m.section).filter((s): s is string => !!s))],
      index: groups.length + 1,
      // P2.3：面板确认的绑定（groupId → recordId）；未绑定为 null 走后端默认记录
      bound_record_id: bindings?.[f.groupId] ?? null,
      label_hint: members[0]?.section ?? undefined,
    });
  }

  const manifest = browser.runtime.getManifest();
  return {
    schema_version: 1,
    request_id: crypto.randomUUID(),
    profile_id: profileId,
    adapter: { id: summary.bossCampus ? BOSS_ADAPTER_ID : summary.job51 ? '51job-campus' : 'generic', version: manifest.version ?? '0.1.0' },
    page: {
      host_hint: hostHint(summary.url),
      document_id: docIdFor(summary),
      form_revision: summary.formRevision,
      application_context: null,
    },
    // T38：页面大项区段证据（个人信息→basics），非组字段跨区段同名标签消解用
    ...(sectionScope ? { section_scope: sectionScope } : {}),
    groups,
    fields,
  };
}

function hostHint(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function docIdFor(summary: ParseSummary): string {
  const url = summary.url || 'about:blank';
  let docId = tabDocs.get(url);
  if (!docId) {
    docId = crypto.randomUUID();
    tabDocs.set(url, docId);
    if (tabDocs.size > 50) {
      const firstKey = tabDocs.keys().next().value;
      if (firstKey !== undefined) tabDocs.delete(firstKey);
    }
  }
  return docId;
}

// ---------------------------------------------------------------------------
// fill：转发执行命令 → content 执行 → 上报 /fill/report
// ---------------------------------------------------------------------------

async function handleFill(payload: FillCommand, sender?: unknown): Promise<BackgroundResponse> {
  const token = await getToken();
  if (!token) {
    return { ok: false, error: '扩展令牌已失效，请重新连接', code: 'AUTH_EXPIRED' };
  }
  // A different tab can switch account/profile after preview.
  const profileId = await currentSelection(token);
  try {
    const verified = await request<{ok: boolean}>('/fill/check', {
      method: 'POST', token, body: {
        profile_id: profileId, session_id: payload.session_id, form_revision: payload.form_revision,
      },
    });
    if (verified?.ok !== true || await currentSelection(token) !== profileId) {
      return { ok: false, error: '当前账号或档案已变化，请重新解析' };
    }
  } catch (e) {
    return { ok: false, error: e instanceof ApiError ? e.message : '校验未完成，请重新解析' };
  }
  const content = await forwardToTab({ type: 'AR_FILL', payload }, sender);
  if (!content.ok || !('items' in content) || !Array.isArray(content.items)) {
    return { ok: false, error: `执行失败：${'error' in content && content.error ? content.error : 'content script 无响应'}` };
  }
  const items = content.items as ReportItem[];
  let report: { session_id: string; stats: Record<string, number> } = { session_id: payload.session_id, stats: {} };
  try {
    report = await request<typeof report>('/fill/report', {
      method: 'POST',
      token,
      body: {
        schema_version: 1,
        session_id: payload.session_id,
        form_revision: payload.form_revision,
        items: items.map(({ field_id, status, verified, error_code, source }) =>
          ({ field_id, status, verified, error_code, source })),
        user_added: [], // P2.2 现场补录仅展示，不回传
      },
    });
  } catch {
    // report 至少一次送达；失败不吞掉执行结果，仅标记上报未成功
    return { ok: true, items, report: { ...report, stats: { report_error: 1 } } };
  }
  return { ok: true, items, report };
}

async function forwardToActiveTab(msg: { type: string; payload?: unknown }): Promise<ContentResponse> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== 'number') {
    return { ok: false, error: 'NO_ACTIVE_TAB' };
  }
  return forwardToTabId(tab.id, msg);
}

/**
 * 优先按消息来源标签页路由（面板所在 tab），失败回退 active tab。
 * export 仅为 scripts/background-routing-unit.mjs（事故#8 回归测试，browser 桩注入）可导入。
 */
export async function forwardToTab(msg: { type: string; payload?: unknown }, sender: unknown): Promise<ContentResponse> {
  const tabId = (sender as { tab?: { id?: number } } | undefined)?.tab?.id;
  if (typeof tabId === 'number') {
    return forwardToTabId(tabId, msg);
  }
  return forwardToActiveTab(msg);
}

/** 发消息到指定标签页；无响应/无 ok 字段 → EMPTY_RESPONSE，抛错 → NO_CONTENT_SCRIPT。 */
export async function forwardToTabId(tabId: number, msg: { type: string; payload?: unknown }): Promise<ContentResponse> {
  try {
    const res = await browser.tabs.sendMessage(tabId, msg);
    if (res && typeof res === 'object' && 'ok' in res) {
      return res as ContentResponse;
    }
    return { ok: false, error: 'EMPTY_RESPONSE' };
  } catch {
    return {
      ok: false,
      error: 'NO_CONTENT_SCRIPT：此页未加载扩展。请检查站点访问权限，保存编辑后刷新普通网页。',
    };
  }
}
