// 用真实 HTTP 响应拦截器与 Vue Router 解码回跳。仅替换浏览器导航和 HTTP 传输。
import assert from 'node:assert/strict';
import { createMemoryHistory, createRouter } from 'vue-router';
import { http } from '../src/api.ts';

const router = createRouter({
  history: createMemoryHistory(),
  routes: ['/login', '/extension-auth', '/profiles'].map(path => ({path, component: {}})),
});
const origin = 'http://localhost:8321';
const callback = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/';
const intent = '/extension-auth?id=synthetic-42&state=state%2Bvalue%26other%3D1&redirect_uri=' + encodeURIComponent(callback);

async function rejectedRequest(page, path, status, method = 'get') {
  const navigations = [];
  const url = new URL(page, origin);
  const navigate = value => navigations.push(new URL(value, url));
  const responseError = Object.assign(new Error('synthetic'), {response: {status}});
  globalThis.location = {
    pathname: url.pathname, search: url.search, hash: url.hash,
    get href() { return url.href; }, set href(value) { navigate(value); },
    replace: navigate, assign: navigate,
  };
  try {
    await assert.rejects(http.request({url: path, method, adapter: async () => { throw responseError; }}),
      e => e === responseError);
  } finally {
    delete globalThis.location;
  }
  return navigations;
}

// 首次进入时未登录、已显示账号但点击批准时会话失效，两者都必须回到同一次授权。
for (const [path, method] of [['/auth/me','get'], ['/auth/ext/approve','post']]) {
  const redirects = await rejectedRequest(intent, path, 401, method);
  assert.equal(redirects.length, 1);
  const [to] = redirects;
  assert.equal(to.origin, origin);
  const login = router.resolve(to.pathname + to.search);
  assert.equal(login.path, '/login');
  assert.equal(login.query.redirect, intent, path + ' 发生 401 后应保留授权页和完整查询参数');
  const returned = router.resolve(login.query.redirect);
  assert.equal(returned.path, '/extension-auth');
  assert.deepEqual(returned.query, {id:'synthetic-42', state:'state+value&other=1', redirect_uri:callback});
  assert.deepEqual(await rejectedRequest(login.fullPath, '/auth/login', 401, 'post'), [], '登录失败应停在当前页');
}
for (const status of [403, 409, 500]) {
  assert.deepEqual(await rejectedRequest(intent, '/auth/ext/approve', status, 'post'), [], '其他错误应交给授权页处理');
}
const ordinary = await rejectedRequest('/profiles','/profiles',401);
assert.equal(ordinary.length, 1);
assert.equal(ordinary[0].pathname, '/login');
assert.equal(ordinary[0].searchParams.has('state'),false);
console.log('PASS: 授权页登录回跳、重复登录、批准时会话失效、非 401 与普通页面');

const campus = '/profiles/profile-42?section=campus'
const [loginForCampus] = await rejectedRequest(campus, '/auth/me', 401)
assert.equal(loginForCampus.searchParams.get('redirect'), campus)
assert.equal((await rejectedRequest('/profiles', '/auth/me', 401))[0].search, '')
