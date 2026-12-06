'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const { DouyinService } = require('../electron/automation.cjs')
const { AiService } = require('../electron/ai-service.cjs')

function makeService({ providers, transport, sendImpl, settings = {} } = {}) {
  const storage = createMemoryStorage({
    providers: providers || [{ name: '主力', model: 'gemini-3.8-flash', baseUrl: 'https://mock.local/v1', capabilities: [] }],
    contacts: [{ id: '群聊测试', name: '群聊测试', preview: '旧消息', learning: { messages: [] }, turn: {} }],
    settings: {
      aiReplyDraftOnly: false,
      showAiModelLabel: false,
      twoMessageChance: 0,
      longTermMemory: false,
      ...settings,
    },
  })
  const ai = new AiService(storage, {
    transport: transport || (async () => ({ choices: [{ message: { content: '[不回复]' } }] })),
  })
  const ds = new DouyinService({ storage, ai, partition: 'persist:test-retry', emit: () => {} })
  ds.selectConversation = async () => null
  ds.captureVisibleMessages = async () => []
  ds.captureLatestIncomingMessageIdentity = async () => null
  ds.isLastMessageFromMe = async () => false
  ds.sendMessage = sendImpl || (async () => ({ ok: true }))
  return { ds, storage, ai }
}

const makeCtx = (contacts) => ({
  contacts,
  canSend: () => true,
  settings: { showAiModelLabel: false, aiReplyDraftOnly: false, longTermMemory: false },
  today: '2026-12-06',
  factCandidates: [],
  topicCandidates: [],
  autoReplyOn: true,
  blacklist: new Set(),
  aiDisabledContacts: new Set(),
})

test('36.1 ai_empty 重试风暴防护：恒返回空/[不回复] 最多调模型 4 次，退避 60s→120s→240s，第 4 次出队并记 ai_empty_giveup 且 backlog 归零', async () => {
  let aiCalls = 0
  const { ds, storage } = makeService()
  ds.ai.draft = async () => {
    aiCalls += 1
    return { ok: true, text: '', labeledText: '', skipped: true, model: 'gemini-3.8-flash', provider: '主力' }
  }

  const contact = { id: '小白', name: '小白', preview: '哈哈这啥呀', fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  ds.lastSeen.set('小白', '旧消息')
  await ds.collectIncoming([contact], makeCtx([contact]))
  assert.equal(ds.incomingQueueMap().size, 1, '新消息应先入队')

  // 模拟最早一条已等待 6 分钟，触发 backlog 观测能力
  ds.incomingQueueMap().get('小白').enqueuedAt = Date.now() - 6 * 60 * 1000

  const delays = []
  for (let round = 1; round <= 6; round += 1) {
    const queued = ds.incomingQueueMap().get('小白')
    if (queued) queued.deferUntil = 0
    const beforeCall = Date.now()
    await ds.drainIncomingQueue(makeCtx([contact]))
    const afterQueued = ds.incomingQueueMap().get('小白')
    if (afterQueued && afterQueued.deferUntil) {
      delays.push(afterQueued.deferUntil - beforeCall)
    }
  }

  assert.equal(aiCalls, 4, `同一消息最多调用 4 次（首次+3次重试），实际 ${aiCalls}`)
  assert.equal(ds.incomingQueueMap().size, 0, '超限后必须消费出队，backlog 归零')
  assert.equal(delays.length, 3, '应有 3 次退避等待')
  assert.ok(delays[0] >= 55_000 && delays[0] <= 65_000, `第 1 次退避应约 60s，实际 ${delays[0]}ms`)
  assert.ok(delays[1] >= 115_000 && delays[1] <= 125_000, `第 2 次退避应约 120s，实际 ${delays[1]}ms`)
  assert.ok(delays[2] >= 235_000 && delays[2] <= 245_000, `第 3 次退避应约 240s，实际 ${delays[2]}ms`)

  const logs = storage.get().logs || []
  assert.ok(logs.some((l) => l.type === 'queue_backlog'), '积压期间应保留 queue_backlog 告警')
  const giveupLog = logs.find((l) => l.type === 'ai_empty_giveup')
  assert.ok(giveupLog, '日志必须包含 ai_empty_giveup')
  assert.equal(giveupLog.detail.contact, '小白')
  assert.ok(giveupLog.detail.key, 'giveup 日志必须包含消息 key')
  assert.equal(giveupLog.detail.attempts, 4)

  // 下一轮重新 collectIncoming 也不得再把同一 key 入队（已标记 consumed）
  await ds.collectIncoming([contact], makeCtx([contact]))
  assert.equal(ds.incomingQueueMap().size, 0, 'giveup 消费后同 key 不再反复入队')
})

test('36.2 send_error 上限与退避递增：恒失败发送重试 3 次后出队且退避 60s→120s→240s', async () => {
  let sendAttempts = 0
  const { ds, storage } = makeService({
    sendImpl: async () => {
      sendAttempts += 1
      throw new Error('网络超时')
    },
  })
  ds.ai.draft = async () => ({ ok: true, text: '在的', labeledText: '在的', model: 'gemini-3.8-flash', provider: '主力' })

  const contact = { id: '阿强', name: '阿强', preview: '在吗', fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  ds.lastSeen.set('阿强', '昨天')
  await ds.collectIncoming([contact], makeCtx([contact]))
  assert.equal(ds.incomingQueueMap().size, 1)

  const delays = []
  for (let round = 1; round <= 5; round += 1) {
    const queued = ds.incomingQueueMap().get('阿强')
    if (queued) queued.deferUntil = 0
    const beforeCall = Date.now()
    await ds.drainIncomingQueue(makeCtx([contact]))
    const afterQueued = ds.incomingQueueMap().get('阿强')
    if (afterQueued && afterQueued.deferUntil) {
      delays.push(afterQueued.deferUntil - beforeCall)
    }
  }

  assert.equal(sendAttempts, 4, `首次+3次重试共 4 次发送尝试，实际 ${sendAttempts}`)
  assert.equal(ds.incomingQueueMap().size, 0, 'send_error 达到上限后必须出队')
  assert.equal(delays.length, 3, '应有 3 次递增退避')
  assert.ok(delays[0] >= 55_000 && delays[0] <= 65_000, `第 1 次退避应约 60s，实际 ${delays[0]}ms`)
  assert.ok(delays[1] >= 115_000 && delays[1] <= 125_000, `第 2 次退避应约 120s，实际 ${delays[1]}ms`)
  assert.ok(delays[2] >= 235_000 && delays[2] <= 245_000, `第 3 次退避应约 240s，实际 ${delays[2]}ms`)

  const giveupLog = (storage.get().logs || []).find((l) => l.type === 'send_error_giveup')
  assert.ok(giveupLog, '日志应记录 send_error_giveup')
  assert.equal(giveupLog.detail.contact, '阿强')
  assert.equal(giveupLog.detail.retries, 3)
})

test('36.3 ai_unavailable 上限与退避：无可用模型不再每分钟无限重试，3 次重试后放弃出队', async () => {
  const { ds, storage } = makeService({ providers: [] })
  const contact = { id: '小美', name: '小美', preview: '吃饭没', fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  ds.lastSeen.set('小美', '早')
  await ds.collectIncoming([contact], makeCtx([contact]))

  const delays = []
  for (let round = 1; round <= 5; round += 1) {
    const queued = ds.incomingQueueMap().get('小美')
    if (queued) queued.deferUntil = 0
    const beforeCall = Date.now()
    await ds.drainIncomingQueue(makeCtx([contact]))
    const afterQueued = ds.incomingQueueMap().get('小美')
    if (afterQueued && afterQueued.deferUntil) {
      delays.push(afterQueued.deferUntil - beforeCall)
    }
  }

  assert.equal(ds.incomingQueueMap().size, 0, 'ai_unavailable 超限后必须出队')
  assert.equal(delays.length, 3)
  assert.ok(delays[1] > delays[0] && delays[2] > delays[1], '退避间隔应严格递增')
  const giveupLog = (storage.get().logs || []).find((l) => l.type === 'ai_unavailable_giveup')
  assert.ok(giveupLog, '日志应记录 ai_unavailable_giveup')
})
