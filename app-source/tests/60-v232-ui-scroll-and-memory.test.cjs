const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')

test('v2.3.2: incremental chat stream patch skips identical sig, pins bottom, preserves manual scroll-up', () => {
  const storeCode = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'state', 'store.js'), 'utf8')
  const makeEl = (id, { scrollTop = 0, scrollHeight = 500, clientHeight = 200 } = {}) => ({
    id,
    innerHTML: '',
    scrollTop,
    scrollHeight,
    clientHeight,
  })
  let barEl = makeEl('chat-stream-bar')
  let streamEl = makeEl('chat-stream', { scrollTop: 0, scrollHeight: 500, clientHeight: 200 })
  let currentParts = { scope: 'Alice|all', sig: 'sig1', barHtml: '<b>bar1</b>', bodyHtml: '<p>m1</p>' }

  const ctx = {
    document: {
      getElementById: (id) => (id === 'chat-stream-bar' ? barEl : id === 'chat-stream' ? streamEl : null),
      querySelectorAll: () => [],
      documentElement: { dataset: {} },
    },
    window: { innerWidth: 1280, matchMedia: () => ({ matches: false }) },
    localStorage: { setItem() {} },
    UiHelpers: {},
    chatStreamParts: () => currentParts,
  }
  vm.runInNewContext(`${storeCode}; this.S = S; this.patch = patchChatStreamIncremental;`, ctx)

  // 1. 首次切入联系人：写入内容并自动滚到底部
  assert.equal(ctx.patch({ name: 'Alice' }), true)
  assert.equal(barEl.innerHTML, '<b>bar1</b>')
  assert.equal(streamEl.innerHTML, '<p>m1</p>')
  assert.equal(streamEl.scrollTop, 500)
  assert.equal(ctx.S.chatPinnedToBottom, true)

  // 2. 签名未变化（后台刷新）：绝不触碰 DOM，也不重置用户滚动位置
  barEl.innerHTML = 'SENTINEL_BAR'
  streamEl.innerHTML = 'SENTINEL_STREAM'
  streamEl.scrollTop = 120
  ctx.S.chatPinnedToBottom = false
  assert.equal(ctx.patch({ name: 'Alice' }), false)
  assert.equal(barEl.innerHTML, 'SENTINEL_BAR')
  assert.equal(streamEl.innerHTML, 'SENTINEL_STREAM')
  assert.equal(streamEl.scrollTop, 120)

  // 3. 用户上翻阅读历史期间有新消息：保留相对阅读位置，不跳回顶部也不强制甩到底部
  currentParts = { scope: 'Alice|all', sig: 'sig2', barHtml: '<b>bar2</b>', bodyHtml: '<p>m1</p><p>m2</p>' }
  assert.equal(ctx.patch({ name: 'Alice' }), true)
  assert.equal(streamEl.innerHTML, '<p>m1</p><p>m2</p>')
  assert.equal(streamEl.scrollTop, 120)

  // 4. 用户贴底时有新消息：自动滚到底部展示最新消息
  streamEl.scrollTop = 300 // 500 - 300 - 200 = 0 (at bottom)
  ctx.S.chatPinnedToBottom = true
  currentParts = { scope: 'Alice|all', sig: 'sig3', barHtml: '<b>bar3</b>', bodyHtml: '<p>m1</p><p>m2</p><p>m3</p>' }
  assert.equal(ctx.patch({ name: 'Alice' }), true)
  assert.equal(streamEl.scrollTop, 500)
})

test('v2.3.2: responsive chat layout removes 460px cap, declutters header with more-menu, and uses 30s discovery cleanup', () => {
  const layoutCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles', 'layout.css'), 'utf8')
  const viewsCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles', 'views.css'), 'utf8')
  const compCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles', 'components.css'), 'utf8')
  const chatJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'views', 'chat.js'), 'utf8')
  const autoCjs = fs.readFileSync(path.join(ROOT, 'electron', 'automation.cjs'), 'utf8')

  assert.ok(layoutCss.includes('.view.is-chat'))
  assert.ok(!viewsCss.includes('max-height: 460px'), '不得保留固定 460px 上限导致窗口拉高后大块留白')
  assert.ok(viewsCss.includes('max-height: none'))
  assert.ok(viewsCss.includes('clamp(168px, 19vw, 250px)'))
  assert.ok(viewsCss.includes('clamp(236px, 23vw, 330px)'))
  assert.ok(compCss.includes('.more-menu-pop'))
  assert.ok(chatJs.includes('class="more-menu"'))
  assert.ok(chatJs.includes('class="seg chat-filter-seg"'))
  assert.ok(autoCjs.includes('}, 30 * 1000)'), '发现窗口空闲销毁超时应缩短至 30s')
})
