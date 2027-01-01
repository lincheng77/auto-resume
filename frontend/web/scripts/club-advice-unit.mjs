// Compile the actual editor and advice component. No browser, credentials or provider required.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileScript, parse } from '@vue/compiler-sfc'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<div id="app"></div>')
for (const name of ['window', 'document', 'SVGElement', 'HTMLElement', 'Element', 'Node']) globalThis[name] = dom.window[name]
const require = createRequire(import.meta.url)
const { createApp, h, nextTick } = require('vue')
const root = fileURLToPath(new URL('../src/', import.meta.url))
const result = await build({
  entryPoints: [path.join(root, 'views/ProfileDetail.vue')], format: 'cjs', platform: 'node',
  external: ['vue'], bundle: true, write: false,
  plugins: [{ name: 'test-editor', setup(builder) {
    builder.onResolve({ filter: /^@\/components\/CampusClubAdvice/ }, () =>
      ({ path: path.join(root, 'components/CampusClubAdvice.vue') }))
    builder.onResolve({ filter: /^(vue-router|@\/)/ }, args => ({ path: args.path, external: true }))
    builder.onLoad({ filter: /\.vue$/ }, ({ path: filename }) => {
      const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename })
      return { contents: compileScript(descriptor, { id: 'club-editor', inlineTemplate: true }).content,
        loader: 'ts', resolveDir: path.dirname(filename) }
    })
  } }],
})

const pending = { status: 'pending', ai_available: true }
const content = { 'campus.organization_name': '模拟天文协会', 'campus.content': 'PRIVATE' }
const posts = [], patches = []
let reply
const http = {
  get: async url => {
    const sections = [{ id: 'campus', repeatable: true }, { id: 'work', repeatable: true }]
    if (url === '/profiles/p1') return { data: { id: 'p1', revision: 3 } }
    if (url === '/profiles/p1/records') return { data: [
      { id: 'one', section: 'campus', content, club_review: pending },
      { id: 'two', section: 'campus', content: {}, club_review: { status: 'incomplete', ai_available: false } },
    ] }
    if (url === '/field-catalog/summary') return { data: { sections } }
    assert.match(url, /^\/field-catalog\/sections\/(work|campus)$/)
    return { data: { repeatable: true, fields: [] } }
  },
  post: async (url, body) => {
    posts.push({ url, body })
    return new Promise(resolve => { reply = category => resolve({ data: { category } }) })
  },
  patch: async (url, body) => {
    patches.push({ url, body: JSON.parse(JSON.stringify(body)) })
    return { data: { content: body.content, revision: 4, club_review: { status: 'excluded', ai_available: false } } }
  },
}
const mocks = {
  '@/api': { http, message: { success() {}, error: assert.fail }, errText: String },
  'vue-router': { useRoute: () => ({ params: { id: 'p1' }, query: { section: 'campus' } }) },
  '@/profileIo': {},
  '@/components/SchemaForm.vue': {
    props: ['model'], emits: ['change'],
    setup(props, { emit }) {
      return () => h('button', { onClick() { props.model['campus.is_club'] = true; emit('change') } }, '手动选是')
    },
  },
}
const lib = { exports: {} }
new Function('module', 'require', result.outputFiles[0].text)(lib, id => mocks[id] ?? require(id))
const app = createApp(lib.exports.default)
for (const tag of ['row', 'col', 'card', 'space', 'page-header', 'menu-item', 'popconfirm', 'empty', 'divider', 'drawer', 'spin', 'tag', 'button']) {
  app.component('a-' + tag, { inheritAttrs: false, setup(_, { slots, attrs }) {
    return () => h(tag === 'button' ? 'button' : 'div', tag === 'button' ? attrs : {},
      [slots.extra?.(), slots.default?.()])
  } })
}
app.component('a-menu', { inheritAttrs: false, emits: ['click'], setup(_, { emit }) {
  return () => ['campus','work'].map(key => h('button', { onClick: () => emit('click', { key }) }, key))
} })
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick() }
const button = text => [...document.querySelectorAll('button')].find(el => el.textContent.trim().startsWith(text))
const click = async text => {
  const el = button(text)
  assert.ok(el && !el.disabled, text + ' 不可用')
  el.click()
  await flush()
}
const text = () => document.body.textContent
app.mount('#app')
await flush()
assert.match(text(), /待确认，暂不计入/)
assert.match(text(), /缺少可汇总的内容/)
assert.equal(posts.length, 0)
await click('AI 建议')
assert.match(text(), /仅发送组织名称「模拟天文协会」/)
assert.doesNotMatch(text(), /PRIVATE/)
await click('取消')
assert.equal(posts.length, 0)
for (const category of ['unsure', 'bad-reply', 'not_club']) {
  await click('AI 建议')
  await click('发送至 DeepSeek')
  reply(category)
  await flush()
  assert.equal(patches.length, 0)
  if (category !== 'not_club') {
    assert.ok(!button('采用建议'))
    await click(category === 'unsure' ? '关闭' : '取消')
  }
}
assert.deepEqual(posts[0], { url: '/profiles/p1/records/one/club-suggestion',
  body: { confirmed_name: '模拟天文协会', consent: true, expected_revision: 3 } })
await click('采用建议')
assert.equal(patches.length, 0)
assert.match(text(), /已排除社团活动/)
await click('work')
assert.ok(button('保存全部').disabled)
await click('campus')
await click('保存全部')
assert.equal(patches.length, 1)
assert.equal(patches[0].url, '/profiles/p1/records/one')
assert.equal(patches[0].body.expected_revision, 3)
assert.equal(patches[0].body.content['campus.is_club'], false)
assert.ok(button('保存全部').disabled)
assert.ok(!button('AI 建议'))
delete content['campus.is_club']
await click('重新加载')
await click('AI 建议')
await click('发送至 DeepSeek')
await click('手动选是')
reply('not_club')
await flush()
assert.match(text(), /已标记为社团/)
assert.ok(!button('采用建议') && !button('AI 建议'))
assert.equal(patches.length, 1)
app.unmount()
dom.window.close()
console.log('Club review: deep link, consent, invalid/unsure replies, manual override, deferred save and section switch passed')
