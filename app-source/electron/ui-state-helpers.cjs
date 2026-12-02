// 纯函数 UI 状态辅助器：
// 1. 焦点与未落盘输入草稿捕获/恢复（manualDrafts / draftEdits）
// 2. 草稿分类与导航角标状态推导
// 3. 长期记忆静态 TTL 文案计算（按天/小时，严禁秒级 tick）
// 渲染层与单测共用同一份实现。

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

function captureInputState({ activeKey = '', selectionStart = null, selectionEnd = null, manualContact = '', manualText = undefined, manualDrafts = {}, draftEdits = {}, draftInputs = {} } = {}) {
  const nextManual = { ...(manualDrafts || {}) }
  if (manualContact && typeof manualText === 'string') {
    if (manualText.length > 0) nextManual[manualContact] = manualText
    else delete nextManual[manualContact]
  }
  const nextDraftEdits = { ...(draftEdits || {}) }
  if (draftInputs && typeof draftInputs === 'object') {
    for (const [id, text] of Object.entries(draftInputs)) {
      if (typeof text === 'string') nextDraftEdits[id] = text
    }
  }
  return {
    focus: activeKey ? {
      key: String(activeKey),
      selectionStart: Number.isInteger(selectionStart) ? selectionStart : null,
      selectionEnd: Number.isInteger(selectionEnd) ? selectionEnd : null,
    } : null,
    manualDrafts: nextManual,
    draftEdits: nextDraftEdits,
  }
}

function resolveRestoredInputValue({ kind, id, persistedText = '', manualDrafts = {}, draftEdits = {} } = {}) {
  if (kind === 'manual') {
    if (id && Object.prototype.hasOwnProperty.call(manualDrafts || {}, id)) {
      return String(manualDrafts[id] ?? '')
    }
    return String(persistedText || '')
  }
  if (kind === 'draft') {
    if (id !== undefined && id !== null && Object.prototype.hasOwnProperty.call(draftEdits || {}, String(id))) {
      return String(draftEdits[String(id)] ?? '')
    }
    return String(persistedText || '')
  }
  return String(persistedText || '')
}

function restoreFocusIntoDom(focusState, findElementFn) {
  if (!focusState || !focusState.key || typeof findElementFn !== 'function') return false
  const el = findElementFn(focusState.key)
  if (!el) return false
  if (typeof el.focus === 'function') el.focus()
  if (
    typeof el.setSelectionRange === 'function'
    && Number.isInteger(focusState.selectionStart)
    && Number.isInteger(focusState.selectionEnd)
  ) {
    const len = String(el.value || '').length
    const start = Math.max(0, Math.min(focusState.selectionStart, len))
    const end = Math.max(start, Math.min(focusState.selectionEnd, len))
    try { el.setSelectionRange(start, end) } catch {}
  }
  return true
}

function isProactiveDraft(draft = {}) {
  if (!draft || typeof draft !== 'object') return false
  return draft.kind === 'proactive' || draft.kind === 'hook' || draft.type === 'proactive' || Boolean(draft.hookCategory || draft.hookText)
}

function summarizeDraftBadge(pendingDrafts = []) {
  const list = Array.isArray(pendingDrafts) ? pendingDrafts : []
  let replyCount = 0
  let proactiveCount = 0
  for (const item of list) {
    if (isProactiveDraft(item)) proactiveCount += 1
    else replyCount += 1
  }
  const total = replyCount + proactiveCount
  const tone = replyCount >= 1 ? 'err' : (proactiveCount >= 1 ? 'warn' : 'none')
  const title = `待发回复 ${replyCount} 条 · 待复制搭话 ${proactiveCount} 条`
  return { total, replyCount, proactiveCount, tone, title }
}

function formatStaticTtlLabel(fact = {}, now = Date.now()) {
  const cat = String(fact?.category || '')
  if (cat === 'identity' || cat === 'taboo' || !fact?.expires_at) {
    return { text: '长期保留', tone: 'neutral', expired: false }
  }
  const expMs = new Date(fact.expires_at).getTime()
  if (!Number.isFinite(expMs)) return { text: '长期保留', tone: 'neutral', expired: false }
  const remMs = expMs - now
  if (remMs <= 0) return { text: '已到期', tone: 'err', expired: true }
  if (remMs < 2 * HOUR_MS) return { text: '即将到期', tone: 'warn', expired: false }
  if (remMs < 48 * HOUR_MS) {
    const hours = Math.max(2, Math.floor(remMs / HOUR_MS))
    return { text: `剩 ${hours} 小时`, tone: 'warn', expired: false }
  }
  const days = Math.floor(remMs / DAY_MS)
  return { text: `剩 ${days} 天`, tone: 'neutral', expired: false }
}

// ---------------- UI 4b：十态快照、真实计量、托盘、通知与响应式纯逻辑 ----------------

function localIsoDateKey(ms = Date.now()) {
  const d = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now())
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function localIsoMonthKey(ms = Date.now()) {
  const d = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now())
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function computeDailyBudgetLine(settings = {}, ledger = {}) {
  const monthlyBudgetUsd = Math.max(0.01, Number(settings?.monthlyBudgetUsd ?? 5) || 5)
  const formulaCap = Number(((monthlyBudgetUsd / 30) * 1.2).toFixed(4))
  const configuredDaily = Number(settings?.dailyBudgetUsd)
  const baseCap = Number.isFinite(configuredDaily) && configuredDaily > 0
    ? Math.min(configuredDaily, formulaCap)
    : formulaCap
  const histValues = Object.values(ledger?.history || {})
    .map((v) => Number(v) || 0)
    .filter((v) => v > 0)
    .sort((a, b) => b - a)
  if (histValues.length >= 2) {
    const dynamicLine = Number((histValues[1] * 1.15).toFixed(4))
    return Math.max(0.01, Math.min(dynamicLine, baseCap))
  }
  return Math.max(0.01, baseCap)
}

function aggregateModuleBreakdown(byModule = {}) {
  const buckets = {
    reply: { key: 'reply', label: '被动回复', usd: 0, calls: 0 },
    video: { key: 'video', label: '视频理解', usd: 0, calls: 0 },
    proactive: { key: 'proactive', label: '主动搭话', usd: 0, calls: 0 },
    other: { key: 'other', label: '其他', usd: 0, calls: 0 },
  }
  const src = byModule && typeof byModule === 'object' ? byModule : {}
  for (const [modKey, raw] of Object.entries(src)) {
    const usd = Math.max(0, Number(raw?.usd || 0) || 0)
    const calls = Math.max(0, Number(raw?.calls || 0) || 0)
    if (!usd && !calls) continue
    let target = 'other'
    if (modKey === 'reply') target = 'reply'
    else if (modKey === 'analysis' || modKey === 'escalation' || modKey === 'video' || modKey === 'media') target = 'video'
    else if (modKey === 'proactive_veto' || modKey === 'proactive_draft' || modKey === 'proactive') target = 'proactive'
    buckets[target].usd = Number((buckets[target].usd + usd).toFixed(6))
    buckets[target].calls += calls
  }
  const totalUsd = Number((buckets.reply.usd + buckets.video.usd + buckets.proactive.usd + buckets.other.usd).toFixed(6))
  const totalCalls = buckets.reply.calls + buckets.video.calls + buckets.proactive.calls + buckets.other.calls
  return {
    ...buckets,
    items: [buckets.reply, buckets.video, buckets.proactive, buckets.other],
    totalUsd,
    totalCalls,
    hasRecords: totalCalls > 0 || totalUsd > 0,
  }
}

function computeBudgetMetrics(data = {}, { now = Date.now(), dateKey = '' } = {}) {
  const settings = data?.settings || {}
  const auto = data?.automation || {}
  const ledger = data?.costLedger || {}
  const todayIso = dateKey || localIsoDateKey(now)
  const monthIso = todayIso.slice(0, 7)

  const monthlyBudgetUsd = Math.max(0.01, Number(settings.monthlyBudgetUsd ?? 5) || 5)
  const dailyBudgetUsd = computeDailyBudgetLine(settings, ledger)
  const gateMode = settings.costGateMode === 'shadow' ? 'shadow' : 'enforced'

  const spentUsd = ledger.date === todayIso ? Number((Number(ledger.todayUsd) || 0).toFixed(6)) : 0
  const monthUsd = (!ledger.month || ledger.month === monthIso) ? Number((Number(ledger.monthUsd) || 0).toFixed(6)) : 0
  const dailyPct = Math.min(200, Math.round((spentUsd / dailyBudgetUsd) * 100))
  const monthlyHit = monthUsd >= monthlyBudgetUsd
  const moneyPct = monthlyHit ? 100 : Math.min(100, dailyPct)
  const rawRealLevel = monthlyHit ? 100 : (dailyPct >= 100 ? 100 : dailyPct)
  const budgetLevel = gateMode === 'shadow' ? 0 : rawRealLevel

  const sendHistory = Array.isArray(data?.sendHistory) ? data.sendHistory : []
  const todayReplies = sendHistory.filter((item) => {
    if (!item?.at) return false
    const ts = new Date(item.at).getTime()
    return Number.isFinite(ts) && localIsoDateKey(ts) === todayIso
  }).length
  const dailyLimit = Math.max(1, Number(auto.dailyLimit) || 30)
  const countPct = Math.min(100, Math.round((todayReplies / dailyLimit) * 100))
  const passiveWarn80 = todayReplies < dailyLimit && countPct >= 80

  const proCfg = settings.proactive || {}
  const proactiveMax = Math.min(3, Math.max(1, Number(proCfg.dailyCap) || 3))
  const proEngineDaily = data?.proactiveEngine?.daily
  const legacyPro = data?.proactiveState
  let proactiveToday = 0
  if (proEngineDaily && proEngineDaily.date === todayIso) {
    proactiveToday = Math.max(0, Number(proEngineDaily.count) || 0)
  } else if (legacyPro && legacyPro.date === todayIso) {
    proactiveToday = Math.max(0, Number(legacyPro.sentToday) || 0)
  }
  const proactivePct = Math.min(100, Math.round((proactiveToday / proactiveMax) * 100))
  const moduleBreakdown = aggregateModuleBreakdown(ledger.date === todayIso ? (ledger.byModule || {}) : {})

  return {
    date: todayIso,
    month: monthIso,
    gateMode,
    budgetLevel,
    rawRealLevel,
    spentUsd,
    monthUsd,
    dailyBudgetUsd,
    monthlyBudgetUsd,
    dailyPct,
    moneyPct,
    monthlyHit,
    todayReplies,
    dailyLimit,
    countPct,
    passiveWarn80,
    proactiveToday,
    proactiveMax,
    proactivePct,
    moduleBreakdown,
  }
}

const GLOBAL_STATE_KEYS = Object.freeze([
  'normal',
  'cost_budget_80',
  'cost_budget_100',
  'quota_proactive_capped',
  'quota_passive_capped',
  'contact_emotion_breaker',
  'proactive_locked',
  'global_safety_breaker',
  'memory_disabled',
  'tier_locked',
])

function computeGlobalStateSnapshot(data = {}, { memoryByName = {}, status = {}, now = Date.now(), dateKey = '' } = {}) {
  const settings = data?.settings || {}
  const auto = data?.automation || {}
  const contacts = Array.isArray(data?.contacts) ? data.contacts : []
  const budget = computeBudgetMetrics(data, { now, dateKey })
  const proEngine = data?.proactiveEngine || {}

  const trippedContacts = []
  const lockedTierContacts = []
  for (const c of contacts) {
    if (!c?.name) continue
    const mem = memoryByName?.[c.name] || c.memory || null
    if (Boolean(mem?.emotionBreaker?.active || c.profile?.handoff || c.emotionBreaker?.active)) {
      trippedContacts.push(c.name)
    }
    if (Boolean(mem?.tier_locked || c.profile?.tierLocked)) {
      lockedTierContacts.push(c.name)
    }
  }

  const states = []
  const evidence = {}

  const manualPaused = Boolean(auto.paused)
  const safetyBreaker = Boolean(auto.globalSafetyBreaker)
  const verificationRequired = Boolean(status?.verification)
  if (manualPaused || safetyBreaker || verificationRequired) {
    states.push('global_safety_breaker')
    evidence.global_safety_breaker = {
      manualPaused,
      safetyBreaker,
      verificationRequired,
      reason: manualPaused ? 'manual_paused' : (verificationRequired ? 'verification_required' : (auto.globalSafetyReason || 'safety_breaker')),
    }
  }

  if (trippedContacts.length > 0) {
    states.push('contact_emotion_breaker')
    evidence.contact_emotion_breaker = {
      count: trippedContacts.length,
      contacts: trippedContacts,
    }
  }

  if (budget.budgetLevel >= 100) {
    states.push('cost_budget_100')
    evidence.cost_budget_100 = {
      todayUsd: budget.spentUsd,
      dailyBudgetUsd: budget.dailyBudgetUsd,
      dailyPct: budget.dailyPct,
      monthUsd: budget.monthUsd,
      monthlyBudgetUsd: budget.monthlyBudgetUsd,
      monthlyHit: budget.monthlyHit,
    }
  } else if (budget.budgetLevel >= 80) {
    states.push('cost_budget_80')
    evidence.cost_budget_80 = {
      todayUsd: budget.spentUsd,
      dailyBudgetUsd: budget.dailyBudgetUsd,
      dailyPct: budget.dailyPct,
    }
  }

  if (budget.todayReplies >= budget.dailyLimit) {
    states.push('quota_passive_capped')
    evidence.quota_passive_capped = {
      todayReplies: budget.todayReplies,
      dailyLimit: budget.dailyLimit,
      countPct: budget.countPct,
    }
  }

  const proactiveLocked = Boolean(settings.proactiveLocked || proEngine.locked)
  if (proactiveLocked) {
    states.push('proactive_locked')
    evidence.proactive_locked = {
      reason: settings.proactiveLockReason || proEngine.lockReason || 'consecutive_failures',
      consecutiveFailures: Number(proEngine.consecutiveFailures || 0),
    }
  }

  if (budget.proactiveToday >= budget.proactiveMax) {
    states.push('quota_proactive_capped')
    evidence.quota_proactive_capped = {
      proactiveToday: budget.proactiveToday,
      proactiveMax: budget.proactiveMax,
      date: budget.date,
    }
  }

  if (settings.longTermMemory === false || settings.memory === false) {
    states.push('memory_disabled')
    evidence.memory_disabled = { longTermMemory: false }
  }

  if (lockedTierContacts.length > 0 || Boolean(settings.lockedMediaTier || settings.tierLocked)) {
    states.push('tier_locked')
    evidence.tier_locked = {
      contacts: lockedTierContacts,
      lockedMediaTier: String(settings.lockedMediaTier || ''),
    }
  }

  if (!states.length) {
    states.push('normal')
    evidence.normal = { source: 'all_clear' }
  }

  const stateSet = {}
  for (const s of GLOBAL_STATE_KEYS) stateSet[s] = false
  for (const s of states) stateSet[s] = true

  let primaryStatus = { key: 'ok', state: 'normal', label: '正常', prefix: '●', cls: 'is-ok', banner: '', bannerAction: '' }
  if (stateSet.global_safety_breaker) {
    const ev = evidence.global_safety_breaker
    if (ev.manualPaused) {
      primaryStatus = {
        key: 'paused',
        state: 'global_safety_breaker',
        label: '已总停',
        prefix: '■',
        cls: 'is-tripped',
        banner: '全局自动回复已总停（手动点击顶条或总览恢复按钮即可恢复）',
        bannerAction: 'resume',
      }
    } else if (ev.verificationRequired) {
      primaryStatus = {
        key: 'verify',
        state: 'global_safety_breaker',
        label: '需验证',
        prefix: '▲',
        cls: 'is-tripped',
        banner: '抖音窗口需要人工安全验证，全局自动化已暂停，请先完成验证',
        bannerAction: 'overview',
      }
    } else {
      primaryStatus = {
        key: 'safety',
        state: 'global_safety_breaker',
        label: '全局熔断',
        prefix: '■',
        cls: 'is-tripped',
        banner: '全局安全熔断已触发，已暂停所有自动回复与搭话扫描',
        bannerAction: 'overview',
      }
    }
  } else if (stateSet.contact_emotion_breaker) {
    primaryStatus = {
      key: 'tripped',
      state: 'contact_emotion_breaker',
      label: '熔断待管',
      prefix: '▲',
      cls: 'is-tripped',
      banner: `有 ${trippedContacts.length} 位联系人触发情绪熔断，已暂停自动回复等待人工接管`,
      bannerAction: 'jump-tripped',
    }
  } else if (stateSet.cost_budget_100) {
    primaryStatus = {
      key: 'halt',
      state: 'cost_budget_100',
      label: '100%触顶',
      prefix: '■',
      cls: 'is-budget-halt',
      banner: '今日钱闸水位已达 100% 触顶线，已停新视觉调用并降格 M4，主动搭话暂停',
      bannerAction: 'budget',
    }
  } else if (stateSet.quota_passive_capped) {
    primaryStatus = {
      key: 'passive_cap',
      state: 'quota_passive_capped',
      label: '条数触顶',
      prefix: '■',
      cls: 'is-budget-halt',
      banner: `今日被动回复已达上限（${budget.todayReplies}/${budget.dailyLimit}），已停自动外发仅留草稿`,
      bannerAction: 'budget',
    }
  } else if (stateSet.cost_budget_80) {
    primaryStatus = {
      key: 'warn',
      state: 'cost_budget_80',
      label: '80%预警',
      prefix: '▲',
      cls: 'is-budget-warn',
      banner: '今日钱闸水位已达 80% 预警线，已自动强制切换为经济模式',
      bannerAction: 'budget',
    }
  } else if (stateSet.proactive_locked) {
    primaryStatus = {
      key: 'proactive_locked',
      state: 'proactive_locked',
      label: '搭话锁死',
      prefix: '▲',
      cls: 'is-budget-warn',
      banner: '主动搭话模块因连续失败或质量保险丝已锁死，请排查后手动解除',
      bannerAction: 'settings',
    }
  } else if (stateSet.quota_proactive_capped) {
    primaryStatus = {
      key: 'proactive_cap',
      state: 'quota_proactive_capped',
      label: '搭话已满',
      prefix: '●',
      cls: 'is-locked',
      banner: `今日主动搭话额度已满（${budget.proactiveToday}/${budget.proactiveMax}），明日 00:00 自动重置`,
      bannerAction: 'drafts-proactive',
    }
  }

  const alertCount = (stateSet.global_safety_breaker ? 1 : 0)
    + trippedContacts.length
    + ((stateSet.cost_budget_100 || stateSet.cost_budget_80) ? 1 : 0)
    + (stateSet.quota_passive_capped ? 1 : 0)
    + (stateSet.proactive_locked ? 1 : 0)

  const hasErrDot = stateSet.global_safety_breaker || stateSet.contact_emotion_breaker || stateSet.cost_budget_100 || stateSet.quota_passive_capped
  const hasWarnDot = stateSet.cost_budget_80 || stateSet.proactive_locked || stateSet.quota_proactive_capped
  const hasLockDot = stateSet.memory_disabled || stateSet.tier_locked
  const lockDot = {
    visible: hasErrDot || hasWarnDot || hasLockDot,
    tone: hasErrDot ? 'err' : (hasWarnDot ? 'warn' : (hasLockDot ? 'lock' : 'none')),
    title: states.filter((s) => s !== 'normal').join(', ') || '正常',
  }

  return {
    states,
    stateSet,
    evidence,
    budget,
    trippedContacts,
    lockedTierContacts,
    primaryStatus,
    alertCount,
    lockDot,
  }
}

function computeNextMidnightDelayMs(nowMs = Date.now()) {
  const now = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now())
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2, 0)
  return Math.max(1000, next.getTime() - now.getTime())
}

function buildTrayMenuModel({ snapshot, state = {} } = {}) {
  const snap = snapshot || computeGlobalStateSnapshot(state)
  const b = snap.budget || computeBudgetMetrics(state)
  const auto = state?.automation || {}
  const isPaused = Boolean(auto.paused)
  const autoReplyOn = Boolean(auto.autoReply)
  const set = snap.stateSet || {}

  let statusLabel = `● 运行中 ($${b.spentUsd.toFixed(2)}/$${b.dailyBudgetUsd.toFixed(2)})`
  let isAbnormal = false
  if (set.global_safety_breaker) {
    statusLabel = auto.paused ? '● 已总停' : '● AI 已熔断'
    isAbnormal = true
  } else if (set.contact_emotion_breaker) {
    statusLabel = '● AI 已熔断'
    isAbnormal = true
  } else if (set.cost_budget_100) {
    statusLabel = '● 今日已触顶'
    isAbnormal = true
  } else if (set.cost_budget_80) {
    statusLabel = '● 预算 80%'
  }

  return {
    statusLabel,
    tooltip: `抖音回复助手 · ${statusLabel.replace(/^●\s*/, '')}`,
    isAbnormal,
    items: [
      { id: 'status', label: statusLabel, enabled: false, abnormal: isAbnormal },
      { id: 'show', label: '显示主窗口', enabled: true },
      { id: 'toggle_pause', label: isPaused ? '恢复运行' : '急停', enabled: true },
      { id: 'toggle_auto', label: autoReplyOn ? '暂停自动回复' : '恢复自动回复', enabled: true },
      { type: 'separator' },
      { id: 'quit', label: '退出', enabled: true },
    ],
  }
}

function parseMinutesOfDay(hhmm, fallback = 0) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return fallback
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallback
  return h * 60 + min
}

function isInQuietHours(settings = {}, nowMs = Date.now()) {
  if (!settings || !settings.quietHours) return false
  const start = parseMinutesOfDay(settings.quietStart || '23:00', 23 * 60)
  const end = parseMinutesOfDay(settings.quietEnd || '07:00', 7 * 60)
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now())
  const mins = d.getHours() * 60 + d.getMinutes()
  if (start === end) return false
  if (start > end) return mins >= start || mins < end
  return mins >= start && mins < end
}

function truncateNotificationSummary(text, maxLen = 24) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return '点击查看详情'
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
}

function createNotificationCoordinator({ windowMs = 30 * 60 * 1000 } = {}) {
  const lastSentAt = new Map()
  const coalescedDrafts = []

  return {
    reset() {
      lastSentAt.clear()
      coalescedDrafts.length = 0
    },
    getPendingDraftCount() {
      return coalescedDrafts.length
    },
    evaluate({ kind, items = [], contactName = '', reason = '', settings = {}, now = Date.now() } = {}) {
      if (settings.desktopNotifications === false) {
        return { send: false, reason: 'disabled' }
      }
      if (isInQuietHours(settings, now)) {
        return { send: false, reason: 'quiet_hours' }
      }
      const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()

      if (kind === 'new_draft') {
        const list = Array.isArray(items) ? items.filter(Boolean) : []
        if (!list.length) return { send: false, reason: 'empty' }
        const prev = lastSentAt.get('new_draft') || 0
        if (prev > 0 && (nowMs - prev) < windowMs) {
          coalescedDrafts.push(...list)
          return { send: false, coalesced: true, reason: 'coalesce_window', pendingCount: coalescedDrafts.length }
        }
        const batch = [...coalescedDrafts, ...list]
        coalescedDrafts.length = 0
        lastSentAt.set('new_draft', nowMs)
        if (batch.length >= 2) {
          const names = [...new Set(batch.map((d) => d.name).filter(Boolean))].slice(0, 3).join('、')
          return {
            send: true,
            kind,
            title: `有 ${batch.length} 条新草稿待处理`,
            body: names ? `涉及联系人：${names}` : '点击打开草稿箱审核处理',
            silent: !settings.soundNotifications,
            urgency: 'normal',
            navigate: { section: 'drafts', tab: 'all' },
          }
        }
        const one = batch[0]
        const proactive = isProactiveDraft(one)
        const typeLabel = proactive ? '搭话参考' : '回复草稿'
        return {
          send: true,
          kind,
          title: `新草稿待处理 · ${one.name || contactName || '联系人'}`,
          body: `${typeLabel}：${truncateNotificationSummary(one.text || one.hookText || '', 24)}`,
          silent: !settings.soundNotifications,
          urgency: 'normal',
          navigate: { section: 'drafts', tab: proactive ? 'proactive' : 'reply', draftId: one.id },
        }
      }

      if (kind === 'budget_100') {
        const prev = lastSentAt.get('budget_100') || 0
        if (prev > 0 && (nowMs - prev) < windowMs) {
          return { send: false, coalesced: true, reason: 'coalesce_window' }
        }
        lastSentAt.set('budget_100', nowMs)
        return {
          send: true,
          kind,
          title: '今日预算已 100% 触顶',
          body: '已停新图文/视频视觉调用并降格 M4，主动搭话暂停',
          silent: !settings.soundNotifications,
          urgency: 'normal',
          navigate: { section: 'overview', scrollBudget: true },
        }
      }

      if (kind === 'quota_passive_100') {
        const prev = lastSentAt.get('quota_passive_100') || 0
        if (prev > 0 && (nowMs - prev) < windowMs) {
          return { send: false, coalesced: true, reason: 'coalesce_window' }
        }
        lastSentAt.set('quota_passive_100', nowMs)
        return {
          send: true,
          kind,
          title: '今日被动回复条数已触顶',
          body: '已达到每日回复上限，已停自动外发仅留草稿',
          silent: !settings.soundNotifications,
          urgency: 'normal',
          navigate: { section: 'overview', scrollBudget: true },
        }
      }

      if (kind === 'emotion_breaker') {
        const key = `emotion_breaker:${contactName || 'global'}`
        const prev = lastSentAt.get(key) || 0
        if (prev > 0 && (nowMs - prev) < windowMs) {
          return { send: false, coalesced: true, reason: 'coalesce_window' }
        }
        lastSentAt.set(key, nowMs)
        return {
          send: true,
          kind,
          title: `紧急：情绪熔断触发 · ${contactName || '联系人'}`,
          body: `联系人 ${contactName || ''} 触发情绪熔断${reason ? `（${reason}）` : ''}，已暂停自动回复请立即接管`,
          silent: false,
          urgency: 'critical',
          navigate: { section: 'chat', contactName, openDrawer: true },
        }
      }

      return { send: false, reason: 'unknown_kind' }
    },
  }
}

function classifyResponsiveBreakpoint(width) {
  const w = Number(width) || 1280
  if (w >= 1120) {
    return { tier: 'wide', railWidth: 180, contactWidth: 210, drawerMode: 'docked', drawerWidth: 280 }
  }
  if (w >= 1020) {
    return { tier: 'medium', railWidth: 180, contactWidth: 210, drawerMode: 'overlay', drawerWidth: 300 }
  }
  return { tier: 'narrow', railWidth: 64, contactWidth: 180, drawerMode: 'overlay', drawerWidth: 300 }
}

module.exports = {
  captureInputState,
  resolveRestoredInputValue,
  restoreFocusIntoDom,
  isProactiveDraft,
  summarizeDraftBadge,
  formatStaticTtlLabel,
  localIsoDateKey,
  localIsoMonthKey,
  computeDailyBudgetLine,
  aggregateModuleBreakdown,
  computeBudgetMetrics,
  GLOBAL_STATE_KEYS,
  computeGlobalStateSnapshot,
  computeNextMidnightDelayMs,
  buildTrayMenuModel,
  isInQuietHours,
  truncateNotificationSummary,
  createNotificationCoordinator,
  classifyResponsiveBreakpoint,
}
