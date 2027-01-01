// 缺陷 B 修复单测：draftSparkTaskMessage 开场校验重试上限（最多 3 次）与普通问候回退（离线 $0）
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const { createSparkTaskEngine, localDateKey } = require('../electron/spark-task-engine.cjs')
const { validateOpener } = require('../electron/proactive-opener.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-spark-opener-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
  ]
}

function makeGeorgeLikeContact() {
  return {
    name: '测试联系人E',
    profile: { relationship: '朋友' },
    learning: {
      messages: [
        { role: 'contact', text: '[续火花]', at: '2026-12-10T00:05:00.000Z' },
        { role: 'me', text: '早呀', at: '2026-12-10T00:06:00.000Z' },
      ],
      facts: [
        // 含带 source_quote 的锚点（触发 validateOpener 的 no_anchor 校验），而模型执着输出无关的 400 天火花文案
        { text: '喜欢周末打羽毛球', source_quote: '周末约了打羽毛球', at: '2026-12-09T10:00:00.000Z' },
      ],
      topicLog: [],
    },
  }
}

test('1. 连续返回 no_anchor 文案：模型恰好调用 3 次后回退普通问候，engine 侧 validateOpener 通过且写 lastSentDate 不再重烧', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const nowMs = new Date('2026-12-12T08:05:00+08:00').getTime()
    const today = localDateKey(nowMs)
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      contacts: [makeGeorgeLikeContact()],
      automation: {
        paused: false,
        sparkTasks: [{ id: 'st-george', name: '测试联系人E', time: '08:00', freq: 'daily', enabled: true, lastSentDate: '' }],
      },
    })

    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        calls.push(JSON.parse(bodyRaw))
        return {
          choices: [{ message: { content: '400天火花差点断了，这是第3次重燃啦' } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }
      },
    })

    const sent = []
    const engine = createSparkTaskEngine({
      storage,
      ai,
      sendMessage: async (name, text, meta) => { sent.push({ name, text, meta }) },
      hasActivityToday: () => false,
    })

    const tick1 = await engine.tick(nowMs)
    assert.equal(calls.length, 3, '连续 no_anchor 必须恰好调用模型 3 次（最多 2 次重试）')
    assert.equal(tick1.results[0].status, 'sent', '回退普通问候后当 tick 应正常发送')
    assert.equal(sent.length, 1)
    assert.equal(storage.get().automation.sparkTasks[0].lastSentDate, today, '必须写入 lastSentDate 防次 tick 再调模型')

    // 验证 engine 侧 validateOpener 与返回结构
    const checkDirect = validateOpener(sent[0].text, { anchors: [] })
    assert.equal(checkDirect.ok, true, `回退问候必须通过 validateOpener，实际违规: ${checkDirect.violations}`)
    assert.ok(sent[0].text.includes('早'), '08:05 应产出早间普通问候')

    const logs = storage.get().logs || []
    const rejLogs = logs.filter((l) => l.type === 'spark_task_draft_opener_rejected')
    const fbLogs = logs.filter((l) => l.type === 'spark_task_draft_opener_fallback')
    assert.equal(rejLogs.length, 3, '每次 opener 拒绝都必须记 spark_task_draft_opener_rejected 日志')
    assert.equal(fbLogs.length, 1, '触发回退时必须记 spark_task_draft_opener_fallback 日志')
    assert.equal(fbLogs[0].detail.attempts, 3)

    // 下一分钟 tick 不再调用模型
    const tick2 = await engine.tick(nowMs + 60 * 1000)
    assert.equal(tick2.results[0].status, 'not_due')
    assert.equal(calls.length, 3, '写入 lastSentDate 后同日后续 tick 绝不再调模型')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. 第 2 次生成合格时只调用 2 次并返回合格文案（不触发回退）', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const nowMs = new Date('2026-12-12T15:00:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })

    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        calls.push(JSON.parse(bodyRaw))
        const content = calls.length === 1
          ? '400天火花第3次重燃啦'
          : '周末羽毛球后来打得咋样呀？'
        return {
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 90, completion_tokens: 16, total_tokens: 106 },
        }
      },
    })

    const res = await ai.draftSparkTaskMessage({ contact: makeGeorgeLikeContact(), now: nowMs })
    assert.equal(calls.length, 2, '第 2 次合格时应只调用 2 次')
    assert.equal(res.ok, true)
    assert.equal(res.text, '周末羽毛球后来打得咋样呀？')
    assert.equal(res.fallback, undefined)
    assert.ok(res.anchors.includes('喜欢周末打羽毛球'))
    assert.ok(calls[1].messages[1].content.includes('重试提示'))

    const logs = storage.get().logs || []
    assert.equal(logs.filter((l) => l.type === 'spark_task_draft_opener_rejected').length, 1)
    assert.equal(logs.filter((l) => l.type === 'spark_task_draft_opener_fallback').length, 0)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. provider 全部失败时回退轮换兜底问候（v1.3.8：问候不需要模型，不再每 tick 重烧）', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const nowMs = new Date('2026-12-12T20:00:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })

    let calls = 0
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => {
        calls += 1
        throw new Error('503 Service Unavailable')
      },
    })

    const res = await ai.draftSparkTaskMessage({ contact: makeGeorgeLikeContact(), now: nowMs })
    assert.equal(res.ok, true)
    assert.equal(res.fallback, true)
    assert.ok(res.text, 'provider 全失败也应发出轮换兜底问候')
    assert.equal(calls, 2, '只应按主/备各尝试 1 次，不得进入 opener 重试')
    const fbLogs = (storage.get().logs || []).filter((l) => l.type === 'spark_task_draft_opener_fallback')
    assert.equal(fbLogs.length, 1)
    assert.equal(fbLogs[0].detail.reason, 'provider_unavailable')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('4. 各时段回退普通问候均可通过 validateOpener 且不含任何事实/实体编造', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => ({
        choices: [{ message: { content: '400天火花快断了' } }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
      }),
    })

    for (const ts of [
      '2026-12-12T08:00:00+08:00',
      '2026-12-12T12:30:00+08:00',
      '2026-12-12T16:00:00+08:00',
      '2026-12-12T21:30:00+08:00',
    ]) {
      const res = await ai.draftSparkTaskMessage({ contact: makeGeorgeLikeContact(), now: new Date(ts).getTime() })
      assert.equal(res.ok, true)
      assert.deepEqual(res.anchors, [])
      const check = validateOpener(res.text, { anchors: res.anchors })
      assert.equal(check.ok, true, `${ts} 回退文案 ${res.text} 未通过校验: ${check.violations}`)
    }
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
