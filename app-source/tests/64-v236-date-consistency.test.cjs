// v2.3.6 日期一致性守卫单测（全离线 mock，$0）：
// 背景样本 2027-01-02 周六续火花发出「周五加油呀」「元旦快乐呀」。
// 覆盖：纯函数正反例（含防误杀）、续火花/自动回复端到端再生封顶+轮换兜底、
// 续火花 prompt 日期注入、兜底池自检。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const {
  AiService,
  providerCooldowns,
  FALLBACK_GREETING_POOLS,
  checkDateConsistency,
  checkV137TextGuards,
} = require('../electron/ai-service.cjs')

const HYDROGEN = { name: 'hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' }
const JAN2 = new Date('2027-01-02T08:00:00+08:00').getTime() // 周六，非节日
const JAN1 = new Date('2027-01-01T08:00:00+08:00').getTime() // 周五，元旦
const T = (d) => new Date(d).getTime()

function sequenceTransport(responses, calls = []) {
  let i = 0
  return async (_url, _opts, bodyRaw) => {
    const body = JSON.parse(String(bodyRaw))
    calls.push(body)
    const content = responses[Math.min(i, responses.length - 1)]
    i += 1
    if (content instanceof Error) throw content
    return { choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }
  }
}
function baseContact() {
  return {
    id: 'c1',
    name: '小明',
    profile: { relationship: '朋友' },
    learning: {
      messages: [
        { role: 'contact', text: '周末约了打羽毛球', at: '2026-12-30T10:00:00+08:00' },
        { role: 'me', text: '行呀', at: '2026-12-30T10:01:00+08:00' },
      ],
      facts: [{ text: '喜欢周末打羽毛球', source_quote: '周末约了打羽毛球', at: '2026-12-30T10:00:00+08:00' }],
      topicLog: [{ text: '聊了周末羽毛球', at: '2026-12-31T10:00:00+08:00' }],
      mediaLog: [],
    },
  }
}

test('1. 纯函数：今早两条真实样本在 1月2日周六被拦，1月1日周五元旦放行', () => {
  const a = checkDateConsistency('周五加油呀，最近忙不忙呀？', JAN2)
  assert.equal(a.blocked, true)
  assert.equal(a.reason, 'weekday_mismatch')
  assert.equal(a.expectedWeekday, '星期六')
  const b = checkDateConsistency('嗨呀，元旦快乐呀！🎉', JAN2)
  assert.equal(b.blocked, true)
  assert.equal(b.reason, 'festival_mismatch')
  assert.equal(b.event, '元旦')
  assert.equal(checkDateConsistency('周五加油呀，最近忙不忙呀？', JAN1).blocked, false)
  assert.equal(checkDateConsistency('嗨呀，元旦快乐呀！🎉', JAN1).blocked, false)
  // 合并守卫同样命中（各渠道入口）
  assert.equal(checkV137TextGuards('周五加油呀', { now: JAN2 }).reason, 'weekday_mismatch')
  assert.equal(checkV137TextGuards('元旦快乐呀', { now: JAN2 }).reason, 'festival_mismatch')
})

test('2. 纯函数：正确星期/节日放行，固定+农历节日祝贺错日拦截', () => {
  const pass = [
    ['周六好呀', JAN2], ['周末愉快呀', JAN2], ['礼拜六好呀', JAN2],
    ['五一快乐呀', T('2027-05-01T10:00:00+08:00')],
    ['劳动节快乐呀', T('2027-04-30T20:00:00+08:00')], // eve
    ['圣诞快乐呀', T('2026-12-24T20:00:00+08:00')], // eve
    ['国庆快乐呀', T('2026-10-03T10:00:00+08:00')], // 黄金周内
    ['春节快乐呀', T('2027-02-08T10:00:00+08:00')], // 春节假期内
    ['中秋快乐呀', T('2027-09-15T10:00:00+08:00')],
    ['清明安康', T('2027-04-04T10:00:00+08:00')],
    ['元旦快乐呀', T('2026-12-31T20:00:00+08:00')], // eve
  ]
  for (const [text, now] of pass) assert.equal(checkDateConsistency(text, now).blocked, false, text)
  const block = [
    ['今天周五啦', JAN2], ['星期五好呀', JAN2],
    ['劳动节快乐呀', JAN2], ['圣诞快乐呀', T('2026-12-26T10:00:00+08:00')],
    ['春节快乐呀', JAN2], ['中秋快乐呀', JAN2], ['清明安康', JAN2],
    ['周末快乐呀', T('2027-01-04T10:00:00+08:00')], // 周一
  ]
  for (const [text, now] of block) assert.equal(checkDateConsistency(text, now).blocked, true, text)
})

test('3. 纯函数防误杀：过去/未来指称、提前祝、提及型、引号转述放行', () => {
  const pass = [
    '上周五那家店还记得不', '下周一见呀', '周五见呀', '这周五去玩不',
    '元旦那天去哪玩了', '提前祝你春节快乐呀', '「周五加油」你昨天说的',
    '周五晚上有空吗', '下个周末快乐呀',
  ]
  for (const text of pass) assert.equal(checkDateConsistency(text, JAN2).blocked, false, text)
})

test('4. 续火花端到端：周五样本被拦再生仍命中走轮换兜底，prompt 含日期注入', async () => {
  providerCooldowns.clear()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v236-'))
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: [HYDROGEN], contacts: [baseContact()], settings: { twoMessageChance: 0 } })
    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport(['周五加油呀，最近忙不忙呀？'], calls),
    })
    const spark = await ai.draftSparkTaskMessage({ contact: baseContact(), now: JAN2 })
    assert.equal(spark.ok, true)
    assert.equal(spark.fallback, true)
    assert.ok(FALLBACK_GREETING_POOLS.morning.includes(spark.text), `应走上午轮换兜底：${spark.text}`)
    assert.ok(!/周五|元旦/.test(spark.text))
    assert.equal(calls.length, 2, '共用再生预算恰好 2 次生成，不无限重试')
    const logs = storage.get().logs || []
    assert.ok(logs.some((l) => l.type === 'date_guard_blocked'), '拦截记 date_guard_blocked')
    assert.ok(logs.some((l) => l.type === 'spark_task_draft_opener_fallback' && l.detail?.reason === 'weekday_mismatch'))
    const promptText = JSON.stringify(calls[0])
    assert.ok(promptText.includes('2027年1月2日 星期六'), '续火花 prompt 必须注入今天日期星期')
    assert.ok(promptText.includes('今天不是节日'), '续火花 prompt 必须注入节日状态')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('5. 自动回复端到端：元旦样本被拦，再生合格采纳；再生仍命中走轮换兜底不静默丢弃', async () => {
  for (const [responses, expectFallback] of [
    [['元旦快乐呀', '周六好呀，忙啥呢'], false],
    [['元旦快乐呀', '元旦快乐呀'], true],
  ]) {
    providerCooldowns.clear()
    const storage = createMemoryStorage({ providers: [HYDROGEN], contacts: [baseContact()] })
    storage.update({ settings: { twoMessageChance: 0, showAiModelLabel: false } })
    const calls = []
    const ai = new AiService(storage, { transport: sequenceTransport(responses, calls) })
    const res = await ai.draft({ contact: storage.get().contacts[0], incoming: '在吗', now: JAN2 })
    assert.equal(calls.length, 2, '再生恰好 1 次')
    assert.ok(res.text && !/元旦/.test(res.text), `不得发出元旦快乐、不得静默丢弃：${res.text}`)
    if (expectFallback) assert.ok(FALLBACK_GREETING_POOLS.morning.includes(res.text), `应走轮换兜底：${res.text}`)
    else assert.equal(res.text, '周六好呀，忙啥呢')
    assert.ok((storage.get().logs || []).some((l) => l.type === 'date_guard_blocked'))
    providerCooldowns.clear()
  }
})

test('6. 兜底池自检：五时段轮换句在任意星期/节日下不自触发日期守卫', () => {
  const nows = [JAN2, JAN1, T('2027-01-04T10:00:00+08:00'), T('2027-02-06T10:00:00+08:00')]
  for (const pool of Object.values(FALLBACK_GREETING_POOLS)) {
    for (const sentence of pool) {
      for (const now of nows) assert.equal(checkDateConsistency(sentence, now).blocked, false, sentence)
    }
  }
})
