// Gemini 提示重构 + 空/短回复自动走备用 + 按联系人分开的本地 JSON 记忆测试
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const {
  AiService,
  buildChatPrompt,
  buildMediaAnalysisPrompt,
  isEmptyOrTooShortReply,
  providerCooldowns,
} = require('../electron/ai-service.cjs')
const {
  MEMORY_LIMITS,
  ContactMemoryStore,
  contactMemoryFileName,
  formatMemoryPromptBlock,
} = require('../electron/contact-memory.cjs')

const HYDROGEN = { name: '主模型', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const FLASH = { name: '备用模型', model: 'gemini-3.8-flash', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const SAMPLE_FRAME = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='

function makeTempAccountDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-memory-test-'))
}

test('Gemini 提示重构：分段标签清晰且完整保留 v4 语气锚点与视频事实护栏', () => {
  const prompt = buildChatPrompt(
    { name: '阿明', profile: { relationship: '朋友' }, learning: {} },
    '分享[视频]',
    [],
    { media: { frames: [SAMPLE_FRAME], mediaKind: 'video' }, memoryBlock: '【联系人本地记忆】\n- 称呼：明哥' },
  )
  for (const tag of ['<role>', '<core_rules>', '<media_rules>', '<tone_and_examples>', '<ethics>', '<context>', '<contact_memory>', '<output_format>']) {
    assert.ok(prompt.includes(tag), `prompt 应包含分段标签 ${tag}`)
  }
  for (const anchor of [
    '先咬细节，再谈口气',
    '禁万能夸',
    '画面细节词上锁',
    '哈哈哈”不是开场白',
    '人情味 v4：先有体感，再咬细节',
    'v4 正反例·扩充',
    '只认正片关键帧',
    '严禁旧话题污染与反向喝彩',
    '绝对禁止编造或脑补',
  ]) {
    assert.ok(prompt.includes(anchor), `必须保留锚点：${anchor}`)
  }

  const analysisPrompt = buildMediaAnalysisPrompt({ name: '阿明', profile: {} }, { frames: [SAMPLE_FRAME], mediaKind: 'video' })
  assert.ok(analysisPrompt.includes('<analysis_dimensions>'))
  assert.ok(analysisPrompt.includes('<fact_guardrails>'))
  assert.ok(analysisPrompt.includes('只认正片关键帧或原图序列里的真实可见信息'))
})

test('isEmptyOrTooShortReply：识别空串、纯标点、纯表情、残缺标签与异常短回复', () => {
  assert.equal(isEmptyOrTooShortReply(''), true)
  assert.equal(isEmptyOrTooShortReply('   \n '), true)
  assert.equal(isEmptyOrTooShortReply('...'), true)
  assert.equal(isEmptyOrTooShortReply('？？？'), true)
  assert.equal(isEmptyOrTooShortReply('😄😄'), true)
  assert.equal(isEmptyOrTooShortReply('【AI · gemini-'), true)
  assert.equal(isEmptyOrTooShortReply('好', { minChars: 2, minChinese: 2 }), true)
  assert.equal(isEmptyOrTooShortReply('ok', { minChars: 2, minChinese: 2 }), true)
  assert.equal(isEmptyOrTooShortReply('嗯嗯', { minChars: 2, minChinese: 2 }), false)
  assert.equal(isEmptyOrTooShortReply('哈哈笑死我了', { minChars: 2, minChinese: 2 }), false)
})

test('带图空回复降级：gemini-3.8-flash 视觉分析返回空内容时自动切换 gemini-4-hydrogen 出稿', async () => {
  providerCooldowns.clear()
  const calls = []
  const storage = createMemoryStorage({
    providers: [HYDROGEN, FLASH],
    contacts: [{ id: 'c1', name: '小美', profile: {}, learning: { messages: [] } }],
  })
  const transport = async (_url, _opts, body) => {
    const parsed = JSON.parse(String(body))
    const isAnalysis = String(parsed.messages?.[0]?.content || '').includes('先理解一条抖音私信')
    calls.push({ model: parsed.model, isAnalysis })
    if (parsed.model === 'gemini-4-hydrogen') {
      return { choices: [{ message: { content: '看得我都笑了，橘猫霸占键盘不让干活呢' } }] }
    }
    if (isAnalysis) {
      return { choices: [{ message: { content: '【内容类型】搞笑日常。橘猫趴在键盘上不让主人工作。\n话题记录：橘猫霸占键盘' } }] }
    }
    return { choices: [{ message: { content: '' } }] }
  }
  const ai = new AiService(storage, { transport })
  const res = await ai.draft({
    contact: storage.get().contacts[0],
    incoming: '分享[视频]',
    videoFrames: { frames: [SAMPLE_FRAME], mediaKind: 'video', detectedVideo: true, videoReady: true, decodedVideoFrames: 1 },
  })
  assert.equal(res.ok, true)
  assert.equal(res.model, 'gemini-4-hydrogen')
  assert.ok(res.text.includes('橘猫'))
  assert.ok(calls.some((c) => c.model === 'gemini-3.8-flash' && c.isAnalysis))
  assert.ok(calls.some((c) => c.model === 'gemini-4-hydrogen' && !c.isAnalysis))
  providerCooldowns.clear()
})

test('异常短回复降级：主模型仅返回单字或省略号时视为失败并走备用，绝不漏空', async () => {
  providerCooldowns.clear()
  const storage = createMemoryStorage({
    providers: [HYDROGEN, FLASH],
    contacts: [{ id: 'c1', name: '阿杰', profile: {}, learning: { messages: [] } }],
  })
  const models = []
  const transport = async (_url, _opts, body) => {
    const parsed = JSON.parse(String(body))
    models.push(parsed.model)
    if (parsed.model === 'gemini-4-hydrogen') {
      return { choices: [{ message: { content: '。' } }] }
    }
    return { choices: [{ message: { content: '昨晚加班到几点呀' } }] }
  }
  const ai = new AiService(storage, { transport })
  const res = await ai.draft({ contact: storage.get().contacts[0], incoming: '昨晚又加班了' })
  assert.equal(res.ok, true)
  assert.equal(res.model, 'gemini-3.8-flash')
  assert.equal(res.text, '昨晚加班到几点呀')
  assert.deepEqual(models, ['gemini-4-hydrogen', 'gemini-3.8-flash'])

  // 全模型都返回空内容时必须抛错，绝不漏出空回复
  providerCooldowns.clear()
  const aiAllEmpty = new AiService(storage, {
    transport: async () => ({ choices: [{ message: { content: '' } }] }),
  })
  await assert.rejects(
    () => aiAllEmpty.draft({ contact: storage.get().contacts[0], incoming: '在吗' }),
    /空内容|异常短回复/,
  )
  providerCooldowns.clear()
})

test('按联系人分开的本地 JSON 记忆：落盘、条数上限、长度上限与噪音过滤', () => {
  const dir = makeTempAccountDir()
  try {
    const store = new ContactMemoryStore({ storage: { filePath: path.join(dir, 'state.json') } })
    const expectedDir = path.join(dir, 'contact-memory')
    assert.equal(store.getDir(), expectedDir)

    const manyEvents = Array.from({ length: 15 }, (_, i) => ({
      text: `第${i}件事_${'长'.repeat(80)}`,
      at: new Date().toISOString(),
    }))
    manyEvents.push({ text: '最近没有消息', at: new Date().toISOString() })
    manyEvents.push({ text: '无法确认工作', at: new Date().toISOString() })

    store.write('阿杰', {
      callName: '杰哥',
      mentionedEvents: manyEvents,
      preferences: Array.from({ length: 12 }, (_, i) => ({ text: `喜欢喝美式${i}`, at: new Date().toISOString() })),
      unfinishedTopics: Array.from({ length: 8 }, (_, i) => ({ text: `约周末打球${i}`, at: new Date().toISOString() })),
      recentSummary: Array.from({ length: 8 }, (_, i) => ({ text: `最近聊到项目上线${i}`, at: new Date().toISOString() })),
    })
    store.write('小红', { callName: '红姐', preferences: [{ text: '喜欢吃螺蛳粉', at: new Date().toISOString() }] })

    const fileA = path.join(expectedDir, contactMemoryFileName('阿杰'))
    const fileB = path.join(expectedDir, contactMemoryFileName('小红'))
    assert.ok(fs.existsSync(fileA), '阿杰记忆文件应独立存在')
    assert.ok(fs.existsSync(fileB), '小红记忆文件应独立存在')

    const readA = store.read('阿杰')
    assert.equal(readA.callName, '杰哥')
    assert.ok(readA.mentionedEvents.length <= MEMORY_LIMITS.mentionedEventsMax)
    assert.ok(readA.preferences.length <= MEMORY_LIMITS.preferencesMax)
    assert.ok(readA.unfinishedTopics.length <= MEMORY_LIMITS.unfinishedTopicsMax)
    assert.ok(readA.recentSummary.length <= MEMORY_LIMITS.recentSummaryMax)
    assert.ok(readA.mentionedEvents.every((e) => [...e.text].length <= MEMORY_LIMITS.itemMaxChars))
    assert.ok(!readA.mentionedEvents.some((e) => e.text.includes('没有消息') || e.text.includes('无法确认')))

    const block = formatMemoryPromptBlock(readA)
    assert.ok(block.length <= MEMORY_LIMITS.promptBlockMaxChars)
    assert.ok(block.includes('杰哥'))
    assert.ok(!block.includes('螺蛳粉'), '不同联系人记忆严格隔离')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('多轮私信记忆回调：第一轮落盘 JSON，第二轮自动喂给模型并保留防编造约束', async () => {
  providerCooldowns.clear()
  const dir = makeTempAccountDir()
  try {
    const contact = { id: 'ajie', name: '阿杰', profile: { relationship: '好友' }, learning: { messages: [] } }
    const storage = createMemoryStorage({ providers: [HYDROGEN], contacts: [contact] })
    storage.filePath = path.join(dir, 'state.json')
    const capturedSystemPrompts = []
    let turn = 0
    const transport = async (_url, _opts, body) => {
      const parsed = JSON.parse(String(body))
      capturedSystemPrompts.push(String(parsed.messages?.[0]?.content || ''))
      turn += 1
      if (turn === 1) return { choices: [{ message: { content: '边牧精力可旺了，这周末去哪露营呀' } }] }
      return { choices: [{ message: { content: '可乐明天终于能撒欢跑了呀' } }] }
    }
    const ai = new AiService(storage, { transport })

    // 第一轮：对方自我介绍称呼、宠物喜好、周末计划
    const r1 = await ai.draft({
      contact,
      incoming: '叫我阿杰就行，我喜欢喝冰美式，刚养了只边牧叫可乐，周末准备带它去露营',
    })
    assert.equal(r1.ok, true)

    const saved = ai.getContactMemory(contact)
    assert.equal(saved.callName, '阿杰')
    assert.ok(saved.preferences.some((p) => p.text.includes('冰美式') || p.text.includes('边牧')))
    assert.ok(saved.mentionedEvents.some((e) => e.text.includes('露营')))
    assert.ok(saved.unfinishedTopics.length > 0)
    assert.ok(saved.recentSummary.length > 0)

    // 第二轮：同一联系人发后续消息，prompt 应自动注入第一轮记忆
    const r2 = await ai.draft({
      contact,
      incoming: '东西刚收拾好，明天就出发啦',
    })
    assert.equal(r2.ok, true)
    assert.ok(capturedSystemPrompts[1].includes('<contact_memory>'), '第二轮必须注入联系人记忆块')
    assert.ok(capturedSystemPrompts[1].includes('露营'), '第二轮应看到第一轮提过的露营')
    assert.ok(capturedSystemPrompts[1].includes('冰美式') || capturedSystemPrompts[1].includes('边牧'), '第二轮应看到第一轮提过的喜好')
    assert.ok(capturedSystemPrompts[1].includes('绝对禁止编造或脑补'), '必须带防编造护栏')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('公开评论隔离：公开评论回复不读取也不写入联系人私信记忆', async () => {
  providerCooldowns.clear()
  const dir = makeTempAccountDir()
  try {
    const contact = { id: 'lisa', name: 'Lisa', profile: {}, learning: { messages: [] } }
    const storage = createMemoryStorage({ providers: [HYDROGEN], contacts: [contact] })
    storage.filePath = path.join(dir, 'state.json')
    const capturedPrompts = []
    const ai = new AiService(storage, {
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        capturedPrompts.push(String(parsed.messages?.[0]?.content || ''))
        return { choices: [{ message: { content: '这步走得确实稳呀' } }] }
      },
    })
    // 预先写入一条私信记忆
    ai.memory.write(contact, {
      callName: '莉莎姐',
      preferences: [{ text: '喜欢喝拿铁', at: new Date().toISOString() }],
      mentionedEvents: [{ text: '上周刚考完驾照', at: new Date().toISOString() }],
    })

    // 公开评论回复场景
    const res = await ai.draft({
      contact,
      incoming: '我最喜欢吃螺蛳粉了，昨天去柳州玩',
      incomingMeta: { isPublicComment: true, scene: 'comment' },
    })
    assert.equal(res.ok, true)
    assert.ok(!capturedPrompts[0].includes('<contact_memory>'), '公开评论不得注入私信记忆')
    assert.ok(!capturedPrompts[0].includes('莉莎姐'), '公开评论不得带入私信称呼记忆')
    assert.ok(!capturedPrompts[0].includes('考完驾照'), '公开评论不得带入私信事件记忆')

    const after = ai.getContactMemory(contact)
    assert.ok(!after.preferences.some((p) => p.text.includes('螺蛳粉')), '公开评论内容不得写入私信记忆')
    assert.ok(!after.mentionedEvents.some((e) => e.text.includes('柳州')), '公开评论事件不得写入私信记忆')

    // 即使 contact.learning 里已有私信长期记忆与历史，公开评论提示词也不得泄漏私信历史
    const dmRichContact = {
      id: 'lisa2',
      name: 'Lisa2',
      profile: {},
      learning: {
        messages: [{ role: 'contact', text: '我昨天去医院复查了' }, { role: 'me', text: '复查结果还好吧' }],
        facts: [{ text: '对方在上海工作', at: new Date().toISOString() }],
        topicLog: [{ text: '聊了医院复查的事', at: new Date().toISOString() }],
        mediaLog: [{ summary: '分享了一段猫咪视频', at: new Date().toISOString() }],
      },
    }
    const leakedPrompts = []
    const ai2 = new AiService(createMemoryStorage({ providers: [HYDROGEN], contacts: [dmRichContact] }), {
      transport: async (_url, _opts, body) => {
        leakedPrompts.push(body)
        return { choices: [{ message: { content: '这镜头确实稳呀' } }] }
      },
    })
    await ai2.draft({
      contact: dmRichContact,
      incoming: '这个转场好丝滑',
      incomingMeta: { scene: 'public_comment' },
    })
    assert.ok(!leakedPrompts[0].includes('在上海工作'), '公开评论不得泄漏私信 facts')
    assert.ok(!leakedPrompts[0].includes('医院复查'), '公开评论不得泄漏私信历史对话与 topicLog')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('二级出口与记忆提取边界：mineFacts 输出无不误判失败、客服腔改写空响应自动走备用、动宾“我叫外卖”不误作称呼、静态图分析用 high', async () => {
  providerCooldowns.clear()
  const { extractMemoryFromTurn } = require('../electron/contact-memory.cjs')
  const falseCall = extractMemoryFromTurn({ contact: { name: '小明' }, incoming: '刚下班我叫外卖了，明天叫我起床' })
  assert.ok(!falseCall?.callName, '“我叫外卖/叫我起床”不得误提取为称呼')

  // 1) mineFacts 返回“无”时不应被 minChars=2 误判为空/短回复失败
  const storageFacts = createMemoryStorage({ providers: [HYDROGEN, FLASH], contacts: [] })
  let factCalls = 0
  const aiFacts = new AiService(storageFacts, {
    transport: async () => {
      factCalls += 1
      return { choices: [{ message: { content: '无' } }] }
    },
  })
  const mined = await aiFacts.mineFacts({ name: '小明', messages: [{ role: 'contact', text: '哈哈哈' }], existing: [] })
  assert.equal(mined.ok, true)
  assert.equal(mined.facts.length, 0)
  assert.equal(factCalls, 1, '输出“无”直接通过，不应触发故障转移')

  // 2) draft 内客服腔改写时，主模型返回空内容应自动切备用完成改写，且推理模型预算 >= 450
  const contact = { id: 'c2', name: '小周', profile: {}, learning: { messages: [] } }
  const storageDraft = createMemoryStorage({ providers: [HYDROGEN, FLASH], contacts: [contact] })
  storageDraft.update({ settings: { ...storageDraft.get().settings, twoMessageChance: 0 } })
  const rewriteBodies = []
  let stage = 0
  const aiRewrite = new AiService(storageDraft, {
    transport: async (_url, _opts, body) => {
      const parsed = JSON.parse(String(body))
      rewriteBodies.push(parsed)
      stage += 1
      if (stage === 1) return { choices: [{ message: { content: '我理解你的感受，感谢你的分享' } }] }
      if (parsed.model === 'gemini-4-hydrogen') return { choices: [{ message: { content: '' } }] }
      return { choices: [{ message: { content: '确实挺折腾的，赶紧歇会呀' } }] }
    },
  })
  const drafted = await aiRewrite.draft({ contact, incoming: '今天累坏了' })
  assert.equal(drafted.ok, true)
  assert.equal(drafted.text, '确实挺折腾的，赶紧歇会呀')
  assert.ok(rewriteBodies[1].max_tokens >= 450, '推理模型改写 max_tokens 不得被饿死在 100')

  // 3) 静态图媒体分析应启用 high detail 与字形结构核对提示
  const storageImg = createMemoryStorage({ providers: [HYDROGEN], contacts: [contact] })
  let analysisBody = null
  const aiImg = new AiService(storageImg, {
    transport: async (_url, _opts, body) => {
      analysisBody = JSON.parse(String(body))
      return { choices: [{ message: { content: '【内容类型】日常分享。蓝底上有白色数字7，顶横折明显。\n话题记录：分享蓝色背景数字图' } }] }
    },
  })
  const analyzed = await aiImg.analyzeMediaFrames({
    contact,
    incoming: '看图',
    media: { frames: [SAMPLE_FRAME], mediaKind: 'image', detectedVideo: false, frameDetail: 'low' },
    providers: [HYDROGEN],
  })
  assert.ok(analyzed.text.includes('数字7'))
  assert.equal(analysisBody.messages[1].content[1].image_url.detail, 'high')
  assert.ok(analysisBody.messages[0].content.includes('横折'))
  providerCooldowns.clear()
})
