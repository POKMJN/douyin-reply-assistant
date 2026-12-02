// UI 4b 跨面十态联动、跨日重置、真实计量、托盘通知、主动设置 IPC 与响应式断点单元测试
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
require('./setup.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const { CostGate } = require('../electron/cost-gate.cjs')
const { performDailyReset } = require('../electron/daily-reset.cjs')
const { createProactiveHandlers } = require('../electron/proactive-ipc.cjs')
const {
  GLOBAL_STATE_KEYS,
  localIsoDateKey,
  aggregateModuleBreakdown,
  computeBudgetMetrics,
  computeGlobalStateSnapshot,
  computeNextMidnightDelayMs,
  buildTrayMenuModel,
  isInQuietHours,
  truncateNotificationSummary,
  createNotificationCoordinator,
  classifyResponsiveBreakpoint,
} = require('../electron/ui-state-helpers.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-ui4b-'))
}

// ---------------- 1. 十态快照计算器 ----------------

test('1. 十态快照计算器：normal、单态/叠加态、来源证据、80%条数闸不单列态及 store.js 一致性', () => {
  const now = new Date('2026-12-02T14:00:00+08:00').getTime()
  const todayIso = localIsoDateKey(now)

  // 全清零 -> normal
  const baseState = {
    automation: { paused: false, dailyLimit: 30 },
    contacts: [{ name: '小明', profile: {} }],
    sendHistory: [],
    costLedger: { date: todayIso, month: todayIso.slice(0, 7), todayUsd: 0.02, monthUsd: 0.5, byModule: {} },
    proactiveEngine: { daily: { date: todayIso, count: 0 }, locked: false },
    settings: { longTermMemory: true, proactiveLocked: false, costGateMode: 'enforced', dailyBudgetUsd: 0.2, monthlyBudgetUsd: 5, proactive: { dailyCap: 3 } },
  }
  const normalSnap = computeGlobalStateSnapshot(baseState, { now })
  assert.deepEqual(normalSnap.states, ['normal'])
  assert.equal(normalSnap.stateSet.normal, true)
  assert.ok(normalSnap.evidence.normal)

  // 被动回复 80%（24/30）：仅 UI 预警（passiveWarn80=true），不单列 quota_passive_capped 态
  const warn80CountState = {
    ...baseState,
    sendHistory: Array.from({ length: 24 }, () => ({ at: new Date(now - 60000).toISOString(), name: '小明', kind: 'text' })),
  }
  const warn80Snap = computeGlobalStateSnapshot(warn80CountState, { now })
  assert.equal(warn80Snap.budget.passiveWarn80, true)
  assert.equal(warn80Snap.stateSet.quota_passive_capped, false)
  assert.deepEqual(warn80Snap.states, ['normal'])

  // 叠加态：cost_budget_80 + quota_passive_capped + quota_proactive_capped + contact_emotion_breaker + proactive_locked + global_safety_breaker + memory_disabled + tier_locked
  const multiState = {
    automation: { paused: true, dailyLimit: 30 },
    contacts: [
      { name: '陈默', profile: { handoff: true, handoffReason: 'boundary_risk', tierLocked: true } },
    ],
    sendHistory: Array.from({ length: 30 }, () => ({ at: new Date(now - 60000).toISOString(), name: '小明', kind: 'text' })),
    costLedger: { date: todayIso, month: todayIso.slice(0, 7), todayUsd: 0.16, monthUsd: 0.16, byModule: {} },
    proactiveEngine: { daily: { date: todayIso, count: 3 }, locked: true, lockReason: 'consecutive_failures', consecutiveFailures: 2 },
    settings: {
      longTermMemory: false,
      proactiveLocked: true,
      proactiveLockReason: 'consecutive_failures',
      costGateMode: 'enforced',
      dailyBudgetUsd: 0.2,
      monthlyBudgetUsd: 5,
      proactive: { dailyCap: 3 },
    },
  }
  const multiSnap = computeGlobalStateSnapshot(multiState, { now })
  for (const k of [
    'global_safety_breaker',
    'contact_emotion_breaker',
    'cost_budget_80',
    'quota_passive_capped',
    'proactive_locked',
    'quota_proactive_capped',
    'memory_disabled',
    'tier_locked',
  ]) {
    assert.equal(multiSnap.stateSet[k], true, `应包含叠加态 ${k}`)
    assert.ok(multiSnap.evidence[k], `应提供 ${k} 来源证据`)
  }
  assert.equal(multiSnap.stateSet.normal, false)
  assert.equal(multiSnap.stateSet.cost_budget_100, false)
  assert.equal(multiSnap.primaryStatus.state, 'global_safety_breaker')

  // cost_budget_100 覆盖 cost_budget_80
  const haltState = {
    ...baseState,
    costLedger: { date: todayIso, month: todayIso.slice(0, 7), todayUsd: 0.2, monthUsd: 0.2, byModule: {} },
  }
  const haltSnap = computeGlobalStateSnapshot(haltState, { now })
  assert.equal(haltSnap.stateSet.cost_budget_100, true)
  assert.equal(haltSnap.stateSet.cost_budget_80, false)
  assert.equal(haltSnap.primaryStatus.state, 'cost_budget_100')
  assert.equal(GLOBAL_STATE_KEYS.length, 10)

  // 验证 src/renderer/state/store.js 暴露同名计算器并与纯函数结果一致
  const storeCode = fs.readFileSync(path.resolve(__dirname, '../src/renderer/state/store.js'), 'utf8')
  const ctx = {
    S: undefined,
    UiHelpers: { computeGlobalStateSnapshot },
    document: { querySelectorAll: () => [], getElementById: () => null, documentElement: { dataset: {} } },
    window: { innerWidth: 1280, matchMedia: () => ({ matches: false }) },
    localStorage: { setItem() {} },
  }
  vm.runInNewContext(`${storeCode}; this.__fn = computeGlobalStateSnapshot;`, ctx)
  const storeSnap = ctx.__fn(haltState, { now })
  assert.deepEqual(storeSnap.states, haltSnap.states)
  assert.equal(storeSnap.primaryStatus.label, '100%触顶')
})

// ---------------- 2. 跨日重置（定时器延迟、日清零、昨日触顶小字、月不清零） ----------------

test('2. 跨日重置：次日 00:00:02 延迟计算、日计数/账本清零、昨日触顶小字与月计量保留', () => {
  // 距离次日 00:00:02 定时器延迟校验
  const tBeforeMidnight = new Date(2026, 11, 2, 23, 59, 50, 0).getTime()
  const delayMs = computeNextMidnightDelayMs(tBeforeMidnight)
  assert.equal(delayMs, 12000, '23:59:50 距次日 00:00:02 应为 12000ms')

  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const costGate = new CostGate(storage)
    const day1 = new Date('2026-12-02T18:00:00+08:00').getTime()
    const day2 = new Date('2026-12-03T00:00:02+08:00').getTime()
    const janNextMonth = new Date('2027-01-01T00:00:02+08:00').getTime()

    storage.update({
      automation: { dailyLimit: 30 },
      dailyQuotaMeta: { date: '2026-12-02', lastResetAt: '' },
      costLedger: {
        date: '2026-12-02',
        month: '2026-12',
        todayUsd: 0.21,
        monthUsd: 1.45,
        byModel: { 'gemini-4-hydrogen': { usd: 0.21, calls: 5 } },
        byModule: { reply: { usd: 0.21, calls: 5 } },
        entries: [{ at: '2026-12-02T10:00:00.000Z', costUsd: 0.21 }],
        history: {},
      },
      sendHistory: [
        { at: new Date('2026-12-02T11:00:00+08:00').toISOString(), name: 'A', kind: 'text' },
        { at: new Date('2026-12-02T12:00:00+08:00').toISOString(), name: 'B', kind: 'text' },
      ],
      proactiveEngine: { daily: { date: '2026-12-02', count: 3 } },
      proactiveState: { date: '2026-12-02', sentToday: 3, sentContacts: ['A'] },
    })

    const emitted = []
    const res1 = performDailyReset(storage, costGate, { now: day2, emit: (ev) => emitted.push(ev) })
    assert.equal(res1.reset, true)
    assert.equal(res1.prevDate, '2026-12-02')
    assert.equal(res1.date, '2026-12-03')
    assert.equal(res1.yesterdaySummary.hitCap, true, '昨日花费 >= $0.20 应标记曾触顶')
    assert.equal(res1.yesterdaySummary.replyCount, 2)
    assert.equal(res1.yesterdaySummary.todayUsd, 0.21)

    const afterDay2 = storage.get()
    assert.equal(afterDay2.costLedger.date, '2026-12-03')
    assert.equal(afterDay2.costLedger.todayUsd, 0)
    assert.equal(afterDay2.costLedger.monthUsd, 1.45, '跨日不得清零月累计')
    assert.equal(afterDay2.proactiveEngine.daily.date, '2026-12-03')
    assert.equal(afterDay2.proactiveEngine.daily.count, 0)
    assert.equal(afterDay2.proactiveState.sentToday, 0)
    assert.ok(afterDay2.logs.some((l) => l.type === 'budget_daily_reset'))
    assert.equal(emitted.some((e) => e.type === 'budget_daily_reset'), true)

    // 幂等性：同日再调不重复清零或写日志
    const logCountBefore = afterDay2.logs.length
    const resDup = performDailyReset(storage, costGate, { now: day2 + 60000 })
    assert.equal(resDup.reset, false)
    assert.equal(storage.get().logs.length, logCountBefore)

    // 昨日未触顶场景：day2 消费 $0.05、回复 0 条 -> day3 重置 hitCap=false
    storage.update({
      costLedger: { ...storage.get().costLedger, todayUsd: 0.05 },
    })
    const res2 = performDailyReset(storage, costGate, { now: new Date('2026-12-04T00:00:02+08:00').getTime() })
    assert.equal(res2.reset, true)
    assert.equal(res2.yesterdaySummary.hitCap, false, '未达 100% 时 hitCap 必须为 false')
    assert.equal(storage.get().costLedger.monthUsd, 1.45, '跨日依然保留本月累计')

    // 跨月重置：monthUsd 清零
    const resMonth = performDailyReset(storage, costGate, { now: janNextMonth })
    assert.equal(resMonth.reset, true)
    assert.equal(storage.get().costLedger.month, '2027-01')
    assert.equal(storage.get().costLedger.monthUsd, 0, '跨月才清零月累计')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------- 3. 真实计量聚合、分模块拆解与去掉 simulatedBudgetLevel ----------------

test('3. 真实计量聚合：分模块拆解、无记录标零与忽略 simulatedBudgetLevel', () => {
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    // 即使旧配置残余 simulatedBudgetLevel=100，生产路径也不再受其驱动
    storage.update({
      settings: { costGateMode: 'enforced', dailyBudgetUsd: 0.2, monthlyBudgetUsd: 5, simulatedBudgetLevel: 100 },
    })
    const events = []
    const costGate = new CostGate(storage, { onUsageRecorded: (ev) => events.push(ev) })
    const now = new Date('2026-12-02T15:00:00+08:00').getTime()

    const emptySnap = computeBudgetMetrics(storage.get(), { now })
    assert.equal(emptySnap.budgetLevel, 0, '零花费时不应被 simulatedBudgetLevel 驱动')
    assert.equal(emptySnap.moduleBreakdown.hasRecords, false)
    assert.equal(emptySnap.moduleBreakdown.totalUsd, 0)

    // 记入多模块真实账单：reply / analysis / proactive_draft / mine_facts(其他)
    costGate.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: { prompt: 50000, completion: 10000 }, now })
    costGate.recordUsage({ model: 'gemini-3.8-flash', module: 'analysis', usage: { prompt: 100000, completion: 10000 }, now })
    costGate.recordUsage({ model: 'gemini-4-hydrogen', module: 'proactive_draft', usage: { prompt: 20000, completion: 5000 }, now })
    costGate.recordUsage({ model: 'gemini-3.8-flash', module: 'mine_facts', usage: { prompt: 10000, completion: 2000 }, now })

    assert.equal(events.length, 4, '每次真实落账应推送一次实时计量事件')
    const metrics = computeBudgetMetrics(storage.get(), { now })
    assert.equal(metrics.moduleBreakdown.hasRecords, true)
    assert.equal(metrics.moduleBreakdown.reply.calls, 1)
    assert.equal(metrics.moduleBreakdown.video.calls, 1)
    assert.equal(metrics.moduleBreakdown.proactive.calls, 1)
    assert.equal(metrics.moduleBreakdown.other.calls, 1)
    assert.ok(metrics.spentUsd > 0)
    assert.equal(metrics.budgetLevel, costGate.getSnapshot({ now }).budgetLevel)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------- 4. proactive IPC 读写与锁定解除 ----------------

test('4. proactive IPC 处理器：getConfig / setEnabled / unlock 完整闭环', () => {
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const todayIso = localIsoDateKey()
    storage.update({
      settings: {
        proactiveLocked: true,
        proactiveLockReason: 'quality_fuse_fabrication',
        proactive: { enabled: false, dailyCap: 3 },
      },
      proactiveEngine: {
        daily: { date: todayIso, count: 2 },
        locked: true,
        lockReason: 'quality_fuse_fabrication',
        consecutiveFailures: 2,
        recentOutcomes: [{ outcome: 'fabrication', at: new Date().toISOString() }],
      },
    })

    const broadcasts = []
    const handlers = createProactiveHandlers({
      getEntry: () => ({ storage }),
      emitStateSync: (type, payload) => broadcasts.push({ type, payload }),
    })

    const cfg1 = handlers.getConfig()
    assert.equal(cfg1.ok, true)
    assert.equal(cfg1.config.enabled, false)
    assert.equal(cfg1.config.dailyCap, 3)
    assert.equal(cfg1.usedToday, 2)
    assert.equal(cfg1.proactiveLocked, true)
    assert.equal(cfg1.consecutiveFailures, 2)

    const setRes = handlers.setEnabled({ enabled: true })
    assert.equal(setRes.ok, true)
    assert.equal(setRes.config.enabled, true)
    assert.equal(storage.get().settings.proactive.enabled, true)
    assert.equal(broadcasts.some((b) => b.type === 'proactive_config'), true)

    const unlockRes = handlers.unlock()
    assert.equal(unlockRes.ok, true)
    assert.equal(unlockRes.proactiveLocked, false)
    assert.equal(unlockRes.consecutiveFailures, 0)
    assert.equal(storage.get().settings.proactiveLocked, false)
    assert.equal(storage.get().proactiveEngine.locked, false)
    assert.equal(storage.get().proactiveEngine.consecutiveFailures, 0)
    assert.equal(storage.get().proactiveEngine.recentOutcomes.length, 0)
    assert.equal(broadcasts.some((b) => b.type === 'proactive_unlocked'), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------- 5. 托盘菜单构建函数 ----------------

test('5. 托盘菜单构建：首行状态随全局态刷新、急停与暂停顺位准确', () => {
  const todayIso = localIsoDateKey()
  const base = {
    automation: { paused: false, autoReply: true, dailyLimit: 30 },
    costLedger: { date: todayIso, month: todayIso.slice(0, 7), todayUsd: 0.05, monthUsd: 0.5 },
    settings: { costGateMode: 'enforced', dailyBudgetUsd: 0.2, monthlyBudgetUsd: 5 },
  }

  const mNormal = buildTrayMenuModel({ state: base })
  assert.equal(mNormal.isAbnormal, false)
  assert.equal(mNormal.items[0].label, '● 运行中 ($0.05/$0.20)')
  assert.equal(mNormal.items[0].enabled, false)
  assert.equal(mNormal.items[1].label, '显示主窗口')
  assert.equal(mNormal.items[2].label, '急停')
  assert.equal(mNormal.items[3].label, '暂停自动回复')
  assert.equal(mNormal.items[4].type, 'separator')
  assert.equal(mNormal.items[5].label, '退出')

  const m80 = buildTrayMenuModel({ state: { ...base, costLedger: { ...base.costLedger, todayUsd: 0.16 } } })
  assert.equal(m80.items[0].label, '● 预算 80%')

  const m100 = buildTrayMenuModel({ state: { ...base, costLedger: { ...base.costLedger, todayUsd: 0.2 } } })
  assert.equal(m100.items[0].label, '● 今日已触顶')
  assert.equal(m100.isAbnormal, true)

  const mBreaker = buildTrayMenuModel({ state: { ...base, contacts: [{ name: '陈默', profile: { handoff: true } }] } })
  assert.equal(mBreaker.items[0].label, '● AI 已熔断')
  assert.equal(mBreaker.isAbnormal, true)

  const mPaused = buildTrayMenuModel({ state: { ...base, automation: { ...base.automation, paused: true, autoReply: false } } })
  assert.equal(mPaused.items[0].label, '● 已总停')
  assert.equal(mPaused.items[2].label, '恢复运行')
  assert.equal(mPaused.items[3].label, '恢复自动回复')
  assert.equal(mPaused.isAbnormal, true)
})

// ---------------- 6. 桌面通知合并窗与安静时段判定 ----------------

test('6. 桌面通知：开关、quietHours、30分钟合并窗、单条/批量标题与点击导航目标', () => {
  assert.equal(isInQuietHours({ quietHours: true, quietStart: '23:00', quietEnd: '07:00' }, new Date('2026-12-02T23:30:00').getTime()), true)
  assert.equal(isInQuietHours({ quietHours: true, quietStart: '23:00', quietEnd: '07:00' }, new Date('2026-12-02T03:00:00').getTime()), true)
  assert.equal(isInQuietHours({ quietHours: true, quietStart: '23:00', quietEnd: '07:00' }, new Date('2026-12-02T14:00:00').getTime()), false)

  const coord = createNotificationCoordinator({ windowMs: 30 * 60 * 1000 })
  const t0 = new Date('2026-12-02T14:00:00').getTime()
  const settings = { desktopNotifications: true, quietHours: false, soundNotifications: false }

  // 关闭通知开关
  assert.equal(coord.evaluate({ kind: 'budget_100', settings: { desktopNotifications: false }, now: t0 }).send, false)

  // 安静时段拦截
  assert.equal(coord.evaluate({
    kind: 'budget_100',
    settings: { desktopNotifications: true, quietHours: true, quietStart: '23:00', quietEnd: '07:00' },
    now: new Date('2026-12-02T23:15:00').getTime(),
  }).reason, 'quiet_hours')

  // 单条新草稿：标题「新草稿待处理 · 联系人名」+ 正文类型与 24 字摘要截断
  const longText = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳'
  assert.equal(truncateNotificationSummary(longText, 24).length, 25) // 24 + '…'
  const d1 = coord.evaluate({
    kind: 'new_draft',
    items: [{ id: 101, name: '林夕', kind: 'proactive', text: longText }],
    settings,
    now: t0,
  })
  assert.equal(d1.send, true)
  assert.equal(d1.title, '新草稿待处理 · 林夕')
  assert.ok(d1.body.startsWith('搭话参考：'))
  assert.deepEqual(d1.navigate, { section: 'drafts', tab: 'proactive', draftId: 101 })

  // 30 分钟内第 2 条被合并拦截
  const d2 = coord.evaluate({
    kind: 'new_draft',
    items: [{ id: 102, name: '小周', kind: 'reply', text: '好的没问题' }],
    settings,
    now: t0 + 5 * 60 * 1000,
  })
  assert.equal(d2.send, false)
  assert.equal(d2.coalesced, true)
  assert.equal(coord.getPendingDraftCount(), 1)

  // 满 30 分钟后第 3 条到来：合并为「有 2 条新草稿待处理」
  const d3 = coord.evaluate({
    kind: 'new_draft',
    items: [{ id: 103, name: '阿强', kind: 'reply', text: '晚上联系' }],
    settings,
    now: t0 + 30 * 60 * 1000 + 1,
  })
  assert.equal(d3.send, true)
  assert.equal(d3.title, '有 2 条新草稿待处理')
  assert.deepEqual(d3.navigate, { section: 'drafts', tab: 'all' })

  // 上限告警与情绪熔断紧急通知
  const bAlert = coord.evaluate({ kind: 'budget_100', settings, now: t0 })
  assert.equal(bAlert.send, true)
  assert.deepEqual(bAlert.navigate, { section: 'overview', scrollBudget: true })
  assert.equal(coord.evaluate({ kind: 'budget_100', settings, now: t0 + 60000 }).coalesced, true)

  const qAlert = coord.evaluate({ kind: 'quota_passive_100', settings, now: t0 })
  assert.equal(qAlert.send, true)
  assert.deepEqual(qAlert.navigate, { section: 'overview', scrollBudget: true })

  const emoAlert = coord.evaluate({ kind: 'emotion_breaker', contactName: '陈默', reason: 'boundary_risk', settings, now: t0 })
  assert.equal(emoAlert.send, true)
  assert.equal(emoAlert.urgency, 'critical')
  assert.ok(emoAlert.title.includes('陈默'))
  assert.deepEqual(emoAlert.navigate, { section: 'chat', contactName: '陈默', openDrawer: true })
})

// ---------------- 7. 响应式断点分类判定 ----------------

test('7. 响应式断点判定：>=1120 四栏常驻、1020-1119 抽屉浮层、960-1019 左栏收窄 64px', () => {
  assert.deepEqual(classifyResponsiveBreakpoint(1280), { tier: 'wide', railWidth: 180, contactWidth: 210, drawerMode: 'docked', drawerWidth: 280 })
  assert.deepEqual(classifyResponsiveBreakpoint(1120), { tier: 'wide', railWidth: 180, contactWidth: 210, drawerMode: 'docked', drawerWidth: 280 })
  assert.deepEqual(classifyResponsiveBreakpoint(1119), { tier: 'medium', railWidth: 180, contactWidth: 210, drawerMode: 'overlay', drawerWidth: 300 })
  assert.deepEqual(classifyResponsiveBreakpoint(1020), { tier: 'medium', railWidth: 180, contactWidth: 210, drawerMode: 'overlay', drawerWidth: 300 })
  assert.deepEqual(classifyResponsiveBreakpoint(1019), { tier: 'narrow', railWidth: 64, contactWidth: 180, drawerMode: 'overlay', drawerWidth: 300 })
  assert.deepEqual(classifyResponsiveBreakpoint(960), { tier: 'narrow', railWidth: 64, contactWidth: 180, drawerMode: 'overlay', drawerWidth: 300 })
})
