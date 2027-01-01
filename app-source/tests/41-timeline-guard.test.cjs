// 显式时间线注入与校验层单测（含 G 体检回归用例、昨天放行、重问已答问题拦截与丢弃）
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const {
  buildExplicitTimelineBlock,
  extractAnsweredQAs,
  guardDraftTimeline,
} = require('../electron/timeline-guard.cjs')

const PILOT_NAME = '测试联系人A'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-timeline-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
  ]
}

test('1. 显式时间线注入：包含今天日期、最近 10 条消息真实时间戳、换算表与时间词硬规则', () => {
  const now = new Date('2026-12-05T09:00:00+08:00').getTime()
  const msgs = [
    { role: 'me', text: '今天忙啥呢', at: '2026-12-04T21:10:00+08:00' },
    { role: 'contact', text: '明天去，今天去体检了', at: '2026-12-04T21:16:00+08:00' },
  ]
  const block = buildExplicitTimelineBlock(msgs, now)
  assert.ok(block.includes('今天日期：2026-12-05'))
  assert.ok(block.includes('昨天 = 2026-12-04'))
  assert.ok(block.includes('明天 = 2026-12-06'))
  assert.ok(block.includes('[2026-12-04 21:16] 她：明天去，今天去体检了'))
  assert.ok(block.includes('只能叫「昨天」，严禁叫「上次」'))
})

test('2. G 回归用例：2026-12-04 21:16 她说「明天去，今天去体检了」，次日 12-05 火花草稿「上次那个体检后来弄完了，还是还得再去呀？」被拦截/丢弃且写日志', async () => {
  const nowDec05 = new Date('2026-12-05T09:30:00+08:00').getTime()
  const historyMsgs = [
    { role: 'me', text: '你体检是哪天去呀？', at: '2026-12-04T21:10:00+08:00' },
    { role: 'contact', text: '明天去，今天去体检了', at: '2026-12-04T21:16:00+08:00' },
  ]

  // 2a) 纯校验器直接测试
  const qas = extractAnsweredQAs(historyMsgs, nowDec05)
  assert.ok(qas.length >= 1, '应抽取出已答问题记录')
  const directGuard = guardDraftTimeline({
    draftText: '上次那个体检后来弄完了，还是还得再去呀？',
    messages: historyMsgs,
    now: nowDec05,
  })
  assert.equal(directGuard.ok, false)
  assert.equal(directGuard.discarded, true, '整条仅由重问已答问题组成，删去问句后应整条丢弃')
  assert.equal(directGuard.text, '')
  assert.ok(directGuard.timeFixes.some((f) => f.from === '上次' && f.to === '昨天'))
  assert.ok(directGuard.removedQuestions.length >= 1)

  // 2b) 端到端续火花路径（AiService.draftSparkTaskMessage）拦截验证
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders(), settings: { ...storage.get().settings, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } } })
    const sparkPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        sparkPrompts.push(body.messages.map((m) => m.content).join('\n'))
        return { choices: [{ message: { content: '上次那个体检后来弄完了，还是还得再去呀？' } }], usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } }
      },
    })

    const sparkDraft = await ai.draftSparkTaskMessage({
      contact: {
        name: PILOT_NAME,
        profile: { relationship: '大学同学' },
        learning: {
          messages: historyMsgs,
          facts: [{ text: '昨天去体检了', source_quote: '今天去体检了', at: '2026-12-04T21:16:00+08:00' }],
        },
      },
      now: nowDec05,
    })

    // v1.3.8：拦截再生封顶后回退轮换兜底问候，不再 return null 无限重试
    assert.equal(sparkDraft.ok, true)
    assert.equal(sparkDraft.fallback, true)
    assert.ok(sparkDraft.text && !sparkDraft.text.includes('体检'), `兜底问候不得带被拦话题：${sparkDraft.text}`)
    assert.ok(sparkPrompts[0].includes('昨天 = 2026-12-04'), '火花 prompt 须注入显式时间线换算表')
    const rejLog = (storage.get().logs || []).find((l) => l.type === 'timeline_guard_rejected')
    assert.ok(rejLog, '时间线拦截动作必须写入日志')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. 正确使用「昨天」放行；错误使用「上次」自动改写为「昨天」；多句草稿只删重问句并保留有效句', async () => {
  const nowDec05 = new Date('2026-12-05T11:00:00+08:00').getTime()
  const historyMsgs = [
    { role: 'me', text: '今天忙啥呢', at: '2026-12-04T20:00:00+08:00' },
    { role: 'contact', text: '明天去，今天去体检了', at: '2026-12-04T21:16:00+08:00' },
  ]

  // 正确用「昨天」且不重问已答问题 -> 原样放行
  const validPass = guardDraftTimeline({
    draftText: '昨天去体检跑了一天挺累吧，今天记得多喝水呀',
    messages: historyMsgs,
    now: nowDec05,
  })
  assert.equal(validPass.ok, true)
  assert.equal(validPass.modified, false)
  assert.equal(validPass.text, '昨天去体检跑了一天挺累吧，今天记得多喝水呀')

  // 错误用「上次」指代昨天的体检 -> 改写为「昨天」
  const fixedTime = guardDraftTimeline({
    draftText: '上次那个体检跑一天挺累吧，晚上早点歇着',
    messages: historyMsgs,
    now: nowDec05,
  })
  assert.equal(fixedTime.ok, true)
  assert.equal(fixedTime.modified, true)
  assert.equal(fixedTime.text.includes('上次'), false)
  assert.ok(fixedTime.text.includes('昨天那个体检'))

  // 多句草稿：第一句有效，第二句重问已答问题 -> 只删去第二句
  const partialKeep = guardDraftTimeline({
    draftText: '成都今天风大出门戴好帽子。你体检什么时候去呀？',
    messages: historyMsgs,
    now: nowDec05,
  })
  assert.equal(partialKeep.ok, true)
  assert.equal(partialKeep.discarded, false)
  assert.equal(partialKeep.text, '成都今天风大出门戴好帽子。')

  // 主回复路径 ai.draft 端到端时间线注入与改写校验
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders(), settings: { ...storage.get().settings, twoMessageChance: 0, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } } })
    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        capturedPrompts.push(JSON.parse(bodyRaw).messages[0].content)
        return { choices: [{ message: { content: '上次那个体检辛苦啦，多喝水' } }], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } }
      },
    })
    const res = await ai.draft({
      contact: {
        name: PILOT_NAME,
        learning: {
          messages: [
            { role: 'contact', text: '明天去，今天去体检了', at: '2026-12-04T21:16:00+08:00' },
          ],
        },
      },
      incoming: '今天刚起床',
      incomingMeta: { sentAt: '2026-12-05T09:00:00+08:00' },
      now: nowDec05,
    })
    assert.equal(res.ok, true)
    assert.ok(capturedPrompts[0].includes('<pilot_explicit_timeline>'))
    assert.ok(capturedPrompts[0].includes('昨天 = 2026-12-04'))
    assert.equal(res.text.includes('上次'), false)
    assert.ok(res.text.includes('昨天那个体检'))
    assert.ok((storage.get().logs || []).some((l) => l.type === 'timeline_guard_rewritten'))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
