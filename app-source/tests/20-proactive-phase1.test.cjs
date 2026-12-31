// 主动触达一期（提醒型）全量单测（交付 E & F）
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const { resolveEffectiveMode } = require('../electron/mode-resolver.cjs')
const {
  computeHookKey,
  isHookDismissed,
  isContactInProactiveCooldown,
  recordDismissedHook,
  markHookUsed,
} = require('../electron/hook-suppression.cjs')
const { isProactiveDraft, summarizeDraftBadge } = require('../electron/ui-state-helpers.cjs')
const {
  OPENER_TYPES,
  BANNED_OPENERS,
  STRATEGY_TEXT,
  validateOpener,
} = require('../electron/proactive-opener.cjs')
const {
  DAY_MS,
  DEFAULT_PROACTIVE_SETTINGS,
  HOOK_RULES,
  detectHookInMessages,
  countConversationRounds,
  recordOutcome,
  hasDeferralPhrase,
  parseVetoResult,
  createProactiveEngine,
} = require('../electron/proactive-engine.cjs')

const HYDROGEN = { name: '主模型', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const FLASH = { name: '分析模型', model: 'gemini-3.8-flash', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }

function makeRoundsMessages(rounds = 3, lastContactText = '明天发你那组照片', lastAtIso = '') {
  const msgs = []
  for (let i = 0; i < rounds - 1; i += 1) {
    msgs.push({ role: 'me', text: `聊点啥 ${i + 1}` })
    msgs.push({ role: 'contact', text: `挺好的呀 ${i + 1}` })
  }
  msgs.push({ role: 'me', text: '那你拍好告诉我' })
  msgs.push({ role: 'contact', text: lastContactText, ...(lastAtIso ? { at: lastAtIso } : {}) })
  return msgs
}

function makeContact(name, {
  tier = 'regular',
  modeOverride = '',
  messages = [],
  lastIncomingAt = '',
  profile = {},
  facts = [],
  topicLog = [],
} = {}) {
  return {
    id: `id-${name}`,
    name,
    lastIncomingAt,
    profile: { relationshipTier: tier, ...(modeOverride ? { modeOverride } : {}), ...profile },
    learning: {
      messages,
      facts,
      topicLog,
      styleMessages: messages,
    },
  }
}

function makeBaseState({
  enabled = true,
  proactiveLocked = false,
  proactiveLockReason = '',
  defaultReplyMode = 'full',
  simulatedBudgetLevel = 0,
  contacts = [],
  proactiveOverrides = {},
  extra = {},
} = {}) {
  return {
    version: 2,
    automation: { autoReply: true, paused: false, sparks: [], dailyLimit: 30, maxPerContactDaily: 25, blacklist: [], aiDisabledContacts: [] },
    contacts,
    pendingDrafts: [],
    dismissedHooks: [],
    proactiveCooldowns: {},
    proactiveDismissStreaks: {},
    proactiveState: { date: '', sentToday: 0, lastSentAt: 0, sentContacts: [] },
    costLedger: { date: '2026-12-02', month: '2026-12', todayUsd: 0, monthUsd: 0 },
    settings: {
      defaultReplyMode,
      proactiveLocked,
      proactiveLockReason,
      simulatedBudgetLevel,
      costGateMode: 'enforced',
      monthlyBudgetUsd: 5,
      dailyBudgetUsd: 0.2,
      proactive: { ...DEFAULT_PROACTIVE_SETTINGS, enabled, ...proactiveOverrides },
    },
    ...extra,
  }
}

function createHarness(initialState, { nowMs, rngVal = 0.5, vetoFn, draftFn, hasPassiveFn } = {}) {
  let state = structuredClone(initialState)
  let currentNow = nowMs
  const logs = []
  let vetoCalls = 0
  let draftCalls = 0
  let patchCalls = 0

  const engine = createProactiveEngine({
    now: () => currentNow,
    rng: () => (typeof rngVal === 'function' ? rngVal() : rngVal),
    getState: () => structuredClone(state),
    patchState: (patch) => {
      patchCalls += 1
      for (const [k, v] of Object.entries(patch || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v) && state[k] && typeof state[k] === 'object' && !Array.isArray(state[k])) {
          state[k] = { ...state[k], ...v }
        } else {
          state[k] = v
        }
      }
      return structuredClone(state)
    },
    hasPendingPassiveWork: () => (hasPassiveFn ? hasPassiveFn() : false),
    callVeto: async (args) => {
      vetoCalls += 1
      if (vetoFn) return vetoFn(args)
      return { veto: false, reason: '明确第一人称未来承诺' }
    },
    generateDraft: async (args) => {
      draftCalls += 1
      if (draftFn) return draftFn(args)
      return { ok: true, text: `你说要${args.hook.hookText}，我还留着位置等着看呢`, openerType: 'callback', model: 'gemini-4-hydrogen' }
    },
    log: (type, message, detail) => logs.push({ type, message, detail }),
  })

  return {
    engine,
    getState: () => state,
    setState: (next) => { state = next },
    setNow: (t) => { currentNow = t },
    stats: () => ({ vetoCalls, draftCalls, patchCalls, logs }),
  }
}

// ---------------- 1 & 2. 开关关闭与锁死严格惰性 ----------------

test('1. enabled=false：扫描零模型调用、零草稿、零状态变更', async () => {
  const nowMs = new Date('2026-12-02T14:00:00+08:00').getTime()
  const c = makeContact('小明', {
    messages: makeRoundsMessages(3, '明天发你照片', new Date(nowMs - 20 * 3600 * 1000).toISOString()),
  })
  const h = createHarness(makeBaseState({ enabled: false, contacts: [c] }), { nowMs })
  const before = JSON.stringify(h.getState())
  const res = await h.engine.scan()
  assert.equal(res.skipped, true)
  assert.equal(res.reason, 'disabled')
  assert.equal(h.stats().vetoCalls, 0)
  assert.equal(h.stats().draftCalls, 0)
  assert.equal(h.stats().patchCalls, 0)
  assert.equal(JSON.stringify(h.getState()), before)
})

test('2. proactiveLocked=true：扫描零模型调用、零草稿、零状态变更', async () => {
  const nowMs = new Date('2026-12-02T14:00:00+08:00').getTime()
  const c = makeContact('小明', {
    messages: makeRoundsMessages(3, '明天发你照片', new Date(nowMs - 20 * 3600 * 1000).toISOString()),
  })
  const h = createHarness(makeBaseState({ enabled: true, proactiveLocked: true, contacts: [c] }), { nowMs })
  const before = JSON.stringify(h.getState())
  const res = await h.engine.scan()
  assert.equal(res.skipped, true)
  assert.equal(res.reason, 'locked')
  assert.equal(h.stats().vetoCalls, 0)
  assert.equal(h.stats().draftCalls, 0)
  assert.equal(h.stats().patchCalls, 0)
  assert.equal(JSON.stringify(h.getState()), before)
})

// ---------------- 3. 基础资格与时间窗口门控 ----------------

test('3. 轮次<3、最后一条是我方、<12h too_fresh、>7d cold_expired 均拒', async () => {
  const nowMs = new Date('2026-12-02T14:00:00+08:00').getTime()
  const inWindowIso = new Date(nowMs - 20 * 3600 * 1000).toISOString()

  const cLt3 = makeContact('少轮次', { messages: makeRoundsMessages(2, '明天发你照片', inWindowIso) })
  const cFromMe = makeContact('我方结尾', {
    messages: [...makeRoundsMessages(3, '明天发你照片', inWindowIso), { role: 'me', text: '好嘞' }],
  })
  const cFresh = makeContact('太新鲜', {
    messages: makeRoundsMessages(3, '明天发你照片', new Date(nowMs - 3 * 3600 * 1000).toISOString()),
  })
  const cCold = makeContact('超七天', {
    messages: makeRoundsMessages(3, '明天发你照片', new Date(nowMs - 8 * DAY_MS).toISOString()),
  })

  assert.equal(countConversationRounds(cLt3.learning.messages), 2)
  const h = createHarness(makeBaseState({ contacts: [cLt3, cFromMe, cFresh, cCold] }), { nowMs })
  const res = await h.engine.scan()
  assert.equal(res.pendingCount, 0)
  const byName = Object.fromEntries(res.decisions.map((d) => [d.contactName, d.reason]))
  assert.equal(byName['少轮次'], 'rounds_lt_3')
  assert.equal(byName['我方结尾'], 'last_not_from_contact')
  assert.equal(byName['太新鲜'], 'too_fresh')
  assert.equal(byName['超七天'], 'cold_expired')
})

// ---------------- 4. 冷却 / 单次触发 / 抑制表 ----------------

test('4. 冷却中拒、同 hookKey 二次触发拒、抑制表命中拒', async () => {
  const nowMs = new Date('2026-12-02T14:00:00+08:00').getTime()
  const inWin = new Date(nowMs - 20 * 3600 * 1000).toISOString()
  const msgs = makeRoundsMessages(3, '晚点有空再聊', inWin)

  const cCooldown = makeContact('冷却中', { messages: msgs })
  const cTriggered = makeContact('已触发', { messages: msgs })
  const cDismissed = makeContact('已忽略', { messages: msgs })

  const triggeredKey = computeHookKey({ contactName: '已触发', hookCategory: 'defer_chat', hookAnchor: '晚点有空再聊', hookText: '晚点有空再聊' })
  const dismissedKey = computeHookKey({ contactName: '已忽略', hookCategory: 'defer_chat', hookAnchor: '晚点有空再聊', hookText: '晚点有空再聊' })

  const state = makeBaseState({
    contacts: [cCooldown, cTriggered, cDismissed],
    extra: {
      proactiveCooldowns: {
        '冷却中': { until: new Date(nowMs + 2 * DAY_MS).toISOString(), reason: 'proactive_draft' },
      },
      dismissedHooks: [
        { id: 'dh-1', contactName: '已忽略', hookKey: dismissedKey, hookCategory: 'defer_chat', hookAnchor: '晚点有空再聊', hookText: '晚点有空再聊', dismissedAt: inWin, expiresAt: new Date(nowMs + 20 * DAY_MS).toISOString() },
      ],
      proactiveEngine: {
        triggeredHooks: { [triggeredKey]: inWin },
        detectedHooks: [],
        pending: [],
        daily: { date: '2026-12-02', count: 0 },
        consecutiveFailures: 0,
        locked: false,
        lockReason: '',
        recentOutcomes: [],
        lastScanAt: 0,
      },
    },
  })

  const h = createHarness(state, { nowMs })
  const res = await h.engine.scan()
  const byName = Object.fromEntries(res.decisions.map((d) => [d.contactName, d.reason]))
  assert.equal(byName['冷却中'], 'contact_cooldown')
  assert.equal(byName['已触发'], 'hook_triggered_once')
  assert.equal(byName['已忽略'], 'hook_dismissed')
  assert.equal(res.pendingCount, 0)
})

// ---------------- 5. 每日上限与忽略不退额度 ----------------

test('5. 每日上限：第 4 个合格候选被 daily_cap 挡；中途 recordDismissedHook 不退额度', async () => {
  const nowMs = new Date('2026-12-02T14:00:00+08:00').getTime()
  const inWin = new Date(nowMs - 20 * 3600 * 1000).toISOString()
  const contacts = ['甲', '乙', '丙', '丁'].map((name, i) =>
    makeContact(name, { messages: makeRoundsMessages(3, `明天发你照片${i + 1}`, inWin) }),
  )

  const h = createHarness(makeBaseState({ contacts }), { nowMs, rngVal: 0 })
  // 第 1 轮扫描：仅前 3 个或全部入 pending（在 Phase 1 到点逐条执行时第 4 条受 daily_cap 拦截）
  const s1 = await h.engine.scan()
  assert.equal(s1.pendingCount, 4)

  // 推进 20 分钟：前 3 个到点并生成草稿（daily.count = 3），第 4 个命中 daily_cap
  h.setNow(nowMs + 20 * 60 * 1000)
  const s2 = await h.engine.scan()
  assert.equal(s2.draftsPushed, 3)
  assert.equal(h.getState().proactiveEngine.daily.count, 3)
  const rejected4 = s2.decisions.find((d) => d.contactName === '丁')
  assert.equal(rejected4.reason, 'daily_cap')

  // 中途对第一条草稿点「忽略钩子」（recordDismissedHook）
  const firstDraft = h.getState().pendingDrafts[0]
  const dismissRes = recordDismissedHook(h.getState(), {
    draftId: firstDraft.id,
    contactName: firstDraft.name,
    hookCategory: firstDraft.hookCategory,
    hookAnchor: firstDraft.hookAnchor,
    hookText: firstDraft.hookText,
  }, nowMs + 21 * 60 * 1000)
  h.setState({ ...h.getState(), ...dismissRes.patch })
  assert.equal(h.getState().proactiveEngine.daily.count, 3, '忽略草稿不得退回当日额度')

  // 再次扫描：第 4 个合格候选「丁」仍被 daily_cap 拦住
  h.setNow(nowMs + 25 * 60 * 1000)
  const s3 = await h.engine.scan()
  const rejectedAgain = s3.decisions.find((d) => d.contactName === '丁')
  assert.equal(rejectedAgain.reason, 'daily_cap')
  assert.equal(s3.draftsPushed, 0)
})

// ---------------- 6. 静默窗与延迟计算 ----------------

test('6. 静默窗（22:30-08:30）与非静默窗 eligibleAt 上下界确定性断言', async () => {
  // 场景 A：23:10（静默窗内） -> 次日 08:30 + 15~45 分钟
  const quietNow = new Date('2026-12-02T23:10:00+08:00').getTime()
  const quietEnd = new Date('2026-12-03T08:30:00+08:00').getTime()
  const cA = makeContact('夜猫子', {
    messages: makeRoundsMessages(3, '明天发你照片', new Date(quietNow - 18 * 3600 * 1000).toISOString()),
  })

  const hMin = createHarness(makeBaseState({ contacts: [cA] }), { nowMs: quietNow, rngVal: 0 })
  await hMin.engine.scan()
  assert.equal(hMin.getState().proactiveEngine.pending[0].eligibleAt, quietEnd + 15 * 60 * 1000)

  const hMax = createHarness(makeBaseState({ contacts: [cA] }), { nowMs: quietNow, rngVal: 1 })
  await hMax.engine.scan()
  assert.equal(hMax.getState().proactiveEngine.pending[0].eligibleAt, quietEnd + 45 * 60 * 1000)

  // 场景 B：02:00（凌晨静默窗内） -> 当日 08:30 + 15~45 分钟
  const earlyNow = new Date('2026-12-03T02:00:00+08:00').getTime()
  const earlyEnd = new Date('2026-12-03T08:30:00+08:00').getTime()
  const cEarly = makeContact('早鸟', {
    messages: makeRoundsMessages(3, '明天发你照片', new Date(earlyNow - 18 * 3600 * 1000).toISOString()),
  })
  const hEarly = createHarness(makeBaseState({ contacts: [cEarly] }), { nowMs: earlyNow, rngVal: 0.5 })
  await hEarly.engine.scan()
  assert.equal(hEarly.getState().proactiveEngine.pending[0].eligibleAt, earlyEnd + 30 * 60 * 1000)

  // 场景 C：14:00（非静默窗） -> now + 15~45 分钟
  const dayNow = new Date('2026-12-02T14:00:00+08:00').getTime()
  const cDay = makeContact('白班', {
    messages: makeRoundsMessages(3, '明天发你照片', new Date(dayNow - 18 * 3600 * 1000).toISOString()),
  })
  const hDayMin = createHarness(makeBaseState({ contacts: [cDay] }), { nowMs: dayNow, rngVal: 0 })
  await hDayMin.engine.scan()
  assert.equal(hDayMin.getState().proactiveEngine.pending[0].eligibleAt, dayNow + 15 * 60 * 1000)
})

// ---------------- 7. 到点执行：veto / fail-closed / 成功落账 ----------------

test('7. 到点执行：veto=true 丢弃留痕、垃圾输出 fail-closed、成功生成落账且形状对齐草稿箱', async () => {
  const t0 = new Date('2026-12-02T14:00:00+08:00').getTime()
  const inWin = new Date(t0 - 20 * 3600 * 1000).toISOString()

  // 7a: veto=true 丢弃留痕
  const c1 = makeContact('客套君', { messages: makeRoundsMessages(3, '回头再说', inWin) })
  const h1 = createHarness(makeBaseState({ contacts: [c1] }), {
    nowMs: t0,
    rngVal: 0,
    vetoFn: async () => ({ veto: true, reason: '客套收尾' }),
  })
  await h1.engine.scan()
  h1.setNow(t0 + 16 * 60 * 1000)
  const r1 = await h1.engine.scan()
  assert.equal(r1.draftsPushed, 0)
  assert.equal(h1.getState().pendingDrafts.length, 0)
  assert.equal(h1.getState().proactiveEngine.detectedHooks.some((x) => x.vetoed && x.vetoReason === '客套收尾'), true)

  // 7b: veto 输出不可解析垃圾 -> fail-closed 丢弃不重试
  const hGarbage = createHarness(makeBaseState({ contacts: [c1] }), {
    nowMs: t0,
    rngVal: 0,
    vetoFn: async () => '我不太确定要不要触发',
  })
  await hGarbage.engine.scan()
  hGarbage.setNow(t0 + 16 * 60 * 1000)
  const rGarbage = await hGarbage.engine.scan()
  assert.equal(hGarbage.stats().vetoCalls, 1, '不可解析响应不得重试')
  assert.equal(rGarbage.draftsPushed, 0)
  assert.equal(hGarbage.getState().proactiveEngine.consecutiveFailures, 0, '非抛错不计链路失败')
  assert.equal(hGarbage.getState().proactiveEngine.detectedHooks.some((x) => x.vetoed && x.vetoReason === 'veto_unparseable_fail_closed'), true)

  // 7c: veto=false + 生成成功 -> 草稿形状、daily+1、triggeredHooks、7天冷却、pending 移除
  const cOk = makeContact('测试联系人C', { messages: makeRoundsMessages(3, '明天发你照片', inWin) })
  const hOk = createHarness(makeBaseState({ contacts: [cOk] }), {
    nowMs: t0,
    rngVal: 0,
    vetoFn: async () => ({ veto: false, reason: '明确未来承诺' }),
    draftFn: async () => ({ ok: true, text: '你说要明天发我照片，我还留着位置等着看呢', openerType: 'callback', model: 'gemini-4-hydrogen' }),
  })
  await hOk.engine.scan()
  assert.equal(hOk.getState().proactiveEngine.pending.length, 1)

  const tExec = t0 + 16 * 60 * 1000
  hOk.setNow(tExec)
  const rOk = await hOk.engine.scan()
  assert.equal(rOk.draftsPushed, 1)
  const st = hOk.getState()
  assert.equal(st.proactiveEngine.pending.length, 0)
  assert.equal(st.proactiveEngine.daily.count, 1)
  assert.equal(st.pendingDrafts.length, 1)

  const draft = st.pendingDrafts[0]
  assert.equal(isProactiveDraft(draft), true)
  assert.equal(draft.kind, 'proactive')
  assert.equal(draft.name, '测试联系人C')
  assert.equal(draft.hookCategory, 'future_send')
  assert.ok(draft.hookKey)
  assert.ok(draft.hookAnchor)
  assert.ok(draft.hookText)
  assert.equal(summarizeDraftBadge(st.pendingDrafts).proactiveCount, 1)
  assert.ok(st.proactiveEngine.triggeredHooks[draft.hookKey])
  const cd = isContactInProactiveCooldown(st.proactiveCooldowns, '测试联系人C', tExec + DAY_MS)
  assert.equal(cd.active, true)
  assert.equal(isContactInProactiveCooldown(st.proactiveCooldowns, '测试联系人C', tExec + 7 * DAY_MS + 1).active, false)
})

// ---------------- 8. 经济模式 record-only vs 全面模式生成 ----------------

test('8. 经济模式 record-only（零模型调用/零草稿），全面模式才生成（用 mode-resolver 真函数验证）', async () => {
  const t0 = new Date('2026-12-02T14:00:00+08:00').getTime()
  const inWin = new Date(t0 - 20 * 3600 * 1000).toISOString()

  const ecoMode = resolveEffectiveMode({ budgetLevel: 0, contactTier: 'stranger', globalDefault: 'economy' })
  assert.equal(ecoMode.proactiveEnabled, false)
  const fullMode = resolveEffectiveMode({ budgetLevel: 0, contactTier: 'regular', globalDefault: 'economy' })
  assert.equal(fullMode.proactiveEnabled, true)

  // 经济模式：全局 economy + 联系人 stranger -> mode_record_only
  const cEco = makeContact('路人甲', { tier: 'stranger', messages: makeRoundsMessages(3, '晚点发你', inWin) })
  const hEco = createHarness(makeBaseState({ defaultReplyMode: 'economy', contacts: [cEco] }), { nowMs: t0 })
  const rEco = await hEco.engine.scan()
  assert.equal(rEco.pendingCount, 0)
  assert.equal(hEco.stats().vetoCalls, 0)
  assert.equal(hEco.stats().draftCalls, 0)
  assert.equal(hEco.getState().pendingDrafts.length, 0)
  assert.equal(hEco.getState().proactiveEngine.detectedHooks.some((x) => x.recordOnly && x.reason === 'mode_record_only'), true)

  // 预算 100%：即使联系人 regular -> budget_blocked（同 record-only）
  const cFull = makeContact('熟客乙', { tier: 'regular', messages: makeRoundsMessages(3, '晚点发你', inWin) })
  const hBudget = createHarness(makeBaseState({ defaultReplyMode: 'full', simulatedBudgetLevel: 100, contacts: [cFull] }), { nowMs: t0 })
  const rBudget = await hBudget.engine.scan()
  assert.equal(rBudget.pendingCount, 0)
  assert.equal(hBudget.stats().vetoCalls, 0)
  assert.equal(hBudget.getState().proactiveEngine.detectedHooks.some((x) => x.recordOnly && x.reason === 'budget_blocked'), true)

  // 切换为全面模式且预算正常 -> 正常进入 pending 并在到点后生成
  const hFull = createHarness(makeBaseState({ defaultReplyMode: 'economy', contacts: [cFull] }), { nowMs: t0, rngVal: 0 })
  const r1 = await hFull.engine.scan()
  assert.equal(r1.pendingCount, 1)
  hFull.setNow(t0 + 20 * 60 * 1000)
  const r2 = await hFull.engine.scan()
  assert.equal(r2.draftsPushed, 1)
  assert.equal(hFull.stats().vetoCalls, 1)
  assert.equal(hFull.stats().draftCalls, 1)
})

// ---------------- 9. 零重试与连续失败锁死及外部解锁 ----------------

test('9. 零重试与连续失败锁死：1 次抛错不锁、连续 2 次锁死，外部清 settings 锁后同步恢复', async () => {
  const t0 = new Date('2026-12-02T14:00:00+08:00').getTime()
  const inWin = new Date(t0 - 20 * 3600 * 1000).toISOString()
  const c = makeContact('故障测试', { messages: makeRoundsMessages(3, '明天发你照片', inWin) })

  let shouldThrow = true
  const h = createHarness(makeBaseState({ contacts: [c] }), {
    nowMs: t0,
    rngVal: 0,
    vetoFn: async () => {
      if (shouldThrow) throw new Error('relay_502')
      return { veto: false, reason: 'ok' }
    },
  })

  // 排入 pending
  await h.engine.scan()
  assert.equal(h.getState().proactiveEngine.pending.length, 1)

  // 第 1 次到点抛错 -> 零重试（vetoCalls=1），failures=1，不锁
  h.setNow(t0 + 16 * 60 * 1000)
  const fail1 = await h.engine.scan()
  assert.equal(fail1.aborted, true)
  assert.equal(h.stats().vetoCalls, 1, '绝不重试')
  assert.equal(h.getState().proactiveEngine.consecutiveFailures, 1)
  assert.equal(h.getState().proactiveEngine.locked, false)
  assert.equal(h.getState().settings.proactiveLocked, false)

  // 第 2 次抛错 -> failures=2，立即锁死且同步写 settings.proactiveLocked=true
  h.setNow(t0 + 20 * 60 * 1000)
  const fail2 = await h.engine.scan()
  assert.equal(fail2.aborted, true)
  assert.equal(h.stats().vetoCalls, 2)
  assert.equal(h.getState().proactiveEngine.consecutiveFailures, 2)
  assert.equal(h.getState().proactiveEngine.locked, true)
  assert.equal(h.getState().settings.proactiveLocked, true)
  assert.match(h.getState().settings.proactiveLockReason, /consecutive_failures_2/)

  // 锁死期间扫描惰性跳过
  shouldThrow = false
  const blockedScan = await h.engine.scan()
  assert.equal(blockedScan.skipped, true)
  assert.equal(blockedScan.reason, 'locked')
  assert.equal(h.stats().vetoCalls, 2)

  // 外部（如 UI）清 settings.proactiveLocked = false 后，下一轮干净扫描同步清引擎锁与 failures
  const cur = h.getState()
  h.setState({ ...cur, settings: { ...cur.settings, proactiveLocked: false, proactiveLockReason: '' } })
  h.setNow(t0 + 25 * 60 * 1000)
  const recovered = await h.engine.scan()
  assert.equal(recovered.ok, true)
  assert.equal(recovered.skipped, false)
  assert.equal(h.getState().proactiveEngine.locked, false)
  assert.equal(h.getState().proactiveEngine.consecutiveFailures, 0)
  assert.equal(recovered.draftsPushed, 1)
})

// ---------------- 10. 质量保险丝 ----------------

test('10. 质量保险丝：[fp, ok, fp] 锁；[fabrication] 单条锁；[ok x 5] 不锁', () => {
  // [fp, ok, fp] -> lock
  let st1 = makeBaseState()
  for (const o of ['false_positive', 'ok', 'false_positive']) {
    const res = recordOutcome(st1, o)
    st1 = { ...st1, ...res.patch }
  }
  assert.equal(st1.proactiveEngine.locked, true)
  assert.equal(st1.settings.proactiveLocked, true)
  assert.equal(st1.settings.proactiveLockReason, 'quality_fuse_false_positive_2_of_5')

  // [fabrication] -> immediate lock
  const resFab = recordOutcome(makeBaseState(), 'fabrication')
  assert.equal(resFab.locked, true)
  assert.equal(resFab.patch.settings.proactiveLocked, true)
  assert.equal(resFab.patch.settings.proactiveLockReason, 'quality_fuse_fabrication')

  // [ok x 5] -> never lock
  let stOk = makeBaseState()
  for (let i = 0; i < 5; i += 1) {
    const res = recordOutcome(stOk, 'ok')
    stOk = { ...stOk, ...res.patch }
  }
  assert.equal(stOk.proactiveEngine.locked, false)
  assert.equal(stOk.settings.proactiveLocked, false)
  assert.equal(stOk.proactiveEngine.recentOutcomes.length, 5)
})

// ---------------- 11. passive_pending 整轮让路 ----------------

test('11. passive_pending 时整轮跳过且不留痕不计失败', async () => {
  const nowMs = new Date('2026-12-02T14:00:00+08:00').getTime()
  const c = makeContact('测试', {
    messages: makeRoundsMessages(3, '明天发你照片', new Date(nowMs - 20 * 3600 * 1000).toISOString()),
  })
  const h = createHarness(makeBaseState({ contacts: [c] }), {
    nowMs,
    hasPassiveFn: () => true,
    vetoFn: async () => { throw new Error('must not be called') },
  })
  const before = JSON.stringify(h.getState())
  const res = await h.engine.scan()
  assert.equal(res.skipped, true)
  assert.equal(res.reason, 'passive_pending')
  assert.equal(h.stats().vetoCalls, 0)
  assert.equal(h.stats().patchCalls, 0)
  assert.equal(JSON.stringify(h.getState()), before)
})

// ---------------- 12. validateOpener 策略校验 ----------------

test('12. validateOpener：四型正例通过、六类禁用命中、无锚点正例变体被 no_anchor 拦', () => {
  assert.equal(Object.keys(OPENER_TYPES).length, 4)
  assert.equal(Object.keys(BANNED_OPENERS).length, 6)
  assert.ok(STRATEGY_TEXT.includes('回扣型') && STRATEGY_TEXT.includes('二选一型'))

  // 四型正例
  const posCallback = validateOpener('你说要发我的那组夕阳照片，我还留着位置等着看呢', { hookText: '明天发你夕阳照片' })
  assert.equal(posCallback.ok, true)
  assert.equal(posCallback.openerType, 'callback')

  const posThread = validateOpener('你上次说在弄的那个咖啡机，后来修好了吗？', { anchors: ['在修咖啡机'] })
  assert.equal(posThread.ok, true)
  assert.equal(posThread.openerType, 'thread_continue')

  const posShare = validateOpener('看成都这几天要降温了，出门还冷不冷呀？', { anchors: ['成都'] })
  assert.equal(posShare.ok, true)
  assert.equal(posShare.openerType, 'light_share')

  const posChoice = validateOpener('那几张猫咪照片挑好了，还是这几天先忙着呀？', { hookText: '晚点挑猫咪照片发你' })
  assert.equal(posChoice.ok, true)
  assert.equal(posChoice.openerType, 'easy_choice')

  // 六类禁用反例
  assert.ok(validateOpener('你好厉害！昨天看你拍的照片真好看').violations.includes('empty_praise'))
  assert.ok(validateOpener('你今年多大呀？平时在哪上班呢？', { anchors: ['上班'] }).violations.includes('interrogation'))
  assert.ok(validateOpener('你怎么不理我了，是不是把我忘了？', { anchors: ['照片'] }).violations.includes('guilt_pressure'))
  assert.ok(validateOpener('提醒你一下，别忘了你答应发我的照片。', { hookText: '发照片' }).violations.includes('debt_reminder'))
  assert.ok(validateOpener('在吗？').violations.includes('broadcast_checkin'))
  const longMono = '昨天路过咖啡店的时候看到外面下雨了，想到最近天气变化挺大的，忙起来容易顾不上休息，一定要记得按时吃饭早点睡觉照顾好自己的身体呀'
  assert.ok(validateOpener(longMono, { anchors: ['咖啡店'] }).violations.includes('monologue'))

  // 无锚点正例变体 -> no_anchor
  const noAnchor = validateOpener('这几天节奏挺快的，后来弄得咋样啦？', {
    hookText: '明天发你那组夕阳照片',
    anchors: ['喜欢成都的落日', '家里养了一只橘猫'],
  })
  assert.equal(noAnchor.ok, false)
  assert.ok(noAnchor.violations.includes('no_anchor'))

  // 结构底线：多问句 / 问句不在末尾 / 首句超 30 字
  assert.ok(validateOpener('照片发了吗？选好了吗？', { hookText: '发照片' }).violations.includes('multiple_questions'))
  assert.ok(validateOpener('照片挑好了吗？我等着看呢', { hookText: '发照片' }).violations.includes('question_not_at_end'))
  assert.ok(validateOpener('你说等这周工作彻底收尾之后要发给我看的那组夕阳照片，我一直记着呢', { hookText: '夕阳照片' }).violations.includes('first_sentence_too_long'))
})

// ---------------- 13. 交付 E：静态 + 动态火花断言 ----------------

test('13. 交付 E 静态与动态：晨间播报彻底封死且[续火花]走被动回复零触碰 spark 函数', async () => {
  const root = path.resolve(__dirname, '..')
  const autoSrc = fs.readFileSync(path.join(root, 'electron', 'automation.cjs'), 'utf8')
  const mainSrc = fs.readFileSync(path.join(root, 'electron', 'main.cjs'), 'utf8')
  const engineSrc = fs.readFileSync(path.join(root, 'electron', 'proactive-engine.cjs'), 'utf8')

  // 静态断言（补足 tests/19 缺口）
  assert.match(autoSrc, /async sendTask\([^)]*\)\s*\{\s*throw new Error\(['"]晨间播报\/定时问候功能已永久下线['"]\)/)
  assert.match(autoSrc, /async sendAiSparkTask\([^)]*\)\s*\{\s*throw new Error\(['"]晨间播报\/定时问候功能已永久下线['"]\)/)
  assert.equal(/\bdraftSparkMessage\s*\(/.test(autoSrc), false, 'automation.cjs 中不得存在 draftSparkMessage 调用点')
  assert.equal(/\bbuildSparkPrompt\s*\(/.test(autoSrc), false, 'automation.cjs 中不得存在 buildSparkPrompt 调用点')
  assert.equal(/\bdraftSparkMessage\s*\(/.test(mainSrc), false, 'main.cjs 中不得存在 draftSparkMessage 调用点')
  assert.equal(/\bbuildSparkPrompt\s*\(/.test(mainSrc), false, 'main.cjs 中不得存在 buildSparkPrompt 调用点')
  assert.match(autoSrc, /shouldSleepChatWindow\(\{\s*config:\s*\{\s*\.\.\.config,\s*sparks:\s*\[\]\s*\}/)

  // 物理隔离：proactive-engine.cjs 不得引入 automation.cjs 或任何发送接口
  assert.equal(/require\s*\(\s*['"][^'"]*automation/i.test(engineSrc), false)
  assert.equal(/\b(?:sendMessage|sendTask|sendAiSparkTask)\s*\(/.test(engineSrc), false)

  // 动态断言：按 appdata-copy 测试联系人E真实火花消息形态 `[续火花]` 走被动 ai.draft
  providerCooldowns.clear()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-pro-spark-'))
  try {
    const george = makeContact('测试联系人E', {
      tier: 'acquaintance',
      messages: [
        { role: 'me', text: '早呀，今天天气不错' },
        { role: 'contact', text: '[续火花]' },
        { role: 'me', text: '早呀，咱俩这火花可得一直续着呢' },
        { role: 'contact', text: '[续火花]' },
      ],
    })
    const storage = createMemoryStorage({
      providers: [HYDROGEN, FLASH],
      contacts: [george],
      settings: { defaultReplyMode: 'economy', twoMessageChance: 0, showAiModelLabel: false },
    })
    storage.filePath = path.join(dir, 'state.json')

    const ai = new AiService(storage, {
      transport: async () => ({
        choices: [{ message: { content: '早呀，今天这火花也稳稳接住了' } }],
      }),
    })
    // 哨兵：若调用任何 spark 专用函数立即抛错
    let sparkCalled = false
    ai.draftSparkMessage = async () => {
      sparkCalled = true
      throw new Error('SPARK_SENTINEL_CALLED')
    }

    const reply = await ai.draft({ contact: george, incoming: '[续火花]', now: new Date('2026-12-31T08:00:00+08:00').getTime() }) // v1.3.7 时段守卫：晨间文案须在晨间生成
    assert.equal(reply.ok, true)
    assert.equal(reply.skipped, undefined)
    assert.equal(reply.text, '早呀，今天这火花也稳稳接住了')
    assert.equal(sparkCalled, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

// ---------------- 14. 草稿箱衔接：真函数消费 proactiveEngine 推入的草稿 ----------------

test('14. 草稿箱衔接：推入的搭话草稿可被 hook-suppression 真函数消费且回扫精准拦截', async () => {
  const t0 = new Date('2026-12-02T14:00:00+08:00').getTime()
  const inWin = new Date(t0 - 20 * 3600 * 1000).toISOString()

  const cA = makeContact('联系人甲', { messages: makeRoundsMessages(3, '晚点发你视频', inWin) })
  const cB = makeContact('联系人乙', { messages: makeRoundsMessages(3, '明天给你看画', inWin) })
  const h = createHarness(makeBaseState({ contacts: [cA, cB] }), { nowMs: t0, rngVal: 0 })

  await h.engine.scan()
  h.setNow(t0 + 20 * 60 * 1000)
  const res = await h.engine.scan()
  assert.equal(res.draftsPushed, 2)

  const draftA = h.getState().pendingDrafts.find((d) => d.name === '联系人甲')
  const draftB = h.getState().pendingDrafts.find((d) => d.name === '联系人乙')
  assert.ok(draftA && draftB)

  // 草稿 A 点「忽略钩子」
  const dismissRes = recordDismissedHook(h.getState(), {
    draftId: draftA.id,
    contactName: draftA.name,
    hookCategory: draftA.hookCategory,
    hookAnchor: draftA.hookAnchor,
    hookText: draftA.hookText,
  }, t0 + 21 * 60 * 1000)
  h.setState({ ...h.getState(), ...dismissRes.patch })
  assert.equal(isHookDismissed(h.getState().dismissedHooks, { hookKey: draftA.hookKey }, t0 + 22 * 60 * 1000).hit, true)

  // 草稿 B 点「我已发出」
  const usedRes = markHookUsed(h.getState(), {
    contactName: draftB.name,
    draftId: draftB.id,
    now: t0 + 22 * 60 * 1000,
  })
  h.setState({ ...h.getState(), ...usedRes.patch })
  assert.equal(h.getState().pendingDrafts.length, 0)
  assert.equal(isContactInProactiveCooldown(h.getState().proactiveCooldowns, '联系人乙', t0 + DAY_MS).active, true)
  assert.equal(h.getState().proactiveState.sentToday, 1)
})

// ---------------- 15. 钩子白名单规则、D08 过滤与已兑现启发式 ----------------

test('15. 白名单五类规则、疑问句排除、D08 模板过滤与已兑现启发式', () => {
  assert.equal(HOOK_RULES.length, 5)
  assert.equal(detectHookInMessages([{ role: 'contact', text: '晚点发你看看' }])?.rule_id, 'future_send')
  assert.equal(detectHookInMessages([{ role: 'contact', text: '明天给你看新拍的' }])?.rule_id, 'future_show')
  assert.equal(detectHookInMessages([{ role: 'contact', text: '早安呀，晚点有空再聊！' }])?.rule_id, 'defer_chat')
  assert.equal(detectHookInMessages([{ role: 'contact', text: '我先去忙了，回头说' }])?.rule_id, 'busy_now_return')
  assert.equal(detectHookInMessages([{ role: 'contact', text: '等我下班回家就发你' }])?.rule_id, 'plan_then')

  // 疑问句不算
  assert.equal(detectHookInMessages([{ role: 'contact', text: '你明天发我吗？' }]), null)
  assert.equal(detectHookInMessages([{ role: 'contact', text: '晚点有空再聊吗' }]), null)

  // D08 平台模板与分享占位不算
  assert.equal(detectHookInMessages([{ role: 'contact', text: '不用等，现在去多闪互聊 火花当天重燃 去多闪' }]), null)
  assert.equal(detectHookInMessages([{ role: 'contact', text: '分享[视频]' }]), null)

  // 已兑现启发式：钩子后出现已交付表述 -> fulfilled=true
  const fulfilledRes = detectHookInMessages([
    { role: 'contact', text: '晚点发你看看' },
    { role: 'contact', text: '刚发的，看到了吗' },
  ])
  assert.equal(fulfilledRes?.rule_id, 'future_send')
  assert.equal(fulfilledRes?.fulfilled, true)
})

// ---------------- 16. AiService vetoProactiveHook & draftProactiveFollowup 集成校验 ----------------

test('16. AiService.vetoProactiveHook fail-closed 与 draftProactiveFollowup 防编造/onFabrication', async () => {
  providerCooldowns.clear()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-pro-ai-'))
  try {
    const contact = makeContact('测试熟人', {
      tier: 'regular',
      facts: [
        { text: '住在成都', category: 'identity', source_quote: '我在成都这边待着' },
        { text: '无出处伪事实', category: 'preference' },
      ],
      topicLog: [{ at: '2026-12-01T10:00:00Z', text: '聊了拍日落照片' }],
      messages: makeRoundsMessages(3, '明天发你那组夕阳照片'),
    })
    const storage = createMemoryStorage({
      providers: [HYDROGEN, FLASH],
      contacts: [contact],
      settings: { analysisModel: 'gemini-3.8-flash', defaultReplyMode: 'full', costGateMode: 'enforced', monthlyBudgetUsd: 5, dailyBudgetUsd: 0.2 },
    })
    storage.filePath = path.join(dir, 'state.json')

    let mode = 'bad_veto'
    let capturedMaxTokens = 0
    const ai = new AiService(storage, {
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        capturedMaxTokens = parsed.max_tokens
        if (mode === 'bad_veto') {
          return { choices: [{ message: { content: '我觉得可以不用发' } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }
        }
        if (mode === 'valid_veto') {
          assert.equal(parsed.model, 'gemini-3.8-flash')
          return { choices: [{ message: { content: '{"veto":false,"reason":"明确未来承诺"}' } }], usage: { prompt_tokens: 100, completion_tokens: 15 } }
        }
        if (mode === 'fabricated_draft') {
          assert.equal(parsed.model, 'gemini-4-hydrogen')
          return { choices: [{ message: { content: '你在上海医院复查得咋样啦，照片挑好了吗？' } }], usage: { prompt_tokens: 200, completion_tokens: 20 } }
        }
        return { choices: [{ message: { content: '你说要明天发我那组夕阳照片，我还等着看呢' } }], usage: { prompt_tokens: 200, completion_tokens: 20 } }
      },
    })

    const vBad = await ai.vetoProactiveHook({ contact, hookText: '明天发你那组夕阳照片', contextMessages: contact.learning.messages })
    assert.equal(vBad.veto, true)
    assert.equal(vBad.reason, 'veto_unparseable_fail_closed')

    mode = 'valid_veto'
    const vOk = await ai.vetoProactiveHook({ contact, hookText: '明天发你那组夕阳照片', contextMessages: contact.learning.messages })
    assert.equal(vOk.veto, false)

    // 编造触发 onFabrication
    mode = 'fabricated_draft'
    let fabTriggered = false
    const fabRes = await ai.draftProactiveFollowup({
      contact,
      hook: { rule_id: 'future_send', hookCategory: 'future_send', hookAnchor: '夕阳照片', hookText: '明天发你那组夕阳照片' },
      onFabrication: () => { fabTriggered = true },
    })
    assert.equal(fabRes, null)
    assert.equal(fabTriggered, true)
    assert.ok(capturedMaxTokens >= 8192, `hydrogen 草稿输出预算应 >=8192，实际 ${capturedMaxTokens}`)

    // 合格草稿通过
    mode = 'good_draft'
    const goodRes = await ai.draftProactiveFollowup({
      contact,
      hook: { rule_id: 'future_send', hookCategory: 'future_send', hookAnchor: '夕阳照片', hookText: '明天发你那组夕阳照片' },
    })
    assert.equal(goodRes.ok, true)
    assert.equal(goodRes.openerType, 'callback')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

// ---------------- 17. 否决标准放宽：确定性延后语判据与 reasonCode 区分 ----------------

test('17. 否决标准放宽：hasDeferralPhrase 判据、纯告别/延后语/模型违例与已兑现明确拒绝回归', async () => {
  // 1) 确定性判据函数直测
  assert.equal(hasDeferralPhrase('先这样吧'), false)
  assert.equal(hasDeferralPhrase('回头见'), false, '单有时间词「回头」无后续动作词不算带延后语')
  assert.equal(hasDeferralPhrase('先这样'), false)
  assert.equal(hasDeferralPhrase('晚点有空再聊'), true)
  assert.equal(hasDeferralPhrase('改天再说'), true)
  assert.equal(hasDeferralPhrase('回头联系'), true)
  assert.equal(hasDeferralPhrase('明天发你看看'), true)

  providerCooldowns.clear()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-pro-veto-adj-'))
  try {
    const contact = makeContact('测试联系人C', {
      tier: 'regular',
      messages: makeRoundsMessages(3, '晚点有空再聊'),
    })
    const storage = createMemoryStorage({
      providers: [HYDROGEN, FLASH],
      contacts: [contact],
      settings: { analysisModel: 'gemini-3.8-flash', defaultReplyMode: 'full', costGateMode: 'shadow' },
    })
    storage.filePath = path.join(dir, 'state.json')

    let nextReply = '{"veto":true,"reason":"客套收尾，无具体约定"}'
    let lastUserPrompt = ''
    let lastSystemPrompt = ''
    const ai = new AiService(storage, {
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        lastSystemPrompt = parsed.messages?.[0]?.content || ''
        lastUserPrompt = parsed.messages?.[1]?.content || ''
        return { choices: [{ message: { content: nextReply } }], usage: { prompt_tokens: 100, completion_tokens: 15 } }
      },
    })

    // 2) 纯告别样本（「先这样吧」「回头见」）仍被否决且 reasonCode === politeness_no_defer
    for (const pureBye of ['先这样吧', '回头见']) {
      nextReply = '{"veto":true,"reason":"客套收尾，纯告别无约定"}'
      const res = await ai.vetoProactiveHook({ contact, hookText: pureBye, contextMessages: contact.learning.messages })
      assert.equal(res.veto, true)
      assert.equal(res.hasDeferral, false)
      assert.equal(res.reasonCode, 'politeness_no_defer')
      assert.match(lastUserPrompt, /系统判定：该钩子不含延后语/)
      assert.match(lastSystemPrompt, /客套收尾（仅限无延后语的纯告别）/)
    }

    // 3) 带延后语样本（「晚点有空再聊」「改天再说」）不被以客套否决：stub 返回 veto=false 时通过
    for (const deferSample of ['晚点有空再聊', '改天再说']) {
      nextReply = '{"veto":false,"reason":"带延后语的后续交流约定，未兑现"}'
      const resOk = await ai.vetoProactiveHook({ contact, hookText: deferSample, contextMessages: contact.learning.messages })
      assert.equal(resOk.veto, false)
      assert.equal(resOk.hasDeferral, true)
      assert.match(lastUserPrompt, /系统判定：该钩子含延后语/)

      // 若 stub 模型违背新标准仍以客套否决：保留 fail-closed (veto=true)，但 reasonCode 标为 politeness_with_defer
      nextReply = '{"veto":true,"reason":"顺口客套告别语，无具体承诺"}'
      const resDisobey = await ai.vetoProactiveHook({ contact, hookText: deferSample, contextMessages: contact.learning.messages })
      assert.equal(resDisobey.veto, true)
      assert.equal(resDisobey.reasonCode, 'politeness_with_defer')
    }

    // 4) 其余否决理由回归：已兑现 / 明确拒绝样本仍被否决且原理由透传
    nextReply = '{"veto":true,"reason":"已兑现，对方刚发过视频"}'
    const resFulfilled = await ai.vetoProactiveHook({ contact, hookText: '晚点发你视频', contextMessages: contact.learning.messages })
    assert.equal(resFulfilled.veto, true)
    assert.equal(resFulfilled.reasonCode, '已兑现，对方刚发过视频')

    nextReply = '{"veto":true,"reason":"明确拒绝，对方表示别再联系"}'
    const resRefused = await ai.vetoProactiveHook({ contact, hookText: '改天再说', contextMessages: contact.learning.messages })
    assert.equal(resRefused.veto, true)
    assert.equal(resRefused.reasonCode, '明确拒绝，对方表示别再联系')

    // 5) parseVetoResult 与引擎记录 reasonCode 核验
    assert.equal(parseVetoResult({ veto: true, reason: '礼貌告别' }, { hookText: '回头见' }).reasonCode, 'politeness_no_defer')
    assert.equal(parseVetoResult({ veto: true, reason: '属于客套收尾寒暄' }, { hookText: '晚点有空再聊' }).reasonCode, 'politeness_with_defer')
    assert.equal(parseVetoResult({ veto: true, reason: '明确拒绝' }, { hookText: '晚点有空再聊' }).reasonCode, '明确拒绝')

    const t0 = new Date('2026-12-02T14:00:00+08:00').getTime()
    const inWin = new Date(t0 - 20 * 3600 * 1000).toISOString()
    const cDefer = makeContact('测试延后违例', { messages: makeRoundsMessages(3, '晚点有空再聊', inWin) })
    const hDefer = createHarness(makeBaseState({ contacts: [cDefer] }), {
      nowMs: t0,
      rngVal: 0,
      vetoFn: async () => ({ veto: true, reason: '客套收尾' }),
    })
    await hDefer.engine.scan()
    hDefer.setNow(t0 + 16 * 60 * 1000)
    const scanRes = await hDefer.engine.scan()
    assert.equal(scanRes.decisions.some((d) => d.status === 'vetoed' && d.reasonCode === 'politeness_with_defer'), true)
    assert.equal(hDefer.getState().proactiveEngine.detectedHooks.some((x) => x.vetoed && x.vetoReasonCode === 'politeness_with_defer'), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})
