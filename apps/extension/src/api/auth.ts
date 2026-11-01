// 扩展授权流程（docs/architecture.md §4.2）：
// 1) background 生成 state + PKCE verifier(S256 challenge)
// 2) POST /auth/ext/start（带 web 会话 Cookie，用户已在管理站登录）
// 3) browser.identity.launchWebAuthFlow 打开管理站 /extension-auth，用户批准
// 4) 授权页重定向到 chrome.identity.getRedirectURL()，回调 URL 带 code
// 5) POST /auth/ext/token（code + verifier）换扩展令牌
// 令牌只存 background 的 chrome.storage.local；content script 永远拿不到。
// 红线：长期令牌绝不出现在 URL（回调里只有一次性 code，60 秒有效）。

import { browser } from 'wxt/browser';
import { request } from './client';
import { WEB_ORIGIN } from './config';

const STORAGE_KEY = 'auth';
const PENDING_KEY = 'auth_pending';

interface StoredAuth {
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

/** 打开管理站授权页并等待回调（回调 URL 带 code）。 */
async function waitForCode(pending: PendingAuth): Promise<string> {
  const redirectURL = browser.identity.getRedirectURL(); // https://<ext-id>.chromiumapp.org/
  // redirect_uri 一并传给授权页：页面批准后重定向回扩展回调；没有 redirect_uri 时页面展示手动复制
  const url =
    `${WEB_ORIGIN}/extension-auth?id=${encodeURIComponent(pending.authorizationId)}` +
    `&state=${encodeURIComponent(pending.state)}` +
    `&redirect_uri=${encodeURIComponent(redirectURL)}`;
  const callback = await browser.identity.launchWebAuthFlow({ url, interactive: true });
  if (!callback) throw new Error('授权窗口被关闭');
  const u = new URL(callback);
  const code = u.searchParams.get('code');
  const state = u.searchParams.get('state');
  if (!code) throw new Error('回调缺少授权码');
  if (state !== pending.state) throw new Error('state 校验失败，已中止（防 CSRF）');
  return code;
}

/** 完整连接流程。成功后令牌落入 chrome.storage.local。 */
export async function connect(): Promise<ExtAuthState> {
  const pending = await startAuthorization();
  await browser.storage.local.set({ [PENDING_KEY]: pending });
  try {
    const code = await waitForCode(pending);
    const { token, expires_in } = await request<{ token: string; expires_in: number }>('/auth/ext/token', {
      method: 'POST',
      body: {
        authorization_id: pending.authorizationId,
        code,
        code_verifier: pending.verifier,
      },
    });
    const auth: StoredAuth = { token, exp: Date.now() + expires_in * 1000 };
    await browser.storage.local.set({ [STORAGE_KEY]: auth });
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
