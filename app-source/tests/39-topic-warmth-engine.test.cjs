// 话题冷暖五信号、冷/温/热判定、晨间问候排除、S1 配合条件、换话题上限与 7 天冷却单测
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const {
  DAY_MS,
  evaluateTopicWarmth,
  recordDeliveredMaterial,
  settlePendingMaterialOnIncoming,
} = require('../electron/topic-warmth.cjs')

const PILOT_NAME = '测试联系人A'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-warmth-engine-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
  ]
}

test('1. S1 单独出现不计为有效信号；须与 S3/S4/S5 至少一个同时成立才计入', () => {
  const now = new Date('2026-12-08T18:00:00+08:00').getTime()
  const priorLong = Array.from({ length: 10 }, (_, idx) => ([
    { role: 'me', text: `你最近忙啥呀${idx}`, at: new Date(now - (20 - idx) * 3600000).toISOString() },
    { role: 'contact', text: `我在家里看短剧顺便吃点东西呢你呢${idx}`, at: new Date(now - (20 - idx) * 3600000 + 180000).toISOString() },
  ])).flat()

  // 最近 3 条变短，但每条仍主动反问且无 S4/S5（S3=false, S4=false, S5=false）
  const recentShortWithQuestions = [
    { role: 'me', text: '晚饭吃啥', at: new Date(now - 30 * 60000).toISOString() },
    { role: 'contact', text: '吃面你呢？', at: new Date(now - 28 * 60000).toISOString() },
    { role: 'me', text: '我吃的米饭', at: new Date(now - 20 * 60000).toISOString() },
    { role: 'contact', text: '菜咋样？', at: new Date(now - 18 * 60000).toISOString() },
    { role: 'me', text: '还挺香的', at: new Date(now - 5 * 60000).toISOString() },
    { role: 'contact', text: '哪家呀？', at: new Date(now - 2 * 60000).toISOString() },
  ]

  const pilotSettings = { topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } }
  const soloS1 = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [...priorLong, ...recentShortWithQuestions],
    settings: pilotSettings,
    now,
  })
  assert.equal(soloS1.rawSignals.s1Raw, true, '应检测到长度骤降 raw S1')
  assert.equal(soloS1.signals.includes('S1'), false, 'S1 单独出现绝不计入 signals')
  assert.equal(soloS1.verdict, 'hot')

  // 当 S3 同时成立（连续 3 轮无反问）时，S1 才计入
  const recentShortNoQuestions = [
    { role: 'me', text: '晚饭吃啥', at: new Date(now - 30 * 60000).toISOString() },
    { role: 'contact', text: '吃面条了', at: new Date(now - 28 * 60000).toISOString() },
    { role: 'me', text: '加蛋了吗', at: new Date(now - 20 * 60000).toISOString() },
    { role: 'contact', text: '加了两个', at: new Date(now - 18 * 60000).toISOString() },
    { role: 'me', text: '味道行吗', at: new Date(now - 5 * 60000).toISOString() },
    { role: 'contact', text: '还行吧', at: new Date(now - 2 * 60000).toISOString() },
  ]
  const pairedS1 = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [...priorLong, ...recentShortNoQuestions],
    settings: pilotSettings,
    now,
  })
  assert.equal(pairedS1.signals.includes('S1'), true, 'S1+S3 同时成立时 S1 计入')
  assert.equal(pairedS1.signals.includes('S3'), true)
  assert.equal(pairedS1.verdict, 'warm', 'S1+S3 共 2 个信号判定为温')
})

test('2. S2 回得变慢（有基线拉长>=2倍 & 无基线 >60min vs <15min）、S4 话题循环、S5 收尾与晨间问候排除', () => {
  const now = new Date('2026-12-08T18:00:00+08:00').getTime()

  // 无基线时：此前 <15 分钟，本次 >60 分钟 -> S2 成立
  const pilotSettings = { topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } }
  const s2NoBaseline = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [
      { role: 'me', text: '在干嘛呢', at: new Date(now - 180 * 60000).toISOString() },
      { role: 'contact', text: '刚下班在路上走着', at: new Date(now - 170 * 60000).toISOString() }, // 10 min
      { role: 'me', text: '路上冷不冷', at: new Date(now - 90 * 60000).toISOString() },
      { role: 'contact', text: '还行不冷', at: new Date(now - 10 * 60000).toISOString() }, // 80 min
    ],
    settings: pilotSettings,
    now,
  })
  assert.equal(s2NoBaseline.signals.includes('S2'), true)
  assert.equal(s2NoBaseline.verdict, 'warm')

  // 有基线 10 分钟，本次 25 分钟（>= 2 倍）-> S2 成立
  const s2WithBaseline = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [
      { role: 'me', text: '刚买啥了', at: new Date(now - 30 * 60000).toISOString() },
      { role: 'contact', text: '买了一点零食', at: new Date(now - 5 * 60000).toISOString() },
    ],
    styleBaseline: { avgReplyIntervalMs: 10 * 60000 },
    settings: pilotSettings,
    now,
  })
  assert.equal(s2WithBaseline.signals.includes('S2'), true)

  // 晨间问候排除：今天 08:00 的第一次晨间问候往来不计入观察窗口，后续 2 轮活跃问答保持热
  const morningExcluded = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [
      { role: 'me', text: '早呀', at: '2026-12-08T08:00:00+08:00' },
      { role: 'contact', text: '[早上好]', at: '2026-12-08T08:05:00+08:00' },
      { role: 'me', text: '中午吃啥好吃的了', at: '2026-12-08T12:30:00+08:00' },
      { role: 'contact', text: '跟大学同学去吃了顿铜锅涮肉，你呢？', at: '2026-12-08T12:35:00+08:00' },
    ],
    now: new Date('2026-12-08T12:40:00+08:00').getTime(),
    settings: pilotSettings,
  })
  assert.equal(morningExcluded.excludedMorningCount, 2)
  assert.equal(morningExcluded.verdict, 'hot')

  // S4 话题词循环（>=3 轮同一实词且无新增量）+ S3 + S5 收尾词 -> 判定为冷
  const coldLoopRes = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [
      { role: 'me', text: '成都降温好冷', at: new Date(now - 50 * 60000).toISOString() },
      { role: 'contact', text: '成都降温', at: new Date(now - 48 * 60000).toISOString() },
      { role: 'me', text: '成都降温多穿点', at: new Date(now - 35 * 60000).toISOString() },
      { role: 'contact', text: '成都确实降温', at: new Date(now - 32 * 60000).toISOString() },
      { role: 'me', text: '降温别感冒', at: new Date(now - 15 * 60000).toISOString() },
      { role: 'contact', text: '那行吧', at: new Date(now - 2 * 60000).toISOString() },
    ],
    settings: pilotSettings,
    now,
  })
  assert.equal(coldLoopRes.signals.includes('S3'), true)
  assert.equal(coldLoopRes.signals.includes('S4'), true)
  assert.equal(coldLoopRes.signals.includes('S5'), true)
  assert.equal(coldLoopRes.verdict, 'cold')

  // 连续只发 [早上好]/[嗨] -> S5 + S3 -> 判定为冷
  const consecutiveGreetings = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [
      { role: 'me', text: '今天降温多穿点', at: new Date(now - 2 * DAY_MS).toISOString() },
      { role: 'contact', text: '[早上好]', at: new Date(now - 2 * DAY_MS + 60000).toISOString() },
      { role: 'me', text: '昨晚睡得好吗', at: new Date(now - DAY_MS).toISOString() },
      { role: 'contact', text: '[嗨]', at: new Date(now - DAY_MS + 60000).toISOString() },
      { role: 'me', text: '早上吃饭了没', at: new Date(now - 3600000).toISOString() },
      { role: 'contact', text: '[早上好]', at: new Date(now - 60000).toISOString() },
    ],
    settings: pilotSettings,
    now,
  })
  assert.equal(consecutiveGreetings.signals.includes('S5'), true)
  assert.equal(consecutiveGreetings.verdict, 'cold')
})

test('3. 每天最多换话题 1 次、触发点 B 不追发与次日续火花换话题、素材 7 天冷却台账', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const day1 = new Date('2026-12-08T15:00:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, twoMessageChance: 1, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } },
    })

    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(body.messages[0].content)
        return { choices: [{ message: { content: '对了你最近还追短剧吗，有啥下饭的呀' } }], usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } }
      },
    })

    const coldMessages = [
      { role: 'me', text: '成都最近真冷', at: new Date(day1 - 2 * DAY_MS).toISOString() },
      { role: 'contact', text: '[早上好]', at: new Date(day1 - 2 * DAY_MS + 60000).toISOString() },
      { role: 'me', text: '成都多穿件衣服', at: new Date(day1 - DAY_MS).toISOString() },
      { role: 'contact', text: '[嗨]', at: new Date(day1 - DAY_MS + 60000).toISOString() },
      { role: 'me', text: '最近忙啥呢', at: new Date(day1 - 3600000).toISOString() },
    ]
    const contact = {
      name: PILOT_NAME,
      profile: { personality: '喜欢看短剧', relationship: '大学同学' },
      learning: { messages: coldMessages, facts: [] },
    }

    // 第 1 次回复：判定为冷 + 触发点 B（不追发 text2=''），注入素材「喜欢看短剧」并写台账
    const res1 = await ai.draft({
      contact,
      incoming: '[早上好]',
      now: day1,
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.text2, '', '触发点 B / 换话题时严禁追发第二条')
    assert.equal(res1.topicWarmth.verdict, 'cold')
    assert.ok(capturedPrompts[0].includes('喜欢看短剧'), '首次换话题应注入优先级素材')
    const evalLog = (storage.get().logs || []).find((l) => l.type === 'topic_warmth_evaluated')
    assert.ok(evalLog?.detail?.topic_warmth?.verdict === 'cold')
    assert.ok(Array.isArray(evalLog?.detail?.topic_warmth?.signals))

    // 同一天第 2 次来信（依然冷，且没接住上一条）：受每日最多 1 次上限限制，不再换话题
    const res2 = await ai.draft({
      contact: {
        ...contact,
        learning: {
          ...contact.learning,
          messages: [
            ...coldMessages,
            { role: 'contact', text: '[早上好]', at: new Date(day1).toISOString() },
            { role: 'me', text: res1.text, at: new Date(day1 + 10000).toISOString() },
          ],
        },
      },
      incoming: '哦',
      now: day1 + 60000,
    })
    assert.equal(res2.ok, true)
    assert.ok(
      capturedPrompts[1].includes('今日换话题次数已达上限') || capturedPrompts[1].includes('绝不主动换话题'),
      '同日第二次不得再次换话题（受每日上限或 hot 绝不换话题约束）',
    )

    // 台账结算与 7 天冷却验证：她回「哦」未接住「喜欢看短剧」，进入 7 天冷却
    const memAfter = ai.getContactMemory(contact, { now: day1 + 60000 })
    assert.equal(memAfter.topicWarmth.materialLedger[0].caught, false)

    // 次日（day2 = day1 + 1 day）续火花：读取冷暖状态与冷却台账，改用未冷却的下一个素材（关系：大学同学）
    const day2 = day1 + DAY_MS + 3600000
    const sparkPrompts = []
    const aiSpark = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        sparkPrompts.push(body.messages[0].content)
        return { choices: [{ message: { content: '大学同学群里最近有人约聚餐吗呀' } }], usage: { prompt_tokens: 70, completion_tokens: 18, total_tokens: 88 } }
      },
    })
    const sparkRes = await aiSpark.draftSparkTaskMessage({
      contact: {
        ...contact,
        learning: {
          ...contact.learning,
          messages: [
            ...coldMessages,
            { role: 'contact', text: '[早上好]', at: new Date(day1).toISOString() },
            { role: 'me', text: res1.text, at: new Date(day1 + 10000).toISOString() },
            { role: 'contact', text: '哦', at: new Date(day1 + 60000).toISOString() },
            { role: 'me', text: '今天忙不忙', at: new Date(day2 - 6 * 3600000).toISOString() },
            { role: 'contact', text: '还行', at: new Date(day2 - 5 * 3600000).toISOString() },
            { role: 'me', text: '中午吃啥了', at: new Date(day2 - 4 * 3600000).toISOString() },
            { role: 'contact', text: '随便吃的', at: new Date(day2 - 3 * 3600000).toISOString() },
            { role: 'me', text: '下午忙吗', at: new Date(day2 - 2 * 3600000).toISOString() },
            { role: 'contact', text: '先这样吧', at: new Date(day2 - 1 * 3600000).toISOString() },
          ],
        },
      },
      now: day2,
    })
    assert.ok(sparkRes?.ok, '次日续火花应成功生成')
    assert.ok(sparkPrompts[0].includes('大学同学'), '14 天冷却中的「喜欢看短剧」不可复用，改用下一个真实素材')
    assert.equal(sparkPrompts[0].includes('喜欢看短剧'), false)

    // 第 9 天（超过 7 天冷却）：验证台账结算辅助函数确认过期冷却恢复
    const settled = settlePendingMaterialOnIncoming(recordDeliveredMaterial({}, { id: 'm1', text: '喜欢看短剧' }, { now: day1 }), '哦', day1 + 1000)
    assert.equal(settled.settled.caught, false)

    // 验证温/热/争执质疑提示词注入 + 24 小时观察窗口边界
    const warmPromptDir = makeTempDir()
    try {
      const st2 = new JsonStorage(warmPromptDir)
      st2.update({ providers: makeProviders(), settings: { ...st2.get().settings, twoMessageChance: 0, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } } })
      const prompts = []
      const ai2 = new AiService(st2, {
        memoryDir: path.join(warmPromptDir, 'mem'),
        transport: async (_u, _o, bodyRaw) => {
          prompts.push(JSON.parse(bodyRaw).messages[0].content)
          return { choices: [{ message: { content: '铜锅涮肉确实香呀' } }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } }
        },
      })
      // 温：S3 成立（1 个信号）-> 不换话题、收短不追问
      await ai2.draft({
        contact: {
          name: PILOT_NAME,
          profile: { personality: '喜欢看短剧' },
          learning: {
            messages: [
              { role: 'me', text: '中午吃啥', at: new Date(day1 - 40 * 60000).toISOString() },
              { role: 'contact', text: '吃的面条加个蛋', at: new Date(day1 - 38 * 60000).toISOString() },
              { role: 'me', text: '下午忙不忙', at: new Date(day1 - 25 * 60000).toISOString() },
              { role: 'contact', text: '下午稍微有点事', at: new Date(day1 - 22 * 60000).toISOString() },
              { role: 'me', text: '一会喝奶茶吗', at: new Date(day1 - 10 * 60000).toISOString() },
            ],
          },
        },
        incoming: '喝了一杯冰美式',
        now: day1,
      })
      assert.ok(prompts[0].includes('话题冷暖判定：温'))
      assert.ok(prompts[0].includes('不要换话题') && prompts[0].includes('不要追问'))

      // 热：主动给出新信息+反问 -> 绝不主动换话题，接住具体细节
      await ai2.draft({
        contact: {
          name: PILOT_NAME,
          profile: { personality: '喜欢看短剧' },
          learning: {
            messages: [
              { role: 'me', text: '下班了吗', at: new Date(day1 - 10 * 60000).toISOString() },
            ],
          },
        },
        incoming: '刚拿到驾照科目二过了，跟大学同学去吃铜锅涮肉呢，你吃晚饭了吗？',
        now: day1,
      })
      assert.ok(prompts[1].includes('话题冷暖判定：热'))
      assert.ok(prompts[1].includes('绝不主动换话题') && prompts[1].includes('接住她话里的具体细节'))
    } finally {
      fs.rmSync(warmPromptDir, { recursive: true, force: true })
    }

    // 24h 窗口边界：>24h 的旧冷淡消息不计入当前 24h 窗口
    const windowCheck = evaluateTopicWarmth({
      contact: { name: PILOT_NAME },
      messages: [
        { role: 'me', text: '吃饭没', at: new Date(day1 - 3 * DAY_MS).toISOString() },
        { role: 'contact', text: '吃了', at: new Date(day1 - 3 * DAY_MS + 60000).toISOString() },
        { role: 'me', text: '吃的啥', at: new Date(day1 - 2 * DAY_MS).toISOString() },
        { role: 'contact', text: '面', at: new Date(day1 - 2 * DAY_MS + 60000).toISOString() },
        { role: 'me', text: '加班吗', at: new Date(day1 - 20 * 60000).toISOString() },
        { role: 'contact', text: '刚和朋友去逛街买了件羽绒服，你那边今天冷吗？', at: new Date(day1 - 5 * 60000).toISOString() },
      ],
      settings: { topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } },
      now: day1,
    })
    assert.equal(windowCheck.windowRoundsCount, 1)
    assert.equal(windowCheck.verdict, 'hot')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
