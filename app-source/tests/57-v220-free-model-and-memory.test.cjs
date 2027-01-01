const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const { AiService, extractPremiseCoreTokens, providerCooldowns } = require('../electron/ai-service.cjs')
const {
  isLowValueFactText,
  isEchoOfMyRecentReply,
  extractMemoryFromTurn,
  formatMemoryPromptBlock,
  ContactMemoryStore,
} = require('../electron/contact-memory.cjs')

test('v2.2.0: JsonStorage.update replaces costLedger.byModel/byModule/entries on explicit reset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v220-st-'))
  try {
    const s = new JsonStorage(dir)
    s.update({
      costLedger: {
        ...s.get().costLedger,
        byModel: { 'gemini-4-hydrogen': { usd: 3.38, calls: 498 } },
        byModule: { reply: { usd: 1.2, calls: 200 } },
        entries: [{ model: 'x' }],
      },
    })
    assert.equal(Object.keys(s.get().costLedger.byModel).length, 1)
    s.update({
      costLedger: {
        ...s.get().costLedger,
        byModel: {},
        byModule: {},
        entries: [],
      },
    })
    assert.deepEqual(s.get().costLedger.byModel, {})
    assert.deepEqual(s.get().costLedger.byModule, {})
    assert.deepEqual(s.get().costLedger.entries, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.2.0: extractPremiseCoreTokens preserves 成都 instead of slicing on 都', () => {
  assert.ok(extractPremiseCoreTokens('在成都那边逛吗').includes('成都'))
  assert.ok(extractPremiseCoreTokens('喜欢在杭州那边逛吗').includes('杭州'))
})

test('v2.2.0: low-value fact filter blocks fragments, action stats, and OCR video junk', () => {
  assert.equal(isLowValueFactText('到27度'), true)
  assert.equal(isLowValueFactText('常发[续火花]'), true)
  assert.equal(isLowValueFactText('常分享视频、图集和评论'), true)
  assert.equal(isLowValueFactText('分享过图集'), true)
  assert.equal(isLowValueFactText('多次发[困][困][困]'), true)
  assert.equal(isLowValueFactText('常发[早上好]'), true)
  assert.equal(isLowValueFactText('对方分享了一个2026年度专属年报告视频，内容包含捡41块、感谢CXX和2个未知的人'), true)
  assert.equal(isLowValueFactText('喜欢喝茶'), false)
  assert.equal(isLowValueFactText('称呼：小陈'), false)
  assert.equal(isLowValueFactText('海鲜过敏'), false)
})

test('v2.2.0: isEchoOfMyRecentReply blocks role-reversed self echo from recentSummary', () => {
  const contact = {
    name: '测试好友',
    learning: {
      messages: [
        { role: 'contact', text: '最高可获得10元红包' },
        { role: 'me', text: '【AI·glm-4.7-flash】奥，那先祝你手气爆棚呀 🧧' },
      ],
    },
  }
  assert.equal(isEchoOfMyRecentReply('奥，那先祝你手气爆棚呀 🧧', contact), true)
  const patch = extractMemoryFromTurn({
    contact,
    incoming: '奥，那先祝你手气爆棚呀 🧧',
    replyText: '早呀，今天顺顺当当的',
  })
  assert.equal(patch, null)
})

test('v2.2.0: formatMemoryPromptBlock deduplicates 对方-prefixed duplicates across lists', () => {
  const block = formatMemoryPromptBlock({
    facts: [{ text: '对方喜欢喝茶', category: 'preference', at: new Date().toISOString() }],
    preferences: [{ text: '喜欢喝茶', category: 'preference', at: new Date().toISOString() }],
    mentionedEvents: [{ text: '到27度', category: 'history_event', at: new Date().toISOString() }],
  })
  assert.equal((block.match(/喜欢喝茶/g) || []).length, 1)
  assert.equal(block.includes('到27度'), false)
})

test('v2.2.0: disabled provider is skipped completely in draft() and hasProvider()', async () => {
  providerCooldowns.clear()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v220-pv-'))
  try {
    const s = new JsonStorage(dir)
    s.update({
      providers: [
        { name: 'broken-paid', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1', enabled: false },
        { name: 'free-glm', model: 'glm-4.7-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', enabled: true },
      ],
      settings: { ...s.get().settings, analysisModel: 'glm-4.7-flash', twoMessageChance: 0 },
    })
    const calledModels = []
    const ai = new AiService(s, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, body) => {
        const parsed = JSON.parse(body)
        calledModels.push(parsed.model)
        assert.deepEqual(parsed.thinking, { type: 'disabled' })
        return { choices: [{ message: { content: '我挺喜欢喝美式的，你呢呀' } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }
      },
    })
    assert.equal(ai.hasProvider(), true)
    const res = await ai.draft({
      contact: { name: '测试好友', profile: {}, learning: { messages: [] } },
      incoming: '我平时最喜欢喝冰美式了，对花生过敏',
    })
    assert.equal(res.ok, true)
    assert.deepEqual(calledModels, ['glm-4.7-flash'])
    // Local rule memory should still capture explicit preference & allergy in free GLM mode!
    const mem = new ContactMemoryStore({ storage: s, memoryDir: path.join(dir, 'mem') }).read({ name: '测试好友' })
    assert.ok(mem.preferences.some((p) => p.text.includes('冰美式')))
    assert.ok(mem.preferences.some((p) => p.text.includes('花生过敏') && p.category === 'taboo'))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
