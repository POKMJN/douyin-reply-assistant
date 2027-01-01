const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')

function loadChatParts() {
  const code = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'views', 'chat.js'), 'utf8')
  const ctx = {
    S: { data: { contacts: [], automation: {}, settings: {} }, selected: '', chatFilter: 'all', memoryByName: {} },
    esc: (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtShortTime: () => '12:00',
    getContactMemorySync: () => null,
    computeBudgetSnapshot: () => ({ budgetLevel: 0 }),
    ModeResolver: { resolveEffectiveMode: () => ({ mode: 'economy' }), deriveModeCapsule: () => ({ text: '经济', toneClass: '' }) },
  }
  vm.runInNewContext(`${code}; this.parts = chatStreamParts;`, ctx)
  return ctx.parts
}

test('v2.3.4: chat stream inserts date separators and jump-to-last-contact hint when tail is >=6 outgoing messages', () => {
  const parts = loadChatParts()
  const msgs = [
    { role: 'contact', text: '你好', at: '2026-12-18T03:00:00.000Z' },
    ...Array.from({ length: 8 }, (_, i) => ({
      role: 'me',
      text: `msg-${i}`,
      at: `2026-12-${String(20 + i).padStart(2, '0')}T03:00:00.000Z`,
    })),
  ]
  const res = parts({ name: 'DemoUser', fromMe: null, preview: 'msg-7', learning: { messages: msgs } })
  assert.ok(res.jumpHtml.includes('jump-last-contact'))
  assert.ok(res.jumpHtml.includes('底部连续 8 条为我方发出'))
  assert.ok(res.jumpHtml.includes('更早有 1 条对方来信'))
  assert.ok(res.jumpHtml.includes('2026-12-18'))
  assert.ok(res.bodyHtml.includes('chat-date-sep'))
  assert.ok(res.bodyHtml.includes('2026-12-18'))
  assert.ok(res.bodyHtml.includes('2026-12-27'))
})

test('v2.3.4: main.js guards open more-menu, views.css prevents drawer shrink, train/rail/logs polish present', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'main.js'), 'utf8')
  const storeJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'state', 'store.js'), 'utf8')
  const viewsCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles', 'views.css'), 'utf8')
  const layoutCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles', 'layout.css'), 'utf8')
  const formatJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'utils', 'format.js'), 'utf8')
  const trainJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'views', 'train.js'), 'utf8')
  const memJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'components', 'memory-drawer.js'), 'utf8')
  const railJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'components', 'rail.js'), 'utf8')
  const autoCjs = fs.readFileSync(path.join(ROOT, 'electron', 'automation.cjs'), 'utf8')

  assert.ok(mainJs.includes('if (!moreMenu || !moreMenu.open)'), '菜单打开期间后台刷新不得关闭更多菜单')
  assert.ok(mainJs.includes("'jump-last-contact'"))
  assert.ok(storeJs.includes("getElementById('chat-jump-hint')"))
  assert.ok(viewsCss.includes('flex: 0 0 clamp(268px, 24vw, 336px)'))
  assert.ok(viewsCss.includes('overflow-wrap: anywhere'))
  assert.ok(viewsCss.includes('.memory-tabs-row'))
  assert.ok(memJs.includes('class="memory-tabs-row"'))
  assert.ok(trainJs.includes('white-space:nowrap;flex-shrink:0'))
  assert.ok(railJs.includes('rail-account-ico'))
  assert.ok(layoutCss.includes('.rail-account-ico'))
  for (const key of ['queue_drained', 'video_comments_captured', 'video_discovery_frames', 'burst_ingest', 'think_tag_guard_stripped', 'ai_memory_mining_skipped_glm']) {
    assert.ok(formatJs.includes(`${key}:`), `LOG_LABELS 应包含 ${key}`)
  }
  assert.ok(autoCjs.includes('isMediaPreview'), 'ingestIncomingMessages 应为漏抓的富媒体来信提供幂等兜底')
})
