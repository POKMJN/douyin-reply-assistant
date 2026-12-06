// 成本计量与预算闸（cost_budget_gate）：
// - 从 pricing.json 读取模型单价与预算阈值，禁止硬编码重复单价。
// - 支持影子计量（shadow：只记账不改路由，附 $15/天安全硬顶告警）与转正门控（enforced：80% 降档 / 100% 阻断）。
// - 钱闸（cost_budget_gate）与条数闸（quota_gate）完全分离计量；条数闸绝不参与模式切换与降档。
const fs = require('node:fs')
const path = require('node:path')
const { GlobalMonthlyBudgetLedger } = require('./global-budget.cjs')

const DEFAULT_PRICING_PATH = path.resolve(__dirname, '..', 'pricing.json')

function loadPricingConfig(pricingPath = DEFAULT_PRICING_PATH) {
  const raw = fs.readFileSync(pricingPath, 'utf8')
  return JSON.parse(raw)
}

function localDateKey(nowMs = Date.now()) {
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now())
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function localMonthKey(nowMs = Date.now()) {
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now())
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function emptyCostLedger(nowMs = Date.now()) {
  return {
    date: localDateKey(nowMs),
    month: localMonthKey(nowMs),
    todayUsd: 0,
    monthUsd: 0,
    byModel: {},
    byModule: {},
    entries: [],
    history: {},
    shadowAlertDate: '',
    haltAlertDate: '',
  }
}

function computeCallCostUsd(model, usage = {}, pricing = loadPricingConfig()) {
  if (!usage || typeof usage !== 'object') return 0
  const modelKey = String(model || '').trim()
  const modelPricing = pricing?.models?.[modelKey]
  if (!modelPricing) return 0
  const promptTokens = Math.max(0, Number(usage.prompt ?? usage.prompt_tokens ?? 0) || 0)
  const completionTokens = Math.max(0, Number(usage.completion ?? usage.completion_tokens ?? 0) || 0)
  const inCost = (promptTokens / 1_000_000) * Number(modelPricing.inputUsdPer1M || 0)
  const outCost = (completionTokens / 1_000_000) * Number(modelPricing.outputUsdPer1M || 0)
  return Number((inCost + outCost).toFixed(8))
}

function computeDailyWorkingLimit({ pricing = loadPricingConfig(), settings = {}, ledger = {} } = {}) {
  const monthlyBudgetUsd = Math.max(0.01, Number(settings.monthlyBudgetUsd ?? pricing?.budget?.monthlyBudgetUsd ?? 5) || 5)
  const formulaCap = Number(((monthlyBudgetUsd / 30) * 1.2).toFixed(4)) // ≈ $0.20/天
  const configuredDaily = Number(settings.dailyBudgetUsd)
  const baseCap = Number.isFinite(configuredDaily) && configuredDaily > 0
    ? Math.min(configuredDaily, formulaCap)
    : formulaCap

  // 若有影子期历史日耗（至少 2 天），按 min(影子期日耗次高值 * 1.15, 月预算/30 * 1.2) 计算工作线
  const histValues = Object.values(ledger?.history || {})
    .map((v) => Number(v) || 0)
    .filter((v) => v > 0)
    .sort((a, b) => b - a)
  if (histValues.length >= 2) {
    const secondHighest = histValues[1]
    const dynamicLine = Number((secondHighest * 1.15).toFixed(4))
    return Math.max(0.01, Math.min(dynamicLine, baseCap))
  }
  return Math.max(0.01, baseCap)
}

class CostGate {
  constructor(storage, { pricingPath = DEFAULT_PRICING_PATH, onUsageRecorded = null, globalBudget = null, globalBudgetPath = '', accountId = '' } = {}) {
    this.storage = storage
    this.pricingPath = pricingPath
    this.pricing = loadPricingConfig(pricingPath)
    this.accountId = String(accountId || '').trim()
    this.globalBudget = globalBudget || (globalBudgetPath ? new GlobalMonthlyBudgetLedger({ filePath: globalBudgetPath, monthlyBudgetUsd: this.pricing?.budget?.monthlyBudgetUsd ?? 5 }) : null)
    this._usageListeners = new Set()
    if (typeof onUsageRecorded === 'function') this._usageListeners.add(onUsageRecorded)
  }

  onUsageRecorded(listener) {
    if (typeof listener !== 'function') return () => {}
    this._usageListeners.add(listener)
    return () => this._usageListeners.delete(listener)
  }

  reloadPricing() {
    this.pricing = loadPricingConfig(this.pricingPath)
    return this.pricing
  }

  readLedger(nowMs = Date.now()) {
    const state = this.storage.get()
    const raw = state.costLedger && typeof state.costLedger === 'object'
      ? { ...emptyCostLedger(nowMs), ...state.costLedger }
      : emptyCostLedger(nowMs)
    return raw
  }

  // 跨日 00:00 清零与跨月清零（幂等，返回是否发生日切换）
  rolloverIfNeeded(nowMs = Date.now(), { skipLog = false } = {}) {
    const today = localDateKey(nowMs)
    const month = localMonthKey(nowMs)
    const ledger = this.readLedger(nowMs)
    let changed = false
    let dayRolled = false
    let monthRolled = false

    if (ledger.date && ledger.date !== today) {
      dayRolled = true
      changed = true
      const history = { ...(ledger.history || {}) }
      if (ledger.todayUsd > 0) {
        history[ledger.date] = Number(ledger.todayUsd.toFixed(6))
      }
      const trimmedKeys = Object.keys(history).sort().slice(-30)
      const nextHistory = {}
      for (const k of trimmedKeys) nextHistory[k] = history[k]
      ledger.history = nextHistory
      ledger.date = today
      ledger.todayUsd = 0
      ledger.byModel = {}
      ledger.byModule = {}
      ledger.entries = []
      ledger.shadowAlertDate = ''
      ledger.haltAlertDate = ''
    } else if (!ledger.date) {
      ledger.date = today
      changed = true
    }

    if (ledger.month && ledger.month !== month) {
      monthRolled = true
      changed = true
      ledger.month = month
      ledger.monthUsd = 0
    } else if (!ledger.month) {
      ledger.month = month
      changed = true
    }

    if (changed) {
      this.storage.update({ costLedger: ledger })
      if (monthRolled && this.globalBudget && this.accountId) {
        this.globalBudget.syncAccount(this.accountId, 0, { now: nowMs })
      }
      if (dayRolled && !skipLog) {
        this.storage.addLog?.({
          type: 'cost_gate_daily_reset',
          message: `已跨日（${today}），今日费用账本已清零并恢复默认预算水位`,
          detail: { date: today, month, monthUsd: ledger.monthUsd, monthRolled },
        })
      }
    }
    return { ledger, dayRolled, monthRolled }
  }

  // 判断联系人是否命中 80% 豁免（VIP 联系人 或 15 分钟内活跃会话）
  isExemptFrom80({ contact = null, contactTier = '', now = Date.now() } = {}) {
    const tier = String(contactTier || contact?.profile?.relationshipTier || '').trim()
    if (tier === 'vip_customer') return true
    const messages = Array.isArray(contact?.learning?.messages) ? contact.learning.messages : []
    const lastContactMsg = [...messages].reverse().find((m) => m && m.role !== 'me' && m.at)
    const lastAt = lastContactMsg?.at ? new Date(lastContactMsg.at).getTime() : Number(contact?.turn?.lastIncomingAt || 0)
    if (Number.isFinite(lastAt) && lastAt > 0 && (now - lastAt) >= 0 && (now - lastAt) <= 15 * 60 * 1000) {
      return true
    }
    return false
  }

  getSnapshot({ now = Date.now(), contact = null, contactTier = '', overrideBudgetLevel } = {}) {
    const { ledger } = this.rolloverIfNeeded(now)
    const state = this.storage.get()
    const settings = state.settings || {}
    const gateMode = settings.costGateMode === 'shadow' ? 'shadow' : 'enforced'
    const monthlyBudgetUsd = Math.max(0.01, Number(settings.monthlyBudgetUsd ?? this.pricing?.budget?.monthlyBudgetUsd ?? 5) || 5)
    const dailyWorkingLimitUsd = computeDailyWorkingLimit({ pricing: this.pricing, settings, ledger })
    const shadowHardCapUsd = Math.max(0.1, Number(settings.shadowHardCapUsd ?? this.pricing?.budget?.shadowHardCapUsd ?? 15) || 15)

    const todayUsd = Number(ledger.todayUsd || 0)
    const monthUsd = Number(ledger.monthUsd || 0)
    const dailyPct = Math.min(200, Math.round((todayUsd / dailyWorkingLimitUsd) * 100))
    const monthlyHit = monthUsd >= monthlyBudgetUsd
    const rawRealLevel = monthlyHit ? 100 : (dailyPct >= 100 ? 100 : dailyPct)

    const globalSnap = this.globalBudget ? this.globalBudget.getSnapshot({ now, monthlyBudgetUsd }) : null
    const combinedRealLevel = globalSnap ? Math.max(rawRealLevel, globalSnap.globalBudgetLevel) : rawRealLevel

    // 生产路径仅由真实账本花费推导水位；仅测试/试运行显式传入 overrideBudgetLevel 时可覆盖
    const explicitLevel = overrideBudgetLevel !== undefined ? Number(overrideBudgetLevel) : null
    const baseLevel = explicitLevel !== null && Number.isFinite(explicitLevel)
      ? Math.max(0, explicitLevel)
      : (gateMode === 'shadow' ? 0 : combinedRealLevel)

    const exempt80 = this.isExemptFrom80({ contact, contactTier, now })
    const effectiveLevel = (baseLevel >= 80 && baseLevel < 100 && exempt80) ? 0 : baseLevel

    return {
      gateMode,
      date: ledger.date,
      month: ledger.month,
      todayUsd: Number(todayUsd.toFixed(6)),
      monthUsd: Number(monthUsd.toFixed(6)),
      monthlyBudgetUsd,
      dailyWorkingLimitUsd,
      shadowHardCapUsd,
      shadowHardCapHit: todayUsd >= shadowHardCapUsd,
      dailyPct,
      monthlyHit,
      rawRealLevel,
      exempt80,
      budgetLevel: effectiveLevel,
      unexemptBudgetLevel: baseLevel,
      byModel: ledger.byModel || {},
      byModule: ledger.byModule || {},
      ...(globalSnap ? {
        globalMonthUsd: globalSnap.totalMonthUsd,
        globalMonthlyBudgetUsd: globalSnap.monthlyBudgetUsd,
        globalMonthPct: globalSnap.globalMonthPct,
        globalBudgetLevel: globalSnap.globalBudgetLevel,
        globalMonthlyHit: globalSnap.haltHit,
      } : {}),
    }
  }

  // 响应后实时记账落盘：缓存命中（cached: true）零计费不入账
  recordUsage({ model, module = 'reply', usage = {}, cached = false, now = Date.now(), meta = {} } = {}) {
    if (cached) {
      return { recorded: false, cached: true, costUsd: 0, snapshot: this.getSnapshot({ now }) }
    }
    const { ledger } = this.rolloverIfNeeded(now)
    const state = this.storage.get()
    const settings = state.settings || {}
    const gateMode = settings.costGateMode === 'shadow' ? 'shadow' : 'enforced'
    const promptTokens = Math.max(0, Number(usage?.prompt ?? usage?.prompt_tokens ?? 0) || 0)
    const completionTokens = Math.max(0, Number(usage?.completion ?? usage?.completion_tokens ?? 0) || 0)
    const costUsd = computeCallCostUsd(model, { prompt: promptTokens, completion: completionTokens }, this.pricing)

    const today = localDateKey(now)
    ledger.todayUsd = Number((Number(ledger.todayUsd || 0) + costUsd).toFixed(8))
    ledger.monthUsd = Number((Number(ledger.monthUsd || 0) + costUsd).toFixed(8))

    const modelKey = String(model || 'unknown')
    const prevModel = ledger.byModel[modelKey] || { usd: 0, calls: 0, promptTokens: 0, completionTokens: 0 }
    ledger.byModel[modelKey] = {
      usd: Number((prevModel.usd + costUsd).toFixed(8)),
      calls: prevModel.calls + 1,
      promptTokens: prevModel.promptTokens + promptTokens,
      completionTokens: prevModel.completionTokens + completionTokens,
    }

    const modKey = String(module || 'other')
    const prevMod = ledger.byModule[modKey] || { usd: 0, calls: 0 }
    ledger.byModule[modKey] = {
      usd: Number((prevMod.usd + costUsd).toFixed(8)),
      calls: prevMod.calls + 1,
    }

    ledger.entries = [
      {
        at: new Date(now).toISOString(),
        model: modelKey,
        module: modKey,
        promptTokens,
        completionTokens,
        costUsd,
        gateMode,
        ...meta,
      },
      ...(Array.isArray(ledger.entries) ? ledger.entries : []),
    ].slice(0, 100)

    const shadowHardCapUsd = Math.max(0.1, Number(settings.shadowHardCapUsd ?? this.pricing?.budget?.shadowHardCapUsd ?? 15) || 15)
    if (ledger.todayUsd >= shadowHardCapUsd && ledger.shadowAlertDate !== today) {
      ledger.shadowAlertDate = today
      this.storage.addLog?.({
        type: 'cost_shadow_hard_cap_alert',
        message: `今日大模型费用已达 $${ledger.todayUsd.toFixed(4)}（触发 $${shadowHardCapUsd.toFixed(2)} 测试安全硬顶告警）`,
        detail: { todayUsd: ledger.todayUsd, shadowHardCapUsd, gateMode },
      })
    }

    const dailyLimit = computeDailyWorkingLimit({ pricing: this.pricing, settings, ledger })
    const monthlyBudgetUsd = Math.max(0.01, Number(settings.monthlyBudgetUsd ?? this.pricing?.budget?.monthlyBudgetUsd ?? 5) || 5)
    const globalSnap = this.globalBudget
      ? this.globalBudget.syncAccount(this.accountId || 'default', ledger.monthUsd, { now, monthlyBudgetUsd })
      : null
    const hit100 = ledger.todayUsd >= dailyLimit || ledger.monthUsd >= monthlyBudgetUsd || Boolean(globalSnap?.haltHit)
    if (gateMode === 'enforced' && hit100 && ledger.haltAlertDate !== today) {
      ledger.haltAlertDate = today
      this.storage.addLog?.({
        type: 'budget_halt',
        message: `今日成本闸已触顶（日耗 $${ledger.todayUsd.toFixed(4)} / $${dailyLimit.toFixed(2)}，月耗 $${ledger.monthUsd.toFixed(4)} / $${monthlyBudgetUsd.toFixed(2)}${globalSnap ? `，全局月耗 $${globalSnap.totalMonthUsd.toFixed(4)}` : ''}），已停新视觉调用并降格 M4`,
        detail: { todayUsd: ledger.todayUsd, dailyLimit, monthUsd: ledger.monthUsd, monthlyBudgetUsd, ...(globalSnap ? { globalMonthUsd: globalSnap.totalMonthUsd } : {}) },
      })
    }

    this.storage.update({ costLedger: ledger })
    const snapshot = this.getSnapshot({ now })
    for (const listener of this._usageListeners) {
      try { listener({ recorded: true, costUsd, model: modelKey, module: modKey, snapshot, costLedger: ledger }) } catch {}
    }
    return { recorded: true, cached: false, costUsd, snapshot }
  }
}

module.exports = {
  DEFAULT_PRICING_PATH,
  loadPricingConfig,
  localDateKey,
  localMonthKey,
  emptyCostLedger,
  computeCallCostUsd,
  computeDailyWorkingLimit,
  CostGate,
}
