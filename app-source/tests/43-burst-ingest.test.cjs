// 修复①：连发消息整段入账单测（离线 $0，stub 窗口抓取）
const { test } = require('node:test')
const assert = require('node:assert/strict')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const { DouyinService } = require('../electron/automation.cjs')
const { AiService } = require('../electron/ai-service.cjs')
const { extractAnsweredQAs, guardDraftTimeline } = require('../electron/timeline-guard.cjs')

const PROVIDER = { name: '主力', model: 'gemini-4-hydrogen', baseUrl: 'https://api.test/v1', capabilities: [] }

function makeService({ contacts = [], visibleMessages = [], captureError = null, selectReturnsNull = false, settings = {} } = {}) {
  const storage = createMemoryStorage({
    providers: [PROVIDER],
    contacts,
    settings: { showAiModelLabel: false, aiReplyDraftOnly: true, ...settings },
  })
  const ai = new AiService(storage, {
    transport: async () => ({ choices: [{ message: { content: '好呀，健健康康的真不错' } }] }),
  })
  const ds = new DouyinService({ storage, ai, partition: 'persist:test', emit: () => {} })
  ds.sent = []
  ds.selectConversation = async () => (selectReturnsNull ? null : { isDestroyed: () => false })
  ds.captureVisibleMessages = async () => {
    if (captureError) throw captureError
    return visibleMessages
  }
  ds.captureLatestIncomingMessageIdentity = async () => null
  ds.isLastMessageFromMe = async () => false
  ds.sendMessage = async (name, text, meta) => { ds.sent.push({ name, text, meta }) }
  return { ds, storage, ai }
}

const ctxOf = (contacts, over = {}) => ({
  contacts,
  canSend: () => true,
  settings: { showAiModelLabel: false, aiReplyDraftOnly: true },
  today: new Date().toISOString().slice(0, 10),
  factCandidates: [],
  topicCandidates: [],
  autoReplyOn: true,
  blacklist: new Set(),
  aiDisabledContacts: new Set(),
  ...over,
})

test('1. 连发场景：窗口内我方提问后对方连发 3 条，preview 仅最后一条 → 3 条全部入账、顺序正确、at 为今天且保留旧记录', async () => {
  const oldAt = '2026-12-09T09:00:00.000Z'
  const existingContact = {
    id: '小李',
    name: '小李',
    preview: '明天记得早点出门',
    fromMe: false,
    profile: {},
    learning: {
      messages: [
        { role: 'contact', text: '好嘞没问题', at: oldAt },
        { role: 'me', text: '今天体检咋样呀', at: oldAt },
      ],
      styleMessages: [{ role: 'contact', text: '好嘞没问题' }],
      facts: [{ text: '住在银川', source_quote: '我在银川' }],
      topicLog: [{ at: oldAt, text: '聊了体检安排' }],
      mediaLog: [{ at: oldAt, kind: 'video', summary: '旧视频摘要' }],
    },
    turn: {},
  }

  const windowMsgs = [
    { role: 'me', text: '今天体检咋样呀' },
    { role: 'contact', text: '去过了' },
    { role: 'contact', text: '健健康康' },
    { role: 'contact', text: '明天记得早点出门' },
  ]
  const incomingContact = { ...existingContact, preview: '明天记得早点出门', fromMe: false }
  const { ds, storage } = makeService({ contacts: [existingContact], visibleMessages: windowMsgs })

  ds.enqueueIncoming({ name: '小李', key: 'k-burst-3', preview: '明天记得早点出门', enqueuedAt: Date.now() })
  await ds.drainIncomingQueue(ctxOf([incomingContact]))

  const saved = storage.get().contacts.find((c) => c.name === '小李')
  assert.ok(saved, '联系人应存在')
  assert.deepEqual(
    saved.learning.messages.map((m) => `${m.role}:${m.text}`),
    [
      'contact:好嘞没问题',
      'me:今天体检咋样呀',
      'contact:去过了',
      'contact:健健康康',
      'contact:明天记得早点出门',
    ],
    '我方提问和对方连发 3 条必须全部按顺序入账',
  )

  // 旧消息保留原 at，新增消息补今天 at
  assert.equal(saved.learning.messages[0].at, oldAt, '已有旧消息保留原 at')
  assert.equal(saved.learning.messages[1].at, oldAt, '重叠的我方提问保留原 at')
  const todayLocal = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`
  for (const m of saved.learning.messages.slice(2)) {
    assert.ok(m.at, '新增条目必须带 at')
    const d = new Date(m.at)
    const msgLocal = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    assert.equal(msgLocal, todayLocal, '新增连发消息 at 必须是今天')
  }
  assert.equal(ds.hasActivityToday('小李'), true, '连发入账后 hasActivityToday 为 true')

  // 不得擦除 facts / topicLog / mediaLog，且 styleMessages 仅追加新增对方消息
  assert.equal(saved.learning.facts.length, 1)
  assert.equal(saved.learning.topicLog.length, 1)
  assert.equal(saved.learning.mediaLog.length, 1)
  assert.deepEqual(
    saved.learning.styleMessages.map((m) => m.text),
    ['好嘞没问题', '去过了', '健健康康', '明天记得早点出门'],
  )

  const burstLog = (storage.get().logs || []).find((l) => l.type === 'burst_ingest')
  assert.ok(burstLog, '应记录 burst_ingest 日志')
  assert.equal(burstLog.detail.name, '小李')
  assert.equal(burstLog.detail.addedCount, 3)
  assert.equal(burstLog.detail.contactAddedCount, 3)
})

test('2. 单条场景：对方只发 1 条时行为与现状一致（只入账 1 条，无重复）', async () => {
  const existing = {
    id: '小张',
    name: '小张',
    preview: '晚上一起吃饭吗',
    fromMe: false,
    profile: {},
    learning: {
      messages: [{ role: 'me', text: '下班了吗', at: '2026-12-10T09:00:00.000Z' }],
      facts: [],
      topicLog: [],
      mediaLog: [],
    },
    turn: {},
  }
  const visible = [
    { role: 'me', text: '下班了吗' },
    { role: 'contact', text: '晚上一起吃饭吗' },
  ]
  const { ds, storage } = makeService({ contacts: [existing], visibleMessages: visible })
  await ds.ingestIncomingMessages({ name: '小张', preview: '晚上一起吃饭吗' }, existing)

  const saved = storage.get().contacts.find((c) => c.name === '小张')
  assert.deepEqual(
    saved.learning.messages.map((m) => m.text),
    ['下班了吗', '晚上一起吃饭吗'],
  )
  const burstLog = (storage.get().logs || []).find((l) => l.type === 'burst_ingest')
  assert.equal(burstLog.detail.addedCount, 1)
  assert.equal(burstLog.detail.contactAddedCount, 1)
})

test('3. 重叠去重：preview 句同时出现在抓取结果末尾时，落盘记录里该句只出现一次', async () => {
  const existing = {
    id: '小王',
    name: '小王',
    profile: {},
    learning: {
      messages: [
        { role: 'me', text: '到家了没', at: '2026-12-10T09:00:00.000Z' },
        { role: 'contact', text: '刚进门', at: '2026-12-10T09:01:00.000Z' },
      ],
    },
  }
  const visible = [
    { role: 'me', text: '到家了没' },
    { role: 'contact', text: '刚进门' },
    { role: 'contact', text: '顺便买了杯奶茶' },
  ]
  const { ds, storage } = makeService({ contacts: [existing], visibleMessages: visible })
  await ds.ingestIncomingMessages({ name: '小王', preview: '顺便买了杯奶茶' }, existing)

  // 再次幂等合并同一批抓取结果，末尾句依然只出现一次
  await ds.ingestIncomingMessages({ name: '小王', preview: '顺便买了杯奶茶' }, existing)

  const saved = storage.get().contacts.find((c) => c.name === '小王')
  assert.equal(
    saved.learning.messages.filter((m) => m.text === '顺便买了杯奶茶').length,
    1,
    'preview 与抓取末尾重叠绝不能重复入账',
  )
  assert.equal(saved.learning.messages.filter((m) => m.text === '刚进门').length, 1)
})

test('4. 抓取失败回退：captureVisibleMessages 抛错及返回空数组各一例 → 回退 preview 入账且记 burst_ingest_fallback', async () => {
  // 4a. 抛错回退
  const c1 = { id: '甲', name: '甲', profile: {}, learning: { messages: [] } }
  const svcErr = makeService({ contacts: [c1], captureError: new Error('DOM disconnected') })
  const outErr = await svcErr.ds.ingestIncomingMessages({ name: '甲', preview: '回退消息一' }, c1)
  assert.deepEqual(outErr.learning.messages.map((m) => m.text), ['回退消息一'])
  const logErr = (svcErr.storage.get().logs || []).find((l) => l.type === 'burst_ingest_fallback')
  assert.ok(logErr, '抛错时应记 burst_ingest_fallback')
  assert.ok(logErr.message.includes('甲') && logErr.message.includes('DOM disconnected'))

  // 4b. 空数组回退
  const c2 = { id: '乙', name: '乙', profile: {}, learning: { messages: [] } }
  const svcEmpty = makeService({ contacts: [c2], visibleMessages: [] })
  const outEmpty = await svcEmpty.ds.ingestIncomingMessages({ name: '乙', preview: '回退消息二' }, c2)
  assert.deepEqual(outEmpty.learning.messages.map((m) => m.text), ['回退消息二'])
  const logEmpty = (svcEmpty.storage.get().logs || []).find((l) => l.type === 'burst_ingest_fallback')
  assert.ok(logEmpty, '空数组时应记 burst_ingest_fallback')
  assert.ok(logEmpty.message.includes('乙') && logEmpty.message.includes('empty'))
})

test('5. 问答跟踪受益：场景 1 连发入账后 extractAnsweredQAs + guardDraftTimeline 对重复追问体检结果触发 removed_answered_question', async () => {
  const existing = {
    id: '小李',
    name: '小李',
    profile: {},
    learning: {
      messages: [{ role: 'me', text: '今天体检咋样呀', at: '2026-12-10T09:00:00.000Z' }],
    },
  }
  const visible = [
    { role: 'me', text: '今天体检咋样呀' },
    { role: 'contact', text: '去过了' },
    { role: 'contact', text: '健健康康' },
  ]
  const { ds } = makeService({ contacts: [existing], visibleMessages: visible })
  const updated = await ds.ingestIncomingMessages({ name: '小李', preview: '健健康康' }, existing)

  const qas = extractAnsweredQAs(updated.learning.messages)
  assert.ok(
    qas.some((qa) => qa.question.includes('体检') && qa.answer.includes('去过了')),
    '连发整段入账后问答对必须完整关联',
  )

  const guardRes = guardDraftTimeline({
    draftText: '你今天体检去了吗？祝你每天开开心心。',
    messages: updated.learning.messages,
  })
  assert.ok(
    guardRes.actions.some((a) => a.type === 'removed_answered_question'),
    `重复追问体检必须触发 removed_answered_question，实际 actions=${JSON.stringify(guardRes.actions)}`,
  )
  assert.ok(!guardRes.text.includes('体检去了吗'))
})
