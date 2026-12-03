// hydrogen 失败修复单测（全离线 stub）：
// ① 上限值（主回复 4096 / 问询钳制 800~2500 / 出口改写 1500）
// ④ 失败留痕（path + finishReason + usage.reasoning + httpStatus）
// ⑤ reasoning 尾行不再当正文 + 问询语言护栏（英文思考碎片夹具取自 2026-12-02 调查报告原文）
// ② reasoning_effort 走 providers 配置透传（仅回复/问询两路，续火花不带）
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const {
  AiService,
  providerCooldowns,
  choiceText,
  extractUsage,
  failureLogDetail,
  isNonChineseDominant,
  reasoningEffortOf,
  replyMaxTokens,
} = require('../electron/ai-service.cjs')

// 调查报告 §2 记录的 2026-11-30 起英文思考碎片原文（5 条回复留痕 + 1 条话题摘要污染）
const EN_FRAGMENTS = [
  "I've finalized my response",
  "I'm now focusing on the nuance",
  "I'm now clarifying the subject",
  "I'm now iterating on sentence structures",
  "I'm now zeroing in on the video's impact",
  "I'm now revising my response style and tone for this chat",
]

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-hfix-'))
}

function makeProviders(extra = {}) {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1', ...(extra.hydrogen || {}) },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1', ...(extra.flash || {}) },
  ]
}

function makeStorage(dir, providers, settingsExtra = {}) {
  const storage = new JsonStorage(dir)
  storage.update({
    providers,
    settings: { ...storage.get().settings, twoMessageChance: 0, ...settingsExtra },
  })
  return storage
}

const GOOD_REPLY = { choices: [{ message: { content: '哈哈哈，这也太逗了，你咋发现的' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160 } }

test('1. 上限值：replyMaxTokens 推理模型 4096；问询钳制 800~2500；出口改写 reasoningTokens 全量 1500', async () => {
  assert.equal(replyMaxTokens('gemini-4-hydrogen'), 4096)
  assert.equal(replyMaxTokens('custom-plain-model'), 1000)

  // 出口改写：源码级断言（默认 + 全部调用点）
  const src = fs.readFileSync(path.resolve(__dirname, '../electron/ai-service.cjs'), 'utf8')
  assert.ok(/reasoningTokens = 1500/.test(src), 'callDraftExit 默认 reasoningTokens 应为 1500')
  assert.equal(/reasoningTokens: (450|500|600)\b/.test(src), false, '不应再有 450/500/600 的出口改写思考预算')
  assert.ok((src.match(/reasoningTokens: 1500/g) || []).length >= 4, '四个调用点应全部传 1500')

  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = makeStorage(dir, makeProviders())
    const bodies = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => { bodies.push(JSON.parse(bodyRaw)); return GOOD_REPLY },
    })
    // 主回复路径：max_tokens 应为 4096
    const res = await ai.draft({
      contact: { name: '小王', profile: {}, learning: { messages: [] } },
      incoming: '在吗，今天忙不忙',
      now: new Date('2026-12-03T10:00:00').getTime(),
    })
    assert.equal(res.ok, true)
    assert.equal(bodies[0].max_tokens, 4096)

    // 问询路径：传 3000 被钳到 2500；传 100 抬到下限 800
    bodies.length = 0
    await ai.inquiryCompletion([{ role: 'user', content: '总结一下' }], { maxTokens: 3000 })
    assert.equal(bodies[0].max_tokens, 2500)
    bodies.length = 0
    await ai.inquiryCompletion([{ role: 'user', content: '总结一下' }], { maxTokens: 100 })
    assert.equal(bodies[0].max_tokens, 800)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. choiceText：content 为空时 reasoning 尾行绝不当正文（英文碎片夹具 + 中文尾行）', () => {
  for (const frag of EN_FRAGMENTS) {
    const out = { choices: [{ message: { content: '', reasoning_content: frag }, finish_reason: 'stop' }] }
    assert.equal(choiceText(out), '', `reasoning 碎片不得被当正文: ${frag}`)
  }
  // 多行 reasoning、尾行是看似正文的中文：同样按空内容处理
  const tailed = {
    choices: [{
      message: {
        content: '',
        reasoning_content: '先想想对方的意思\n再组织一下语言\n哈哈哈，这个视频笑死我了',
      },
      finish_reason: 'stop',
    }],
  }
  assert.equal(choiceText(tailed), '')
  // content 正常时照常返回 content
  assert.ok(choiceText({ choices: [{ message: { content: '哈哈哈太逗了' } }] }).includes('太逗'))
  // content 为数组形态照常拼接
  assert.ok(choiceText({ choices: [{ message: { content: [{ text: '你好' }, { text: '呀' }] } }] }).includes('你好'))
})

test('3. extractUsage 读 reasoning 明细；failureLogDetail 字段齐全且不误归因', () => {
  const usage = extractUsage({ usage: { prompt_tokens: 100, completion_tokens: 1600, total_tokens: 1700, completion_tokens_details: { reasoning_tokens: 1500 } } })
  assert.deepEqual(usage, { prompt: 100, completion: 1600, total: 1700, reasoning: 1500 })
  assert.equal(extractUsage({ usage: { prompt_tokens: 1, completion_tokens: 2 } }).reasoning, 0)
  assert.equal(extractUsage(null), null)

  const candidate = { name: '主模型Hydrogen', model: 'gemini-4-hydrogen' }
  const emptyErr = new Error('模型接口返回空内容或异常短回复，视为失败并自动切换备用模型')
  emptyErr.aiResponse = {
    choices: [{ message: { content: '' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 5000, completion_tokens: 2000, total_tokens: 7000, completion_tokens_details: { reasoning_tokens: 1980 } },
  }
  const detail = failureLogDetail(candidate, emptyErr, null, 'reply')
  assert.equal(detail.path, 'reply')
  assert.equal(detail.finishReason, 'length')
  assert.equal(detail.usage.reasoning, 1980)
  assert.equal(detail.usage.prompt, 5000)
  assert.equal(detail.httpStatus, 200)

  // 传输错误 + 残留 out：不得把上一候选的响应记到本次头上
  const netErr = new Error('模型接口请求失败（HTTP 503）')
  netErr.statusCode = 503
  const staleOut = { choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }
  const detail2 = failureLogDetail(candidate, netErr, staleOut, 'inquiry')
  assert.equal(detail2.finishReason, null)
  assert.equal(detail2.usage, null)
  assert.equal(detail2.httpStatus, 503)
})

test('4. 失败留痕端到端：主回复 hydrogen 空内容（finish=length）→ 日志带齐字段且 flash 兜底成功', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = makeStorage(dir, makeProviders())
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        if (body.model === 'gemini-4-hydrogen') {
          return {
            choices: [{ message: { content: '' }, finish_reason: 'length' }],
            usage: { prompt_tokens: 5000, completion_tokens: 2000, total_tokens: 7000, completion_tokens_details: { reasoning_tokens: 1980 } },
          }
        }
        return GOOD_REPLY
      },
    })
    const res = await ai.draft({
      contact: { name: '小王', profile: {}, learning: { messages: [] } },
      incoming: '在吗，今天忙不忙',
      now: new Date('2026-12-03T10:00:00').getTime(),
    })
    assert.equal(res.ok, true)
    assert.equal(res.model, 'gemini-3.8-flash')
    const failLog = (storage.get().logs || []).find((l) => l.type === 'ai_provider_failed' && l.detail?.path === 'reply')
    assert.ok(failLog, '应有 path=reply 的 ai_provider_failed 日志')
    assert.equal(failLog.detail.finishReason, 'length')
    assert.equal(failLog.detail.usage.reasoning, 1980)
    assert.equal(failLog.detail.usage.completion, 2000)
    assert.equal(failLog.detail.httpStatus, 200)
    assert.equal(failLog.detail.model, 'gemini-4-hydrogen')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('5. 问询语言护栏：hydrogen 返回英文思考碎片 → 按失败切 flash 且留痕；中文产出不误拦', async () => {
  assert.equal(isNonChineseDominant("I'm now focusing on the nuance"), true)
  assert.equal(isNonChineseDominant('哈哈哈 你家猫平时也这么嫌弃你吗'), false)
  assert.equal(isNonChineseDominant('这个 video 拍得是真好笑哈哈哈'), false)
  assert.equal(isNonChineseDominant(''), false)

  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = makeStorage(dir, makeProviders())
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        if (body.model === 'gemini-4-hydrogen') {
          return {
            choices: [{ message: { content: "I'm now focusing on the nuance" }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 300, completion_tokens: 320, total_tokens: 620, completion_tokens_details: { reasoning_tokens: 300 } },
          }
        }
        return { choices: [{ message: { content: '话题总结：最近在聊天气和周末安排' }, finish_reason: 'stop' }], usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 } }
      },
    })
    const res = await ai.inquiryCompletion([{ role: 'user', content: '总结一下最近的话题' }], { maxTokens: 400, minChars: 2, minChinese: 0 })
    assert.ok(res.text.includes('话题总结'))
    assert.equal(res.model, 'gemini-3.8-flash')
    const failLog = (storage.get().logs || []).find((l) => l.type === 'ai_provider_failed' && l.detail?.path === 'inquiry')
    assert.ok(failLog, '应有 path=inquiry 的 ai_provider_failed 日志')
    assert.ok(/非中文主导/.test(failLog.detail.error), `护栏错误文案应留痕，实际: ${failLog.detail.error}`)
    assert.equal(failLog.detail.finishReason, 'stop')
    assert.equal(failLog.detail.usage.reasoning, 300)
    assert.equal(failLog.detail.httpStatus, 200)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('6. reasoning_effort 走 providers 配置：回复/问询带、未配置不带、续火花路径不带', async () => {
  assert.equal(reasoningEffortOf({ reasoningEffort: 'low' }), 'low')
  assert.equal(reasoningEffortOf({ reasoningEffort: 'LOW' }), 'low')
  assert.equal(reasoningEffortOf({}), '')
  assert.equal(reasoningEffortOf({ reasoningEffort: 'bogus' }), '')

  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    // 配置了 reasoningEffort=low：draft 与 inquiry 的请求体都带 reasoning_effort
    const storage = makeStorage(dir, makeProviders({ hydrogen: { reasoningEffort: 'low' } }))
    const bodies = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        bodies.push(body)
        // 续火花路径 max_tokens=8192：回一条能过 validateOpener 的回扣型短句（与 tests\23 同款）
        if (body.max_tokens >= 8192) {
          return { choices: [{ message: { content: '你新买的露营天幕后来搭起来试了吗？' } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }
        }
        return GOOD_REPLY
      },
    })
    await ai.draft({
      contact: { name: '小王', profile: {}, learning: { messages: [] } },
      incoming: '在吗，今天忙不忙',
      now: new Date('2026-12-03T10:00:00').getTime(),
    })
    assert.equal(bodies[0].reasoning_effort, 'low')
    bodies.length = 0
    await ai.inquiryCompletion([{ role: 'user', content: '总结一下' }], { maxTokens: 400 })
    assert.equal(bodies[0].reasoning_effort, 'low')

    // 续火花路径：即使 provider 配置了也不发送 reasoning_effort（不在开启范围）
    bodies.length = 0
    const sparkRes = await ai.draftSparkTaskMessage({
      contact: {
        name: '林夕',
        profile: {},
        learning: {
          messages: [{ role: 'contact', text: '最近好累，周末露营天幕还没顾上拆', at: '2026-12-01T10:00:00Z' }],
          facts: [{ text: '新买了露营天幕', source_quote: '周末露营天幕还没顾上拆' }],
          topicLog: [{ text: '露营天幕', at: '2026-12-01T10:05:00Z' }],
        },
      },
      now: new Date('2026-12-03T10:00:00').getTime(),
    })
    assert.ok(sparkRes?.ok)
    assert.equal(bodies[0].reasoning_effort, undefined)

    // 未配置：draft 请求体不带 reasoning_effort 字段
    const storage2 = makeStorage(dir, makeProviders())
    const bodies2 = []
    const ai2 = new AiService(storage2, {
      memoryDir: path.join(dir, 'mem2'),
      transport: async (_u, _o, bodyRaw) => { bodies2.push(JSON.parse(bodyRaw)); return GOOD_REPLY },
    })
    providerCooldowns.clear()
    await ai2.draft({
      contact: { name: '小王', profile: {}, learning: { messages: [] } },
      incoming: '在吗，今天忙不忙',
      now: new Date('2026-12-03T10:00:00').getTime(),
    })
    assert.equal('reasoning_effort' in bodies2[0], false)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
