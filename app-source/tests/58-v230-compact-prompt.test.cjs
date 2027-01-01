const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const {
  AiService,
  buildChatPrompt,
  buildCompactChatPrompt,
  shouldUseCompactPrompt,
  providerCooldowns,
} = require('../electron/ai-service.cjs')

test('v2.3.0: compact prompt is far shorter than full prompt and keeps core guardrails', () => {
  const contact = { name: '测试好友', profile: { relationship: '朋友', examples: ['行呀'] }, learning: { messages: [] } }
  const now = new Date('2027-01-01T14:00:00+08:00').getTime()
  const full = buildChatPrompt(contact, '早上好呀', [], { now, memoryBlock: '【联系人本地记忆】\n- 喜好：喜欢喝乌龙茶', promptProfile: 'full' })
  const compact = buildCompactChatPrompt(contact, '早上好呀', { now, memoryBlock: '【联系人本地记忆】\n- 喜好：喜欢喝乌龙茶' })
  assert.ok(compact.length < full.length * 0.4, `compact (${compact.length}) should be <40% of full (${full.length})`)
  assert.ok(compact.includes('2027') && compact.includes('14:00'))
  assert.ok(compact.includes('禁止客服腔'))
  assert.ok(compact.includes('上次说的'))
  assert.ok(compact.includes('<think>'))
  assert.ok(compact.includes('乌龙茶'))
})

test('v2.3.0: compact prompt enforces no-joke / no-emoji guardrail on moodLow', () => {
  const contact = { name: '测试好友', profile: { relationship: '朋友' }, learning: { messages: [] } }
  const compact = buildCompactChatPrompt(contact, '心情很差', { moodLow: true })
  assert.ok(compact.includes('不开玩笑') && compact.includes('不用emoji'))
})

test('v2.3.0: shouldUseCompactPrompt auto-selects compact for GLM and respects explicit overrides', () => {
  assert.equal(shouldUseCompactPrompt({}, 'glm-4.6v-flash'), true)
  assert.equal(shouldUseCompactPrompt({}, 'glm-4.7-flash'), true)
  assert.equal(shouldUseCompactPrompt({}, 'gemini-4-hydrogen'), false)
  assert.equal(shouldUseCompactPrompt({ promptProfile: 'full' }, 'glm-4.6v-flash'), false)
  assert.equal(shouldUseCompactPrompt({ promptProfile: 'compact' }, 'gemini-4-hydrogen'), true)
})

test('v2.3.0: draft() automatically uses compact prompt when primary active model is free GLM', async () => {
  providerCooldowns.clear()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v230-'))
  try {
    const s = new JsonStorage(dir)
    s.update({
      providers: [
        { name: 'free-glm', model: 'glm-4.6v-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', enabled: true },
      ],
      settings: { ...s.get().settings, analysisModel: 'glm-4.7-flash', twoMessageChance: 0 },
    })
    let sysPrompt = ''
    const ai = new AiService(s, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, body) => {
        const parsed = JSON.parse(body)
        sysPrompt = parsed.messages[0].content
        return { choices: [{ message: { content: '刚忙完呀，你那边咋样' } }], usage: { prompt_tokens: 300, completion_tokens: 10, total_tokens: 310 } }
      },
    })
    const res = await ai.draft({ contact: { name: '测试好友', profile: {}, learning: { messages: [] } }, incoming: '在干嘛' })
    assert.equal(res.ok, true)
    assert.ok(sysPrompt.length < 1000, `expected compact prompt <1000 chars, got ${sysPrompt.length}`)
    assert.equal(sysPrompt.includes('<tone_and_examples>'), false)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
