// 扩展授权流程（docs/form-protocol.md §8）：
// 1) background 生成 state + PKCE verifier(S256 challenge)
// 2) POST /auth/ext/start（匿名，未登录也可发起；批准时才在服务端绑定用户）
// 3) 普通新标签页打开管理站 /extension-auth：未登录先登录（页内回跳），再点「批准连接」
// 4) 授权页重定向到 chrome.identity.getRedirectURL()（一次性 code 随 URL 回传）；
//    background 用 tabs.onUpdated 捕获回调 URL，随后自动关闭该标签页
// 5) POST /auth/ext/token（code + verifier）换扩展令牌
// 令牌只存 background 的 chrome.storage.local；content script 永远拿不到。
// 红线：长期令牌绝不出现在 URL（回调里只有一次性 code，60 秒有效）。

import { browser } from 'wxt/browser';
import { request } from './client';
import { WEB_ORIGIN } from './config';

const STORAGE_KEY = 'auth';
const PENDING_KEY = 'auth_pending';

interface StoredAuth {
  userId: string;
  token: string;
  /** 过期时间戳（ms） */
  exp: number;
}

interface PendingAuth {
  authorizationId: string;
  state: string;
  verifier: string;
}

export interface ExtAuthState {
  connected: boolean;
  /** 令牌过期时间戳（ms），未连接为 null */
  exp: number | null;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

async function startAuthorization(): Promise<PendingAuth> {
  const state = randomHex(16);
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = await pkceChallenge(verifier);
  const { authorization_id } = await request<{ authorization_id: string }>('/auth/ext/start', {
    method: 'POST',
    body: { state, code_challenge: challenge },
  });
  return { authorizationId: authorization_id, state, verifier };
}

/**
 * 打开管理站授权页（普通标签页，非 launchWebAuthFlow 弹窗）并等待回调。
 * 用户在标签页里完成登录与「批准连接」；页面重定向到扩展回调域时，
 * background 通过 tabs.onUpdated 捕获回调 URL 中的 code，并自动关闭该标签页。
 * URL 可见性依赖 host_permissions 中的 https://*.chromiumapp.org/*（仅授权回调域）。
 */
async function waitForCode(pending: PendingAuth): Promise<string> {
  const redirectURL = browser.identity.getRedirectURL(); // https://<ext-id>.chromiumapp.org/
  // redirect_uri 一并传给授权页：页面批准后重定向回扩展回调；没有 redirect_uri 时页面展示手动复制
  const url =
    `${WEB_ORIGIN}/extension-auth?id=${encodeURIComponent(pending.authorizationId)}` +
    `&state=${encodeURIComponent(pending.state)}` +
    `&redirect_uri=${encodeURIComponent(redirectURL)}`;
  const tab = await browser.tabs.create({ url, active: true });
  const tabId = tab.id;
  if (tabId === undefined) throw new Error('授权标签页创建失败');

  const cleanup = (): void => {
    clearTimeout(timer);
    browser.tabs.onUpdated.removeListener(onUpdated);
    browser.tabs.onRemoved.removeListener(onRemoved);
    void browser.tabs.remove(tabId).catch(() => {}); // 回调页对用户已无用，收尾关闭
  };
  const onUpdated = (
    id: number,
    info: { url?: string },
  ): void => {
    if (id !== tabId || !info.url?.startsWith(redirectURL)) return;
    const u = new URL(info.url);
    const code = u.searchParams.get('code');
    const state = u.searchParams.get('state');
    cleanup();
    if (!code) rejectFn(new Error('回调缺少授权码'));
    else if (state !== pending.state) rejectFn(new Error('state 校验失败，已中止（防 CSRF）'));
    else resolveFn(code);
  };
  const onRemoved = (id: number): void => {
    if (id !== tabId) return;
    cleanup();
    rejectFn(new Error('授权页已关闭，未完成批准'));
  };

  let resolveFn!: (code: string) => void;
  let rejectFn!: (err: Error) => void;
  let timer!: ReturnType<typeof setTimeout>;
  const promise = new Promise<string>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
    // 与服务端 AUTH_TTL_SECONDS(15min) 对齐：超时后授权请求在服务端也已过期
    timer = setTimeout(() => {
      cleanup();
      rejectFn(new Error('授权超时（15 分钟），请重新点击连接'));
    }, 15 * 60 * 1000);
  });
  browser.tabs.onUpdated.addListener(onUpdated);
  browser.tabs.onRemoved.addListener(onRemoved);
  return promise;
}

/** 完整连接流程。成功后令牌落入 chrome.storage.local。 */
export async function connect(): Promise<ExtAuthState> {
  const pending = await startAuthorization();
  await browser.storage.local.set({ [PENDING_KEY]: pending });
  try {
    const code = await waitForCode(pending);
    const { token, expires_in, user_id } = await request<{ token: string; expires_in: number; user_id: string }>('/auth/ext/token', {
      method: 'POST',
      body: {
        authorization_id: pending.authorizationId,
        code,
        code_verifier: pending.verifier,
      },
    });
    if (!user_id) throw new Error('请更新资料中心服务后重新授权');
    const previous = (await browser.storage.local.get(STORAGE_KEY))[STORAGE_KEY] as StoredAuth | undefined;
    const auth: StoredAuth = { token, exp: Date.now() + expires_in * 1000, userId: user_id };
    await browser.storage.local.set({
      [STORAGE_KEY]: auth, ...(previous?.userId === user_id ? {} : { profile_id: null }),
    });
    return { connected: true, exp: auth.exp };
  } finally {
    await browser.storage.local.remove(PENDING_KEY);
  }
}

/** 读取有效令牌；过期/缺失返回 null（面板据此提示重新连接）。 */
export async function getToken(): Promise<string | null> {
  const store = await browser.storage.local.get(STORAGE_KEY);
  const auth = store[STORAGE_KEY] as StoredAuth | undefined;
  if (!auth || !auth.token || typeof auth.exp !== 'number') return null;
  if (Date.now() >= auth.exp) return null; // 过期 → 面板提示重新连接
  return auth.token;
}

export async function getState(): Promise<ExtAuthState> {
  const store = await browser.storage.local.get(STORAGE_KEY);
  const auth = store[STORAGE_KEY] as StoredAuth | undefined;
  if (!auth || !auth.token || Date.now() >= auth.exp) return { connected: false, exp: null };
  return { connected: true, exp: auth.exp };
}
