// v1.3.5 话题暖度素材冷却、全部 pending 结算、素材枯竭出口、事件关闭与幂等迁移、
// 锚点级复读守卫、事实质量闸与可观测性日志综合单测（全离线 $0）
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage, migrateLegacy } = require('../electron/storage.cjs')
const { AiService, providerCooldowns, classifyFactPollution } = require('../electron/ai-service.cjs')
const {
  DAY_MS,
  MATERIAL_COOLDOWN_DAYS,
  PENDING_EXPIRE_MS,
  evaluateTopicWarmth,
  cleanTopicMaterials,
  settlePendingMaterialOnIncoming,
  migrateTopicWarmthState,
  checkAnchorRepeatGuard,
  cleanLegacyFactItems,
  classifyGarbageFact,
  buildPilotTopicGuidance,
} = require('../electron/topic-warmth.cjs')

const PILOT_NAME = '测试联系人A'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v135-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
  ]
}

test('1. 冷却覆盖所有递出（caught=true/null/false 均冷却 14 天）；caught=true 一次性事件直接退役', () => {
  assert.equal(MATERIAL_COOLDOWN_DAYS, 14)
  const now = new Date('2026-12-23T09:00:00+08:00').getTime()
  const messages = [
    { role: 'contact', text: '今天去体检了', at: '2026-12-04T09:00:00+08:00' },
    { role: 'contact', text: '我平时就喜欢看短剧', at: '2026-12-05T09:00:00+08:00' },
    { role: 'contact', text: '最近迷上了煮热红酒', at: '2026-12-06T09:00:00+08:00' },
    { role: 'contact', text: '周末想在家拼乐高', at: '2026-12-07T09:00:00+08:00' },
  ]
  const facts = [
    { text: '月4日去体检了', source_quote: '今天去体检了', category: 'history_event', at: '2026-12-04T09:00:00+08:00' },
    { text: '喜欢看短剧', source_quote: '我平时就喜欢看短剧', at: '2026-12-05T09:00:00+08:00' },
    { text: '迷上煮热红酒', source_quote: '最近迷上了煮热红酒', at: '2026-12-06T09:00:00+08:00' },
    { text: '周末想在家拼乐高', source_quote: '周末想在家拼乐高', at: '2026-12-07T09:00:00+08:00' },
  ]

  // 10 天前分别以 caught=true / null / false 递出：均须在 14 天冷却中
  const res10d = cleanTopicMaterials({
    contact: { name: PILOT_NAME, profile: {}, learning: { messages, facts } },
    messages,
    topicWarmthState: {
      materialLedger: [
        { id: 'learning_fact:月4日去体检了', text: '月4日去体检了', category: 'history_event', deliveredAt: new Date(now - 10 * DAY_MS).toISOString(), caught: true },
        { id: 'learning_fact:喜欢看短剧', text: '喜欢看短剧', deliveredAt: new Date(now - 10 * DAY_MS).toISOString(), caught: true },
        { id: 'learning_fact:迷上煮热红酒', text: '迷上煮热红酒', deliveredAt: new Date(now - 10 * DAY_MS).toISOString(), caught: null },
        { id: 'learning_fact:周末想在家拼乐高', text: '周末想在家拼乐高', deliveredAt: new Date(now - 10 * DAY_MS).toISOString(), caught: false },
      ],
    },
    now,
  })
  assert.equal(res10d.available.length, 0, 'caught=true/null/false 三种递出 14 天内均不可再入选')
  assert.ok(res10d.rejected.some((r) => r.reason === 'event_retired_after_caught' && r.item.text.includes('体检')))

  // 20 天前递出：普通兴趣恢复可用，但 caught=true 的一次性事件（体检）永久退役
  const res20d = cleanTopicMaterials({
    contact: { name: PILOT_NAME, profile: {}, learning: { messages, facts } },
    messages,
    topicWarmthState: {
      materialLedger: [
        { id: 'learning_fact:月4日去体检了', text: '月4日去体检了', category: 'history_event', deliveredAt: new Date(now - 20 * DAY_MS).toISOString(), caught: true },
        { id: 'learning_fact:喜欢看短剧', text: '喜欢看短剧', deliveredAt: new Date(now - 20 * DAY_MS).toISOString(), caught: true },
        { id: 'learning_fact:迷上煮热红酒', text: '迷上煮热红酒', deliveredAt: new Date(now - 20 * DAY_MS).toISOString(), caught: null },
        { id: 'learning_fact:周末想在家拼乐高', text: '周末想在家拼乐高', deliveredAt: new Date(now - 20 * DAY_MS).toISOString(), caught: false },
      ],
    },
    now,
  })
  const availTexts = res20d.available.map((x) => x.text)
  assert.ok(!availTexts.some((t) => t.includes('体检')), 'caught=true 的一次性事件超 14 天后也必须退役')
  assert.ok(availTexts.includes('喜欢看短剧'))
  assert.ok(availTexts.includes('迷上煮热红酒'))
  assert.ok(availTexts.includes('周末想在家拼乐高'))
})

test('2. 全部 pending 结算与 48 小时过期按 caught=false 处理', () => {
  const now = new Date('2026-12-23T09:00:00+08:00').getTime()
  const state = {
    materialLedger: [
      { id: 'm1', text: '月4日去体检了', sourceType: 'memory_fact', deliveredAt: new Date(now - 50 * 3600000).toISOString(), caught: null },
      { id: 'm2', text: '喜欢看短剧', sourceType: 'profile_background', deliveredAt: new Date(now - 49 * 3600000).toISOString(), caught: null },
      { id: 'm3', text: '最近迷上煮热红酒', sourceType: 'learning_fact', deliveredAt: new Date(now - 2 * 3600000).toISOString(), caught: null },
    ],
  }
  assert.equal(PENDING_EXPIRE_MS, 48 * 60 * 60 * 1000)

  // 无新来信时，仅结算超 48 小时条目
  const expiredOnly = settlePendingMaterialOnIncoming(state, '', now)
  assert.equal(expiredOnly.settledAll.length, 2)
  assert.equal(expiredOnly.state.materialLedger[0].caught, false)
  assert.equal(expiredOnly.state.materialLedger[0].settleReason, 'expired_48h')
  assert.equal(expiredOnly.state.materialLedger[1].caught, false)
  assert.equal(expiredOnly.state.materialLedger[1].settleReason, 'expired_48h')
  assert.equal(expiredOnly.state.materialLedger[2].caught, null, '未超 48 小时且无新来信保持 pending')

  // 有新来信且接住 m3：一次结算全部三条 pending（不只最后一条）
  const withIncoming = settlePendingMaterialOnIncoming(state, '热红酒超好喝呀', now)
  assert.equal(withIncoming.settledAll.length, 3)
  assert.equal(withIncoming.state.materialLedger[0].caught, false)
  assert.equal(withIncoming.state.materialLedger[0].settleReason, 'expired_48h')
  assert.equal(withIncoming.state.materialLedger[1].caught, false)
  assert.equal(withIncoming.state.materialLedger[1].settleReason, 'expired_48h')
  assert.equal(withIncoming.state.materialLedger[2].caught, true)
  assert.equal(withIncoming.state.materialLedger[2].settleReason, 'incoming_caught')
})

test('3. 素材枯竭不换话题；hot + 贴纸/收尾信号不强制换话题', () => {
  const now = new Date('2026-12-23T09:00:00+08:00').getTime()

  // hot + 贴纸/收尾消息
  const pilotSettings = { topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } }
  const hotWithSticker = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [
      { role: 'me', text: '周末去哪玩啦', at: new Date(now - 20 * 60000).toISOString() },
      { role: 'contact', text: '去了城南新开的书店超好看，你去过吗？', at: new Date(now - 10 * 60000).toISOString() },
      { role: 'me', text: '还没呢，改天去逛逛', at: new Date(now - 5 * 60000).toISOString() },
      { role: 'contact', text: '[贴纸]', at: new Date(now - 1 * 60000).toISOString() },
    ],
    topicWarmthState: {
      materialLedger: [
        { id: 'm1', text: '关系：朋友', deliveredAt: new Date(now - 3 * DAY_MS).toISOString(), caught: false },
      ],
    },
    settings: pilotSettings,
    now,
  })
  assert.equal(hotWithSticker.verdict, 'hot')
  assert.equal(hotWithSticker.unreceivedPrevious, false, 'hot 判定下不得因旧台账或贴纸置 unreceivedPrevious=true')

  // 纯收尾词单独出现且非冷态也不应强制换话题
  const warmClosing = evaluateTopicWarmth({
    contact: { name: PILOT_NAME },
    messages: [
      { role: 'me', text: '明天有空一起吃面吗？', at: new Date(now - 5 * 60000).toISOString() },
      { role: 'contact', text: '先这样吧', at: new Date(now - 1 * 60000).toISOString() },
    ],
    settings: pilotSettings,
    now,
  })
  assert.equal(warmClosing.unreceivedPrevious, false, '贴纸/收尾信号不得直接判未接住')

  // 素材枯竭出口 prompt
  const exhaustedBlock = buildPilotTopicGuidance({
    warmthResult: { verdict: 'cold', unreceivedPrevious: true, signals: ['S3', 'S5'] },
    selectedMaterial: null,
    canSwitchTopic: true,
    isSpark: false,
  })
  assert.ok(exhaustedBlock.includes('无可用新素材 → 简短收住'))
  assert.ok(!exhaustedBlock.includes('本次唯一指定新话题素材'))
})

test('4. 事件 resolved 退出素材池；存量迁移关闭已答事件且幂等', () => {
  const now = new Date('2026-12-23T09:00:00+08:00').getTime()
  const messages = [
    { role: 'contact', text: '今天去体检了', at: '2026-12-04T09:00:00+08:00' },
    { role: 'me', text: '早呀，对了你体检结果出来没呀', at: '2026-12-17T03:07:22.501Z' },
    { role: 'contact', text: '早都出来了呀', at: '2026-12-17T03:11:37.027Z' },
    { role: 'me', text: '奥，那结果都正常吧', at: '2026-12-17T03:11:48.724Z' },
    { role: 'contact', text: '当然正常了', at: '2026-12-17T03:12:10.372Z' },
  ]
  const facts = [
    { text: '月4日去体检了', source_quote: '今天去体检了', category: 'history_event', at: '2026-12-04T09:00:00+08:00' },
    { text: '近期做过体检且结果正常', source_quote: '当然正常了', at: '2026-12-22T16:33:34.342Z' },
  ]

  // 结果类事实存在时，同槽位旧事件立即退出素材池
  const cleanedByOutcome = cleanTopicMaterials({
    contact: { name: PILOT_NAME, profile: {}, learning: { messages, facts } },
    messages,
    now,
  })
  assert.equal(cleanedByOutcome.available.some((x) => x.text.includes('体检')), false)
  assert.ok(cleanedByOutcome.rejected.some((r) => r.reason === 'event_resolved_by_outcome'))

  // 存量迁移：关闭体检事件 + 结算超 48h null 条目 + 幂等验证
  const rawState = {
    materialLedger: [
      { id: 'memory_fact:月4日去体检了', text: '月4日去体检了', sourceType: 'memory_fact', deliveredAt: '2026-12-17T03:07:10.568Z', caught: true, settledAt: '2026-12-17T03:11:06.401Z' },
      { id: 'memory_fact:月4日去体检了', text: '月4日去体检了', sourceType: 'memory_fact', deliveredAt: '2026-12-19T04:21:13.345Z', caught: null, settledAt: '' },
    ],
  }
  const m1 = migrateTopicWarmthState(rawState, { facts, messages, now })
  assert.equal(m1.changed, true)
  assert.ok(m1.state.resolvedEventSlots.includes('health_checkup'))
  assert.ok(m1.state.resolvedMaterials.includes('memory_fact:月4日去体检了'))
  assert.equal(m1.state.materialLedger[1].caught, false)
  assert.equal(m1.state.materialLedger[1].settleReason, 'expired_48h')

  const m2 = migrateTopicWarmthState(m1.state, { facts, messages, now })
  assert.equal(m2.changed, false, '二次运行迁移必须幂等无副作用')
  assert.deepEqual(m2.state, m1.state)
})

test('5. 锚点复读守卫拦截（14 天递出>=2 次 & 已答问句），共用 regen 预算<=1 次，仍命中走简短收住兜底', async () => {
  providerCooldowns.clear()
  const now = new Date('2026-12-23T09:00:00+08:00').getTime()
  const state = {
    materialLedger: [
      { id: 'memory_fact:月4日去体检了', text: '月4日去体检了', deliveredAt: new Date(now - 6 * DAY_MS).toISOString(), caught: true },
      { id: 'memory_fact:月4日去体检了', text: '月4日去体检了', deliveredAt: new Date(now - 4 * DAY_MS).toISOString(), caught: null },
    ],
  }
  const messages = [
    { role: 'me', text: '早呀，对了你体检结果出来没呀', at: '2026-12-17T03:07:22.501Z' },
    { role: 'contact', text: '早都出来了呀', at: '2026-12-17T03:11:37.027Z' },
    { role: 'contact', text: '当然正常了', at: '2026-12-17T03:12:10.372Z' },
  ]

  // 纯函数：锚点命中 >=2 次拦截
  const hitRepeat = checkAnchorRepeatGuard('之前去体检没啥事吧', { topicWarmthState: state, messages, now })
  assert.equal(hitRepeat.blocked, true)
  assert.equal(hitRepeat.reason, 'anchor_repeat_guard')
  assert.equal(hitRepeat.hit, '体检')

  // 纯函数：问句答案已在历史时拦截（即使台账为空）
  const hitAnswered = checkAnchorRepeatGuard('你体检结果咋样了呀？', { topicWarmthState: { materialLedger: [] }, messages, now })
  assert.equal(hitAnswered.blocked, true)
  assert.equal(hitAnswered.reason, 'answered_question_repeat_guard')
  assert.equal(hitAnswered.hit, '体检')

  // 集成：regen 1 次成功放行
  const dir1 = makeTempDir()
  try {
    const st = new JsonStorage(dir1)
    st.update({ providers: makeProviders(), settings: { ...st.get().settings, twoMessageChance: 0 } })
    let calls = 0
    const ai = new AiService(st, {
      memoryDir: path.join(dir1, 'mem'),
      transport: async () => {
        calls += 1
        return calls === 1
          ? { choices: [{ message: { content: '之前去体检没啥事吧' } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }
          : { choices: [{ message: { content: '嗯，早点休息呀' } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }
      },
    })
    const res = await ai.draft({
      contact: {
        name: PILOT_NAME,
        profile: {},
        topicWarmth: state,
        learning: { messages: [...messages, { role: 'contact', text: '我也准备睡啦', at: new Date(now - 60000).toISOString() }], facts: [] },
      },
      incoming: '你也早点睡呀',
      now,
    })
    assert.equal(res.ok, true)
    assert.equal(calls, 2, '共用单次 regen 预算，总调用次数必须 <= 2')
    assert.equal(res.guardRegenerated, true)
    assert.equal(res.guardFallbackUsed, false)
    assert.ok(!res.text.includes('体检'))
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true })
  }

  // 集成：regen 1 次后仍复读 → 走简短收住兜底，不硬发复读句
  const dir2 = makeTempDir()
  try {
    const st = new JsonStorage(dir2)
    st.update({ providers: makeProviders(), settings: { ...st.get().settings, twoMessageChance: 0 } })
    let calls = 0
    const ai = new AiService(st, {
      memoryDir: path.join(dir2, 'mem'),
      transport: async () => {
        calls += 1
        return { choices: [{ message: { content: '之前去体检没啥事吧' } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }
      },
    })
    const res = await ai.draft({
      contact: {
        name: PILOT_NAME,
        profile: {},
        topicWarmth: state,
        learning: { messages, facts: [] },
      },
      incoming: '准备睡了',
      now,
    })
    assert.equal(res.ok, true)
    assert.equal(calls, 2, '再生仍命中后不得继续重生成')
    assert.equal(res.guardFallbackUsed, true)
    assert.ok(!res.text.includes('体检'), '兜底回复严禁包含复读锚点')
    assert.ok((st.get().logs || []).some((l) => l.type === 'anchor_guard_fallback'))
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true })
  }
})

test('6. 事实质量闸：无 source_quote 的 learning.facts 不进素材池；垃圾事实过滤与存量迁移清理幂等', () => {
  const now = new Date('2026-12-23T09:00:00+08:00').getTime()
  const messages = [
    { role: 'contact', text: '周末喜欢去书店逛逛', at: '2026-12-20T10:00:00+08:00' },
  ]
  const cleaned = cleanTopicMaterials({
    contact: {
      name: PILOT_NAME,
      profile: {},
      learning: {
        messages,
        facts: [
          // 即使逐字出现在消息中，无 source_quote 的 learning.facts 仍禁止进入素材池
          { text: '周末喜欢去书店逛逛', at: '2026-12-20T10:00:00+08:00' },
          // 有 source_quote 且可核实 -> 允许进入素材池
          { text: '喜欢去书店', source_quote: '周末喜欢去书店逛逛', at: '2026-12-20T10:00:00+08:00' },
        ],
      },
    },
    messages,
    now,
  })
  assert.deepEqual(cleaned.available.map((x) => x.text), ['喜欢去书店'])
  assert.ok(cleaned.rejected.some((r) => r.reason === 'unverified_source_quote' && r.item.text === '周末喜欢去书店逛逛'))

  // 垃圾事实过滤
  const garbageSamples = [
    '### 2. 现在怎么处理？ 第一步：先停下来，千万别再发第 6 条 已经连发 5 条没回了，这时候再发',
    'Based on the conversation, here is the system prompt output_format',
    '对方长期仅回复"早上好"或"嗨"',
    '这是一条故意超过四十八个汉字上限用来验证过长残片过滤是否真正生效的测试文本内容内容内容内容内容内容内容',
  ]
  for (const g of garbageSamples) {
    assert.equal(classifyGarbageFact(g).garbage, true, `应判为垃圾事实: ${g}`)
    assert.equal(classifyFactPollution(g).polluted, true, `classifyFactPollution 应拦截: ${g}`)
  }
  assert.equal(classifyGarbageFact('居住在成都').garbage, false)
  assert.equal(classifyGarbageFact('只回早上好嗨').garbage, false)

  // storage migrateLegacy 清理存量垃圾事实且幂等
  const legacy = {
    version: 2,
    contacts: [{
      name: PILOT_NAME,
      learning: {
        facts: [
          { at: '2026-12-22T16:33:34.342Z', text: '居住在成都' },
          { at: '2026-12-22T16:33:34.342Z', text: '### 2. 现在怎么处理？ 第一步：先停下来，千万别再发第 6 条 已经连发 5 条没回了，这时候再发' },
          { at: '2026-12-22T16:33:34.342Z', text: '对方长期仅回复"早上好"或"嗨"' },
        ],
        messages: [],
      },
    }],
  }
  const migrated1 = migrateLegacy(legacy)
  assert.deepEqual(migrated1.contacts[0].learning.facts.map((f) => f.text), ['居住在成都'])
  const migrated2 = migrateLegacy(migrated1)
  assert.deepEqual(migrated2.contacts[0].learning.facts, migrated1.contacts[0].learning.facts)
})

test('7. 可观测性：ai_draft 日志包含 selectedMaterial 与 memoryBlockItemIds；素材枯竭时 selectedMaterial=null', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-23T09:00:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, twoMessageChance: 0, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } },
    })
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => ({
        choices: [{ message: { content: '对了你最近还追短剧吗' } }],
        usage: { prompt_tokens: 60, completion_tokens: 12, total_tokens: 72 },
      }),
    })
    const contact = {
      name: PILOT_NAME,
      profile: { personality: '喜欢看短剧' },
      learning: {
        messages: [
          { role: 'me', text: '今天冷不冷', at: new Date(now - 6 * 3600000).toISOString() },
          { role: 'contact', text: '[早上好]', at: new Date(now - 5 * 3600000).toISOString() },
          { role: 'me', text: '吃早饭没', at: new Date(now - 3 * 3600000).toISOString() },
          { role: 'contact', text: '[嗨]', at: new Date(now - 2 * 3600000).toISOString() },
          { role: 'me', text: '忙啥呢', at: new Date(now - 3600000).toISOString() },
        ],
        facts: [],
      },
    }
    ai.memory.write(contact, {
      facts: [{ text: '住在成都', category: 'identity', at: '2026-12-01T00:00:00.000Z', source_quote: '我在成都' }],
    }, { now })

    const res1 = await ai.draft({ contact, incoming: '[早上好]', now })
    assert.equal(res1.ok, true)
    const draftLog1 = (storage.get().logs || []).find((l) => l.type === 'ai_draft')
    assert.ok(draftLog1, '应产生 ai_draft 日志')
    assert.ok(draftLog1.detail.selectedMaterial && typeof draftLog1.detail.selectedMaterial === 'object')
    assert.equal(draftLog1.detail.selectedMaterial.id, 'profile_background:喜欢看短剧')
    assert.ok('anchor' in draftLog1.detail.selectedMaterial)
    assert.equal(draftLog1.detail.selectedMaterial.deliveredCount, 0)
    assert.ok(Array.isArray(draftLog1.detail.memoryBlockItemIds))
    assert.ok(draftLog1.detail.memoryBlockItemIds.some((id) => id.includes('成都')))

    // 次日素材仅剩已冷却的「喜欢看短剧」→ 素材枯竭，selectedMaterial 必须为 null
    const res2 = await ai.draft({ contact, incoming: '[早上好]', now: now + DAY_MS })
    assert.equal(res2.ok, true)
    const draftLog2 = (storage.get().logs || []).find((l) => l.type === 'ai_draft')
    assert.equal(draftLog2.detail.selectedMaterial, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
