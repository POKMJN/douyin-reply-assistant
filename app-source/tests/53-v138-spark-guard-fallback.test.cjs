// v1.3.8 小修复单测（全离线 mock，$0）：续火花守卫拦截后无限重试烧调用。
// 根因：draftSparkTaskMessage 多个守卫拦截直接 return null，引擎不写 lastSentDate，
// 下一 tick 整轮重烧（2027-01-01 早 pilot 联系人「今天入职」被 timeline 守卫连拦 36 次）。
// 修复口径：拦截再生封顶（总生成 <=3 次）后强制回退轮换兜底问候发出；
// provider 全失败同样回退问候（问候不需要模型）。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const { AiService, providerCooldowns, FALLBACK_GREETING_POOLS } = require('../electron/ai-service.cjs')

const PILOT_NAME = '测试联系人A'
const GLM = { name: 'zhipu', model: 'glm-4.7-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }
const FLASH = { name: 'flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' }
const JAN1_MORNING = new Date('2027-01-01T08:00:00+08:00').getTime()

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v138-'))
}

// pilot 联系人：旧入职事件（2026-12-04 说「我明天入职了」）+ 已答问答
// （12-20 问「入职感觉怎么样呀？」她已答），模型每次都生成「今天入职，感觉怎么样呀？」
// 被 pilot timeline 守卫判重问已答问题整条丢弃。12-31 的「入职快一个月了」使
// v1.3.7 时间错位守卫的事件证据落在 1 天内不先行拦截，复现生产中 timeline 连拦的路径。
function pilotContact() {
  return {
    id: 'c-pilot',
    name: PILOT_NAME,
    profile: { relationship: '朋友' },
    learning: {
      messages: [
        { role: 'contact', text: '我明天入职了', at: '2026-12-04T20:00:00+08:00' },
        { role: 'me', text: '入职感觉怎么样呀？', at: '2026-12-20T10:00:00+08:00' },
        { role: 'contact', text: '挺好的，慢慢适应呢', at: '2026-12-20T10:05:00+08:00' },
        { role: 'contact', text: '周末约了打羽毛球', at: '2026-12-30T10:00:00+08:00' },
        { role: 'contact', text: '入职快一个月了', at: '2026-12-31T20:00:00+08:00' },
      ],
      facts: [{ text: '喜欢周末打羽毛球', source_quote: '周末约了打羽毛球', at: '2026-12-30T10:00:00+08:00' }],
      topicLog: [{ text: '聊了周末羽毛球', at: '2026-12-30T10:00:00+08:00' }],
      mediaLog: [],
    },
  }
}

function pilotStorage(dir, providers) {
  const storage = new JsonStorage(dir)
  storage.update({
    providers,
    contacts: [pilotContact()],
    settings: {
      ...storage.get().settings,
      analysisModel: 'glm-4.7-flash',
      topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] },
    },
  })
  return storage
}

test('1. timeline 守卫连拦「今天入职」：总调用 <=3 次封顶，回退轮换兜底问候，拦截与回退日志齐全', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = pilotStorage(dir, [GLM])
    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_url, _opts, bodyRaw) => {
        calls.push(JSON.parse(String(bodyRaw)))
        return {
          choices: [{ message: { content: '今天入职，感觉怎么样呀？' } }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }
      },
    })
    const res = await ai.draftSparkTaskMessage({ contact: pilotContact(), now: JAN1_MORNING })
    assert.ok(calls.length >= 1 && calls.length <= 3, `总生成调用必须封顶 <=3，实际 ${calls.length}`)
    assert.equal(res.ok, true, '不得再 return null')
    assert.equal(res.fallback, true)
    assert.ok(res.text && !res.text.includes('入职'), `兜底问候不得带入职：${res.text}`)
    assert.ok(FALLBACK_GREETING_POOLS.morning.includes(res.text), `应为早上时段轮换兜底问候：${res.text}`)

    const logs = storage.get().logs || []
    const tlLogs = logs.filter((l) => l.type === 'timeline_guard_rejected')
    assert.ok(tlLogs.length >= 1, '保留原 timeline_guard_rejected 日志')
    assert.ok(tlLogs[0].detail.rejectedText.includes('今天入职'))
    const guardLogs = logs.filter((l) => l.type === 'spark_guard_fallback' && l.detail.reason === 'timeline_guard_discarded')
    assert.ok(guardLogs.length >= 1, '拦截须记 spark_guard_fallback')
    for (const key of ['name', 'channel', 'reason', 'rejectedText', 'attempt', 'model']) {
      assert.ok(key in guardLogs[0].detail, `spark_guard_fallback detail 缺 ${key}`)
    }
    assert.equal(guardLogs[0].detail.channel, 'spark')
    const fbLogs = logs.filter((l) => l.type === 'spark_task_draft_opener_fallback')
    assert.equal(fbLogs.length, 1, '封顶回退只发一条兜底并记一条回退日志')
    assert.equal(fbLogs[0].detail.reason, 'timeline_guard_discarded')
    assert.equal(fbLogs[0].detail.fallbackText, res.text)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. provider 全失败：回退轮换兜底问候（不每 tick 重烧），记 provider_unavailable 日志', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = pilotStorage(dir, [GLM, FLASH])
    let calls = 0
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => {
        calls += 1
        const err = new Error('429 Too Many Requests')
        err.statusCode = 429
        throw err
      },
    })
    const res = await ai.draftSparkTaskMessage({ contact: pilotContact(), now: JAN1_MORNING })
    assert.equal(calls, 2, '主/备各尝试 1 次即回退，不进入再生重烧')
    assert.equal(res.ok, true, '不得再 return null')
    assert.equal(res.fallback, true)
    assert.ok(res.text && !res.text.includes('入职'), `兜底问候非空且无入职：${res.text}`)
    assert.ok(FALLBACK_GREETING_POOLS.morning.includes(res.text))

    const logs = storage.get().logs || []
    const guardLog = logs.find((l) => l.type === 'spark_guard_fallback' && l.detail.reason === 'provider_unavailable')
    assert.ok(guardLog, 'provider 全失败须记 spark_guard_fallback/provider_unavailable')
    assert.equal(guardLog.detail.action, 'fallback_greeting')
    const fbLog = logs.find((l) => l.type === 'spark_task_draft_opener_fallback' && l.detail.reason === 'provider_unavailable')
    assert.ok(fbLog, '回退须记 spark_task_draft_opener_fallback')
    assert.equal(fbLog.detail.fallbackText, res.text)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. 超长文案（>80 字）连拦：再生封顶 <=3 次后回退兜底问候', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = pilotStorage(dir, [GLM])
    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_url, _opts, bodyRaw) => {
        calls.push(JSON.parse(String(bodyRaw)))
        return {
          choices: [{ message: { content: '今天天气真不错呀，'.repeat(10) } }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }
      },
    })
    const res = await ai.draftSparkTaskMessage({ contact: pilotContact(), now: JAN1_MORNING })
    assert.ok(calls.length >= 1 && calls.length <= 3, `总生成调用必须封顶 <=3，实际 ${calls.length}`)
    assert.equal(res.ok, true)
    assert.equal(res.fallback, true)
    assert.ok(res.text && [...res.text].length <= 80)
    const logs = storage.get().logs || []
    assert.ok(logs.some((l) => l.type === 'spark_guard_fallback' && l.detail.reason === 'too_long'), '超长拦截须记 spark_guard_fallback/too_long')
    assert.ok(logs.some((l) => l.type === 'spark_task_draft_opener_fallback' && l.detail.reason === 'too_long'))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
