const { localIsoDateKey, computeDailyBudgetLine } = require('./ui-state-helpers.cjs')
const { normalizeProactiveEngineState } = require('./proactive-engine.cjs')
const { emptyCostLedger } = require('./cost-gate.cjs')

function resolveDateTimestamp(now, dateKey) {
  if (dateKey && /^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    const [y, m, d] = dateKey.split('-').map(Number)
    return new Date(y, m - 1, d, 0, 0, 2, 0).getTime()
  }
  return Number.isFinite(Number(now)) ? Number(now) : Date.now()
}

function performDailyReset(storage, costGate = null, { now = Date.now(), dateKey = '', emit = null } = {}) {
  if (!storage?.get || !storage?.update) {
    return { reset: false, reason: 'missing_storage' }
  }
  const effectiveNow = resolveDateTimestamp(now, dateKey)
  const today = dateKey || localIsoDateKey(effectiveNow)
  const month = today.slice(0, 7)

  const state = storage.get()
  const ledger = state.costLedger && typeof state.costLedger === 'object' ? state.costLedger : emptyCostLedger(effectiveNow)
  const quotaDate = String(state.dailyQuotaMeta?.date || '')
  const proDate = String(state.proactiveEngine?.daily?.date || '')
  const ledgerDate = String(ledger.date || '')
  const prevDate = quotaDate || ledgerDate || proDate || ''

  if (!prevDate) {
    if (costGate?.rolloverIfNeeded) costGate.rolloverIfNeeded(effectiveNow, { skipLog: true })
    const initializedState = storage.update({
      dailyQuotaMeta: { date: today, lastResetAt: new Date(effectiveNow).toISOString() },
    })
    return { reset: false, initialized: true, date: today, state: initializedState }
  }

  const needsReset = (prevDate !== today) || (ledgerDate && ledgerDate !== today) || (proDate && proDate !== today)
  if (!needsReset) {
    return { reset: false, date: today, state }
  }

  const effectivePrevDate = (ledgerDate && ledgerDate !== today) ? ledgerDate : prevDate
  const yUsd = ledgerDate === effectivePrevDate ? Number(ledger.todayUsd || 0) : 0
  const yDailyBudget = computeDailyBudgetLine(state.settings || {}, ledger)
  const yMonthlyBudget = Math.max(0.01, Number(state.settings?.monthlyBudgetUsd ?? 5) || 5)
  const sendHistory = Array.isArray(state.sendHistory) ? state.sendHistory : []
  const yReplies = sendHistory.filter((item) => {
    if (!item?.at) return false
    const ts = new Date(item.at).getTime()
    return Number.isFinite(ts) && localIsoDateKey(ts) === effectivePrevDate
  }).length
  const yDailyLimit = Math.max(1, Number(state.automation?.dailyLimit) || 30)
  const yProactiveCount = proDate === effectivePrevDate ? Number(state.proactiveEngine?.daily?.count || 0) : 0
  const yHitCap = (yUsd >= yDailyBudget) || (Number(ledger.monthUsd || 0) >= yMonthlyBudget) || (yReplies >= yDailyLimit)

  const yesterdaySummary = {
    date: effectivePrevDate,
    todayUsd: Number(yUsd.toFixed(4)),
    dailyBudgetUsd: yDailyBudget,
    replyCount: yReplies,
    dailyLimit: yDailyLimit,
    proactiveCount: yProactiveCount,
    hitCap: Boolean(yHitCap),
  }

  if (costGate?.rolloverIfNeeded) {
    costGate.rolloverIfNeeded(effectiveNow, { skipLog: true })
  } else {
    const history = { ...(ledger.history || {}) }
    if (yUsd > 0 && effectivePrevDate) history[effectivePrevDate] = Number(yUsd.toFixed(6))
    const nextMonthUsd = (!ledger.month || ledger.month === month) ? Number(ledger.monthUsd || 0) : 0
    storage.update({
      costLedger: {
        ...emptyCostLedger(effectiveNow),
        ...ledger,
        date: today,
        month,
        todayUsd: 0,
        monthUsd: nextMonthUsd,
        byModel: {},
        byModule: {},
        entries: [],
        history,
        shadowAlertDate: '',
        haltAlertDate: '',
      },
    })
  }

  const nextProEngine = {
    ...normalizeProactiveEngineState(state.proactiveEngine),
    daily: { date: today, count: 0 },
  }
  const nextProState = {
    ...(state.proactiveState || {}),
    date: today,
    sentToday: 0,
    sentContacts: [],
  }

  storage.update({
    proactiveEngine: nextProEngine,
    proactiveState: nextProState,
    dailyQuotaMeta: { date: today, lastResetAt: new Date(effectiveNow).toISOString() },
    yesterdaySummary,
  })

  const latestAfterUpdate = storage.get()
  const monthUsd = Number(latestAfterUpdate.costLedger?.monthUsd || 0)
  const logEntry = {
    id: Date.now(),
    at: new Date(effectiveNow).toISOString(),
    type: 'budget_daily_reset',
    message: `已跨日重置（${effectivePrevDate} → ${today}）：日费用/条数/搭话额度已清零，本月累计 $${monthUsd.toFixed(4)} 保留`,
    detail: {
      prevDate: effectivePrevDate,
      date: today,
      month,
      monthUsd,
      yesterdaySummary,
    },
  }
  storage.addLog?.(logEntry)
  const finalState = storage.get()

  if (typeof emit === 'function') {
    emit({
      type: 'budget_daily_reset',
      payload: {
        prevDate: effectivePrevDate,
        date: today,
        month,
        yesterdaySummary,
        logEntry,
        state: finalState,
      },
    })
  }

  return {
    reset: true,
    prevDate: effectivePrevDate,
    date: today,
    month,
    yesterdaySummary,
    logEntry,
    state: finalState,
  }
}

module.exports = {
  performDailyReset,
}
