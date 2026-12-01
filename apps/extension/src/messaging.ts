// 插件内部消息通道（与 docs/form-protocol.md 的"插件↔后端协议"无关，纯本地）。
// 链路：面板（页面 Shadow DOM）→ chrome.runtime.sendMessage
//      → background（授权 / 调 API / 转发到当前活动标签页）→ chrome.tabs.sendMessage
//      → content script（解析器宿主 / 填写执行）→ 原路返回。
// 红线：令牌只留在 background；AR_FILL 下发给 content 的只有本次确认字段的值。

import { browser } from 'wxt/browser';
import type { ParseSummary } from './parser/types';

export const MSG_PREFIX = 'AR_';

// ---------------------------------------------------------------------------
// 协议 TS 镜像（docs/form-protocol.md §2/§3；与 apps/api/app/schemas/fill.py 对应）
// ---------------------------------------------------------------------------

export type MatchStatus = 'resolved' | 'missing' | 'ambiguous' | 'unsupported';
export type FillStatus = 'filled' | 'skipped' | 'failed' | 'stale';

export interface FillValue {
  type: 'string' | 'number' | 'boolean' | 'date' | 'region' | 'multi';
  value: unknown;
}

export interface ResolveSource {
  field_key: string;
  record_id: string | null;
  match_method: 'platform_alias' | 'exact_key' | 'alias' | 'semantic';
  reason: string;
}

export interface ResolveCandidate {
  field_key: string;
  value: FillValue | null;
}

export interface ResolveResultItem {
  field_id: string;
  status: MatchStatus;
  value?: FillValue | null;
  source?: ResolveSource | null;
  reason?: string | null;
  confidence?: 'high' | 'medium' | 'low' | null;
  requires_confirmation?: boolean;
  missing_field_key?: string | null;
  prompt_to_profile?: boolean;
  candidates?: ResolveCandidate[] | null;
}

export interface FillResolveResponse {
  schema_version: number;
  request_id: string;
  profile_revision: number;
  session_id: string;
  expires_at: string;
  results: ResolveResultItem[];
  /** P2.3：组↔记录绑定建议（待用户确认；面板可调整后二次 resolve 回传 bound_record_id） */
  group_bindings: GroupBinding[];
  warnings: string[];
}

export interface ReportItem {
  field_id: string;
  status: FillStatus;
  verified?: boolean;
  reason?: string | null;
  error_code?: string | null;
  /** P2.3：值来源（资料/派生/本次输入）；executor 只标 adhoc，其余由面板结合 resolve 结果展示 */
  source?: 'profile' | 'derived' | 'adhoc';
}

export interface ReportAck {
  session_id: string;
  stats: Record<string, number>;
}

/** 面板档案切换下拉用的档案简要信息（background 经 GET /profiles 取得） */
export interface ProfileBrief {
  id: string;
  name: string;
  is_default: boolean;
}

/** resolve 响应的 group_bindings 条目（docs/form-protocol.md §2） */
export interface GroupBinding {
  group_id: string;
  record_id: string;
  match_basis: string;
}

/** P2.3：重复组绑定下拉用的资料记录摘要（background 经 GET /profiles/{id}/records 取得） */
export interface RecordSummary {
  id: string;
  section: string;
  sort_order: number;
  /** 展示名（取 school_name/company_name 等身份字段；取不到用「区段 第n条」） */
  label: string;
  /** T20c 消除法占用判定用：记录起止日期（content_json 取不到为 null/缺省） */
  start_date?: string | null;
  end_date?: string | null;
  /** 家庭关系等本地身份校验所需摘要，不含完整记录。 */
  relation?: string | null;
}

// ---------------------------------------------------------------------------
// 消息载荷
// ---------------------------------------------------------------------------

/** AR_FILL 下发到 content script 的执行命令：只含本次确认字段的值 */
export interface FillCommand {
  session_id: string;
  /** 本地自主任务标识；停止后的迟到命令不得执行。 */
  run_id?: string;
  form_revision: string;
  /** 用户勾选（确认填写）的 field_id */
  selected: string[];
  /** 用户确认覆盖的 field_id（仅对已有值字段有意义） */
  overrides: string[];
  /** field_id → 协议值（只含 selected 字段） */
  values: Record<string, FillValue>;
  /** P2.3：missing 现场补录「仅本次」的值（field_id → 输入文本），不落资料 */
  adhoc?: Record<string, string>;
}

export interface ExtAuthState {
  connected: boolean;
  /** 令牌过期时间戳（ms），未连接为 null */
  exp: number | null;
}

export type ContentRequest =
  | { type: 'AR_PARSE_GET' } // 取缓存解析结果（无则现场解析）
  | { type: 'AR_PARSE_RUN' } // 强制重新解析
  | { type: 'AR_PARSE_SNAPSHOT' } // 只解析当前编辑态，不打开编辑或探针
  | { type: 'AR_FILL'; payload: FillCommand } // 执行填写（受控驱动 + 回读）
  | { type: 'AR_SAVE_PAGE'; run_id?: string };

/** AR_SAVE_FIELD 载荷：missing 现场补录「存到资料」（P2.3） */
export interface SaveFieldPayload {
  /** 完整字段 key（必须存在于字段目录） */
  fieldKey: string;
  /** 记录区段字段的目标记录；缺省时后端取该区段确定性默认记录 */
  recordId?: string | null;
  /** 原样写入资料的值（字符串输入） */
  value: unknown;
  saveToProfile: boolean;
}

export type BackgroundRequest =
  | ContentRequest // 经 background 转发到 content
  | { type: 'AR_CONNECT' } // 发起扩展授权
  | { type: 'AR_GET_STATE' } // 查询授权/档案状态
  | { type: 'AR_RESOLVE'; summary: ParseSummary; bindings?: Record<string, string>; sectionScope?: string | null } // 组 resolve 请求；bindings = groupId → recordId（二次 resolve）；sectionScope = 页面大项区段证据（T38 跨区段同名标签消解）
  | { type: 'AR_SAVE_FIELD'; payload: SaveFieldPayload } // 现场补录存资料（P2.3）
  | { type: 'AR_LIST_PROFILES' } // 面板档案切换：列出档案 + 当前记住的选择
  | { type: 'AR_SELECT_PROFILE'; payload: { profileId: string } } // 面板切换档案并记住
  | { type: 'AR_LIST_RECORDS' }; // T16b：空分区引导前取当前档案记录摘要（不依赖 resolve 时序）

export type BackgroundResponse =
  | { ok: true; summary: ParseSummary; items?: ReportItem[] } // AR_PARSE_*
  | { ok: true; state: ExtAuthState; profileId?: string | null } // AR_CONNECT / AR_GET_STATE
  | {
      ok: true;
      resolve: FillResolveResponse;
      profileId: string;
      /** 该档案全部资料记录摘要（重复组绑定下拉选项用） */
      records?: RecordSummary[];
    } // AR_RESOLVE
  | { ok: true; items: ReportItem[]; report?: ReportAck } // AR_FILL
  | { ok: true; revision: number } // AR_SAVE_FIELD
  | { ok: true; profiles: ProfileBrief[]; profileId: string | null } // AR_LIST_PROFILES / AR_SELECT_PROFILE
  | { ok: true; records: RecordSummary[] } // AR_LIST_RECORDS（T16b 引导前置）
  | { ok: true; saved: true } // AR_SAVE_PAGE（P4.4：自动点页面「保 存」成功）
  | { ok: false; error: string; code?: string };

export type ContentResponse =
  | { ok: true; summary: ParseSummary }
  | { ok: true; items: ReportItem[] }
  | { ok: true; saved: true }
  | { ok: false; error: string };

/** 面板侧调用：经 background 转发/处理（AR_CONNECT / AR_RESOLVE / AR_FILL / AR_GET_STATE / AR_PARSE_*） */
export function requestBackground(msg: BackgroundRequest): Promise<BackgroundResponse> {
  return new Promise((resolve) => {
    try {
      browser.runtime.sendMessage(msg, (res: unknown) => {
        const err = browser.runtime.lastError;
        if (err) {
          resolve({ ok: false, error: err.message ?? String(err) });
          return;
        }
        resolve(normalizeResponse(res));
      });
    } catch (e) {
      resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
}

/** 面板侧调用：请求解析（原有便捷封装，等价 requestBackground(AR_PARSE_*)） */
export function requestParse(run: boolean): Promise<ContentResponse> {
  return new Promise((resolve) => {
    const message: ContentRequest = run ? { type: 'AR_PARSE_RUN' } : { type: 'AR_PARSE_GET' };
    try {
      browser.runtime.sendMessage(message, (res: unknown) => {
        const err = browser.runtime.lastError;
        if (err) {
          resolve({ ok: false, error: err.message ?? String(err) });
          return;
        }
        resolve(normalizeResponse(res) as ContentResponse);
      });
    } catch (e) {
      resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
}

function normalizeResponse(res: unknown): BackgroundResponse {
  if (res && typeof res === 'object' && 'ok' in res) {
    if ((res as { ok: unknown }).ok === true) return res as BackgroundResponse;
    const code = (res as { code?: unknown }).code;
    return {
      ok: false,
      error: String((res as { error?: unknown }).error ?? '未知错误'),
      ...(typeof code === 'string' ? { code } : {}),
    };
  }
  return { ok: false, error: '响应格式不正确' };
}
