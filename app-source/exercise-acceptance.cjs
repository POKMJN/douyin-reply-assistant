'use strict'
// 小兰记忆升级验收脚本：只调 contact-memory.cjs 的真实导出，打印输入与实际输出原文，不下判定
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  DAY_MS,
  ContactMemoryStore,
  emptyContactMemory,
  formatMemoryPromptBlock,
  validateAndFilterDeltaFacts,
} = require('./electron/contact-memory.cjs')

const J = (v) => JSON.stringify(v, null, 1)
const now0 = new Date('2026-12-01T12:00:00.000Z').getTime()
const rejView = (r) => ({ text: r.raw && r.raw.text, source_quote: r.raw && r.raw.source_quote, reason: r.reason })

console.log('########## B1 测试联系人E案：窗口全是火花/表情短消息，三条事实的 source_quote 都不在窗口里 ##########')
const win1 = ['🔥', '续上啦', '🔥🔥', '续火花啦', '🔥', '补上啦']
  .map((text, i) => ({ role: 'contact', text, at: new Date(now0 + i * 1000).toISOString() }))
const facts1 = [
  { category: 'preference', text: '喜欢喝茶', source_quote: '我平时最爱喝茶了' },
  { category: 'history_event', text: '去公园散步', source_quote: '昨天去公园散步了' },
  { category: 'history_event', text: '在家看书', source_quote: '我喜欢在家看书' },
]
console.log('窗口消息原文:', J(win1.map((m) => m.text)))
console.log('增量事实原文:', J(facts1))
const r1 = validateAndFilterDeltaFacts(facts1, win1, now0)
console.log('accepted 原文:', J(r1.accepted))
console.log('rejected 原文:', J(r1.rejected.map(rejView)))

console.log('')
console.log('########## B2 测试联系人C案：窗口原话「我在成都上学呢」，甲事实偷换成郑州，乙事实与原话一致 ##########')
const win2 = [{ role: 'contact', text: '我在成都上学呢', at: new Date(now0).toISOString() }]
const facts2 = [
  { category: 'identity', text: '对方在郑州上学', source_quote: '我在成都上学呢' },
  { category: 'identity', text: '在成都上学', source_quote: '我在成都上学呢' },
]
console.log('窗口消息原文:', J(win2.map((m) => m.text)))
console.log('增量事实原文:', J(facts2))
const r2 = validateAndFilterDeltaFacts(facts2, win2, now0)
console.log('accepted 原文:', J(r2.accepted))
console.log('rejected 原文:', J(r2.rejected.map(rejView)))

console.log('')
console.log('########## B3 TTL 案：need_or_intent 31 天前 / preference 179 天前 / taboo 999 天前 ##########')
const mem3 = emptyContactMemory({ name: 'TTL验收君' })
mem3.facts = [
  { text: '最近想换个新手机', category: 'need_or_intent', at: new Date(now0 - 31 * DAY_MS).toISOString() },
  { text: '喜欢喝乌龙茶', category: 'preference', at: new Date(now0 - 179 * DAY_MS).toISOString() },
  { text: '忌口不吃花生', category: 'taboo', at: new Date(now0 - 999 * DAY_MS).toISOString() },
]
console.log('输入事实原文:', J(mem3.facts))
const block3 = formatMemoryPromptBlock(mem3, { now: now0 })
console.log('--- formatMemoryPromptBlock 输出原文 ---')
console.log(block3)
console.log('--- 含/不含实测 ---')
console.log('含「最近想换个新手机」:', block3.includes('最近想换个新手机'))
console.log('含「喜欢喝乌龙茶」:', block3.includes('喜欢喝乌龙茶'))
console.log('含「忌口不吃花生」:', block3.includes('忌口不吃花生'))

console.log('')
console.log('########## B4 熔断案：两次 upset@3 -> 熔断；25h 后情绪回落但熔断仍在；人工解除 ##########')
const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-b4-'))
try {
  const store4 = new ContactMemoryStore({ memoryDir: dir4 })
  const t0 = now0
  store4.applyEmotionUpdate('熔断验收君', { emotionDelta: { state: 'upset', intensity: 3 }, incoming: '你们到底弄好没有', now: t0 })
  let m4 = store4.read('熔断验收君', { now: t0 })
  console.log('第 1 次 upset@3 后 emotion:', J(m4.emotion))
  console.log('第 1 次 upset@3 后 breaker.active:', m4.emotionBreaker.active)
  const t1 = t0 + 10 * 60 * 1000
  store4.applyEmotionUpdate('熔断验收君', { emotionDelta: { state: 'upset', intensity: 3 }, incoming: '说了半天还是没弄好', now: t1 })
  m4 = store4.read('熔断验收君', { now: t1 })
  console.log('第 2 次 upset@3 后 emotion:', J(m4.emotion))
  console.log('第 2 次 upset@3 后 breaker:', J(m4.emotionBreaker))
  const t25 = t1 + 25 * 3600 * 1000
  m4 = store4.read('熔断验收君', { now: t25 })
  console.log('25 小时后 emotion:', J(m4.emotion))
  console.log('25 小时后 breaker.active:', m4.emotionBreaker.active)
  store4.releaseEmotionBreaker('熔断验收君', { operator: 'acceptance_manual', now: t25 + 60000 })
  m4 = store4.read('熔断验收君', { now: t25 + 60000 })
  console.log('人工解除后 breaker:', J(m4.emotionBreaker))
} finally {
  fs.rmSync(dir4, { recursive: true, force: true })
}

console.log('')
console.log('########## B5 档位案：锁定不升 / 静默 31 天降一档 / 59 轮无锚点升不到 vip ##########')
const dir5 = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-b5-'))
try {
  const store5 = new ContactMemoryStore({ memoryDir: dir5 })
  const day0 = new Date('2026-10-01T10:00:00.000Z').getTime()
  store5.setRelationshipTier('锁定验收君', 'acquaintance', { lock: true, now: day0 })
  for (let d = 0; d < 6; d += 1) {
    for (let k = 0; k < 3; k += 1) {
      store5.recordTurn({ contact: '锁定验收君', incoming: `今天聊聊日常${d}号${k}句`, replyText: `嗯嗯继续说${d}号${k}句`, now: day0 + d * DAY_MS + k * 1000 })
    }
  }
  const m5a = store5.read('锁定验收君', { now: day0 + 6 * DAY_MS })
  console.log('锁定君 tier_locked:', m5a.tier_locked)
  console.log('锁定君 tierSignals:', J(m5a.tierSignals))
  console.log('锁定君 喂满信号后 relationship_tier:', m5a.relationship_tier)

  store5.setRelationshipTier('静默验收君', 'acquaintance', { now: day0 })
  store5.update('静默验收君', { tierSignals: { lastBidirectionalAt: new Date(day0).toISOString() } }, day0)
  console.log('静默君 day0 relationship_tier:', store5.read('静默验收君', { now: day0 }).relationship_tier)
  console.log('静默君 静默 31 天后 relationship_tier:', store5.read('静默验收君', { now: day0 + 31 * DAY_MS }).relationship_tier)

  for (let d = 0; d < 30; d += 1) {
    store5.recordTurn({ contact: '冲量验收君', incoming: `随便聊聊第${d}天第一句`, replyText: `好呀接着聊${d}`, now: day0 + d * DAY_MS })
    if (d < 29) {
      store5.recordTurn({ contact: '冲量验收君', incoming: `随便聊聊第${d}天第二句`, replyText: `嗯嗯好的${d}`, now: day0 + d * DAY_MS + 30000 })
    }
  }
  const m5c = store5.read('冲量验收君', { now: day0 + 30 * DAY_MS })
  console.log('冲量君 tierSignals:', J(m5c.tierSignals))
  console.log('冲量君 relationship_tier:', m5c.relationship_tier)
} finally {
  fs.rmSync(dir5, { recursive: true, force: true })
}
console.log('')
console.log('########## B 全部跑完 ##########')
