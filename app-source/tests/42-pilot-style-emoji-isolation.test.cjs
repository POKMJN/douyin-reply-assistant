// 风格融合、Emoji 频段与每周纯 Emoji <=2 硬闸、mood:low 全关协同、设置页与严格试点隔离单测
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage, defaults, migrateLegacy } = require('../electron/storage.cjs')
const { AiService, buildChatPrompt, buildChatMessages, providerCooldowns } = require('../electron/ai-service.cjs')
const { DAY_MS, evaluateTopicWarmth } = require('../electron/topic-warmth.cjs')

const PILOT_NAME = '测试联系人A'
const ROOT = path.resolve(__dirname, '..')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-pilot-iso-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
  ]
}

test('1. package.json 版本为合法 SemVer，settings.topicWarmth 默认为空名单且设置页开关齐全', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(defaults.settings.topicWarmth.enabled, true)
  assert.deepEqual(defaults.settings.topicWarmth.pilotContacts, [])
  assert.equal(defaults.settings.topicWarmth.pilotStartDate, '2026-12-08')

  const migrated = migrateLegacy({ settings: { topicWarmth: { enabled: false } } })
  assert.equal(migrated.settings.topicWarmth.enabled, false)
  assert.deepEqual(migrated.settings.topicWarmth.pilotContacts, [])

  const settingsJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'views', 'settings.js'), 'utf8')
  assert.ok(settingsJs.includes('data-path="settings.topicWarmth.enabled"'), '设置页必须提供总开关')
})

test('2. Emoji 硬闸：每周纯 Emoji <=2 次；第 3 次提示关闭且生成后改写为文字或丢弃；日志记录 hasEmoji', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-08T16:00:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, twoMessageChance: 0, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } },
    })

    let mode = 'pure_emoji'
    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(body.messages[0].content)
        const lastUser = String(body.messages.at(-1)?.content || '')
        if (lastUser.includes('请改写成带文字的简短回复')) {
          return mode === 'pure_emoji_unfixable'
            ? { choices: [{ message: { content: '😂' } }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }
            : { choices: [{ message: { content: '哈哈真的挺好笑呀' } }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }
        }
        return { choices: [{ message: { content: '😂' } }], usage: { prompt_tokens: 60, completion_tokens: 5, total_tokens: 65 } }
      },
    })

    const contact = {
      name: PILOT_NAME,
      profile: { personality: '喜欢看短剧' },
      learning: {
        messages: [
          { role: 'me', text: '今天过得咋样', at: new Date(now - 600000).toISOString() },
          { role: 'contact', text: '哈哈哈哈太逗了，你看那个段子了吗？', at: new Date(now - 300000).toISOString() },
        ],
      },
    }

    // 第 1 次纯 Emoji 放行
    const r1 = await ai.draft({ contact, incoming: '😭', now })
    assert.equal(r1.ok, true)
    assert.equal(r1.text, '😂')
    assert.equal(r1.isPureEmoji, true)
    assert.equal(r1.hasEmoji, true)
    assert.ok(capturedPrompts[0].includes('10%–30%'), '试点 prompt 应写入 Emoji 目标频段')
    assert.ok(capturedPrompts[0].includes('允许只回 1 个 Emoji'))

    // 第 2 次纯 Emoji 放行（间隔 1 小时）
    const r2 = await ai.draft({ contact, incoming: '👍', now: now + 3600000 })
    assert.equal(r2.ok, true)
    assert.equal(r2.text, '😂')

    // 第 3 次纯 Emoji 超出每周 2 次上限：prompt 关闭纯 Emoji 选项，且生成后拦截改写为带文字
    const r3 = await ai.draft({ contact, incoming: '🤣', now: now + 7200000 })
    assert.equal(r3.ok, true)
    assert.ok(capturedPrompts[2].includes('本周纯 Emoji 回复已达上限'), '第 3 次时 prompt 须关闭纯 Emoji 选项')
    assert.equal(r3.text, '哈哈真的挺好笑呀', '纯 Emoji 草稿被拦截后应改写为带文字')
    assert.equal(r3.isPureEmoji, false)
    assert.ok((storage.get().logs || []).some((l) => l.type === 'topic_warmth_emoji_blocked'))

    // 若改写仍输出纯 Emoji，必须整条丢弃
    mode = 'pure_emoji_unfixable'
    const r4 = await ai.draft({ contact, incoming: '🤣', now: now + 10800000 })
    assert.equal(r4.rejected, true)
    assert.equal(r4.text, '')

    // 验证每条已发草稿日志含 hasEmoji
    const draftLogs = (storage.get().logs || []).filter((l) => l.type === 'ai_draft')
    assert.ok(draftLogs.length >= 3)
    assert.equal(draftLogs[0].detail.hasEmoji, false)
    assert.equal(draftLogs.at(-1).detail.hasEmoji, true)

    // 超过 7 天后额度恢复
    const rAfterWeek = await ai.draft({ contact, incoming: '😂', now: now + 8 * DAY_MS })
    assert.equal(rAfterWeek.ok, true)
    assert.equal(rAfterWeek.text, '😂')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. mood:low 时 Emoji 全关且风格块不得覆盖 mood-gate 规则；争执质疑时严禁纯 Emoji', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-08T21:00:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, moodLowTest: { enabled: true }, twoMessageChance: 0, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } },
    })

    const capturedPrompts = []
    let nextReply = '唉，被骂了确实难受，先缓口气吧 😂'
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(body.messages[0].content)
        return { choices: [{ message: { content: nextReply } }], usage: { prompt_tokens: 70, completion_tokens: 15, total_tokens: 85 } }
      },
    })

    const resMoodLow = await ai.draft({
      contact: {
        name: PILOT_NAME,
        profile: { personality: '喜欢看短剧' },
        learning: { messages: [] },
      },
      incoming: '今天被领导骂了，心里好难受',
      now,
    })
    assert.equal(resMoodLow.ok, true)
    assert.equal(resMoodLow.mood, 'low')
    assert.equal(/\p{Extended_Pictographic}/u.test(resMoodLow.text), false, 'mood:low 时 Emoji 必须全关并剥离')
    assert.equal(resMoodLow.hasEmoji, false)
    assert.ok(capturedPrompts[0].includes('<mood_low_tone>'))
    assert.ok(capturedPrompts[0].includes('既有 mood:low 规则优先'))

    // 争执/质疑场景（如「你是不是人机」）：禁止只回表情，且触发换话题时带一句短带过、不自证
    nextReply = '😂'
    const resDispute = await ai.draft({
      contact: {
        name: PILOT_NAME,
        profile: { personality: '喜欢看短剧' },
        learning: {
          messages: [
            { role: 'me', text: '成都今天冷吗', at: new Date(now - 3600000).toISOString() },
            { role: 'contact', text: '还行', at: new Date(now - 1800000).toISOString() },
          ],
        },
      },
      incoming: '你是不是人机啊',
      now: now + 60000,
    })
    assert.equal(resDispute.rejected, true, '质疑/争执场景下纯 Emoji 草稿必须被拦截')
    assert.equal(resDispute.text, '')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('4. 试点隔离：非试点联系人冷暖返回 null，prompt 组装（直接调用与 ai.draft/spark）与开关关闭时逐字一致', async () => {
  const now = new Date('2026-12-08T15:00:00+08:00').getTime()
  const nonPilot = {
    name: '测试联系人C',
    profile: { relationship: '老朋友', personality: '爱吐槽' },
    learning: {
      messages: [
        { role: 'me', text: '今天忙啥呢', at: new Date(now - 3600000).toISOString() },
        { role: 'contact', text: '刚加班回来', at: new Date(now - 1800000).toISOString() },
      ],
      facts: [{ text: '喜欢吃辣', source_quote: '我就爱吃辣', at: new Date(now - 7200000).toISOString() }],
    },
  }

  assert.equal(evaluateTopicWarmth({ contact: nonPilot, incoming: '哦', now }), null)
  assert.equal(evaluateTopicWarmth({ contact: { name: PILOT_NAME }, incoming: '哦', settings: { topicWarmth: { enabled: false, pilotContacts: [PILOT_NAME] } }, now }), null)

  // 快照断言：buildChatPrompt 与 buildChatMessages 对非试点联系人绝不注入任何试点块
  const directPrompt = buildChatPrompt(nonPilot, '刚加班回来', [], { now })
  const directMessages = buildChatMessages(nonPilot, '刚加班回来', null, '', [], { now })
  assert.equal(directPrompt.includes('<pilot_'), false)
  assert.equal(directMessages[0].content, directPrompt)

  // ai.draft 与 draftSparkTaskMessage：非试点联系人在 topicWarmth.enabled=true 与 false 下发送给模型的 prompt 逐字完全一致
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const captureRun = async (enabled) => {
      const storage = new JsonStorage(path.join(dir, enabled ? 'on' : 'off'))
      storage.update({
        providers: makeProviders(),
        settings: { ...storage.get().settings, topicWarmth: { enabled, pilotContacts: [PILOT_NAME] }, twoMessageChance: 0 },
      })
      const captured = { chat: [], spark: [] }
      const origRandom = Math.random
      Math.random = () => 0.99 // 固定随机种子以校验逐字一致
      try {
        const ai = new AiService(storage, {
          memoryDir: path.join(dir, enabled ? 'mem-on' : 'mem-off'),
          transport: async (_u, _o, bodyRaw) => {
            const body = JSON.parse(bodyRaw)
            if (body.messages[0].content.includes('定时续火花')) {
              captured.spark.push(body.messages)
              return { choices: [{ message: { content: '上次说爱吃辣，最近找到好店没呀？' } }], usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 } }
            }
            captured.chat.push(body.messages)
            return { choices: [{ message: { content: '加班辛苦了呀，赶紧歇着' } }], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } }
          },
        })
        const chatRes = await ai.draft({ contact: nonPilot, incoming: '刚加班回来', now })
        const sparkRes = await ai.draftSparkTaskMessage({ contact: nonPilot, now })
        return { captured, chatRes, sparkRes, logs: storage.get().logs || [] }
      } finally {
        Math.random = origRandom
      }
    }

    const onRun = await captureRun(true)
    const offRun = await captureRun(false)

    assert.deepEqual(onRun.captured.chat, offRun.captured.chat, '非试点联系人主回复 prompt 必须逐字一致')
    assert.deepEqual(onRun.captured.spark, offRun.captured.spark, '非试点联系人续火花 prompt 必须逐字一致')
    assert.equal(onRun.chatRes.hasEmoji, undefined, '非试点联系人返回体不得新增试点字段')
    assert.equal(onRun.logs.some((l) => String(l.type || '').startsWith('topic_warmth') || String(l.type || '').startsWith('timeline_guard')), false)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
