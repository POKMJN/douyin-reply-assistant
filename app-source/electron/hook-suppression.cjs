// 主动搭话钩子抑制表（dismissedHooks）与 7 天冷却逻辑。
// 纯模块，不依赖 Electron，可直接单测。
const crypto = require('node:crypto')

const DAY_MS = 24 * 60 * 60 * 1000
const DISMISS_TTL_MS = 30 * DAY_MS
const DISMISS_MAX_ITEMS = 500
const PROACTIVE_COOLDOWN_MS = 7 * DAY_MS
const CONSECUTIVE_DISMISS_THRESHOLD = 3

function normalizeHookAnchor(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function computeHookKey({ contactName = '', hookCategory = '', hookAnchor = '', hookText = '' } = {}) {
  const name = String(contactName || '').trim()
  const cat = normalizeHookAnchor(hookCategory)
  const anchor = normalizeHookAnchor(hookAnchor || hookText)
  const material = `${cat}:${anchor}`
  const raw = `${name}::${material}`
  if (!crypto || typeof crypto.createHash !== 'function') {
    return raw
  }
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex')
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const t = new Date(value || '').getTime()
  return Number.isFinite(t) ? t : Number.NaN
}

function sweepExpiredDismissedHooks(list = [], now = Date.now()) {
  const active = []
  for (const item of (Array.isArray(list) ? list : [])) {
    if (!item || typeof item !== 'object' || !item.hookKey) continue
    const expMs = toMs(item.expiresAt)
    if (Number.isFinite(expMs) && expMs <= now) continue
    active.push(item)
  }
  if (active.length <= DISMISS_MAX_ITEMS) return active
  return active.slice(-DISMISS_MAX_ITEMS)
}

function isHookDismissed(list = [], query = {}, now = Date.now()) {
  const targetKey = query.hookKey || computeHookKey(query)
  const active = sweepExpiredDismissedHooks(list, now)
  const entry = active.find((item) => item.hookKey === targetKey) || null
  return { hit: Boolean(entry), entry, hookKey: targetKey }
}

function isContactInProactiveCooldown(cooldowns = {}, contactName = '', now = Date.now()) {
  const name = String(contactName || '').trim()
  if (!name || !cooldowns || typeof cooldowns !== 'object') return { active: false, until: '', reason: '' }
  const entry = cooldowns[name]
  if (!entry || typeof entry !== 'object') return { active: false, until: '', reason: '' }
  const untilMs = toMs(entry.until)
  if (!Number.isFinite(untilMs) || untilMs <= now) {
    return { active: false, until: '', reason: '' }
  }
  return { active: true, until: entry.until, reason: entry.reason || '' }
}

function recordDismissedHook(state = {}, payload = {}, now = Date.now()) {
  const contactName = String(payload.contactName || payload.name || '').trim()
  if (!contactName) throw new Error('忽略钩子缺少联系人名称')
  const hookCategory = String(payload.hookCategory || 'general').trim()
  const hookAnchor = String(payload.hookAnchor || payload.hookText || '').trim()
  const hookText = String(payload.hookText || hookAnchor || '').trim()
  const hookKey = payload.hookKey || computeHookKey({ contactName, hookCategory, hookAnchor, hookText })
  const dismissedAt = new Date(now).toISOString()
  const expiresAt = new Date(now + DISMISS_TTL_MS).toISOString()

  const swept = sweepExpiredDismissedHooks(state.dismissedHooks, now)
    .filter((item) => item.hookKey !== hookKey)
  const entry = {
    id: String(payload.id || `dh-${now}-${Math.random().toString(36).slice(2, 7)}`),
    contactName,
    hookKey,
    hookCategory,
    hookAnchor,
    hookText,
    dismissedAt,
    expiresAt,
  }
  const dismissedHooks = [...swept, entry].slice(-DISMISS_MAX_ITEMS)

  const streaks = { ...(state.proactiveDismissStreaks || {}) }
  const nextStreak = (Number(streaks[contactName]) || 0) + 1
  streaks[contactName] = nextStreak

  const cooldowns = { ...(state.proactiveCooldowns || {}) }
  let cooldownTriggered = false
  if (nextStreak >= CONSECUTIVE_DISMISS_THRESHOLD) {
    cooldowns[contactName] = {
      until: new Date(now + PROACTIVE_COOLDOWN_MS).toISOString(),
      reason: 'consecutive_dismiss_3',
      triggeredAt: dismissedAt,
    }
    cooldownTriggered = true
  }

  const pendingDrafts = payload.draftId !== undefined && payload.draftId !== null
    ? (Array.isArray(state.pendingDrafts) ? state.pendingDrafts : []).filter((d) => String(d.id) !== String(payload.draftId))
    : (Array.isArray(state.pendingDrafts) ? state.pendingDrafts : [])

  return {
    entry,
    cooldownTriggered,
    consecutiveDismisses: nextStreak,
    patch: {
      dismissedHooks,
      proactiveDismissStreaks: streaks,
      proactiveCooldowns: cooldowns,
      pendingDrafts,
    },
  }
}

function markHookUsed(state = {}, { contactName = '', draftId = null, now = Date.now() } = {}) {
  const name = String(contactName || '').trim()
  if (!name) throw new Error('标记已发出缺少联系人名称')
  const nowIso = new Date(now).toISOString()
  const cooldowns = { ...(state.proactiveCooldowns || {}) }
  cooldowns[name] = {
    until: new Date(now + PROACTIVE_COOLDOWN_MS).toISOString(),
    reason: 'proactive_hook_used',
    triggeredAt: nowIso,
  }
  const streaks = { ...(state.proactiveDismissStreaks || {}), [name]: 0 }

  const d = new Date(now)
  const today = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  const prevState = state.proactiveState || { date: today, sentToday: 0, lastSentAt: 0, sentContacts: [] }
  const base = prevState.date === today ? prevState : { date: today, sentToday: 0, lastSentAt: 0, sentContacts: [] }
  const sentContacts = [...new Set([...(base.sentContacts || []), name])].slice(-100)
  const proactiveState = {
    date: today,
    sentToday: (Number(base.sentToday) || 0) + 1,
    lastSentAt: now,
    sentContacts,
  }

  const pendingDrafts = draftId !== undefined && draftId !== null
    ? (Array.isArray(state.pendingDrafts) ? state.pendingDrafts : []).filter((item) => String(item.id) !== String(draftId))
    : (Array.isArray(state.pendingDrafts) ? state.pendingDrafts : [])

  return {
    cooldownUntil: cooldowns[name].until,
    patch: {
      proactiveCooldowns: cooldowns,
      proactiveDismissStreaks: streaks,
      proactiveState,
      pendingDrafts,
    },
  }
}

module.exports = {
  DAY_MS,
  DISMISS_TTL_MS,
  DISMISS_MAX_ITEMS,
  PROACTIVE_COOLDOWN_MS,
  CONSECUTIVE_DISMISS_THRESHOLD,
  normalizeHookAnchor,
  computeHookKey,
  sweepExpiredDismissedHooks,
  isHookDismissed,
  isContactInProactiveCooldown,
  recordDismissedHook,
  markHookUsed,
}
