// v1.3.7 修复轮单测（全离线 mock，$0）：
// 1 facts 智谱期跳过+垃圾迁移 2 兜底轮换+时段守卫 3 续火花同人同日去重
// 4 锚点新鲜度 5 时间错位守卫。审计实锤样本逐个覆盖。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const { DouyinService } = require('../electron/automation.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const {
  AiService,
  providerCooldowns,
  FALLBACK_GREETING_POOLS,
  pickRotatingFallbackGreeting,
  checkTimeOfDayGreeting,
  checkStaleEventAsToday,
  planFactsCleanup,
} = require('../electron/ai-service.cjs')

const HYDROGEN = { name: 'hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' }
const FLASH = { name: 'flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' }
const GLM = { name: 'zhipu', model: 'glm-4.7-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }
const NOON = new Date('2026-12-31T12:30:00+08:00').getTime()
const MORNING = new Date('2026-12-31T08:00:00+08:00').getTime()
const EVENING = new Date('2026-12-31T20:30:00+08:00').getTime()

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v137-'))
}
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
function baseContact(overrides = {}) {
  return {
    id: 'c1',
    name: '小明',
    profile: { relationship: '朋友' },
    learning: {
      messages: [
        { role: 'contact', text: '周末约了打羽毛球', at: '2026-12-28T10:00:00+08:00' },
        { role: 'me', text: '行呀', at: '2026-12-28T10:01:00+08:00' },
      ],
      facts: [{ text: '喜欢周末打羽毛球', source_quote: '周末约了打羽毛球', at: '2026-12-28T10:00:00+08:00' }],
      topicLog: [{ text: '聊了周末羽毛球', at: '2026-12-29T10:00:00+08:00' }],
      mediaLog: [],
    },
    ...overrides,
  }
}

// ---------- 1. facts 智谱期跳过 ----------
test('1a. analysisModel=glm 时 mineFacts/summarize 真正跳过：不调用、不落盘、有日志；切回 flash 自动恢复', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const existing = [{ at: '2026-12-20T10:00:00.000Z', text: '住在成都' }]
    storage.update({
      providers: [GLM, HYDROGEN, FLASH],
      contacts: [{ ...baseContact(), learning: { ...baseContact().learning, facts: existing, factsUpdatedAt: '2026-12-26' } }],
      settings: { analysisModel: 'glm-4.7-flash', autoLearnContacts: true },
    })
    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport(['对方喜欢喝冰美式'], calls),
    })
    const messages = [{ role: 'contact', text: '我在成都金凤区上班呢' }]
    const skipped = await ai.mineFacts({ name: '小明', messages, existing })
    assert.equal(skipped.skipped, true)
    assert.equal(skipped.reason, 'analysis_model_glm')
    assert.deepEqual(skipped.facts, existing, '跳过时原条目原时间戳返回，不得重盖')
    const skippedTopic = await ai.summarizeRecentTopic({ name: '小明', messages, existing: [] })
    assert.equal(skippedTopic.skipped, true)
    assert.equal(calls.length, 0, '智谱期不得调用模型挖掘')
    assert.ok((storage.get().logs || []).some((l) => l.type === 'ai_memory_mining_skipped_glm'), '跳过必须写可审计日志')
    assert.equal(storage.get().contacts[0].learning.factsUpdatedAt, '2026-12-26', 'factsUpdatedAt 不得逐日假刷新')

    // hydrogen/flash 恢复：依据配置自动恢复挖掘
    storage.update({ settings: { analysisModel: 'gemini-3.8-flash' } })
    const mined = await ai.mineFacts({ name: '小明', messages, existing })
    assert.equal(mined.skipped, undefined)
    assert.ok(calls.length >= 1)
    assert.ok(mined.facts.some((f) => f.text.includes('冰美式')))
    const keptOld = mined.facts.find((f) => f.text === '住在成都')
    assert.equal(keptOld.at, '2026-12-20T10:00:00.000Z', '存量条目保留原时间戳，不靠重写变新鲜')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('1b. excludeGlm 后非 GLM 全失败（V-API 403）时 mineFacts 明确 skipped，不假 ok 重写', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: [GLM, HYDROGEN],
      settings: { analysisModel: 'gemini-3.8-flash' },
    })
    const err = new Error('403 Forbidden')
    err.statusCode = 403
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport([err], []),
    })
    const existing = [{ at: '2026-12-20T10:00:00.000Z', text: '住在成都' }]
    const res = await ai.mineFacts({
      name: '小明',
      messages: [{ role: 'contact', text: '我在成都金凤区上班呢' }],
      existing,
    })
    assert.equal(res.skipped, true)
    assert.equal(res.reason, 'mining_provider_unavailable')
    assert.deepEqual(res.facts, existing)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('1c. v2.2.0 免费模型优先：GLM 跳过模型 memory_delta（防幻觉）但保留严格本地规则记忆；hydrogen 两者均落盘', async () => {
  providerCooldowns.clear()
  const deltaReply = '冰美式确实提神呀\n<memory_delta>{"facts":[{"category":"preference","text":"喜欢打网球","source_quote":"我最喜欢喝冰美式了"},{"category":"identity","text":"住在深圳","source_quote":"住在深圳"}],"emotion":{"state":"positive","intensity":2}}</memory_delta>'
  for (const [provider, analysisModel, shouldLandDelta] of [
    [GLM, 'glm-4.7-flash', false],
    [HYDROGEN, 'gemini-3.8-flash', true],
  ]) {
    const dir = makeTempDir()
    try {
      const storage = new JsonStorage(dir)
      storage.update({
        providers: [provider],
        contacts: [baseContact()],
        settings: { analysisModel, twoMessageChance: 0, showAiModelLabel: false },
      })
      const ai = new AiService(storage, {
        memoryDir: path.join(dir, 'mem'),
        transport: sequenceTransport([deltaReply], []),
      })
      const res = await ai.draft({
        contact: storage.get().contacts[0],
        incoming: '我最喜欢喝冰美式了',
        now: MORNING,
      })
      assert.equal(res.ok, true)
      const mem = ai.memory.read({ name: '小明' })
      const allMem = [...(mem.facts || []), ...(mem.preferences || [])].map((f) => String(f.text || ''))
      assert.equal(allMem.some((t) => t.includes('冰美式')), true, '明确自报偏好由本地规则抽取，免费模型期仍应落盘')
      assert.equal(allMem.some((t) => t.includes('网球') || t.includes('深圳')), shouldLandDelta && false, '无原文依据的幻觉 delta 均不得落盘')
      if (!shouldLandDelta) {
        assert.ok((storage.get().logs || []).some((l) => l.type === 'ai_memory_mining_skipped_glm'))
      }
    } finally {
      providerCooldowns.clear()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

// ---------- 1d. 存量垃圾 facts 迁移 ----------
function garbageContacts() {
  return [
    {
      name: '测试联系人E',
      learning: {
        facts: [
          { text: '喜欢有趣的内容和好玩的视频' }, // 泛化偏好无出处 -> 隔离
          { text: '住在成都' }, // 合法无出处具体事实 -> 保留
          { text: '平时爱看短剧', source_quote: '我平时爱看短剧' }, // 带出处 -> 保留
        ],
        topicLog: [],
      },
    },
    {
      name: '测试联系人D',
      learning: {
        facts: [
          { text: '简历内容厉害' },
          { text: '有过警察辅导经历' },
          { text: '月亮甜蜜记忆' },
          { text: '办信用卡麻烦' },
          { text: 'pref:兴趣、近期规划、习惯、住所城市等明确提及的事实' },
          { text: 'event:对方未提及任何可提炼的具体事实' },
          { text: '在成都做程序员' },
        ],
        topicLog: [],
      },
    },
    {
      name: '测试联系人B',
      learning: {
        facts: [
          { text: '困的也是状态' },
          { text: '困也是状态' },
          { text: '困的也是一种状态' },
          { text: '犯困也是一种状态' },
          { text: '养了一只猫' },
        ],
        topicLog: [],
      },
    },
  ]
}

test('1d. 垃圾 facts 迁移：提示词残留/未提及删除、疑似编造隔离、四变体合并、不误删、备份+幂等', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: [HYDROGEN], contacts: garbageContacts() })
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport(['好的呀'], []),
    })
    // contact-memory 文件里也放一条垃圾，验证双源清理
    ai.memory.write({ name: '测试联系人E' }, {
      contactName: '测试联系人E',
      facts: [{ text: 'event:对方未提及任何可提炼的具体事实' }, { text: '喜欢周末打羽毛球', source_quote: '周末约了打羽毛球' }],
      mentionedEvents: [],
      preferences: [],
      unfinishedTopics: [],
      recentSummary: [],
    })

    const first = ai.migrateGarbageFacts({ now: NOON })
    assert.equal(first.ok, true)
    assert.ok(first.removed >= 10, `应清理多条，实际 ${first.removed}`)
    assert.ok(first.backupFile && fs.existsSync(first.backupFile), '清理前必须写备份 JSON')
    const backup = JSON.parse(fs.readFileSync(first.backupFile, 'utf8'))
    assert.equal(backup.entries.length, first.removed)
    assert.ok(backup.entries.every((e) => e.contact && e.source && e.reason && e.item), '备份含联系人/来源/理由/原条目')
    assert.ok(backup.entries.some((e) => String(e.item.text).includes('未提及')))
    assert.ok(backup.entries.some((e) => String(e.item.text).includes('pref:')))

    const contacts = Object.fromEntries(storage.get().contacts.map((c) => [c.name, c]))
    const georgeTexts = contacts['测试联系人E'].learning.facts.map((f) => f.text)
    assert.deepEqual(georgeTexts.sort(), ['平时爱看短剧', '住在成都'].sort(), '合法条目不误删')
    assert.ok(contacts['测试联系人E'].learning.factsQuarantine.some((q) => q.item.text.includes('有趣的内容')), '泛化偏好隔离出活跃 facts')
    const qingTexts = contacts['测试联系人D'].learning.facts.map((f) => f.text)
    assert.deepEqual(qingTexts, ['在成都做程序员'], '情到四条疑似编造+两条垃圾全部移出活跃 facts')
    assert.equal(contacts['测试联系人D'].learning.factsQuarantine.length, 4, '四条疑似编造进隔离区')
    const meiTexts = contacts['测试联系人B'].learning.facts.map((f) => f.text)
    assert.deepEqual(meiTexts, ['养了一只猫'], '四变体合并后隔离，不再占活跃 facts')
    const memAfter = ai.memory.read({ name: '测试联系人E' })
    assert.ok(![...memAfter.facts, ...memAfter.mentionedEvents, ...memAfter.preferences]
      .some((f) => String(f.text).includes('未提及')), 'contact-memory 文件垃圾同步清理')
    assert.ok(memAfter.facts.some((f) => f.text.includes('羽毛球')), '带出处合法事实保留')
    assert.ok((storage.get().logs || []).some((l) => l.type === 'facts_cleanup_migration'), '迁移逐人记日志')

    // 幂等：再跑零清理、不新增备份
    const backupCount = fs.readdirSync(dir).filter((f) => f.startsWith('facts-cleanup-backup-')).length
    const second = ai.migrateGarbageFacts({ now: NOON + 60000 })
    assert.equal(second.removed, 0)
    assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('facts-cleanup-backup-')).length, backupCount)

    // 纯函数计划同样幂等
    const plan = planFactsCleanup(storage.get().contacts, {}, { now: NOON })
    assert.equal(plan.removed.length, 0)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 2. 兜底轮换 + 时段守卫 ----------
test('2a. 句池每时段>=6句、中午/晚上无早呀；同批不同人不同句、同一人连续多日不同句', () => {
  for (const [period, pool] of Object.entries(FALLBACK_GREETING_POOLS)) {
    assert.ok(pool.length >= 6, `${period} 句池应>=6`)
    assert.equal(new Set(pool).size, pool.length, `${period} 句池不得重句`)
  }
  for (const period of ['noon', 'afternoon', 'evening', 'lateNight']) {
    assert.ok(!FALLBACK_GREETING_POOLS[period].some((t) => /早呀|早上好|早安/.test(t)), `${period} 绝无早呀`)
  }
  const a = pickRotatingFallbackGreeting({ now: NOON, contactName: '甲' })
  const b = pickRotatingFallbackGreeting({ now: NOON, contactName: '乙', excludeTexts: [a] })
  assert.notEqual(a, b, '同批不同联系人不重样')
  assert.ok(FALLBACK_GREETING_POOLS.noon.includes(a))

  // 服务级台账：同批两人不同句；同一人次日不同句；重启（新实例同 storage）仍不同
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const ai = new AiService(storage, { memoryDir: path.join(dir, 'mem') })
    const first = ai.pickRotatingFallback('测试联系人E', NOON)
    const other = ai.pickRotatingFallback('测试联系人C', NOON)
    assert.notEqual(first, other)
    const nextDay = NOON + 86400000
    const aiRestarted = new AiService(new JsonStorage(dir), { memoryDir: path.join(dir, 'mem') })
    const second = aiRestarted.pickRotatingFallback('测试联系人E', nextDay)
    assert.notEqual(first, second, '同一人连续多日不同句（台账跨重启）')
    assert.ok(FALLBACK_GREETING_POOLS.noon.includes(second))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2b. 时段守卫正反例：中午/晚上早呀拦、晨间早呀放行、晚安时段判定', () => {
  assert.equal(checkTimeOfDayGreeting('早呀，站着呢？', new Date('2026-12-31T11:46:00+08:00').getTime()).blocked, true)
  assert.equal(checkTimeOfDayGreeting('早呀，今天顺顺当当的', NOON).blocked, true)
  assert.equal(checkTimeOfDayGreeting('早呀，今天顺顺当当的', EVENING).blocked, true)
  assert.equal(checkTimeOfDayGreeting('早呀，今天顺顺当当的', MORNING).blocked, false)
  assert.equal(checkTimeOfDayGreeting('中午好呀，吃饭没', NOON).blocked, false)
  assert.equal(checkTimeOfDayGreeting('中午好呀，吃饭没', EVENING).blocked, true)
  assert.equal(checkTimeOfDayGreeting('下午好呀', new Date('2026-12-31T15:00:00+08:00').getTime()).blocked, false)
  assert.equal(checkTimeOfDayGreeting('晚安啦', NOON).blocked, true)
  assert.equal(checkTimeOfDayGreeting('晚安啦', new Date('2026-12-31T23:30:00+08:00').getTime()).blocked, false)
  assert.equal(checkTimeOfDayGreeting('今早起晚了哈哈', EVENING).blocked, false, '回顾今早不误伤')
})

test('2c. 自动回复中午早呀被拦：再生仍命中走中午轮换兜底；再生合格则采纳', async () => {
  providerCooldowns.clear()
  for (const [responses, expectFallback] of [
    [['早呀，站着呢', '早呀，站着呢'], true],
    [['早呀，站着呢', '中午好呀，吃饭没'], false],
  ]) {
    const storage = createMemoryStorage({ providers: [HYDROGEN], contacts: [baseContact()] })
    storage.update({ settings: { twoMessageChance: 0, showAiModelLabel: false } })
    const calls = []
    const ai = new AiService(storage, { transport: sequenceTransport(responses, calls) })
    const res = await ai.draft({ contact: storage.get().contacts[0], incoming: '在吗', now: NOON })
    assert.equal(calls.length, 2, '共用再生预算恰好再生 1 次')
    assert.ok(!/早呀/.test(res.text), `中午绝无早呀，实际：${res.text}`)
    if (expectFallback) assert.ok(FALLBACK_GREETING_POOLS.noon.includes(res.text), `应走中午轮换兜底，实际：${res.text}`)
    else assert.equal(res.text, '中午好呀，吃饭没')
    assert.ok((storage.get().logs || []).some((l) => l.type === 'time_of_day_guard_blocked'), '拦截写日志')
    providerCooldowns.clear()
  }
})

test('2d. 续火花中午早呀被拦再生仍命中走轮换兜底；主动草稿同口径；第二账号等价', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: [HYDROGEN], contacts: [baseContact()], settings: { twoMessageChance: 0 } })
    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport(['早呀，站着呢？', '早呀，站着呢？'], calls),
    })
    const spark = await ai.draftSparkTaskMessage({ contact: baseContact(), now: NOON })
    assert.equal(spark.ok, true)
    assert.ok(FALLBACK_GREETING_POOLS.noon.includes(spark.text), `续火花应走中午轮换兜底：${spark.text}`)
    assert.equal(calls.length, 2)

    const proactiveCalls = []
    const ai2 = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport(['早呀，周末羽毛球打得咋样', '早呀，周末羽毛球打得咋样'], proactiveCalls),
    })
    const draft = await ai2.draftProactiveFollowup({
      contact: baseContact(),
      hook: { hookText: '周末约了打羽毛球', rule_id: 'test' },
      now: NOON,
    })
    assert.ok(draft && FALLBACK_GREETING_POOLS.noon.includes(draft.text), `主动草稿应走中午轮换兜底：${draft?.text}`)
    assert.equal(proactiveCalls.length, 2)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // 第二账号：独立 storage 同样拦截+兜底
  const dir2 = makeTempDir()
  try {
    const storage2 = new JsonStorage(dir2)
    storage2.update({ providers: [GLM], contacts: [baseContact()], settings: { analysisModel: 'glm-4.7-flash', twoMessageChance: 0, showAiModelLabel: false } })
    const aiAcc2 = new AiService(storage2, {
      memoryDir: path.join(dir2, 'mem'),
      transport: sequenceTransport(['早呀', '早呀'], []),
    })
    const res = await aiAcc2.draft({ contact: storage2.get().contacts[0], incoming: '在吗', now: NOON })
    assert.ok(FALLBACK_GREETING_POOLS.noon.includes(res.text), `第二账号中午兜底应为中午句：${res.text}`)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir2, { recursive: true, force: true })
  }
})

// ---------- 3. 续火花同人同日去重 ----------
test('3. 测试联系人E同日双任务/重试/重启只发一条，次日恢复发送', async () => {
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: [HYDROGEN],
      contacts: [{ name: '测试联系人E', profile: {}, learning: { messages: [], facts: [], topicLog: [] } }],
      automation: {
        paused: false,
        sparkTasks: [
          { id: 'st-1', name: '测试联系人E', time: '08:00', freq: 'daily', enabled: true, lastSentDate: '' },
          { id: 'st-2', name: '测试联系人E', time: '08:00', freq: 'daily', enabled: true, lastSentDate: '' },
        ],
      },
    })
    const sent = []
    let failSend = false
    const makeSvc = () => {
      const svc = new DouyinService({
        storage,
        emit: () => {},
        ai: { draftSparkTaskMessage: async () => ({ ok: true, text: '早呀，今天顺顺当当的', anchors: [] }) },
      })
      svc.sendMessage = async (name, text) => {
        sent.push({ name, text })
        if (failSend) throw new Error('页面已发送但后续校验抛错（模拟）')
        return { ok: true }
      }
      return svc
    }
    const day1 = new Date('2026-12-31T08:05:00+08:00').getTime()
    const svc = makeSvc()
    await svc.getSparkTaskEngine().tick(day1)
    assert.equal(sent.length, 1, '同人同日双任务只发一条')
    await svc.getSparkTaskEngine().tick(day1 + 3 * 60000)
    assert.equal(sent.length, 1, '3 分钟后重试 tick 不再发')
    // 重启后（新服务实例同 storage）仍去重
    const svcRestarted = makeSvc()
    await svcRestarted.getSparkTaskEngine().tick(day1 + 10 * 60000)
    assert.equal(sent.length, 1, '重启后基于落盘台账仍去重')
    assert.ok((storage.get().logs || []).some((l) => l.type === 'spark_task_deduped'), '去重跳过写日志')

    // 发送抛错（页面可能已发）当日也不重试双发
    storage.update({
      automation: {
        paused: false,
        sparkTasks: [{ id: 'st-3', name: '测试联系人C', time: '08:00', freq: 'daily', enabled: true, lastSentDate: '' }],
      },
      contacts: [
        { name: '测试联系人E', profile: {}, learning: { messages: [], facts: [], topicLog: [] } },
        { name: '测试联系人C', profile: {}, learning: { messages: [], facts: [], topicLog: [] } },
      ],
    })
    failSend = true
    const svc2 = makeSvc()
    // ai 草稿联系人名无关，统一返回同一文案
    await svc2.getSparkTaskEngine().tick(day1 + 20 * 60000)
    const afterFail = sent.length
    await svc2.getSparkTaskEngine().tick(day1 + 23 * 60000)
    assert.equal(sent.length, afterFail, '发送不确定后当日重试不得双发')

    // 次日恢复：测试联系人E新任务可再发
    failSend = false
    storage.update({
      automation: {
        paused: false,
        sparkTasks: [{ id: 'st-1', name: '测试联系人E', time: '08:00', freq: 'daily', enabled: true, lastSentDate: '2026-12-31' }],
      },
    })
    const before = sent.length
    await makeSvc().getSparkTaskEngine().tick(day1 + 86400000)
    assert.equal(sent.length, before + 1, '次日应恢复发送')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 4. 锚点新鲜度 ----------
test('4. >14天 topicLog 旧锚点不入池、无新鲜走轮换兜底不烧模型；新鲜锚点正常入池', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: [HYDROGEN] })
    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport(['马俊生那事后来咋样了呀'], calls),
    })
    const staleContact = {
      name: '第二账号联系人',
      profile: {},
      learning: {
        messages: [{ role: 'contact', text: '马俊生说周末去爬山', at: '2026-09-10T10:00:00+08:00' }],
        facts: [],
        topicLog: [{ text: '聊了马俊生爬山', at: '2026-09-10T10:05:00+08:00' }],
      },
    }
    const res = await ai.draftSparkTaskMessage({ contact: staleContact, now: MORNING })
    assert.equal(res.ok, true)
    assert.equal(res.fallback, true)
    assert.ok(FALLBACK_GREETING_POOLS.morning.includes(res.text), `无新鲜锚点走轮换兜底：${res.text}`)
    assert.deepEqual(res.anchors, [])
    assert.equal(calls.length, 0, '无新鲜锚点不烧模型硬凑旧话题')
    const staleLog = (storage.get().logs || []).find((l) => l.type === 'spark_anchor_stale_filtered')
    assert.ok(staleLog && staleLog.detail.excludedCount >= 1, '排除数写日志')

    // 新鲜锚点正常入池并生成
    const freshCalls = []
    const aiFresh = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport(['周末羽毛球后来打得咋样呀？'], freshCalls),
    })
    const fresh = await aiFresh.draftSparkTaskMessage({ contact: baseContact(), now: MORNING })
    assert.equal(fresh.ok, true)
    assert.ok(fresh.anchors.some((a) => a.includes('羽毛球')), '新鲜 topicLog 锚点入池')
    assert.equal(freshCalls.length, 1)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 5. 时间错位守卫 ----------
test('5a. 时间错位纯函数：12-05 入职在 12-31 说今天/祝贺被拦，真今天/回顾不误伤', () => {
  const messages = [
    { role: 'contact', text: '我明天入职了', at: '2026-12-04T20:00:00+08:00' },
    { role: 'me', text: '恭喜呀', at: '2026-12-04T20:01:00+08:00' },
  ]
  const hit = checkStaleEventAsToday('今天入职顺顺利利的吧', { messages, now: NOON })
  assert.equal(hit.blocked, true)
  assert.equal(hit.event, '入职')
  assert.equal(hit.eventDate, '2026-12-05')
  assert.equal(checkStaleEventAsToday('入职顺顺利利吧', { messages, now: NOON }).blocked, true, '旧事当新事祝贺也拦')
  assert.equal(checkStaleEventAsToday('刚入职还适应不', { messages, now: NOON }).blocked, true)
  assert.equal(checkStaleEventAsToday('入职后还顺顺利利的吧', { messages, now: NOON }).blocked, false, '回顾式不误伤')
  assert.equal(checkStaleEventAsToday('工作顺顺利利的', { messages, now: NOON }).blocked, false)
  // 真今天入职不拦
  const todayMessages = [{ role: 'contact', text: '我今天入职了', at: '2026-12-31T09:00:00+08:00' }]
  assert.equal(checkStaleEventAsToday('今天入职顺顺利利的吧', { messages: todayMessages, now: NOON }).blocked, false)
  // 明确日期事实证据
  const factHit = checkStaleEventAsToday('今天体检结果咋样', {
    messages: [],
    facts: [{ text: '12月4日去体检了', at: '2026-12-04T10:00:00+08:00' }],
    now: NOON,
  })
  assert.equal(factHit.blocked, true)
  assert.equal(factHit.eventDate, '2026-12-04')
})

test('5b. 续火花连续今天入职被拦：再生仍命中走轮换兜底且兜底无入职祝贺', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: [GLM], settings: { analysisModel: 'glm-4.7-flash' } })
    const calls = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: sequenceTransport(['今天入职顺顺利利的吧', '今天入职顺顺利利的吧'], calls),
    })
    const contact = {
      name: '测试联系人A',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '我明天入职了', at: '2026-12-04T20:00:00+08:00' },
          { role: 'contact', text: '周末约了打羽毛球', at: '2026-12-28T10:00:00+08:00' },
        ],
        facts: [{ text: '喜欢周末打羽毛球', source_quote: '周末约了打羽毛球', at: '2026-12-28T10:00:00+08:00' }],
        topicLog: [{ text: '聊了周末羽毛球', at: '2026-12-29T10:00:00+08:00' }],
      },
    }
    const res = await ai.draftSparkTaskMessage({ contact, now: NOON })
    assert.equal(res.ok, true)
    assert.ok(!res.text.includes('入职'), `兜底不得带入职祝贺：${res.text}`)
    assert.ok(FALLBACK_GREETING_POOLS.noon.includes(res.text))
    assert.equal(calls.length, 2, '再生预算恰好 1 次，不再连烧 19 次')
    const log = (storage.get().logs || []).find((l) => l.type === 'stale_event_guard_blocked')
    assert.ok(log && log.detail.event === '入职' && log.detail.eventDate === '2026-12-05', '日志记命中事件/日期/原文')
    assert.ok(log.detail.rejectedText.includes('今天入职'))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
