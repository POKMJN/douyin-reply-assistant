const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')

function loadChatFns() {
  const code = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'views', 'chat.js'), 'utf8')
  const ctx = {
    S: { data: { contacts: [], automation: {}, settings: {} }, selected: '', chatFilter: 'all', memoryByName: {} },
    esc: (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtShortTime: () => '12:00',
    getContactMemorySync: () => null,
    computeBudgetSnapshot: () => ({ budgetLevel: 0 }),
    ModeResolver: { resolveEffectiveMode: () => ({ mode: 'economy' }), deriveModeCapsule: () => ({ text: '经济', toneClass: '' }) },
  }
  vm.runInNewContext(
    `${code}; this.classify = classifyChatMediaMessage; this.renderBody = renderChatBubbleBodyHtml; this.previewHint = formatLatestPreviewHint; this.parts = chatStreamParts;`,
    ctx,
  )
  return ctx
}

test('v2.3.3: classifyChatMediaMessage renders cards for video/sticker/image/voice/product without misclassifying prose', () => {
  const { classify, renderBody } = loadChatFns()

  assert.equal(classify({ text: '分享[视频]' }).kind, 'video')
  assert.equal(classify({ text: '[视频]' }).kind, 'video')
  assert.equal(classify({ text: '[表情]' }).kind, 'sticker')
  assert.equal(classify({ text: '[早上好]' }).kind, 'sticker')
  assert.equal(classify({ text: '[嗨]' }).kind, 'sticker')
  assert.equal(classify({ text: '[图片]' }).kind, 'image')
  assert.equal(classify({ text: '[语音]' }).kind, 'voice')
  assert.equal(classify({ text: '分享[商品]: 测试商品' }).kind, 'share')
  assert.equal(classify({ text: '' }).kind, 'media')

  // 普通聊天文本与句内表情词不得误判为媒体卡片
  assert.equal(classify({ text: '看你之前转过趣味视频，挺有意思' }), null)
  assert.equal(classify({ text: '你到底是人机还是真人[捂脸]' }), null)

  const videoHtml = renderBody({ text: '分享[视频]' })
  assert.ok(videoHtml.includes('msg-media-card is-video'))
  assert.ok(videoHtml.includes('🎬 视频'))

  const stickerHtml = renderBody({ text: '[早上好]' })
  assert.ok(stickerHtml.includes('msg-media-card is-sticker'))
  assert.ok(stickerHtml.includes('早上好'))
})

test('v2.3.3: formatLatestPreviewHint resolves fromMe === null against last stored message', () => {
  const { previewHint } = loadChatFns()
  assert.equal(
    previewHint({ fromMe: null, preview: '元旦快乐呀！🎉', learning: { messages: [{ role: 'me', text: '元旦快乐呀！🎉' }] } }),
    '我方最近：元旦快乐呀！🎉',
  )
  assert.equal(
    previewHint({ fromMe: null, preview: '分享[视频]', learning: { messages: [] } }),
    '最近消息：分享[视频]',
  )
  assert.equal(
    previewHint({ fromMe: false, preview: '嗨', learning: { messages: [] } }),
    '对方最近：嗨',
  )
})

test('v2.3.3: empty learning.messages falls back to preview media card instead of blank stream', () => {
  const { parts } = loadChatFns()
  const p = parts({ name: 'DemoUser', fromMe: null, preview: '分享[视频]', sentAt: '2027-01-01T00:00:00.000Z', learning: { messages: [] } })
  assert.ok(p.bodyHtml.includes('msg-media-card is-video'))
  assert.ok(p.bodyHtml.includes('最新摘要'))
})

test('v2.3.3: automation scrapes rich media containers and views.css fixes contact preview overflow', () => {
  const autoCjs = fs.readFileSync(path.join(ROOT, 'electron', 'automation.cjs'), 'utf8')
  const viewsCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles', 'views.css'), 'utf8')
  assert.ok(autoCjs.includes('classifyDomMediaPlaceholder'))
  assert.ok(autoCjs.includes("return '分享[视频]'"))
  assert.ok(autoCjs.includes("return '[表情]'"))
  assert.ok(viewsCss.includes('.contact-item .ci-preview { display: block; width: 100%;'))
  assert.ok(viewsCss.includes('.msg-media-card'))
})
