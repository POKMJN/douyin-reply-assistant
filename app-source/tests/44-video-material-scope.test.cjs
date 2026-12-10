// 修复②：视频内容只用于当次回复，不进跨时段素材池（离线 $0）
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
  collectMediaRoundMessageIndexes,
  isMediaRoundMessage,
} = require('../electron/ai-service.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-video-scope-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1', capabilities: ['vision'] },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1', capabilities: ['vision'] },
  ]
}

test('1. 唯一话题是视频：续火花素材池完全剔除视频标题/视频话题/视频轮我方回复，走空素材普通问候', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })
    const capturedBodies = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const parsed = JSON.parse(bodyRaw)
        capturedBodies.push(parsed)
        return {
          choices: [{ message: { content: '今天天气真不错，你那儿暖和吗' } }],
          usage: { prompt_tokens: 80, completion_tokens: 18, total_tokens: 98 },
        }
      },
    })

    const t1 = '2026-12-09T19:00:00.000Z'
    const t2 = '2026-12-09T19:01:00.000Z'
    const t3 = '2026-12-09T19:05:00.000Z'
    const contact = {
      name: '测试联系人C',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '分享[视频]', videoPageTitle: '橘猫打翻陶瓷花瓶全过程', isMediaCard: true, at: t1 },
          { role: 'me', text: '这只橘猫把花瓶推下去太逗了', at: t2 },
        ],
        topicLog: [
          { at: t3, text: '聊了橘猫打翻花瓶视频', source: 'media' },
          { at: t3, text: '昨天关于橘猫打翻花瓶的搞笑视频' }, // 无标记存量条目，at 之前全是媒体占位
        ],
        mediaLog: [
          { at: t3, kind: 'video', summary: '橘猫把陶瓷花瓶推倒在地上' },
        ],
        facts: [
          { text: '喜欢分享橘猫花瓶视频', source_quote: '分享[视频]', at: t1 },
          { text: '觉得橘猫推花瓶很逗', source_quote: '这只橘猫把花瓶推下去太逗了', at: t2 },
        ],
      },
    }

    const res = await ai.draftSparkTaskMessage({
      contact,
      now: new Date('2026-12-10T09:00:00+08:00').getTime(),
    })

    assert.ok(res?.ok, '素材全为空时应走普通问候路径正常返回，不报错')
    assert.deepEqual(res.anchors, [], '视频来源素材全部弃用后 anchors 应为空')

    const sentPayload = JSON.stringify(capturedBodies[0].messages)
    assert.equal(sentPayload.includes('橘猫'), false, '送入模型的上下文不得包含视频标题/话题/视频回复原文')
    assert.equal(sentPayload.includes('花瓶'), false, '送入模型的上下文不得包含视频轮我方回复或存量 topicLog')
    assert.equal(sentPayload.includes('陶瓷'), false, '送入模型的上下文不得包含 mediaLog 摘要')
    assert.equal(res.text.includes('橘猫') || res.text.includes('花瓶'), false, '生成结果不得引用视频内容')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. 混合场景：视频轮 + 真实文字话题 → 素材只保留文字话题，视频素材全部弃用', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })
    const capturedBodies = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const parsed = JSON.parse(bodyRaw)
        capturedBodies.push(parsed)
        return {
          choices: [{ message: { content: '周末露营天幕搭得咋样啦' } }],
          usage: { prompt_tokens: 90, completion_tokens: 18, total_tokens: 108 },
        }
      },
    })

    const contact = {
      name: '测试联系人D',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '分享[视频]', videoPageTitle: '川西雪山自驾攻略', isMediaCard: true, at: '2026-12-09T10:00:00Z' },
          { role: 'me', text: '川西雪山日照金山也太美了', at: '2026-12-09T10:01:00Z' },
          { role: 'contact', text: '周末想找草坪试试新买的露营天幕', at: '2026-12-09T20:00:00Z' },
          { role: 'me', text: '选个背风的草坪', at: '2026-12-09T20:02:00Z' },
        ],
        topicLog: [
          { at: '2026-12-09T10:05:00Z', text: '川西雪山视频分享', source: 'media' },
          { at: '2026-12-09T20:05:00Z', text: '周末草坪搭露营天幕' },
        ],
        facts: [
          { text: '新买了露营天幕', source_quote: '周末想找草坪试试新买的露营天幕', at: '2026-12-09T20:00:00Z' },
          { text: '看川西雪山视频', source_quote: '分享[视频]', at: '2026-12-09T10:00:00Z' },
        ],
      },
    }

    const res = await ai.draftSparkTaskMessage({
      contact,
      now: new Date('2026-12-10T09:00:00+08:00').getTime(),
    })

    assert.ok(res?.ok)
    const promptDump = JSON.stringify(capturedBodies[0].messages)
    assert.ok(promptDump.includes('露营天幕'), '真实文字话题与事实必须保留')
    assert.equal(promptDump.includes('川西'), false, '视频标题与视频回复不得混入素材')
    assert.equal(promptDump.includes('日照金山'), false, '视频轮我方回复不得混入素材')
    assert.ok(res.anchors.some((a) => a.includes('露营天幕')))
    assert.ok(!res.anchors.some((a) => a.includes('川西') || a.includes('日照金山')))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. 媒体轮工具函数单测：collectMediaRoundMessageIndexes 只标出纯媒体轮消息', () => {
  const messages = [
    { role: 'contact', text: '今天体检咋样呀' },             // 0: 文字轮
    { role: 'me', text: '挺顺利的' },                        // 1: 文字轮
    { role: 'contact', text: '分享[视频]' },                 // 2: 媒体轮起点
    { role: 'me', text: '这只猫把水杯打翻了好搞笑' },         // 3: 媒体轮我方回复
    { role: 'contact', text: '分享[图集]' },                 // 4: 紧接又一个媒体轮
    { role: 'me', text: '这组风景真好看' },                   // 5: 媒体轮我方回复
    { role: 'contact', text: '明天去爬山吗' },               // 6: 回归文字轮
    { role: 'me', text: '去呀' },                            // 7: 文字轮
    { role: 'contact', text: '分享[评论]' },                 // 8: 对方发占位后立刻自己配了实质文字
    { role: 'contact', text: '你看这条神评笑死我了' },       // 9: 同轮有对方实质文字 → 不算纯媒体轮
    { role: 'me', text: '确实好笑' },                        // 10: 针对实质文字的回复
  ]
  const idxSet = collectMediaRoundMessageIndexes(messages)
  assert.deepEqual([...idxSet].sort((a, b) => a - b), [2, 3, 4, 5])
  assert.equal(isMediaRoundMessage(messages, 0), false)
  assert.equal(isMediaRoundMessage(messages, 2), true)
  assert.equal(isMediaRoundMessage(messages, 3), true)
  assert.equal(isMediaRoundMessage(messages, 5), true)
  assert.equal(isMediaRoundMessage(messages, 6), false)
  assert.equal(isMediaRoundMessage(messages, 9), false)
})

test('4. 回归：带媒体的 draft() 调用后 recordMediaContext 仍写 mediaLog 与 source:media 的 topicLog，当次 prompt 仍含媒体上下文', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const contact = {
      id: '小明',
      name: '小明',
      profile: {},
      learning: { messages: [], facts: [], topicLog: [], mediaLog: [] },
    }
    storage.update({ providers: makeProviders(), contacts: [contact] })

    let callIdx = 0
    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(body.messages)
        callIdx += 1
        if (callIdx === 1) {
          return { choices: [{ message: { content: '视频里一只猫把水杯打翻了。\n话题记录：分享了猫打翻水杯视频' } }] }
        }
        return { choices: [{ message: { content: '那只猫也太皮了吧哈哈' } }] }
      },
    })

    const media = {
      frames: ['data:image/jpeg;base64,/9j/4AAQSkZJRg=='],
      mediaKind: 'video',
      detectedVideo: true,
      videoReady: true,
      decodedVideoFrames: 1,
      confidence: 'high',
    }
    const draftRes = await ai.draft({
      contact: storage.get().contacts[0],
      incoming: '分享[视频]',
      videoFrames: media,
    })

    assert.equal(draftRes.ok, true)
    assert.ok(JSON.stringify(capturedPrompts[1]).includes('视频理解结果'), '当次回复 prompt 仍包含媒体上下文')
    const updated = storage.get().contacts[0]
    assert.equal(updated.learning.mediaLog.length, 1, 'mediaLog 照常落库')
    const mediaTopic = updated.learning.topicLog.find((t) => t.source === 'media')
    assert.ok(mediaTopic, 'recordMediaContext 写入的 topicLog 必须带 source: "media"')
    assert.ok(mediaTopic.text.includes('水杯'))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('5. summarizeRecentTopic：纯媒体占位窗口不新增条目直接返回 existing；混合窗口带 source:mixed-media；纯文字窗口无 media 标记', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })
    let modelCalls = 0
    const capturedTranscripts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        modelCalls += 1
        const body = JSON.parse(bodyRaw)
        capturedTranscripts.push(body.messages.at(-1)?.content || '')
        return { choices: [{ message: { content: '聊了周末去成都公园露营，互动挺热络' } }] }
      },
    })

    const existing = [{ at: '2026-12-08T10:00:00Z', text: '聊了成都天气' }]

    // 5a. 纯媒体占位窗口 → 不调用模型，直接原样返回 existing
    const pureMediaRes = await ai.summarizeRecentTopic({
      name: '小明',
      messages: [
        { role: 'contact', text: '分享[视频]' },
        { role: 'me', text: '这视频里的狗太呆萌了' },
        { role: 'contact', text: '分享[图集]' },
        { role: 'me', text: '风景挺好看' },
      ],
      existing,
    })
    assert.equal(modelCalls, 0, '纯媒体占位窗口不得触发总结模型调用')
    assert.deepEqual(pureMediaRes.topics, existing, '纯媒体占位窗口必须原样返回 existing')

    // 5b. 混合窗口（含视频轮 + 对方实质文字）→ 只把非媒体消息送入总结，新条目带 source: 'mixed-media'
    const mixedRes = await ai.summarizeRecentTopic({
      name: '小明',
      messages: [
        { role: 'contact', text: '分享[视频]' },
        { role: 'me', text: '这只狗子真皮' },
        { role: 'contact', text: '周末想去公园露营' },
        { role: 'me', text: '好呀注意防晒' },
      ],
      existing,
    })
    assert.equal(modelCalls, 1)
    assert.equal(capturedTranscripts[0].includes('狗子'), false, '混合窗口总结不得喂入视频轮我方回复')
    assert.ok(capturedTranscripts[0].includes('公园露营'))
    assert.equal(mixedRes.topics.length, 2)
    assert.equal(mixedRes.topics.at(-1).source, 'mixed-media')

    // 5c. 纯文字窗口 → 新条目不带 source: 'media' / 'mixed-media'
    const textOnlyRes = await ai.summarizeRecentTopic({
      name: '小明',
      messages: [
        { role: 'contact', text: '今天工作忙完了' },
        { role: 'me', text: '早点休息呀' },
      ],
      existing,
    })
    assert.equal(modelCalls, 2)
    assert.equal(textOnlyRes.topics.at(-1).source, undefined)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('6. draftProactiveFollowup 与 cleanFilteredTopicMaterials：过滤媒体轮 facts/unfinishedTopics/media_card，保留非视频素材', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })
    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(JSON.stringify(body.messages))
        return {
          choices: [{ message: { content: '你说周末要去看成都那个展，后来约好时间了吗？' } }],
          usage: { prompt_tokens: 90, completion_tokens: 18, total_tokens: 108 },
        }
      },
    })

    const contact = {
      name: '小周',
      profile: { personality: '喜欢摄影' },
      learning: {
        messages: [
          { role: 'contact', text: '分享[视频]', videoPageTitle: '极限滑板翻车集锦', isMediaCard: true, at: '2026-12-09T11:00:00Z' },
          { role: 'me', text: '滑板摔那下看着都疼', at: '2026-12-09T11:01:00Z' },
          { role: 'contact', text: '周末打算去看成都摄影展', at: '2026-12-09T16:00:00Z' },
        ],
        facts: [
          { text: '爱看滑板翻车视频', source_quote: '分享[视频]', at: '2026-12-09T11:00:00Z' },
          { text: '周末去看成都摄影展', source_quote: '周末打算去看成都摄影展', at: '2026-12-09T16:00:00Z' },
        ],
        topicLog: [
          { at: '2026-12-09T11:05:00Z', text: '滑板翻车视频', source: 'media' },
          { at: '2026-12-09T11:06:00Z', text: '讨论滑板摔倒视频', source: 'mixed-media' },
          { at: '2026-12-09T16:05:00Z', text: '聊了成都摄影展计划' },
        ],
      },
    }

    const res = await ai.draftProactiveFollowup({
      contact,
      hook: { rule_id: 'plan_then', hookText: '周末打算去看成都摄影展' },
      now: new Date('2026-12-10T10:00:00+08:00').getTime(),
    })
    assert.ok(res?.ok)
    assert.equal(capturedPrompts[0].includes('滑板'), false, 'proactive 取材不得包含视频话题或视频轮我方回复')
    assert.ok(capturedPrompts[0].includes('成都摄影展'), 'proactive 必须保留非视频事实与话题')

    // cleanFilteredTopicMaterials：剔除历史 media_card 与视频轮素材，保留文字事实与长期背景
    const { cleanFilteredTopicMaterials } = require('../electron/ai-service.cjs')
    const cleaned = cleanFilteredTopicMaterials({
      contact,
      messages: contact.learning.messages,
      now: new Date('2026-12-10T10:00:00+08:00').getTime(),
    })
    const availTexts = cleaned.available.map((x) => x.text)
    assert.equal(availTexts.some((t) => t.includes('滑板')), false, 'historical media_card 与视频 fact 必须被剔除')
    assert.ok(availTexts.includes('周末去看成都摄影展'))
    assert.ok(availTexts.includes('喜欢摄影'))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('7. mineFacts：纯媒体轮窗口直接跳过模型调用，不写入视频衍生事实', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })
    let calls = 0
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => {
        calls += 1
        return { choices: [{ message: { content: '喜欢看猫视频' } }] }
      },
    })
    const existing = [{ at: '2026-12-08T10:00:00Z', text: '住在成都' }]
    const res = await ai.mineFacts({
      name: '小明',
      messages: [
        { role: 'contact', text: '分享[视频]' },
        { role: 'me', text: '这只猫打翻杯子真好笑' },
      ],
      existing,
    })
    assert.equal(calls, 0, '纯媒体轮不得触发 mineFacts 模型调用')
    assert.equal(res.ok, true)
    assert.deepEqual(res.facts.map((f) => f.text), ['住在成都'])
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

