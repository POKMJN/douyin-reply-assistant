// 缺陷 A 修复单测：burst_ingest 幂等去重（含生产 4 次事故形态）与存量污染块清理纯函数（离线 $0）
const { test } = require('node:test')
const assert = require('node:assert/strict')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const {
  DouyinService,
  mergeMessageHistory,
  diffVisibleMessageHistory,
  cleanBurstDuplicateBlocks,
} = require('../electron/automation.cjs')
const { AiService } = require('../electron/ai-service.cjs')

const PROVIDER = { name: '主力', model: 'gemini-4-hydrogen', baseUrl: 'https://api.test/v1', capabilities: [] }

function makeService({ contacts = [], visibleMessages = [] } = {}) {
  const storage = createMemoryStorage({
    providers: [PROVIDER],
    contacts,
    settings: { showAiModelLabel: false, aiReplyDraftOnly: true },
  })
  const ai = new AiService(storage, {
    transport: async () => ({ choices: [{ message: { content: '好呀' } }] }),
  })
  const ds = new DouyinService({ storage, ai, partition: 'persist:test', emit: () => {} })
  ds.selectConversation = async () => ({ isDestroyed: () => false })
  ds.captureVisibleMessages = async () => visibleMessages
  return { ds, storage, ai }
}

test('1. 生产事故形态：旧历史含 contact 占位与 me 消息、旧尾为新续火花、可见窗口为 me-only 子序列 + 1 条新 contact 预览 → 只追加新 contact', async () => {
  const tOld1 = '2026-12-09T01:00:00.000Z'
  const tOld2 = '2026-12-09T09:00:00.000Z'
  const tOldSpark = '2026-12-10T00:05:00.000Z'
  const existing = {
    id: '测试联系人E',
    name: '测试联系人E',
    profile: {},
    learning: {
      messages: [
        { role: 'contact', text: '[续火花]', at: tOld1 },
        { role: 'me', text: '早呀，今天顺顺当当的', at: tOld1 },
        { role: 'contact', text: '[早上好]', at: tOld1 },
        { role: 'me', text: '下午忙完记得歇会儿', at: tOld2 },
        { role: 'contact', text: '分享[视频]', at: tOld2 },
        { role: 'me', text: '哈哈这个也太逗了', at: tOld2 },
        { role: 'me', text: '早呀，今天也要元气满满', at: tOldSpark },
      ],
      styleMessages: [
        { role: 'me', text: '早呀，今天顺顺当当的' },
      ],
    },
  }

  // case 1a: 纯 me-only 子序列（抓取省略了 contact 占位，且旧尾是更晚的续火花）→ addedCount=0，零重复，不刷旧 at
  const meOnlyVisible = [
    { role: 'me', text: '早呀，今天顺顺当当的' },
    { role: 'me', text: '下午忙完记得歇会儿' },
    { role: 'me', text: '哈哈这个也太逗了' },
  ]
  const svc0 = makeService({ contacts: [structuredClone(existing)], visibleMessages: meOnlyVisible })
  await svc0.ds.ingestIncomingMessages({ name: '测试联系人E', preview: '新预览' }, existing)
  const saved0 = svc0.storage.get().contacts.find((c) => c.name === '测试联系人E')
  assert.equal(saved0.learning.messages.length, existing.learning.messages.length, '纯 me-only 子序列不得追加任何重复')
  assert.equal(saved0.learning.messages[1].at, tOld1, '旧条目 at 不得被刷新')
  assert.equal(saved0.learning.messages[6].at, tOldSpark, '旧尾续火花 at 不得被刷新')
  const log0 = (svc0.storage.get().logs || []).find((l) => l.type === 'burst_ingest')
  assert.equal(log0.detail.addedCount, 0)
  assert.equal(log0.detail.contactAddedCount, 0)

  // case 1b: 可见窗口 = me-only 已记录子序列 + 末尾 1 条新 contact → 只追加该 1 条新 contact
  const withOneNewContact = [
    ...meOnlyVisible,
    { role: 'contact', text: '刚看到你发的消息啦' },
  ]
  const svc1 = makeService({ contacts: [structuredClone(existing)], visibleMessages: withOneNewContact })
  await svc1.ds.ingestIncomingMessages({ name: '测试联系人E', preview: '刚看到你发的消息啦' }, existing)
  const saved1 = svc1.storage.get().contacts.find((c) => c.name === '测试联系人E')
  assert.equal(saved1.learning.messages.length, existing.learning.messages.length + 1)
  assert.deepEqual(saved1.learning.messages.at(-1).role, 'contact')
  assert.deepEqual(saved1.learning.messages.at(-1).text, '刚看到你发的消息啦')
  assert.equal(saved1.learning.messages[1].at, tOld1, '原有消息保留旧 at')
  const log1 = (svc1.storage.get().logs || []).find((l) => l.type === 'burst_ingest')
  assert.equal(log1.detail.addedCount, 1)
  assert.equal(log1.detail.contactAddedCount, 1)
  assert.deepEqual(
    saved1.learning.styleMessages.map((m) => m.text),
    ['早呀，今天顺顺当当的', '刚看到你发的消息啦'],
  )
})

test('2. 锚点完全失效与顺序扰动 + 同窗口重复 ingest 两次幂等 + mergeMessageHistory/learnConversation 幂等', async () => {
  const t0 = '2026-12-10T08:00:00.000Z'
  const old = [
    { role: 'contact', text: '消息A', at: t0 },
    { role: 'me', text: '回复B', at: t0 },
    { role: 'contact', text: '消息C', at: t0 },
    { role: 'me', text: '尾消息D', at: t0 },
  ]
  // 顺序扰动（B 与 A 调换，且与旧尾无连续重叠）
  const perturbedNoNew = [
    { role: 'me', text: '回复B' },
    { role: 'contact', text: '消息A' },
    { role: 'contact', text: '消息C' },
  ]
  const diff0 = diffVisibleMessageHistory(old, perturbedNoNew)
  assert.deepEqual(diff0.added, [], '顺序扰动且无新消息时不得产生任何重复')
  assert.equal(mergeMessageHistory(old, perturbedNoNew).length, old.length)

  // 锚点完全失效 + 末尾有新消息
  const perturbedWithNew = [
    { role: 'me', text: '回复B' },
    { role: 'contact', text: '消息A' },
    { role: 'contact', text: '全新消息E' },
  ]
  const contact = { id: '甲', name: '甲', profile: {}, learning: { messages: structuredClone(old), styleMessages: [] } }
  const { ds, storage } = makeService({ contacts: [contact], visibleMessages: perturbedWithNew })
  await ds.ingestIncomingMessages({ name: '甲', preview: '全新消息E' }, contact)
  await ds.ingestIncomingMessages({ name: '甲', preview: '全新消息E' }, contact)

  const saved = storage.get().contacts.find((c) => c.name === '甲')
  assert.deepEqual(
    saved.learning.messages.map((m) => `${m.role}:${m.text}`),
    ['contact:消息A', 'me:回复B', 'contact:消息C', 'me:尾消息D', 'contact:全新消息E'],
  )
  assert.equal(saved.learning.messages[0].at, t0)
  const logs = (storage.get().logs || []).filter((l) => l.type === 'burst_ingest')
  assert.equal(logs.length, 2)
  assert.equal(logs[0].detail.addedCount, 0, '第二次幂等 ingest 应记 addedCount=0')
  assert.equal(logs[1].detail.addedCount, 1, '第一次 ingest 只追加 1 条')
})

test('3. 合法重复文本超出旧计数时只追加超出条数（保序）', async () => {
  const t0 = '2026-12-10T08:00:00.000Z'
  const contact = {
    id: '小周',
    name: '小周',
    profile: {},
    learning: {
      messages: [
        { role: 'contact', text: '哈哈', at: t0 },
        { role: 'contact', text: '[续火花]', at: t0 },
        { role: 'me', text: '早呀', at: t0 },
      ],
      styleMessages: [{ role: 'contact', text: '哈哈' }],
    },
  }
  // 锚点被 [续火花] 省略破坏，且可见窗口中 contact:哈哈 出现 3 次（旧记录仅 1 次）→ 只追加超出的 2 条
  const visible = [
    { role: 'contact', text: '哈哈' },
    { role: 'me', text: '早呀' },
    { role: 'contact', text: '哈哈' },
    { role: 'contact', text: '哈哈' },
    { role: 'contact', text: '今天去吃火锅吗' },
  ]
  const { ds, storage } = makeService({ contacts: [contact], visibleMessages: visible })
  await ds.ingestIncomingMessages({ name: '小周', preview: '今天去吃火锅吗' }, contact)
  const saved = storage.get().contacts.find((c) => c.name === '小周')
  assert.deepEqual(
    saved.learning.messages.map((m) => `${m.role}:${m.text}`),
    [
      'contact:哈哈',
      'contact:[续火花]',
      'me:早呀',
      'contact:哈哈',
      'contact:哈哈',
      'contact:今天去吃火锅吗',
    ],
  )
  const burstLog = (storage.get().logs || []).find((l) => l.type === 'burst_ingest')
  assert.equal(burstLog.detail.addedCount, 3)
  assert.equal(burstLog.detail.contactAddedCount, 3)
  assert.deepEqual(
    saved.learning.styleMessages.map((m) => m.text),
    ['哈哈', '哈哈', '哈哈', '今天去吃火锅吗'],
  )
})

test('4. 单条 recordConversationMessage 合法重复问候（如跨天再次 [早上好]）仍正常入账并更新 at/activity', () => {
  const yesterday = '2026-12-10T00:30:00.000Z'
  const todayIso = '2026-12-11T00:30:00.000Z'
  const contact = {
    id: '老铁',
    name: '老铁',
    profile: {},
    learning: {
      messages: [{ role: 'contact', text: '[早上好]', at: yesterday }],
      styleMessages: [{ role: 'contact', text: '[早上好]' }],
    },
  }
  const { ds, storage } = makeService({ contacts: [contact] })
  assert.equal(ds.hasActivityToday('老铁', new Date(todayIso)), false)

  ds.recordConversationMessage('老铁', 'contact', '[早上好]', contact, { human: true, at: todayIso })
  const saved = storage.get().contacts.find((c) => c.name === '老铁')
  assert.equal(saved.learning.messages.length, 2, '跨天单条重复问候必须保留两条记录')
  assert.equal(saved.learning.messages[0].at, yesterday)
  assert.equal(saved.learning.messages[1].at, todayIso)
  assert.equal(ds.hasActivityToday('老铁', new Date(todayIso)), true, '入账后当日活跃度必须刷新为 true')
})

test('5. cleanBurstDuplicateBlocks：精确识别 6 段生产同构污染块（合计 49 条）且反例均不误删', () => {
  const makeBlock = (count, at, prefix = 'm') => Array.from({ length: count }, (_, idx) => ({
    role: 'me',
    text: `${prefix}${idx + 1}`,
    at,
  }))
  const makeHistoryWithPlaceholders = (count, baseTs, prefix = 'm') => {
    const out = []
    for (let i = 0; i < count; i += 1) {
      out.push({ role: 'contact', text: i % 2 === 0 ? '[早上好]' : '[续火花]', at: new Date(baseTs + i * 60000).toISOString() })
      out.push({ role: 'me', text: `${prefix}${i + 1}`, at: new Date(baseTs + i * 60000 + 30000).toISOString() })
    }
    return out
  }

  // 构造与生产快照 6 段 / 5 联系人 / 49 条同构的样本：6, 6, 8, 9, 10, 10
  const baseT = Date.parse('2026-12-09T01:00:00.000Z')
  const scenarios = [
    { name: '测试联系人C', counts: [6], ats: ['2026-12-10T12:53:49.757Z'] },
    { name: '测试联系人D', counts: [6, 8], ats: ['2026-12-10T13:16:05.180Z', '2026-12-10T14:45:00.000Z'] },
    { name: '测试联系人B', counts: [9], ats: ['2026-12-11T01:38:00.000Z'] },
    { name: '测试联系人E', counts: [10], ats: ['2026-12-11T01:39:00.000Z'] },
    { name: '测试联系人A', counts: [10], ats: ['2026-12-12T01:30:00.000Z'] },
  ]

  let totalRemoved = 0
  let totalBlocks = 0
  for (const sc of scenarios) {
    const maxLen = Math.max(...sc.counts)
    const orig = makeHistoryWithPlaceholders(maxLen, baseT, sc.name)
    const polluted = [...orig]
    for (let k = 0; k < sc.counts.length; k += 1) {
      polluted.push(...makeBlock(sc.counts[k], sc.ats[k], sc.name))
    }
    const res = cleanBurstDuplicateBlocks(polluted)
    assert.deepEqual(res.messages, orig, `${sc.name} 清理后应精确还原原历史`)
    assert.equal(res.removedBlocks.length, sc.counts.length)
    for (let k = 0; k < sc.counts.length; k += 1) {
      assert.equal(res.removedBlocks[k].at, sc.ats[k])
      assert.equal(res.removedBlocks[k].count, sc.counts[k])
      assert.equal(res.removedBlocks[k].texts.length, sc.counts[k])
      assert.ok(res.removedBlocks[k].endIndex - res.removedBlocks[k].startIndex + 1 === sc.counts[k])
    }
    totalRemoved += res.removedCount
    totalBlocks += res.removedBlocks.length
  }
  assert.equal(totalBlocks, 6)
  assert.equal(totalRemoved, 49)

  // 反例：合法重复、不同 at、同 at 含新文本、含 contact、长度 < 3、无 at，均不得删
  const counterBase = [
    { role: 'me', text: '早呀', at: '2026-12-09T01:00:00.000Z' },
    { role: 'me', text: '吃饭了吗', at: '2026-12-09T02:00:00.000Z' },
    { role: 'me', text: '晚上散步吗', at: '2026-12-09T03:00:00.000Z' },
  ]
  const counterCases = [
    // a) 不同 at（3 条历史重复）
    [
      ...counterBase,
      { role: 'me', text: '早呀', at: '2026-12-10T01:00:01.000Z' },
      { role: 'me', text: '吃饭了吗', at: '2026-12-10T01:00:02.000Z' },
      { role: 'me', text: '晚上散步吗', at: '2026-12-10T01:00:03.000Z' },
    ],
    // b) 同 at 但含新文本
    [
      ...counterBase,
      { role: 'me', text: '早呀', at: '2026-12-10T05:00:00.000Z' },
      { role: 'me', text: '吃饭了吗', at: '2026-12-10T05:00:00.000Z' },
      { role: 'me', text: '今天新增的新句子', at: '2026-12-10T05:00:00.000Z' },
    ],
    // c) 同 at 段内含 contact
    [
      ...counterBase,
      { role: 'me', text: '早呀', at: '2026-12-10T06:00:00.000Z' },
      { role: 'me', text: '吃饭了吗', at: '2026-12-10T06:00:00.000Z' },
      { role: 'me', text: '晚上散步吗', at: '2026-12-10T06:00:00.000Z' },
      { role: 'contact', text: '去呀', at: '2026-12-10T06:00:00.000Z' },
    ],
    // d) 合法重复仅 2 条同 at（<3 条）
    [
      ...counterBase,
      { role: 'me', text: '早呀', at: '2026-12-10T07:00:00.000Z' },
      { role: 'me', text: '吃饭了吗', at: '2026-12-10T07:00:00.000Z' },
    ],
    // e) 无 at 字段
    [
      ...counterBase,
      { role: 'me', text: '早呀' },
      { role: 'me', text: '吃饭了吗' },
      { role: 'me', text: '晚上散步吗' },
    ],
  ]
  for (const [idx, list] of counterCases.entries()) {
    const out = cleanBurstDuplicateBlocks(list)
    assert.equal(out.removedCount, 0, `反例 #${idx + 1} 不得删除任何条目`)
    assert.equal(out.removedBlocks.length, 0)
    assert.deepEqual(out.messages, list)
  }
})
