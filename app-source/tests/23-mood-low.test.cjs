// 情绪模块小测试（允许以低落情绪回复）+ 日志显示层合并渲染单测（全离线 stub）
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
require('./setup.cjs')

const { JsonStorage, defaults } = require('../electron/storage.cjs')
const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const { ContactMemoryStore } = require('../electron/contact-memory.cjs')
const {
  localDateStr,
  extractRecentContactBlockText,
  evaluateMoodLowGate,
} = require('../electron/mood-gate.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-mood-low-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
  ]
}

test('1. storage 默认值包含 settings.moodLowTest.enabled=true 且门控开关关时零变化', async () => {
  assert.equal(defaults.settings.moodLowTest.enabled, true)

  const offRes = evaluateMoodLowGate({
    incomingText: '今天好累，快撑不住了',
    emotion: { state: 'neutral', intensity: 1 },
    contactFlags: {},
    moodLowState: null,
    enabled: false,
    now: new Date('2026-12-02T12:00:00').getTime(),
  })
  assert.equal(offRes.allow, false)
  assert.equal(offRes.reason, 'switch_disabled')

  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, moodLowTest: { enabled: false }, twoMessageChance: 0 },
    })
    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(body.messages[0].content)
        return { choices: [{ message: { content: '早点休息吧，别硬扛了' } }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } }
      },
    })
    const res = await ai.draft({
      contact: { name: '小王', profile: {}, learning: { messages: [] } },
      incoming: '今天好累，快撑不住了',
      now: new Date('2026-12-02T12:00:00').getTime(),
    })
    assert.equal(res.ok, true)
    assert.equal(res.mood, '')
    assert.equal(res.trace.includes('mood:low'), false)
    assert.equal(capturedPrompts[0].includes('<mood_low_tone>'), false)
    assert.equal((storage.get().logs || []).some((l) => l.type === 'mood_low_reply'), false)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. 开关开 + 低落信号命中（含被领导骂了/刚分手/深夜emo/[困]）→ 注入指令且 trace 与日志落盘', async () => {
  const nowMs = new Date('2026-12-02T22:00:00').getTime()
  for (const sample of ['今天好累', '被领导骂了', '刚分手', '深夜 emo', '[困][困][困]', '心累，有点难受']) {
    const gate = evaluateMoodLowGate({
      incomingText: sample,
      emotion: { state: 'neutral', intensity: 1 },
      contactFlags: {},
      moodLowState: null,
      enabled: true,
      now: nowMs,
    })
    assert.equal(gate.allow, true, `应命中低落信号: ${sample}`)
  }

  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, moodLowTest: { enabled: true }, twoMessageChance: 0 },
    })
    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(body.messages[0].content)
        return { choices: [{ message: { content: '唉，听着就替你难受，先缓口气吧' } }], usage: { prompt_tokens: 60, completion_tokens: 15, total_tokens: 75 } }
      },
    })
    const res = await ai.draft({
      contact: { name: '小李', profile: {}, learning: { messages: [] } },
      incoming: '今天被领导骂了，心里好难受',
      now: nowMs,
    })
    assert.equal(res.ok, true)
    assert.equal(res.mood, 'low')
    assert.ok(res.trace.includes('mood:low'), `trace 应包含 mood:low，实际为: ${res.trace}`)
    assert.ok(capturedPrompts[0].includes('<mood_low_tone>'))
    assert.ok(capturedPrompts[0].includes('严禁编造「我」的具体生活事件'))
    assert.ok(capturedPrompts[0].includes('严禁向对方索取安慰'))
    const logs = storage.get().logs || []
    const moodLog = logs.find((l) => l.type === 'mood_low_reply')
    assert.ok(moodLog, '应写入 type=mood_low_reply 日志')
    assert.equal(moodLog.detail.name, '小李')
    assert.equal(moodLog.detail.mood, 'low')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. 低落信号不命中 + 保守词表防误判 + 只扫对方不扫我方', () => {
  const nowMs = new Date('2026-12-02T12:00:00').getTime()
  const negatives = [
    '早上好呀，吃早饭了吗',
    '这个月累计消费五百块',
    '这事处理起来有点困难',
    '刚才 demo 跑通了',
    '今天一点都不累，精神很好',
    '别太累着自己了',
  ]
  for (const text of negatives) {
    const res = evaluateMoodLowGate({ incomingText: text, enabled: true, now: nowMs })
    assert.equal(res.allow, false, `正常/否定/复合词不应误触发: ${text}`)
  }

  // 只扫对方不扫我方：最后一条我方消息说“千万别太累”，对方回复“早呀”
  const blockText = extractRecentContactBlockText('早呀', [
    { role: 'contact', text: '去上班了' },
    { role: 'me', text: '千万别太累着自己呀，有空再聊' },
    { role: 'contact', text: '早呀' },
  ])
  assert.equal(blockText.includes('千万别太累'), false)
  const gate = evaluateMoodLowGate({ incomingText: blockText, enabled: true, now: nowMs })
  assert.equal(gate.allow, false)

  // 即使直接传消息数组给 evaluateMoodLowGate，也不会扫 role==='me'
  const arrayGate = evaluateMoodLowGate({
    incomingText: [
      { role: 'me', text: '我今天好累好想哭' },
      { role: 'contact', text: '早上好' },
    ],
    enabled: true,
    now: nowMs,
  })
  assert.equal(arrayGate.allow, false)
})

test('4. upset/boundary_risk 情绪状态与冲助手发火信号让路 + 熔断/aiDisabled/blocked/handoff 不触发', () => {
  const nowMs = new Date('2026-12-02T12:00:00').getTime()

  // 联系人情绪状态为 upset 或 boundary_risk → 让路
  assert.equal(
    evaluateMoodLowGate({ incomingText: '今天好累', emotion: { state: 'upset', intensity: 2 }, enabled: true, now: nowMs }).allow,
    false,
  )
  assert.equal(
    evaluateMoodLowGate({ incomingText: '今天好累', emotion: { state: 'boundary_risk', intensity: 3 }, enabled: true, now: nowMs }).allow,
    false,
  )

  // 同一消息块含冲助手发火/不耐烦升级信号 → 让路
  for (const msg of ['今天好累，别烦我', '累死了别回了', '好难受，少废话滚', '真烦死了，你是不是机器人']) {
    const r = evaluateMoodLowGate({ incomingText: msg, enabled: true, now: nowMs })
    assert.equal(r.allow, false, `升级/发火信号必须让路: ${msg}`)
    assert.equal(r.reason, 'yield_escalation_signal')
  }

  // 联系人标志（aiDisabled / 熔断 / blocked / handoff / blacklisted）→ 永不触发
  for (const flags of [
    { aiDisabled: true },
    { emotionBreakerActive: true },
    { blocked: true },
    { relationshipTier: 'blocked' },
    { handoff: true },
    { blacklisted: true },
  ]) {
    const r = evaluateMoodLowGate({ incomingText: '今天好累', contactFlags: flags, enabled: true, now: nowMs })
    assert.equal(r.allow, false)
  }
})

test('5. 频率上限：同日第二次拒、连续第二次拒、次日恢复（含记忆持久化）', async () => {
  const day1 = new Date('2026-12-02T10:00:00').getTime()
  const day1Key = localDateStr(day1)
  const day2 = new Date('2026-12-03T10:00:00').getTime()

  // 连续第二次拒：上一条是低落，即使次日也拒（绝不连续两次低落）
  const consecutiveBlocked = evaluateMoodLowGate({
    incomingText: '好累啊',
    moodLowState: { lastDate: day1Key, lastReplyWasLow: true },
    enabled: true,
    now: day2,
  })
  assert.equal(consecutiveBlocked.allow, false)
  assert.equal(consecutiveBlocked.reason, 'consecutive_low_blocked')

  // 同日第二次拒：中间已穿插一条正常回复（lastReplyWasLow=false），但同日已用过 1 次
  const dailyBlocked = evaluateMoodLowGate({
    incomingText: '还是好累',
    moodLowState: { lastDate: day1Key, lastReplyWasLow: false },
    enabled: true,
    now: day1 + 3600 * 1000,
  })
  assert.equal(dailyBlocked.allow, false)
  assert.equal(dailyBlocked.reason, 'daily_limit_reached')

  // 次日恢复：lastDate 为昨天且上一条已恢复正常回复
  const nextDayAllowed = evaluateMoodLowGate({
    incomingText: '今天又好累',
    moodLowState: { lastDate: day1Key, lastReplyWasLow: false },
    enabled: true,
    now: day2,
  })
  assert.equal(nextDayAllowed.allow, true)

  // 端到端 AiService.draft() 验证持久化到 ContactMemoryStore
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, moodLowTest: { enabled: true }, twoMessageChance: 0 },
    })
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => ({
        choices: [{ message: { content: '唉，先歇会儿喝口水吧' } }],
        usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
      }),
    })
    const contact = { name: '阿明', profile: {}, learning: { messages: [] } }

    // Day1 第 1 次（低落）→ 触发
    const r1 = await ai.draft({ contact, incoming: '今天好累啊', now: day1 })
    assert.equal(r1.mood, 'low')
    let mem = ai.memory.read(contact, { now: day1 })
    assert.equal(mem.moodLow.lastDate, day1Key)
    assert.equal(mem.moodLow.lastReplyWasLow, true)

    // Day1 第 2 次（也发低落）→ 拒触发（连续+同日），且本次走正常回复后 lastReplyWasLow 翻回 false
    const r2 = await ai.draft({ contact, incoming: '还是好难受', now: day1 + 600000 })
    assert.equal(r2.mood, '')
    mem = ai.memory.read(contact, { now: day1 + 600000 })
    assert.equal(mem.moodLow.lastDate, day1Key)
    assert.equal(mem.moodLow.lastReplyWasLow, false)

    // Day1 第 3 次（同日再发低落）→ 仍被 daily_limit_reached 拒
    const r3 = await ai.draft({ contact, incoming: '晚上还是好累', now: day1 + 7200000 })
    assert.equal(r3.mood, '')

    // Day2（次日）→ 自动恢复资格
    const r4 = await ai.draft({ contact, incoming: '今天依然好累', now: day2 })
    assert.equal(r4.mood, 'low')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('6. 主动搭话与续火花路径严禁注入低落指令 + 自述编造拦截 + trace 渲染一致', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, moodLowTest: { enabled: true }, twoMessageChance: 0 },
    })
    const capturedCalls = []
    let nextReply = '你新买的露营天幕后来搭起来试了吗？'
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedCalls.push(body)
        return { choices: [{ message: { content: nextReply } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }
      },
    })

    const sadContact = {
      name: '林夕',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '最近好累，周末露营天幕还没顾上拆', at: '2026-12-01T10:00:00Z' },
        ],
        facts: [{ text: '新买了露营天幕', source_quote: '周末露营天幕还没顾上拆' }],
        topicLog: [{ text: '露营天幕', at: '2026-12-01T10:05:00Z' }],
      },
    }

    // 主动搭话路径：零注入
    const proRes = await ai.draftProactiveFollowup({
      contact: sadContact,
      hook: { rule_id: 'plan_then', hookText: '周末露营天幕还没顾上拆' },
      now: new Date('2026-12-02T14:00:00').getTime(),
    })
    assert.ok(proRes?.ok)
    assert.equal(proRes.mood, undefined)
    assert.equal(capturedCalls[0].messages[0].content.includes('<mood_low_tone>'), false)

    // 续火花路径：零注入
    const sparkRes = await ai.draftSparkTaskMessage({
      contact: sadContact,
      now: new Date('2026-12-02T14:00:00').getTime(),
    })
    assert.ok(sparkRes?.ok)
    assert.equal(sparkRes.mood, undefined)
    assert.equal(capturedCalls[1].messages[0].content.includes('<mood_low_tone>'), false)

    // 自述事件编造拦截：模型编造“我昨晚也失眠了” → 被代码层拒发
    nextReply = '唉，我昨晚也失眠了，太难受了'
    const fabRes = await ai.draft({
      contact: { name: '小张', profile: {}, learning: { messages: [] } },
      incoming: '昨晚失眠了，今天好累',
      now: new Date('2026-12-02T14:00:00').getTime(),
    })
    assert.equal(fabRes.rejected, true)
    assert.equal(fabRes.rejectedReason, 'mood_low_self_fabrication')

    // chat.js trace 渲染包含 mood:low
    const chatCode = fs.readFileSync(path.resolve(__dirname, '../src/renderer/views/chat.js'), 'utf8')
    const formatCode = fs.readFileSync(path.resolve(__dirname, '../src/renderer/utils/format.js'), 'utf8')
    const ctx = {
      window: { desktopApp: {} },
      S: {
        data: { settings: { defaultReplyMode: 'economy' } },
        memoryByName: {},
        profileEditing: false,
      },
      UiHelpers: { computeGlobalStateSnapshot: () => ({ stateSet: {}, primaryStatus: {} }), computeBudgetMetrics: () => ({ budgetLevel: 0 }) },
      ModeResolver: { resolveEffectiveMode: () => ({ mode: 'economy' }) },
      computeBudgetSnapshot: () => ({ budgetLevel: 0 }),
      computeGlobalStateSnapshot: () => ({ stateSet: {}, primaryStatus: {} }),
      getContactMemorySync: () => null,
      contactHeaderHtml: () => '',
      contactListItems: () => '',
      memoryDrawerHtml: () => '',
    }
    vm.runInNewContext(`${formatCode}\n${chatCode}\nthis.__chatStreamHtml = chatStreamHtml;`, ctx)
    const html = ctx.__chatStreamHtml({
      name: '小李',
      learning: {
        messages: [{ role: 'me', text: '唉，先缓口气吧', model: 'gemini-4-hydrogen', effectiveMode: 'economy', mediaTier: 'M4-TextOnly', mood: 'low', at: '2026-12-02T14:00:00Z' }],
      },
    })
    assert.ok(html.includes('gemini-4-hydrogen · 经济 · M4-TextOnly · mood:low'), `实际 HTML: ${html}`)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('7. 日志显示层合并与分页渲染：底层数组零改动、按 type+reason/message 合并、展开看原文', () => {
  const formatCode = fs.readFileSync(path.resolve(__dirname, '../src/renderer/utils/format.js'), 'utf8')
  const logListCode = fs.readFileSync(path.resolve(__dirname, '../src/renderer/components/log-list.js'), 'utf8')
  const ctx = {
    window: { desktopApp: {} },
    S: { dateOverride: '', memoryByName: {} },
    UiHelpers: { localIsoDateKey: () => '2026-12-02' },
    ModeResolver: {},
  }
  vm.runInNewContext(`${formatCode}\n${logListCode}\nthis.__api = { groupLogEntries, renderLogGroupListHtml };`, ctx)
  const { groupLogEntries, renderLogGroupListHtml } = ctx.__api

  const rawLogs = [
    ...Array.from({ length: 150 }, (_, i) => ({
      id: 1000 + i,
      at: new Date(Date.parse('2026-12-02T12:00:00Z') + i * 1000).toISOString(),
      type: 'spark_task_skipped',
      message: `续火花任务跳过 联系人A（activity_today）#${i}`,
      detail: { taskId: 'st-1', reason: 'activity_today' },
    })),
    {
      id: 2001,
      at: '2026-12-02T12:05:00Z',
      type: 'spark_task_failed',
      message: '续火花发送失败 联系人B：网络超时',
      detail: { taskId: 'st-2', error: 'timeout' },
    },
    // 无 reason 时按 type + message 合并
    { id: 3001, at: '2026-12-02T12:06:00Z', type: 'worker_watchdog', message: '轮询心跳恢复' },
    { id: 3002, at: '2026-12-02T12:07:00Z', type: 'worker_watchdog', message: '轮询心跳恢复' },
  ]
  const snapshotBefore = JSON.stringify(rawLogs)
  const groups = groupLogEntries(rawLogs)

  // 底层数据一字不改
  assert.equal(JSON.stringify(rawLogs), snapshotBefore)
  assert.equal(groups.length, 3)
  assert.equal(groups[0].count, 150)
  assert.equal(groups[1].count, 1)
  assert.equal(groups[2].count, 2)

  // 渲染包含 ×150、无 pill 彩色徽章、点开能看到每条原文
  const collapsedHtml = renderLogGroupListHtml(rawLogs, { limit: 50, showLoadMore: true, expandedMap: {} })
  assert.ok(collapsedHtml.includes('续火花跳过 ×150'))
  assert.equal(collapsedHtml.includes('class="pill'), false)
  assert.equal(collapsedHtml.includes('续火花任务跳过 联系人A（activity_today）#0'), false, '折叠态不渲染全部子项')

  const expandedHtml = renderLogGroupListHtml(rawLogs, { limit: 50, showLoadMore: true, expandedMap: { [groups[0].id]: true } })
  assert.ok(expandedHtml.includes('续火花任务跳过 联系人A（activity_today）#0'))
  assert.ok(expandedHtml.includes('续火花任务跳过 联系人A（activity_today）#149'))

  // 分页：60 个独立组时默认只渲染 50 组并带「展开更多」
  const manyGroups = Array.from({ length: 60 }, (_, i) => ({
    id: 4000 + i,
    at: '2026-12-02T12:00:00Z',
    type: 'ai_draft',
    message: `草稿 ${i}`,
  }))
  const pagedHtml = renderLogGroupListHtml(manyGroups, { limit: 50, showLoadMore: true })
  assert.ok(pagedHtml.includes('展开更多（还有 10 组）'))
  assert.equal((pagedHtml.match(/class="log-clean-row/g) || []).length, 50)
})
