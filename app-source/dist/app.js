// 自动生成产物（由 tools/build-renderer.cjs 从 src/renderer/ 打包）

const ModeResolver=(()=>{const require=(id)=>(id==='node:crypto'?null:{});const module={exports:{}};const exports=module.exports;
const MODE_TIERS = ['economy', 'full']
const MODE_PRESETS = {
economy: {
mode: 'economy',
imageCap: 4,
headImages: 2,
midImages: 0,
tailImages: 2,
contextScale: 0.5,
anchorLimit: 1,
twoMessageEnabled: false,
proactiveEnabled: false,
allowM2Sampled: false,
allowEscalation: false,
allowCommentRefresh: false,
},
full: {
mode: 'full',
imageCap: 9,
headImages: 3,
midImages: 3,
tailImages: 3,
contextScale: 1,
anchorLimit: 2,
twoMessageEnabled: true,
proactiveEnabled: true,
allowM2Sampled: true,
allowEscalation: true,
allowCommentRefresh: true,
},
}
const SAFETY_FLOOR = Object.freeze({
antiFabrication: true,
emotionBreaker: true,
blockedNoSend: true,
ttlPrune: true,
})
function normalizeMode(value, fallback = 'economy') {
return value === 'full' ? 'full' : value === 'economy' ? 'economy' : fallback
}
function tierDefaultMode(contactTier) {
if (contactTier === 'regular' || contactTier === 'vip_customer') return 'full'
if (contactTier === 'stranger' || contactTier === 'acquaintance') return 'economy'
return ''
}
function resolveEffectiveMode({
budgetLevel = 0,
contactOverride = '',
contactTier = '',
globalDefault = 'economy',
exempt80 = false,
} = {}) {
const rawLevel = Math.max(0, Number(budgetLevel) || 0)
const level = (rawLevel >= 80 && rawLevel < 100 && exempt80) ? 0 : rawLevel
if (level >= 100) {
return {
...MODE_PRESETS.economy,
source: 'budget',
resolvedBy: 'budget',
budgetLevel: 100,
tierCap: 'M4',
cacheOnly: true,
safetyFloor: SAFETY_FLOOR,
}
}
if (level >= 80) {
return {
...MODE_PRESETS.economy,
source: 'budget',
resolvedBy: 'budget',
budgetLevel: 80,
tierCap: null,
cacheOnly: false,
safetyFloor: SAFETY_FLOOR,
}
}
if (contactOverride === 'economy' || contactOverride === 'full') {
return {
...MODE_PRESETS[contactOverride],
source: 'contact',
resolvedBy: 'contact',
budgetLevel: rawLevel,
exempt80: Boolean(exempt80 && rawLevel >= 80 && rawLevel < 100),
tierCap: null,
cacheOnly: false,
safetyFloor: SAFETY_FLOOR,
}
}
const byTier = tierDefaultMode(contactTier)
if (byTier) {
return {
...MODE_PRESETS[byTier],
source: 'global',
resolvedBy: 'tier',
budgetLevel: rawLevel,
exempt80: Boolean(exempt80 && rawLevel >= 80 && rawLevel < 100),
tierCap: null,
cacheOnly: false,
safetyFloor: SAFETY_FLOOR,
}
}
const fallbackMode = normalizeMode(globalDefault, 'economy')
return {
...MODE_PRESETS[fallbackMode],
source: 'global',
resolvedBy: 'global',
budgetLevel: rawLevel,
exempt80: Boolean(exempt80 && rawLevel >= 80 && rawLevel < 100),
tierCap: null,
cacheOnly: false,
safetyFloor: SAFETY_FLOOR,
}
}
function deriveModeCapsule(input = {}) {
const resolved = (input && input.source && input.mode) ? input : resolveEffectiveMode(input)
if (resolved.source === 'budget') {
if (resolved.budgetLevel >= 100 || resolved.tierCap === 'M4') {
return {
mode: 'economy',
source: 'budget',
resolvedBy: 'budget',
tierCap: 'M4',
text: '经济 · 降格M4',
toneClass: 'is-budget-halt',
}
}
return {
mode: 'economy',
source: 'budget',
resolvedBy: 'budget',
tierCap: null,
text: '经济 · 预算强制',
toneClass: 'is-budget-warn',
}
}
if (resolved.source === 'contact') {
return {
mode: resolved.mode,
source: 'contact',
resolvedBy: 'contact',
tierCap: null,
text: resolved.mode === 'full' ? '全面 · 联系人' : '经济 · 联系人',
toneClass: resolved.mode === 'full' ? 'is-mode-full' : 'is-mode-economy',
}
}
const suffix = resolved.resolvedBy === 'tier' ? '按档位' : '全局默认'
return {
mode: resolved.mode,
source: 'global',
resolvedBy: resolved.resolvedBy || 'global',
tierCap: null,
text: resolved.mode === 'full' ? `全面 · ${suffix}` : `经济 · ${suffix}`,
toneClass: resolved.mode === 'full' ? 'is-mode-full' : 'is-mode-economy',
}
}
function capMediaFrames(frames = [], modeConfig = MODE_PRESETS.economy) {
const list = Array.isArray(frames) ? frames : []
const cap = Math.max(1, Number(modeConfig?.imageCap) || 4)
if (list.length <= cap) return [...list]
const head = Math.max(0, Number(modeConfig?.headImages) || 0)
const mid = Math.max(0, Number(modeConfig?.midImages) || 0)
const tail = Math.max(0, Number(modeConfig?.tailImages) || 0)
if (head > 0 && mid > 0 && tail > 0 && head + mid + tail <= cap) {
const midStart = Math.max(head, Math.floor((list.length - mid) / 2))
return [
...list.slice(0, head),
...list.slice(midStart, midStart + mid),
...list.slice(-tail),
]
}
if (head > 0 && tail > 0 && head + tail <= cap) {
return [...list.slice(0, head), ...list.slice(-tail)]
}
return list.slice(0, cap)
}
module.exports = {
MODE_TIERS,
MODE_PRESETS,
SAFETY_FLOOR,
normalizeMode,
tierDefaultMode,
resolveEffectiveMode,
deriveModeCapsule,
capMediaFrames,
}
return module.exports;})();

const HookHelpers=(()=>{const require=(id)=>(id==='node:crypto'?null:{});const module={exports:{}};const exports=module.exports;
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
return module.exports;})();

const UiHelpers=(()=>{const require=(id)=>(id==='node:crypto'?null:{});const module={exports:{}};const exports=module.exports;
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
return module.exports;})();

const api = window.desktopApp
const LOG_LABELS = {
message_sent: '发送消息', send_error: '发送失败', send_blocked: '发送受限',
auto_skip: '跳过（自己发的）', auto_blocked: '已拉黑跳过', auto_recheck: '暂缓重查', worker_error: '轮询异常', worker_watchdog: '轮询看门狗',
ai_error: 'AI 调用失败', ai_backoff: 'AI 退避', ai_unavailable: 'AI 不可用', ai_empty: 'AI 空回复', ai_reply_rejected: 'AI 拒发', ai_reply_skipped: 'AI 判断不回复', ai_draft: 'AI 草稿', ai_draft_pending: '草稿待确认', ai_natural_rewrite_failed: '重写失败', ai_provider_failed: '模型切换', ai_provider_cooldown: '模型降级',
ai_reply_blocked_high_risk: '高风险禁发', ai_memory_delta_dropped: '记忆增量丢弃', mood_low_reply: '低落同频回复',
topic_warmth_evaluated: '话题冷暖判定', topic_warmth_switch: '话题切换', topic_warmth_emoji_blocked: '纯Emoji拦截', timeline_guard_rewritten: '时间线改写', timeline_guard_rejected: '时间线拦截',
contact_emotion_breaker_triggered: '熔断触发', contact_emotion_breaker_released: '解除熔断',
relationship_tier_changed: '档位变更', relationship_tier_locked: '档位锁定',
proactive_hook_used: '搭话已发出', proactive_hook_dismissed: '搭话忽略', proactive_cooldown_triggered: '搭话降频冷却',
proactive_config_changed: '搭话开关变更', proactive_unlocked: '搭话解除锁定', proactive_quality_fuse_locked: '搭话质量锁死',
ai_companion_skipped_economy: '经济跳过搭话',
budget_warn: '预算80%预警', budget_halt: '预算100%触顶', budget_daily_reset: '跨日重置', cost_gate_daily_reset: '账本跨日清零',
global_paused: '全局总停', global_resumed: '恢复运行',
media_text_fallback: '媒体转文本', media_skipped: '媒体跳过', media_audio_transcribed: '音频已转写', media_audio_unavailable: '音频不可用', audio_transcription_failed: '转写失败', ai_media_analysis_failed: '媒体理解失败', ai_media_analysis_unavailable: '媒体理解不可用', video_unreadable: '视频不可读', media_captured: '媒体已捕获', video_public_context_ready: '视频上下文就绪',
language_learned: '会话学习', ai_facts_mined: '长期记忆更新', ai_topic_summarized: '话题状态更新',
spark_sent: '问候已发送', spark_fill_skipped: '问候跳过', spark_fill_failed: '问候失败', ai_spark_draft: '问候文案', ai_spark_fallback: '问候回退',
spark_task_sent: '续火花已发', spark_task_skipped: '续火花跳过', spark_task_draft_skipped: '续火花无文案', spark_task_rejected: '续火花拦截', spark_task_failed: '续火花失败', spark_task_scan_error: '续火花异常', spark_task_draft_opener_rejected: '续火花开场拦截', spark_task_draft_fabrication_rejected: '续火花防编造拦截',
ai_companion_draft: '伴聊草稿', companion_sent: '伴聊已发送', companion_error: '伴聊失败',
verification_required: '需要安全验证', verification_cleared: '验证已通过',
queue_enqueued: '消息入队', queue_drained: '队列处理', burst_ingest: '连发入账',
video_comments_captured: '读取视频评论', video_discovery_frames: '捕获视频正片', video_discovery_diag: '视频捕获诊断',
think_tag_guard_stripped: '剥离思考残留', ai_memory_mining_skipped_glm: '免费模型跳过记忆提炼',
media_guard_regen_triggered: '媒体守卫重试', media_guard_regen_exhausted: '媒体守卫兜底',
media_no_signal_skipped: '无信号媒体跳过', m_abort_insufficient: '证据不足中止',
memory_hygiene: '内存自动优化',
crash: '异常', app_boot: '启动',
}
const SECTION_TITLES = {
overview: '总览',
chat: '对话',
drafts: '草稿',
tasks: '任务',
train: '训练场',
logs: '运行记录',
settings: '设置',
}
const TIER_LABELS = {
stranger: '路人',
acquaintance: '熟面',
regular: '熟客',
vip_customer: '贵宾',
blocked: '已拉黑',
}
const EMOTION_LABELS = {
neutral: '平静',
positive: '积极',
curious: '好奇',
impatient: '不耐',
upset: '低落',
boundary_risk: '越界',
}
const FACT_CATEGORY_LABELS = {
need_or_intent: '近期意向',
preference: '偏好习惯',
history_event: '历史经历',
identity: '身份特征',
taboo: '禁忌雷区',
}
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const fmtTime = (iso) => { try { return iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '' } catch { return '' } }
const fmtShortTime = (iso) => {
  try {
    if (!iso) return ''
    const d = new Date(iso)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  } catch { return '' }
}
const isTypingIn = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')

function setPath(root, path, value) {
  const keys = path.split('.')
  let node = root
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (!node[keys[i]] || typeof node[keys[i]] !== 'object') node[keys[i]] = {}
    node = node[keys[i]]
  }
  node[keys.at(-1)] = value
}

function localDayKey(ms = Date.now()) {
  return UiHelpers.localIsoDateKey(ms)
}

function localIsoDateKey(ms = Date.now()) {
  return UiHelpers.localIsoDateKey(ms)
}

function computeBudgetSnapshot(data) {
  return UiHelpers.computeBudgetMetrics(data || {}, { dateKey: S?.dateOverride || '' })
}

function getContactMemorySync(contact) {
  if (!contact) return null
  const cached = S.memoryByName[contact.name]
  if (cached) return cached
  if (contact.memory) return contact.memory
  const learning = contact.learning || {}
  return {
    contactName: contact.name,
    facts: Array.isArray(learning.facts) ? learning.facts : [],
    preferences: [],
    mentionedEvents: [],
    unfinishedTopics: [],
    emotion: { state: 'neutral', intensity: 1, consecutiveUpset3: 0 },
    emotionBreaker: { active: Boolean(contact.profile?.handoff), reason: contact.profile?.handoffReason || '' },
    relationship_tier: contact.profile?.relationshipTier || 'stranger',
    tier_locked: Boolean(contact.profile?.tierLocked),
    tierSignals: { effectiveBidirectionalTurns: 0, activeDays: 0, relationAnchors: [] },
  }
}

function getTrippedContacts(data) {
  const contacts = data?.contacts || []
  return contacts.filter((c) => {
    const mem = getContactMemorySync(c)
    return Boolean(mem?.emotionBreaker?.active || c.profile?.handoff)
  })
}

function computeGlobalStatus(data) {
  return computeGlobalStateSnapshot(data).primaryStatus
}

function resolveTopbarModeCapsule(data) {
  const budget = computeBudgetSnapshot(data)
  const globalDefault = data?.settings?.defaultReplyMode || 'economy'
  if (S.section === 'chat' && S.selected) {
    const contact = (data?.contacts || []).find((c) => c.name === S.selected)
    const mem = getContactMemorySync(contact)
    return ModeResolver.deriveModeCapsule({
      budgetLevel: budget.budgetLevel,
      contactOverride: contact?.profile?.modeOverride || '',
      contactTier: mem?.relationship_tier || '',
      globalDefault,
    })
  }
  return ModeResolver.deriveModeCapsule({
    budgetLevel: budget.budgetLevel,
    contactOverride: '',
    contactTier: '',
    globalDefault,
  })
}

function relativeGapText(isoOrMs) {
  if (!isoOrMs) return '暂无记录'
  const ts = typeof isoOrMs === 'number' ? isoOrMs : new Date(isoOrMs).getTime()
  if (!Number.isFinite(ts) || ts <= 0) return '暂无记录'
  const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000))
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs} 小时前`
  return `${Math.floor(hrs / 24)} 天前`
}


const S = {
section: 'overview',
info: null,
accounts: { active: null, accounts: [] },
data: null,
status: { connected: false },
selected: '',
contactSearch: '',
chatFilter: 'all', // 'all' | 'contact' | 'me'
lastChatStreamSig: '',
lastChatStreamScope: '',
chatPinnedToBottom: true,
draftsTab: 'all', // 'all' | 'reply' | 'proactive'
drawerOpen: true,
overlayDrawerOpen: false,
memoryTab: 'facts', // 'facts' | 'topicLog' | 'mediaLog'
memoryByName: {},
manualDrafts: {},
draftEdits: {},
copiedDraftIds: {},
expandedQuotes: {},
highlightDraftId: null,
profileEditing: false,
notice: null,
noticeTimer: null,
logFilter: { type: '', keyword: '' },
expandedLogGroups: {},
logVisibleGroups: 50,
providerEditing: null,
modelOptions: [],
modelFetchMsg: '',
basePreviewTimer: null,
lastDraftsSig: '',
lastOverviewSig: '',
lastLockDotSig: '',
dateOverride: '',
train: { name: '', log: [], draft: null, lastIncoming: '' },
ttlStamp: Date.now(),
}
function computeGlobalStateSnapshot(data = S.data, opts = {}) {
const snap = UiHelpers.computeGlobalStateSnapshot(data || {}, {
memoryByName: opts.memoryByName || S.memoryByName || {},
status: opts.status || S.status || {},
now: opts.now ?? Date.now(),
dateKey: opts.dateKey ?? (S.dateOverride || ''),
})
if (data === S.data) S.lastSnapshot = snap
return snap
}
function getResponsiveBreakpoint() {
const w = typeof window !== 'undefined' ? window.innerWidth : 1280
return UiHelpers.classifyResponsiveBreakpoint(w)
}
function syncResponsiveDomClasses() {
const bp = getResponsiveBreakpoint()
const layout = document.querySelector('.layout')
if (layout) {
layout.classList.remove('bp-wide', 'bp-medium', 'bp-narrow')
layout.classList.add(`bp-${bp.tier}`)
}
const drawer = document.getElementById('memory-drawer')
const backdrop = document.getElementById('memory-drawer-backdrop')
const isOverlay = bp.drawerMode === 'overlay'
if (drawer) {
drawer.classList.toggle('is-overlay', isOverlay)
drawer.classList.toggle('is-overlay-open', isOverlay && Boolean(S.overlayDrawerOpen))
drawer.classList.toggle('is-docked-collapsed', !isOverlay && !S.drawerOpen)
}
if (backdrop) {
backdrop.classList.toggle('is-open', isOverlay && Boolean(S.overlayDrawerOpen))
}
const toggleBtn = document.querySelector('[data-act="toggle-drawer"]')
if (toggleBtn) {
const open = isOverlay ? S.overlayDrawerOpen : S.drawerOpen
toggleBtn.textContent = isOverlay ? (open ? '收起记忆' : '记忆') : (open ? '隐藏记忆' : '记忆抽屉')
}
return bp
}
function showNotice(message, kind = 'ok') {
S.notice = { message, kind }
const el = document.getElementById('topbar-notice')
if (el) el.outerHTML = `<div id="topbar-notice" class="notice ${kind}">${esc(message)}</div>`
else render()
clearTimeout(S.noticeTimer)
if (kind !== 'err') S.noticeTimer = setTimeout(() => {
S.notice = null
const node = document.getElementById('topbar-notice')
if (node) node.outerHTML = '<div id="topbar-notice" style="display:none"></div>'
}, 2600)
}
function patchContainer(id, html) {
const el = document.getElementById(id)
if (!el) return false
if (el.contains(document.activeElement) && isTypingIn(document.activeElement)) return false
const scrollTop = el.scrollTop
el.innerHTML = html
el.scrollTop = scrollTop
return true
}
function patchSlot(id, html) {
const el = document.getElementById(id)
if (!el) return false
if (el.contains(document.activeElement) && isTypingIn(document.activeElement)) return false
el.innerHTML = html
return true
}
let capturedFocus = null
function captureFocusState() {
const active = document.activeElement
let activeKey = ''
let selectionStart = null
let selectionEnd = null
if (active && active.id) activeKey = `#${active.id}`
else if (active && active.dataset?.draftText) activeKey = `[data-draft-text="${active.dataset.draftText}"]`
if (active && typeof active.selectionStart === 'number') {
selectionStart = active.selectionStart
selectionEnd = active.selectionEnd
}
const manualEl = document.getElementById('manual-text')
const draftInputs = {}
document.querySelectorAll('[data-draft-text]').forEach((node) => {
draftInputs[node.dataset.draftText] = node.value
})
const snap = UiHelpers.captureInputState({
activeKey,
selectionStart,
selectionEnd,
manualContact: S.selected,
manualText: manualEl ? manualEl.value : undefined,
manualDrafts: S.manualDrafts,
draftEdits: S.draftEdits,
draftInputs,
})
S.manualDrafts = snap.manualDrafts
S.draftEdits = snap.draftEdits
capturedFocus = snap.focus
}
function restoreFocusState() {
const manualEl = document.getElementById('manual-text')
if (manualEl && S.selected) {
manualEl.value = UiHelpers.resolveRestoredInputValue({
kind: 'manual',
id: S.selected,
persistedText: '',
manualDrafts: S.manualDrafts,
})
}
document.querySelectorAll('[data-draft-text]').forEach((node) => {
const id = node.dataset.draftText
if (Object.prototype.hasOwnProperty.call(S.draftEdits, id)) {
node.value = S.draftEdits[id]
}
})
if (capturedFocus) {
UiHelpers.restoreFocusIntoDom(capturedFocus, (key) => document.querySelector(key))
capturedFocus = null
}
}
function scrollChatStreamToBottom() {
const el = document.getElementById('chat-stream')
if (!el) return false
el.scrollTop = el.scrollHeight
S.chatPinnedToBottom = true
return true
}
function patchChatStreamIncremental(contact) {
const barEl = document.getElementById('chat-stream-bar')
const jumpEl = document.getElementById('chat-jump-hint')
const streamEl = document.getElementById('chat-stream')
if (!barEl || !streamEl || typeof chatStreamParts !== 'function') return false
const parts = chatStreamParts(contact)
const scopeChanged = S.lastChatStreamScope !== parts.scope
if (!scopeChanged && S.lastChatStreamSig === parts.sig) return false
const wasNearBottom = scopeChanged || S.chatPinnedToBottom || (streamEl.scrollHeight - streamEl.scrollTop - streamEl.clientHeight) <= 48
const prevTop = streamEl.scrollTop
const prevHeight = streamEl.scrollHeight
barEl.innerHTML = parts.barHtml
if (jumpEl) jumpEl.innerHTML = parts.jumpHtml || ''
streamEl.innerHTML = parts.bodyHtml
S.lastChatStreamScope = parts.scope
S.lastChatStreamSig = parts.sig
if (wasNearBottom) {
streamEl.scrollTop = streamEl.scrollHeight
S.chatPinnedToBottom = true
} else {
const delta = streamEl.scrollHeight - prevHeight
streamEl.scrollTop = Math.max(0, prevTop + delta)
}
return true
}
const scrollMemory = { section: null, values: [], chatTop: 0, chatPinned: true }
function captureScrolls() {
if (scrollMemory.section === S.section) {
scrollMemory.values = [...document.querySelectorAll('.view, .list-scroll, .chat-center, .memory-drawer-body')]
.map((el) => ({ cls: el.className, top: el.scrollTop }))
const stream = document.getElementById('chat-stream')
if (stream) {
scrollMemory.chatTop = stream.scrollTop
scrollMemory.chatPinned = S.chatPinnedToBottom || (stream.scrollHeight - stream.scrollTop - stream.clientHeight) <= 48
}
} else {
scrollMemory.section = S.section
scrollMemory.values = []
scrollMemory.chatTop = 0
scrollMemory.chatPinned = true
}
}
function restoreScrolls() {
for (const saved of scrollMemory.values) {
const el = [...document.querySelectorAll('.view, .list-scroll, .chat-center, .memory-drawer-body')]
.find((node) => node.className === saved.cls)
if (el) el.scrollTop = saved.top
}
const stream = document.getElementById('chat-stream')
if (stream && S.section === 'chat') {
if (S.chatPinnedToBottom || scrollMemory.chatPinned) {
stream.scrollTop = stream.scrollHeight
S.chatPinnedToBottom = true
} else {
stream.scrollTop = scrollMemory.chatTop
}
}
}
function applyTheme() {
const theme = S.data?.appearance?.theme || 'auto'
try { localStorage.setItem('dra_theme_cache', theme) } catch {}
const dark = theme === 'dark' || (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}
let dynamicTimer = null
function queueDynamic(delayMs = 300) {
if (dynamicTimer) return
dynamicTimer = setTimeout(() => {
dynamicTimer = null
refreshDynamic()
}, delayMs)
}
async function saveState(patch, silent = false) {
try {
const result = await api.automation.update(patch)
S.data = result.state
if (!silent) showNotice('已保存')
applyTheme()
refreshDynamic()
} catch (error) {
showNotice(`保存失败：${error.message}`, 'err')
}
}
async function loadContactMemory(name) {
if (!name || !api.memory?.get) return null
try {
const res = await api.memory.get(name)
if (res?.ok && res.memory) {
S.memoryByName[name] = res.memory
return res.memory
}
} catch {}
return null
}
async function preloadAllMemories() {
const contacts = S.data?.contacts || []
await Promise.all(contacts.map((c) => loadContactMemory(c.name)))
}

function topbarStatusHtml() {
const snap = computeGlobalStateSnapshot(S.data)
const g = snap.primaryStatus
const activeHint = snap.states.filter((s) => s !== 'normal').join(' + ')
return `<span class="pill ${g.cls}" title="当前生效态：${esc(activeHint || 'normal')}">${g.prefix} ${esc(g.label)}</span>`
}
function topbarBudgetHtml() {
const b = computeBudgetSnapshot(S.data)
const moneyCls = b.budgetLevel >= 100 ? 'halt' : (b.budgetLevel >= 80 ? 'warn' : '')
const countCls = b.todayReplies >= b.dailyLimit ? 'halt' : (b.passiveWarn80 ? 'warn' : '')
const proCapped = b.proactiveToday >= b.proactiveMax
const proLocked = Boolean(S.data?.settings?.proactiveLocked || S.data?.proactiveEngine?.locked)
const proCls = proLocked ? 'is-budget-halt' : (proCapped ? 'is-budget-warn' : '')
return `<div class="budget-mini" data-act="nav" data-args='${esc(JSON.stringify({ section: 'overview', scrollBudget: true }))}' title="点击直达总览预算卡（本月 $${b.monthUsd.toFixed(2)}/$${b.monthlyBudgetUsd.toFixed(0)}）">
    <span class="bm-item">
      <span>钱闸</span>
      <span class="bm-bar"><span class="bm-fill ${moneyCls}" style="width:${b.moneyPct}%"></span></span>
      <span class="tnum">$${b.spentUsd.toFixed(2)}/$${b.dailyBudgetUsd.toFixed(2)} · ${b.moneyPct}%</span>
    </span>
    <span class="bm-item">
      <span>条数</span>
      <span class="bm-bar"><span class="bm-fill ${countCls}" style="width:${b.countPct}%"></span></span>
      <span class="tnum">${b.todayReplies}/${b.dailyLimit}</span>
    </span>
    <span class="bm-item ${proCls ? 'bm-pro-alert' : ''}">
      <span class="tnum">搭话 ${b.proactiveToday}/${b.proactiveMax}</span>
    </span>
  </div>`
}
function topbarModeHtml() {
const cap = resolveTopbarModeCapsule(S.data)
return `<span class="pill ${cap.toneClass}" title="生效模式与来源">${esc(cap.text)}</span>`
}
function topbarPauseHtml() {
const paused = Boolean(S.data?.automation?.paused)
return `<button class="pill clickable ${paused ? 'is-tripped' : 'is-ok'}" data-act="toggle-pause-global" title="手动切换全局暂停/恢复">
    <span class="dot ${paused ? 'err' : 'ok'}"></span>
    <span>${paused ? '已总停' : '运行中'}</span>
  </button>`
}
function topbarAccountHtml() {
const active = (S.accounts.accounts || []).find((a) => a.id === S.accounts.active)
const name = active?.name || '默认账号'
const online = Boolean(S.status?.connected)
return `<button class="pill clickable" data-act="nav" data-args='${esc(JSON.stringify({ section: 'settings' }))}' title="点击管理账号与登录态">
    <span class="dot ${online ? 'ok' : 'warn'}"></span>
    <span>${esc(name.slice(0, 8))}</span>
  </button>`
}
function topbarThemeHtml() {
const theme = S.data?.appearance?.theme || 'auto'
const effectiveDark = document.documentElement.dataset.theme === 'dark'
const icon = theme === 'dark' ? '🌙' : (theme === 'light' ? '☀' : '◐')
const modeText = theme === 'dark' ? '深色' : (theme === 'light' ? '浅色' : '跟随系统')
const effText = effectiveDark ? '深色' : '浅色'
return `<button class="btn small" data-act="cycle-theme" title="主题：${modeText}（当前生效：${effText}），点击切换">${icon} ${modeText}</button>`
}
function globalBannerHtml() {
const snap = computeGlobalStateSnapshot(S.data)
const g = snap.primaryStatus
if (!g.banner) return ''
let actionBtn = `<button class="btn small" data-act="nav" data-args='${esc(JSON.stringify({ section: 'overview' }))}'>查看</button>`
if (g.bannerAction === 'resume') {
actionBtn = `<button class="btn small" data-act="toggle-pause-global">恢复运行</button>`
} else if (g.bannerAction === 'jump-tripped') {
actionBtn = `<button class="btn small" data-act="jump-first-tripped">去接管</button>`
} else if (g.bannerAction === 'budget') {
actionBtn = `<button class="btn small" data-act="nav" data-args='${esc(JSON.stringify({ section: 'overview', scrollBudget: true }))}'>查看预算</button>`
} else if (g.bannerAction === 'settings') {
actionBtn = `<button class="btn small" data-act="nav" data-args='${esc(JSON.stringify({ section: 'settings' }))}'>去处理</button>`
} else if (g.bannerAction === 'drafts-proactive') {
actionBtn = `<button class="btn small" data-act="nav" data-args='${esc(JSON.stringify({ section: 'drafts', tab: 'proactive' }))}'>查看搭话</button>`
}
return `<div class="global-banner ${g.cls}">
    <span>${g.prefix} ${esc(g.banner)}</span>
    <span class="spacer"></span>
    ${actionBtn}
  </div>`
}
function topbarHtml() {
return `<div class="topbar">
    <h2>${SECTION_TITLES[S.section] || ''}</h2>
    ${S.notice ? `<div id="topbar-notice" class="notice ${S.notice.kind}">${esc(S.notice.message)}</div>` : '<div id="topbar-notice" style="display:none"></div>'}
    <div class="topbar-slots">
      <span id="topbar-account">${topbarAccountHtml()}</span>
      <span id="topbar-status">${topbarStatusHtml()}</span>
      <span id="topbar-budget">${topbarBudgetHtml()}</span>
      <span id="topbar-mode">${topbarModeHtml()}</span>
      <span id="topbar-pause-btn">${topbarPauseHtml()}</span>
      <span id="topbar-theme">${topbarThemeHtml()}</span>
    </div>
  </div>
  <div id="global-banner" class="global-banner-wrap">${globalBannerHtml()}</div>`
}

function railBadgeHtml() {
const info = UiHelpers.summarizeDraftBadge(S.data?.pendingDrafts || [])
if (!info.total) return `<span id="rail-badge-drafts"></span>`
const cls = info.tone === 'err' ? 'is-badge-err' : 'is-badge-warn'
return `<span id="rail-badge-drafts" class="rail-badge ${cls}" title="${esc(info.title)}">${info.total}</span>`
}
function railOverviewBadgeHtml() {
const snap = computeGlobalStateSnapshot(S.data)
if (!snap.alertCount) return `<span id="rail-badge-overview"></span>`
const isCrit = snap.stateSet.global_safety_breaker || snap.stateSet.contact_emotion_breaker || snap.stateSet.cost_budget_100 || snap.stateSet.quota_passive_capped
const cls = isCrit ? 'is-badge-err' : 'is-badge-warn'
return `<span id="rail-badge-overview" class="rail-badge ${cls}" title="需关注的全局状态与待处理事项">${snap.alertCount}</span>`
}
function railLockDotHtml() {
const snap = computeGlobalStateSnapshot(S.data)
const ld = snap.lockDot || { visible: false, tone: 'none', title: '' }
if (!ld.visible) return `<span id="rail-lock-dot" class="rail-lock-dot" style="display:none"></span>`
return `<span id="rail-lock-dot" class="rail-lock-dot is-${esc(ld.tone)}" title="生效限制/锁态：${esc(ld.title)}"></span>`
}
function railHtml() {
const navItems = [
['overview', '总览', '◉'],
['chat', '对话', '💬'],
['drafts', '草稿', '📝'],
['tasks', '任务', '⏱'],
['train', '训练场', '🎯'],
['logs', '运行记录', '≡'],
['settings', '设置', '⚙'],
]
const draftInfo = UiHelpers.summarizeDraftBadge(S.data?.pendingDrafts || [])
const snap = computeGlobalStateSnapshot(S.data)
S.lastDraftsSig = `${draftInfo.total}:${draftInfo.tone}`
S.lastOverviewSig = `${snap.alertCount}:${snap.primaryStatus.cls}`
S.lastLockDotSig = `${snap.lockDot.visible}:${snap.lockDot.tone}:${snap.lockDot.title}`
return `<div class="rail">
    <div class="rail-brand">
      <span class="rail-brand-title">抖音回复助手</span>
      <span class="rail-brand-meta">${railLockDotHtml()}<small>v${esc(S.info?.version || '')}</small></span>
    </div>
    <div class="rail-nav">
      ${navItems.map(([key, label, icon]) => `
        <button class="rail-item ${S.section === key ? 'active' : ''}" data-act="nav" data-args='${esc(JSON.stringify({ section: key }))}' title="${key === 'drafts' ? esc(draftInfo.title) : esc(label)}">
          <span class="rail-item-main"><span class="rail-ico">${icon}</span><span class="rail-label">${label}</span></span>
          ${key === 'drafts' ? railBadgeHtml() : (key === 'overview' ? railOverviewBadgeHtml() : '')}
        </button>`).join('')}
    </div>
    <div class="rail-bottom">
      <div class="field rail-account-wrap">
        <label class="rail-label">当前账号</label>
        <span class="rail-account-ico" aria-hidden="true">👤</span>
        <select data-act-change="switch-account" title="切换账号：${esc((S.accounts.accounts || []).find((a) => a.id === S.accounts.active)?.name || '默认账号')}">
          ${(S.accounts.accounts || []).map((a) => `<option value="${esc(a.id)}" ${S.accounts.active === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
        </select>
      </div>
    </div>
  </div>`
}

function memoryEmotionSectionHtml(contact, memory) {
const emotion = memory?.emotion || { state: 'neutral', intensity: 1, consecutiveUpset3: 0 }
const breaker = memory?.emotionBreaker || {}
const isTripped = Boolean(breaker.active || contact.profile?.handoff)
const tier = memory?.relationship_tier || 'stranger'
const tierLocked = Boolean(memory?.tier_locked)
const modeOverride = contact?.profile?.modeOverride || 'follow'
const emoLabel = EMOTION_LABELS[emotion.state] || emotion.state
const emoCls = (emotion.state === 'upset' || emotion.state === 'boundary_risk')
? 'is-budget-halt'
: emotion.state === 'impatient'
? 'is-budget-warn'
: emotion.state === 'positive'
? 'is-ok'
: ''
const tierBtns = [['stranger', '路人'], ['acquaintance', '熟面'], ['regular', '熟客']]
const overrideBtns = [['follow', '跟随档位'], ['economy', '经济'], ['full', '全面']]
return `
    ${isTripped ? `
      <div class="mem-block" style="background:var(--err-bg);border-color:var(--err-border)">
        <div class="row" style="justify-content:space-between;margin-bottom:4px">
          <span class="pill is-tripped">▲ 情绪熔断中</span>
          <button class="btn small primary" data-act="release-breaker" data-args='${esc(JSON.stringify({ name: contact.name }))}'>解除熔断</button>
        </div>
        <div class="muted err">原因：${esc(breaker.detail || breaker.reason || contact.profile?.handoffReason || '情绪高风险')}</div>
      </div>` : ''}
    <div class="mem-block">
      <div class="row" style="justify-content:space-between;margin-bottom:6px">
        <span class="muted">当前情绪</span>
        <span class="pill ${emoCls}">${esc(emoLabel)} · 强度 <span class="tnum">${Number(emotion.intensity) || 1}</span></span>
      </div>
      <div class="row" style="justify-content:space-between;margin-bottom:8px">
        <span class="muted">连续低落计数</span>
        <span class="tnum muted">${Number(emotion.consecutiveUpset3) || 0} / 2</span>
      </div>
      <div class="row" style="justify-content:space-between;margin-bottom:6px">
        <span class="muted">关系档位</span>
        <div class="row" style="gap:4px">
          ${tier === 'vip_customer' ? '<span class="pill is-ok">★ 贵宾</span>' : ''}
          ${tier === 'blocked' ? '<span class="pill is-budget-halt">■ 已拉黑</span>' : ''}
          <span class="pill ${tierLocked ? 'is-locked' : ''}">${tierLocked ? '🔒 已锁定' : '自动评估'}</span>
        </div>
      </div>
      <div class="row" style="justify-content:space-between;margin-bottom:6px">
        <div class="seg">
          ${tierBtns.map(([val, text]) => `
            <button class="seg-btn ${tier === val ? 'active' : ''}" data-act="set-contact-tier" data-args='${esc(JSON.stringify({ name: contact.name, tier: val }))}'>${text}</button>
          `).join('')}
        </div>
        <button class="switch ${tierLocked ? 'on' : ''}" data-act="toggle-tier-lock" data-args='${esc(JSON.stringify({ name: contact.name, locked: !tierLocked }))}' title="锁定/解锁关系档位"></button>
      </div>
      ${tierLocked ? `<div class="muted" style="margin-bottom:6px">🔒 号主已锁定，算法升降档与 30 天自动降档均已豁免</div>` : ''}
      <div class="row" style="justify-content:space-between;margin-top:6px;padding-top:6px;border-top:1px solid var(--border)">
        <span class="muted">回复模式</span>
        <div class="seg">
          ${overrideBtns.map(([val, text]) => `
            <button class="seg-btn ${modeOverride === val ? 'active' : ''}" data-act="set-contact-mode" data-args='${esc(JSON.stringify({ name: contact.name, mode: val }))}'>${text}</button>
          `).join('')}
        </div>
      </div>
    </div>`
}
function memoryFactsTabHtml(contact, memory) {
const facts = (memory?.facts || []).length ? memory.facts : (contact?.learning?.facts || [])
if (!facts.length) return '<div class="empty" style="padding:18px 8px">暂无长期事实记忆</div>'
return facts.map((item, idx) => {
const text = typeof item === 'string' ? item : (item?.text || '')
const cat = typeof item === 'object' ? (item?.category || 'history_event') : 'history_event'
const ttl = UiHelpers.formatStaticTtlLabel(typeof item === 'object' ? item : { text }, S.ttlStamp)
const quote = typeof item === 'object' ? (item?.source_quote || '') : ''
const qKey = `${contact.name}:${idx}`
const expanded = Boolean(S.expandedQuotes[qKey])
return `<div class="mem-item">
      <div class="row" style="justify-content:space-between;gap:4px">
        <span class="pill">${esc(FACT_CATEGORY_LABELS[cat] || cat)}</span>
        <span class="pill ${ttl.tone === 'warn' ? 'is-budget-warn' : ttl.tone === 'err' ? 'is-budget-halt' : ''}">${esc(ttl.text)}</span>
        <span class="spacer"></span>
        ${quote ? `<button class="btn small" data-act="toggle-quote" data-args='${esc(JSON.stringify({ key: qKey }))}'>${expanded ? '收起出处' : '原话'}</button>` : ''}
        <button class="btn small danger" data-act="delete-memory-item" data-args='${esc(JSON.stringify({ name: contact.name, listName: 'facts', index: idx, text }))}'>删</button>
      </div>
      <div style="margin-top:4px">${esc(text)}</div>
      ${quote && expanded ? `<div class="mem-quote">原话出处：「${esc(quote)}」</div>` : ''}
    </div>`
}).join('')
}
function memoryListTabHtml(contact, listName, items, emptyText) {
if (!items.length) return `<div class="empty" style="padding:18px 8px">${emptyText}</div>`
return items.map((item, idx) => {
const text = typeof item === 'string' ? item : (item?.text || item?.summary || '')
const at = typeof item === 'object' ? (item?.at || '') : ''
return `<div class="mem-item">
      <div class="row" style="justify-content:space-between">
        <span class="muted tnum">${fmtShortTime(at) || '记录'}</span>
        <button class="btn small danger" data-act="delete-memory-item" data-args='${esc(JSON.stringify({ name: contact.name, listName, index: idx, text }))}'>删</button>
      </div>
      <div style="margin-top:3px">${esc(text)}</div>
    </div>`
}).join('')
}
function memoryDrawerBodyHtml(contact) {
if (!contact) return '<div class="empty">选择一个联系人查看记忆</div>'
const memory = getContactMemorySync(contact)
const memEnabled = S.data?.settings?.longTermMemory !== false
const suggestion = memory?.tierSuggestion || null
const learning = contact.learning || {}
const topics = Array.isArray(learning.topicLog) ? learning.topicLog : []
const media = Array.isArray(learning.mediaLog) ? learning.mediaLog : []
let tabBody = ''
if (S.memoryTab === 'facts') tabBody = memoryFactsTabHtml(contact, memory)
else if (S.memoryTab === 'topicLog') tabBody = memoryListTabHtml(contact, 'topicLog', topics, '暂无中期话题记录')
else tabBody = memoryListTabHtml(contact, 'mediaLog', media, '暂无视频上下文')
return `
    ${!memEnabled ? `<div class="pill is-locked" style="width:100%;justify-content:center;margin-bottom:8px;border-radius:8px;padding:5px 8px">🔒 长期记忆已关闭（仅展示历史存量，不再新提炼）</div>` : ''}
    ${suggestion && suggestion.suggestedTier ? `
      <div class="mem-block" style="background:var(--warn-bg);border-color:var(--warn-border)">
        <div class="muted warn" style="font-weight:600;margin-bottom:4px">档位调整建议：${esc(TIER_LABELS[suggestion.suggestedTier] || suggestion.suggestedTier)}</div>
        <div class="muted" style="margin-bottom:6px">${esc(suggestion.reason || '依据近期双向互动信号')}</div>
        <div class="row">
          <button class="btn small primary" data-act="confirm-tier-suggestion" data-args='${esc(JSON.stringify({ name: contact.name, tier: suggestion.suggestedTier }))}'>确认</button>
          <button class="btn small" data-act="dismiss-tier-suggestion" data-args='${esc(JSON.stringify({ name: contact.name }))}'>忽略</button>
        </div>
      </div>` : ''}
    ${memoryEmotionSectionHtml(contact, memory)}
    <div class="memory-tabs-row">
      <div class="seg memory-tabs-seg">
        <button class="seg-btn ${S.memoryTab === 'facts' ? 'active' : ''}" data-act="memory-tab" data-args='{"tab":"facts"}'>长期事实</button>
        <button class="seg-btn ${S.memoryTab === 'topicLog' ? 'active' : ''}" data-act="memory-tab" data-args='{"tab":"topicLog"}'>中期话题</button>
        <button class="seg-btn ${S.memoryTab === 'mediaLog' ? 'active' : ''}" data-act="memory-tab" data-args='{"tab":"mediaLog"}'>视频</button>
      </div>
      <button class="btn small danger" data-act="clear-contact-memory" data-args='${esc(JSON.stringify({ name: contact.name }))}'>清空</button>
    </div>
    ${tabBody}`
}
function memoryDrawerHtml(contact) {
const bp = getResponsiveBreakpoint()
const isOverlay = bp.drawerMode === 'overlay'
const overlayOpen = isOverlay && Boolean(S.overlayDrawerOpen)
const dockedCollapsed = !isOverlay && !S.drawerOpen
const cls = [
'memory-drawer',
isOverlay ? 'is-overlay' : '',
overlayOpen ? 'is-overlay-open' : '',
dockedCollapsed ? 'is-docked-collapsed' : '',
].filter(Boolean).join(' ')
return `<div id="memory-drawer-backdrop" class="memory-drawer-backdrop${overlayOpen ? ' is-open' : ''}" data-act="close-drawer"></div>
  <div id="memory-drawer" class="${cls}">
    <div class="memory-drawer-hd">
      <span>记忆与关系</span>
      <button class="btn small" data-act="close-drawer">收起</button>
    </div>
    <div class="memory-drawer-body" id="memory-drawer-body">${memoryDrawerBodyHtml(contact)}</div>
  </div>`
}

function logGroupHash(str) {
let h = 2166136261
const s = String(str || '')
for (let i = 0; i < s.length; i += 1) {
h ^= s.charCodeAt(i)
h = Math.imul(h, 16777619)
}
return `lg_${(h >>> 0).toString(36)}`
}
function resolveLogGroupKey(entry = {}) {
const type = String(entry?.type || 'log').trim() || 'log'
const reason = String(entry?.detail?.reason || '').trim()
if (reason) return `${type}::reason::${reason}`
const message = String(entry?.message || '').trim()
return `${type}::msg::${message}`
}
function groupLogEntries(logs = []) {
const list = Array.isArray(logs) ? logs : []
const groups = []
const byKey = new Map()
for (let i = 0; i < list.length; i += 1) {
const entry = list[i]
if (!entry || typeof entry !== 'object') continue
const key = resolveLogGroupKey(entry)
const type = String(entry.type || 'log').trim() || 'log'
const reason = String(entry.detail?.reason || '').trim()
const message = String(entry.message || '').trim()
const at = entry.at || ''
let group = byKey.get(key)
if (!group) {
group = {
id: logGroupHash(key),
key,
type,
label: LOG_LABELS[type] || type,
reason,
summary: message || reason || type,
latestAt: at,
latestTs: at ? Date.parse(at) || 0 : 0,
entries: [entry],
count: 1,
}
byKey.set(key, group)
groups.push(group)
} else {
group.entries.push(entry)
group.count = group.entries.length
const ts = at ? Date.parse(at) || 0 : 0
if (ts > group.latestTs) {
group.latestTs = ts
group.latestAt = at
if (message) group.summary = message
}
}
}
return groups
}
function formatLogDetailText(detail) {
if (!detail || typeof detail !== 'object' || !Object.keys(detail).length) return ''
try {
return JSON.stringify(detail)
} catch {
return ''
}
}
function renderLogGroupRowHtml(group, { expanded = false } = {}) {
const labelText = group.count > 1 ? `${group.label} ×${group.count}` : group.label
const timeText = fmtShortTime(group.latestAt) || '--:--'
let expandedHtml = ''
if (expanded) {
if (group.count > 1) {
expandedHtml = `<div class="log-clean-children">
        ${group.entries.map((item) => {
const detailStr = formatLogDetailText(item.detail)
return `<div class="log-clean-child">
            <span class="log-clean-time tnum">${esc(fmtTime(item.at) || '--:--')}</span>
            <span class="log-clean-child-msg">${esc(item.message || '')}${detailStr ? ` <span class="log-clean-child-detail">${esc(detailStr)}</span>` : ''}</span>
          </div>`
}).join('')}
      </div>`
} else {
const only = group.entries[0] || {}
const detailStr = formatLogDetailText(only.detail)
expandedHtml = `<div class="log-clean-children">
        <div class="log-clean-child">
          <span class="log-clean-time tnum">${esc(fmtTime(only.at) || '--:--')}</span>
          <span class="log-clean-child-msg">${esc(only.message || '')}${detailStr ? `<div class="log-clean-child-detail">${esc(detailStr)}</div>` : ''}</span>
        </div>
      </div>`
}
}
return `<div class="log-clean-row${expanded ? ' is-expanded' : ''}" data-act="toggle-log-group" data-args='${esc(JSON.stringify({ id: group.id }))}' data-group-id="${esc(group.id)}">
    <div class="log-clean-main">
      <span class="log-clean-time tnum">${esc(timeText)}</span>
      <span class="log-clean-label">${esc(labelText)}</span>
      <span class="log-clean-summary">${esc(group.summary)}</span>
    </div>
    ${expandedHtml}
  </div>`
}
function renderLogGroupListHtml(logs = [], {
limit = 50,
emptyText = '暂无记录',
showLoadMore = false,
expandedMap = {},
boxed = false,
} = {}) {
const groups = groupLogEntries(logs)
if (!groups.length) {
return `<div class="empty"${boxed ? ' style="padding:16px"' : ''}>${esc(emptyText)}</div>`
}
const safeLimit = Math.max(1, Number(limit) || 50)
const visible = groups.slice(0, safeLimit)
const remaining = Math.max(0, groups.length - visible.length)
const rowsHtml = visible.map((g) => renderLogGroupRowHtml(g, { expanded: Boolean(expandedMap?.[g.id]) })).join('')
const loadMoreHtml = (showLoadMore && remaining > 0)
? `<div class="log-clean-more"><button class="btn small" data-act="logs-load-more">展开更多（还有 ${remaining} 组）</button></div>`
: ''
return `<div class="log-clean-list${boxed ? ' is-boxed' : ''}">${rowsHtml}</div>${loadMoreHtml}`
}

function ovHealthCardHtml() {
const auto = S.data.automation || {}
const snap = computeGlobalStateSnapshot(S.data)
const b = snap.budget
const modeLocked = b.budgetLevel >= 80 || Boolean(snap.stateSet.global_safety_breaker)
const defaultMode = S.data.settings?.defaultReplyMode === 'full' ? 'full' : 'economy'
const lastPollLog = (S.data.logs || []).find((l) => /worker|auto_|message_sent|ai_draft/.test(l.type || ''))
const lastPollText = S.info?.isTrial
? (lastPollLog ? `种子记录 ${fmtShortTime(lastPollLog.at)}` : '试运行未轮询')
: (lastPollLog ? relativeGapText(lastPollLog.at) : '暂无轮询')
return `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <div class="row" style="gap:6px">
        <strong>运行总控</strong>
        <span class="pill ${S.status.connected ? 'is-ok' : 'is-budget-warn'}">${S.status.connected ? '● 已登录' : '○ 未登录'}</span>
        ${S.info?.isTrial ? '<span class="pill is-locked">试运行隔离</span>' : ''}
      </div>
      <span class="muted tnum">最近轮询：${esc(lastPollText)}</span>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:10px">
      <div class="g-row">
        <span>自动回复总开关</span>
        <span class="spacer"></span>
        <span class="muted">${auto.autoReply ? '已开启' : '已关闭'}</span>
        <button class="switch safe ${auto.autoReply ? 'on' : ''}" data-act="toggle-auto" title="切换自动回复" ${auto.paused ? 'disabled' : ''}></button>
      </div>
      <div class="g-row">
        <span>默认回复模式</span>
        ${modeLocked ? `<span class="pill is-locked">🔒 ${b.budgetLevel >= 80 ? '预算强制经济' : '总停锁定'}</span>` : ''}
        <span class="spacer"></span>
        <div class="seg">
          <button class="seg-btn ${defaultMode === 'economy' ? 'active' : ''}" data-act="set-global-mode" data-args='{"mode":"economy"}'>经济</button>
          <button class="seg-btn ${defaultMode === 'full' ? 'active' : ''}" data-act="set-global-mode" data-args='{"mode":"full"}' ${modeLocked ? 'disabled' : ''}>全面</button>
        </div>
      </div>
    </div>
    <div class="row">
      <button class="btn small ${auto.paused ? 'primary' : 'danger'}" data-act="toggle-pause-global">${auto.paused ? '▶ 恢复运行' : '⏸ 紧急总停'}</button>
      <button class="btn small" data-act="open-login">打开抖音窗口</button>
      <button class="btn small" data-act="sync-contacts">同步联系人</button>
    </div>`
}
function ovBudgetCardHtml() {
const b = computeBudgetSnapshot(S.data)
const moneyCls = b.budgetLevel >= 100 ? 'is-budget-halt' : (b.budgetLevel >= 80 ? 'is-budget-warn' : '')
const countCls = b.todayReplies >= b.dailyLimit ? 'is-budget-halt' : (b.passiveWarn80 ? 'is-budget-warn' : '')
const proCls = b.proactiveToday >= b.proactiveMax ? 'is-budget-warn' : ''
const ys = S.data.yesterdaySummary || null
const yUsd = ys ? Number(ys.todayUsd || 0) : 0
const yBudget = ys ? Number(ys.dailyBudgetUsd || b.dailyBudgetUsd) : b.dailyBudgetUsd
const yReplies = ys ? Number(ys.replyCount || 0) : Number(S.data.settings?.yesterdayReplyCount || 0)
const yLimit = ys ? Number(ys.dailyLimit || b.dailyLimit) : b.dailyLimit
const yHitCap = ys ? Boolean(ys.hitCap) : Boolean(S.data.settings?.yesterdayHitCap)
const bd = b.moduleBreakdown || { items: [], hasRecords: false }
return `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <strong>今日双闸预算</strong>
      <span class="pill ${moneyCls || 'is-ok'} tnum">${b.budgetLevel >= 100 ? '■ 100%触顶' : b.budgetLevel >= 80 ? '▲ 80%预警' : '● 水位正常'}</span>
    </div>
    <div style="margin-bottom:8px">
      <div class="row" style="justify-content:space-between">
        <span class="muted">今日费用（日线 $${b.dailyBudgetUsd.toFixed(2)}）</span>
        <span class="tnum" style="font-weight:600">$${b.spentUsd.toFixed(2)} / $${b.dailyBudgetUsd.toFixed(2)} · ${b.moneyPct}%</span>
      </div>
      <div class="meter-track">
        <div class="meter-fill ${moneyCls}" style="width:${b.moneyPct}%"></div>
        <div class="meter-tick" style="left:80%" title="80% 预警强制经济"></div>
        <div class="meter-tick" style="left:100%" title="100% 触顶降格 M4"></div>
      </div>
      <div class="row" style="justify-content:space-between">
        <span class="muted">本月累计（月总额硬墙 $${b.monthlyBudgetUsd.toFixed(0)}）</span>
        <span class="tnum ${b.monthlyHit ? 'err' : 'muted'}">$${b.monthUsd.toFixed(2)} / $${b.monthlyBudgetUsd.toFixed(0)}${b.monthlyHit ? ' · 已达月硬墙' : ''}</span>
      </div>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:8px">
      <div class="g-row compact">
        <span>被动回复条数</span>
        <span class="spacer"></span>
        ${b.todayReplies >= b.dailyLimit ? '<span class="pill is-budget-halt">已触顶·仅留草稿</span>' : (b.passiveWarn80 ? '<span class="pill is-budget-warn">80%预警</span>' : '')}
        <span class="pill ${countCls} tnum">${b.todayReplies} / ${b.dailyLimit}</span>
      </div>
      <div class="g-row compact">
        <span>主动搭话额度</span>
        <span class="spacer"></span>
        ${b.proactiveToday >= b.proactiveMax ? '<span class="pill is-budget-warn">今日已满</span>' : ''}
        <span class="pill ${proCls} tnum">${b.proactiveToday} / ${b.proactiveMax}</span>
      </div>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:8px">
      <div class="g-row compact">
        <span class="muted" style="font-weight:600">今日分模块费用拆解</span>
        <span class="spacer"></span>
        <span class="muted">${bd.hasRecords ? `共 ${bd.totalCalls} 次` : '暂无记录'}</span>
      </div>
      <div class="module-breakdown-grid">
        ${bd.items.map((item) => `
          <div class="mb-cell">
            <span class="muted">${esc(item.label)}</span>
            <span class="tnum" style="font-weight:600">${bd.hasRecords ? `$${item.usd.toFixed(4)}` : '$0.00'}</span>
          </div>`).join('')}
      </div>
    </div>
    <div class="muted tnum" id="ov-yesterday-line">昨日 $${yUsd.toFixed(2)}/$${yBudget.toFixed(2)} · 回复 ${yReplies}/${yLimit}${yHitCap ? '（曾触顶）' : ''}</div>`
}
function ovTodosHtml() {
const tripped = getTrippedContacts(S.data)
const contacts = S.data.contacts || []
const suggestions = contacts.filter((c) => getContactMemorySync(c)?.tierSuggestion?.suggestedTier)
const draftInfo = UiHelpers.summarizeDraftBadge(S.data.pendingDrafts || [])
const proactiveEnabled = Boolean(S.data.settings?.proactive?.enabled)
const proactiveLocked = Boolean(S.data.settings?.proactiveLocked || S.data.proactiveEngine?.locked)
const hasAny = tripped.length || suggestions.length || draftInfo.total || proactiveLocked
return `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <strong>待办与异常处置</strong>
      ${hasAny
? `<span class="pill is-budget-warn tnum">待处理 ${tripped.length + suggestions.length + draftInfo.total + (proactiveLocked ? 1 : 0)} 项</span>`
: `<span class="pill is-ok">✓ 今日无异常拦截，也无待确认草稿</span>`}
    </div>
    <div class="todo-grid">
      <div class="todo-tile ${tripped.length ? 'is-tripped' : ''}">
        <span class="muted">熔断待接管</span>
        <span class="todo-num">${tripped.length}</span>
        ${tripped.length
? tripped.slice(0, 2).map((c) => `<button class="btn small danger" data-act="jump-contact" data-args='${esc(JSON.stringify({ name: c.name }))}'>接管 ${esc(c.name)}</button>`).join('')
: '<span class="muted">暂无熔断联系人</span>'}
      </div>
      <div class="todo-tile ${suggestions.length ? 'is-budget-warn' : ''}">
        <span class="muted">档位待确认</span>
        <span class="todo-num">${suggestions.length}</span>
        ${suggestions.length
? `<button class="btn small" data-act="jump-contact" data-args='${esc(JSON.stringify({ name: suggestions[0].name }))}'>去确认 ${esc(suggestions[0].name)}</button>`
: '<span class="muted">暂无升降档建议</span>'}
      </div>
      <div class="todo-tile ${proactiveLocked ? 'is-budget-warn' : ''}">
        <span class="muted">搭话通道状态</span>
        <span class="todo-num" style="font-size:14px">${proactiveLocked ? '🔒 已锁死' : (proactiveEnabled ? '已开启' : '未启用')}</span>
        <button class="btn small" data-act="nav" data-args='{"section":"drafts","tab":"proactive"}'>查看搭话</button>
      </div>
      <div class="todo-tile">
        <span class="muted">待处理草稿</span>
        <span class="todo-num">${draftInfo.total}</span>
        <button class="btn small ${draftInfo.total ? 'primary' : ''}" data-act="nav" data-args='{"section":"drafts"}'>去处理（${draftInfo.replyCount}回/${draftInfo.proactiveCount}搭）</button>
      </div>
    </div>`
}
function ovScheduleCardHtml() {
const providers = S.data.providers || []
const primary = providers[0] || null
const backup = providers[1] || null
const statusTag = (p) => {
if (!p) return '<span class="pill">未配置</span>'
if (p.lastTestOk === true) return '<span class="pill is-ok">● 已通</span>'
if (p.lastTestOk === false) return '<span class="pill is-budget-halt">■ 失败</span>'
return '<span class="pill is-locked">○ 未测</span>'
}
return `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <strong>模型健康</strong>
      <button class="btn small" data-act="nav" data-args='{"section":"settings"}'>模型设置</button>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
      <div class="g-row compact">
        <span class="muted">主模型</span>
        <span>${primary ? `${esc(primary.name)} (${esc(primary.model)})` : '未配置'}</span>
        <span class="spacer"></span>
        ${statusTag(primary)}
      </div>
      <div class="g-row compact">
        <span class="muted">备模型</span>
        <span>${backup ? `${esc(backup.name)} (${esc(backup.model)})` : '未配置'}</span>
        <span class="spacer"></span>
        ${statusTag(backup)}
      </div>
    </div>`
}
function ovFeedHtml() {
const logs = S.data.logs || []
return `
    <div class="row" style="justify-content:space-between;margin-bottom:6px">
      <strong>最近动态</strong>
      <button class="btn small" data-act="nav" data-args='{"section":"logs"}'>查看全部运行记录 →</button>
    </div>
    ${renderLogGroupListHtml(logs, {
limit: 5,
emptyText: '暂无最近动态',
showLoadMore: false,
expandedMap: S.expandedLogGroups,
boxed: true,
})}`
}
function overviewView() {
return `
    <div class="ov-grid">
      <div class="panel" id="ov-health-card">${ovHealthCardHtml()}</div>
      <div class="panel" id="ov-budget-card">${ovBudgetCardHtml()}</div>
    </div>
    <div class="panel" id="ov-todos">${ovTodosHtml()}</div>
    <div class="ov-grid">
      <div class="panel" id="ov-schedule-card">${ovScheduleCardHtml()}</div>
      <div class="panel" id="ov-feed">${ovFeedHtml()}</div>
    </div>`
}

function contactListItems() {
const contacts = (S.data.contacts || []).filter((c) => !S.contactSearch || String(c.name || '').includes(S.contactSearch))
if (!contacts.length) return '<div class="empty">暂无联系人<br/><span class="muted">打开登录窗口并进入私信页后，点击"同步联系人"</span></div>'
const cooldowns = S.data.proactiveCooldowns || {}
return contacts.map((contact) => {
const active = contact.name === S.selected ? ' active' : ''
const disabled = (S.data.automation.aiDisabledContacts || []).includes(contact.name)
const mem = getContactMemorySync(contact)
const tripped = Boolean(mem?.emotionBreaker?.active || contact.profile?.handoff)
const tier = TIER_LABELS[mem?.relationship_tier || 'stranger'] || '路人'
const cd = HookHelpers.isContactInProactiveCooldown(cooldowns, contact.name, Date.now())
const unread = contact.unread ? '<span class="ci-unread">未读</span>' : ''
return `<button class="contact-item${active}" data-act="select-contact" data-args='${esc(JSON.stringify({ name: contact.name }))}'>
      <span class="ci-top">
        <span class="ci-name">${esc(contact.name)}</span>
        <span class="ci-tags">
          ${tripped ? '<span class="pill is-tripped" style="padding:0 5px;font-size:10px">熔断</span>' : ''}
          ${disabled && !tripped ? '<span class="pill is-locked" style="padding:0 5px;font-size:10px">AI关</span>' : ''}
          ${cd.active ? '<span class="pill" style="padding:0 5px;font-size:10px" title="搭话 7 天冷却中">❄</span>' : ''}
          <span class="pill" style="padding:0 5px;font-size:10px">${esc(tier)}</span>
          ${unread}
        </span>
      </span>
      <span class="ci-preview">${esc(contact.preview || '')}</span>
    </button>`
}).join('')
}
function chatHeaderStatusHtml(contact) {
if (!contact) return '<span class="muted">未选择联系人</span>'
const mem = getContactMemorySync(contact)
const tier = TIER_LABELS[mem?.relationship_tier || 'stranger'] || '路人'
const emoState = mem?.emotion?.state || 'neutral'
const emo = EMOTION_LABELS[emoState] || '平静'
const tripped = Boolean(mem?.emotionBreaker?.active || contact.profile?.handoff)
const aiOff = (S.data.automation.aiDisabledContacts || []).includes(contact.name)
const blacked = (S.data.automation.blacklist || []).includes(contact.name)
const modeCap = ModeResolver.deriveModeCapsule({
budgetLevel: computeBudgetSnapshot(S.data).budgetLevel,
contactOverride: contact?.profile?.modeOverride || '',
contactTier: mem?.relationship_tier || '',
globalDefault: S.data.settings?.defaultReplyMode || 'economy',
})
const bp = getResponsiveBreakpoint()
const isOverlay = bp.drawerMode === 'overlay'
const drawerOpen = isOverlay ? S.overlayDrawerOpen : S.drawerOpen
const drawerBtnText = isOverlay ? (drawerOpen ? '收起记忆' : '记忆') : (drawerOpen ? '隐藏记忆' : '记忆抽屉')
return `
    <div class="chat-header-row">
      <div class="chat-header-left">
        <strong class="chat-header-name" title="${esc(contact.name)}">${esc(contact.name)}</strong>
        <span class="pill">${esc(tier)}</span>
        <span class="pill ${modeCap.toneClass}">${esc(modeCap.text)}</span>
        ${emoState !== 'neutral' ? `<span class="pill">${esc(emo)}</span>` : ''}
        ${tripped ? '<span class="pill is-tripped">▲ 熔断中</span>' : ''}
        ${aiOff ? '<span class="pill is-locked">AI已关</span>' : ''}
        ${blacked ? '<span class="pill is-budget-halt">已拉黑</span>' : ''}
      </div>
      <div class="chat-header-actions">
        <button class="btn small" data-act="toggle-drawer">${drawerBtnText}</button>
        <details class="more-menu" id="chat-more-menu">
          <summary class="btn small">更多 ▾</summary>
          <div class="more-menu-pop">
            <button class="more-menu-item" data-act="toggle-contact-ai" data-args='${esc(JSON.stringify({ name: contact.name }))}'>${aiOff ? '允许 AI 回复' : '禁止 AI 回复'}</button>
            <button class="more-menu-item" data-act="toggle-profile-edit">${S.profileEditing ? '收起资料设置' : '资料设置'}</button>
            <div class="more-menu-sep"></div>
            <button class="more-menu-item${blacked ? '' : ' is-danger'}" data-act="toggle-contact-black" data-args='${esc(JSON.stringify({ name: contact.name }))}'>${blacked ? '移出黑名单' : '拉黑联系人'}</button>
          </div>
        </details>
      </div>
    </div>`
}
function formatLatestPreviewHint(contact) {
if (!contact) return ''
const preview = String(contact.preview || '').trim()
if (preview) {
let label = '最近消息：'
if (contact.fromMe === true) label = '我方最近：'
else if (contact.fromMe === false) label = '对方最近：'
else {
const msgs = Array.isArray(contact.learning?.messages) ? contact.learning.messages : []
const last = msgs[msgs.length - 1]
if (last && String(last.text || '').trim() === preview) {
label = last.role === 'me' ? '我方最近：' : '对方最近：'
}
}
return `${label}${preview.slice(0, 36)}`
}
const msgs = Array.isArray(contact.learning?.messages) ? contact.learning.messages : []
const lastIn = [...msgs].reverse().find((m) => m && m.role !== 'me' && m.text)
if (lastIn) return `对方最近：${String(lastIn.text).slice(0, 36)}`
return ''
}
function classifyChatMediaMessage(m) {
const rawText = String(m?.text || '').replace(/\s+/g, ' ').trim()
const kindHint = String(m?.mediaKind || '').toLowerCase()
const videoMatch = rawText.match(/^(?:分享\s*\[?视频\]?|\[视频\]|\[video\]|视频消息|\[媒体\]\s*视频)[:：\s]*(.*)$/i)
if (videoMatch || (kindHint === 'video' && (!rawText || /^\[.*\]$/.test(rawText)))) {
return {
kind: 'video',
badge: '🎬 视频',
title: videoMatch?.[1]?.trim() || '视频分享',
sub: '点击「同步聊天记录」可尝试补全上下文',
}
}
const stickerNamed = rawText.match(/^\[([^\[\]\s]{1,6})\]$/)
if (
/^(?:\[表情\]|\[动画表情\]|\[贴纸\]|\[表情包\]|\[emoji\])$/i.test(rawText)
|| kindHint === 'sticker'
|| (stickerNamed && !/^(?:视频|图片|图文|图集|语音|音频|链接|商品|卡片|媒体|video|image|audio|voice|link)$/i.test(stickerNamed[1]))
) {
const label = stickerNamed?.[1] && !/^(?:表情|动画表情|贴纸|表情包|emoji)$/i.test(stickerNamed[1])
? stickerNamed[1]
: '表情 / 贴纸'
return {
kind: 'sticker',
badge: '😄 表情',
title: label,
sub: '表情消息',
}
}
const imageMatch = rawText.match(/^(?:分享\s*\[?(?:图片|图文|图集)\]?|\[(?:图片|图文|图集|image)\]|图片消息)[:：\s]*(.*)$/i)
if (imageMatch || ((kindHint === 'image' || kindHint === 'album') && (!rawText || /^\[.*\]$/.test(rawText)))) {
return {
kind: 'image',
badge: '🖼️ 图片',
title: imageMatch?.[1]?.trim() || '图片 / 图文消息',
sub: '媒体消息',
}
}
const voiceMatch = rawText.match(/^(?:\[(?:语音|音频|voice|audio)\]|语音消息)[:：\s]*(.*)$/i)
if (voiceMatch || (kindHint === 'voice' && (!rawText || /^\[.*\]$/.test(rawText)))) {
return {
kind: 'voice',
badge: '🎤 语音',
title: voiceMatch?.[1]?.trim() || '语音消息',
sub: '音频消息',
}
}
const shareMatch = rawText.match(/^(?:私信了你：)?分享(?:\[商品\]|给你商品|\[链接\]|\[卡片\])[:：\s]*(.*)$/i)
if (shareMatch) {
return {
kind: 'share',
badge: /商品/.test(rawText) ? '🛍️ 商品' : '🔗 分享',
title: shareMatch[1]?.trim() || '分享卡片',
sub: '卡片消息',
}
}
if (!rawText || /^\[媒体\]/.test(rawText)) {
const cleaned = rawText.replace(/^\[媒体\]\s*/, '').trim()
return {
kind: 'media',
badge: '📎 媒体',
title: cleaned || '复合媒体消息',
sub: '未附带文字',
}
}
return null
}
function renderChatBubbleBodyHtml(m) {
const card = classifyChatMediaMessage(m)
if (!card) return `<div>${esc(m?.text || '')}</div>`
return `<div class="msg-media-card is-${card.kind}">
    <span class="msg-media-tag is-${card.kind}">${esc(card.badge)}</span>
    <div class="msg-media-info">
      <div class="msg-media-title">${esc(card.title)}</div>
      <div class="msg-media-sub">${esc(card.sub)}</div>
    </div>
  </div>`
}
function fmtChatDateKey(iso) {
if (!iso) return ''
try {
const d = new Date(iso)
if (Number.isNaN(d.getTime())) return ''
return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
} catch { return '' }
}
function chatStreamParts(contact) {
if (!contact) return { scope: '', sig: '', barHtml: '', jumpHtml: '', bodyHtml: '' }
const allMsgs = (contact.learning?.messages || []).slice(-60)
const inCount = allMsgs.filter((m) => m && m.role !== 'me').length
const outCount = allMsgs.length - inCount
const filter = S.chatFilter === 'contact' || S.chatFilter === 'me' ? S.chatFilter : 'all'
const scope = `${contact.name || ''}|${filter}`
const last = allMsgs[allMsgs.length - 1]
const preview = String(contact.preview || '').trim()
const sig = `${scope}|${allMsgs.length}|${inCount}|${outCount}|${last?.at || ''}|${String(last?.text || '').slice(0, 40)}|${preview.slice(0, 40)}|${String(contact.fromMe)}`
const msgs = filter === 'contact'
? allMsgs.filter((m) => m && m.role !== 'me')
: (filter === 'me' ? allMsgs.filter((m) => m && m.role === 'me') : allMsgs)
const mem = getContactMemorySync(contact)
const defaultModeLabel = ModeResolver.resolveEffectiveMode({
budgetLevel: computeBudgetSnapshot(S.data).budgetLevel,
contactOverride: contact?.profile?.modeOverride || '',
contactTier: mem?.relationship_tier || '',
globalDefault: S.data.settings?.defaultReplyMode || 'economy',
}).mode === 'full' ? '全面' : '经济'
const barHtml = `<span class="muted tnum chat-stream-count">${allMsgs.length} 条 · 对方 ${inCount} / 我方 ${outCount}</span>
    <span class="spacer"></span>
    <div class="seg chat-filter-seg">
      <button class="seg-btn${filter === 'all' ? ' active' : ''}" data-act="chat-filter" data-args='${esc(JSON.stringify({ filter: 'all' }))}'>全部</button>
      <button class="seg-btn${filter === 'contact' ? ' active' : ''}" data-act="chat-filter" data-args='${esc(JSON.stringify({ filter: 'contact' }))}'>对方</button>
      <button class="seg-btn${filter === 'me' ? ' active' : ''}" data-act="chat-filter" data-args='${esc(JSON.stringify({ filter: 'me' }))}'>我方</button>
    </div>
    <button class="btn small" title="同步聊天记录" data-act="learn-contact" data-args='${esc(JSON.stringify({ name: contact.name }))}'>同步聊天记录</button>`
let jumpHtml = ''
if (filter === 'all' && inCount > 0) {
let trailingMe = 0
for (let i = allMsgs.length - 1; i >= 0; i -= 1) {
if (allMsgs[i]?.role === 'me') trailingMe += 1
else break
}
if (trailingMe >= 6) {
const lastIn = [...allMsgs].reverse().find((m) => m && m.role !== 'me')
const lastInDate = fmtChatDateKey(lastIn?.at)
jumpHtml = `<span class="chat-jump-text tnum">底部连续 ${trailingMe} 条为我方发出 · 更早有 ${inCount} 条对方来信${lastInDate ? `（最近 ${esc(lastInDate)}）` : ''}</span>
        <button class="btn small" data-act="jump-last-contact">跳到最近对方</button>`
}
}
let bodyHtml = ''
if (!allMsgs.length) {
if (preview) {
const isMePreview = contact.fromMe === true
const previewMsg = { role: isMePreview ? 'me' : 'contact', text: preview, at: contact.sentAt || '' }
const previewMeta = isMePreview ? '我方 · 最新摘要' : '最新摘要（未同步完整记录）'
bodyHtml = `<div class="msg-bubble ${isMePreview ? 'out' : 'in'}">
        ${renderChatBubbleBodyHtml(previewMsg)}
        <div class="msg-meta tnum">${previewMeta}${previewMsg.at ? ` · ${fmtShortTime(previewMsg.at)}` : ''}</div>
      </div>
      <div class="muted" style="text-align:center;padding:8px 12px;font-size:11.5px">仅展示列表最新摘要，点上方「同步聊天记录」可拉取更多消息</div>`
} else {
bodyHtml = '<div class="muted" style="text-align:center;padding:18px 12px">暂无已记录的历史消息，可点上方「同步聊天记录」拉取抖音对话</div>'
}
} else if (!msgs.length && filter === 'contact') {
bodyHtml = '<div class="muted" style="text-align:center;padding:18px 12px">暂无已抓取的对方消息，可点上方「同步聊天记录」拉取抖音对话</div>'
} else if (!msgs.length) {
bodyHtml = '<div class="muted" style="text-align:center;padding:18px 12px">当前筛选下暂无消息</div>'
} else {
let prevDate = ''
bodyHtml = msgs.map((m) => {
const dateKey = fmtChatDateKey(m?.at)
let sep = ''
if (dateKey && dateKey !== prevDate) {
prevDate = dateKey
sep = `<div class="chat-date-sep tnum">${esc(dateKey)}</div>`
}
const isMe = m.role === 'me'
const modeText = m.effectiveMode === 'full' ? '全面' : m.effectiveMode === 'economy' ? '经济' : defaultModeLabel
const tierText = m.mediaTier ? ` · ${esc(m.mediaTier)}` : ''
const sourceText = m.modeSource === 'contact' ? ' · 联系人' : (m.modeSource === 'budget' ? ' · 预算强制' : '')
const moodText = m.mood === 'low' ? ' · mood:low' : ''
const trace = isMe
? `${m.model ? esc(m.model) : '我方'} · ${esc(modeText)}${tierText}${sourceText}${moodText}`
: '对方'
return `${sep}<div class="msg-bubble ${isMe ? 'out' : 'in'}">
        ${renderChatBubbleBodyHtml(m)}
        <div class="msg-meta tnum">${trace}${m.at ? ` · ${fmtShortTime(m.at)}` : ''}</div>
      </div>`
}).join('')
}
return { scope, sig, barHtml, jumpHtml, bodyHtml }
}
function chatStreamHtml(contact) {
if (!contact) return ''
const parts = chatStreamParts(contact)
S.lastChatStreamScope = parts.scope
S.lastChatStreamSig = parts.sig
return `<div class="chat-stream-box" id="chat-stream-box"><div class="chat-stream-bar" id="chat-stream-bar">${parts.barHtml}</div><div class="chat-jump-hint" id="chat-jump-hint">${parts.jumpHtml || ''}</div><div class="chat-stream" id="chat-stream">${parts.bodyHtml}</div></div>`
}
function contactProfilePanelHtml(contact) {
if (!contact || !S.profileEditing) return ''
const profile = contact.profile || {}
return `
    <div class="panel chat-profile-panel">
      <div class="row" style="justify-content:space-between;margin-bottom:8px">
        <strong style="font-size:13px">联系人资料 · ${esc(contact.name)}</strong>
        <div class="row" style="gap:5px">
          <button class="btn small" data-act="learn-contact" data-args='${esc(JSON.stringify({ name: contact.name }))}'>学习聊天记录</button>
          <button class="btn small danger" data-act="clear-learning" data-args='${esc(JSON.stringify({ name: contact.name }))}'>清除学习数据</button>
        </div>
      </div>
      <div class="grid2">
        <div class="field"><label>关系</label><input data-cf="relationship" value="${esc(profile.relationship || '')}" placeholder="如：大学同学" /></div>
        <div class="field"><label>平时称呼</label><input data-cf="call" value="${esc(profile.call || '')}" placeholder="如：老王" /></div>
        <div class="field"><label>性格与喜好</label><input data-cf="personality" value="${esc(profile.personality || '')}" placeholder="帮 AI 了解对方" /></div>
        <div class="field"><label>语气风格</label><input data-cf="tone" value="${esc(profile.tone || '')}" placeholder="留空自动跟随语境" /></div>
        <div class="field"><label>不能碰的话题</label><input data-cf="boundary" value="${esc(profile.boundary || '')}" /></div>
        <div class="field"><label>回复间隔</label><select data-cf="frequency">
          ${[['instant', '立即'], ['30s', '30 秒'], ['60s', '1 分钟'], ['300s', '5 分钟'], ['3600s', '1 小时']].map(([v, t]) => `<option value="${v}" ${(profile.frequency || 'instant') === v ? 'selected' : ''}>${t}</option>`).join('')}
        </select></div>
        <div class="field" style="grid-column:1/-1"><label>备注（回复时的额外注意事项）</label><input data-cf="notes" value="${esc(profile.notes || '')}" /></div>
        <div class="field" style="grid-column:1/-1"><label>本人说话样例（每行一条，优先级最高）</label><textarea data-cf="examples">${esc((profile.examples || []).join('\n'))}</textarea></div>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn primary small" data-act="save-profile">保存资料</button>
      </div>
    </div>`
}
function chatComposerStatusHtml(contact) {
if (!contact) return ''
const snap = computeGlobalStateSnapshot(S.data)
const mem = getContactMemorySync(contact)
const tripped = Boolean(mem?.emotionBreaker?.active || contact.profile?.handoff)
const blocked = mem?.relationship_tier === 'blocked' || (S.data.automation.blacklist || []).includes(contact.name)
const aiOff = (S.data.automation.aiDisabledContacts || []).includes(contact.name)
const noProvider = !(S.data.providers || []).length
if (snap.stateSet.global_safety_breaker) {
return `<div class="composer-alert is-tripped">■ ${esc(snap.primaryStatus.banner)}</div>`
}
if (tripped) {
return `<div class="composer-alert is-tripped">▲ 联系人处于情绪熔断中，已禁用 AI 拟回复与自动发送（请在右侧记忆抽屉解除熔断）</div>`
}
if (blocked) {
return `<div class="composer-alert is-budget-halt">■ 联系人已被拉黑/blocked，禁发自动回复</div>`
}
if (snap.stateSet.cost_budget_100) {
return `<div class="composer-alert is-budget-halt">■ 今日钱闸已达 100% 触顶，新图文/视频停视觉并降格 M4-TextOnly，自动发送受限</div>`
}
if (snap.stateSet.quota_passive_capped) {
return `<div class="composer-alert is-budget-halt">■ 今日被动回复已达上限，已停自动外发仅留草稿</div>`
}
if (aiOff) {
return `<div class="composer-alert is-locked">AI 自动回复已对该联系人关闭</div>`
}
if (noProvider) {
return `<div class="muted warn" style="margin-bottom:6px">尚未配置 AI 模型，可在「设置 → 模型」中添加接口</div>`
}
return ''
}
function chatView() {
const snap = computeGlobalStateSnapshot(S.data)
const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
const mem = getContactMemorySync(contact)
const tripped = Boolean(mem?.emotionBreaker?.active || contact?.profile?.handoff)
const blocked = Boolean(mem?.relationship_tier === 'blocked' || (contact && (S.data.automation.blacklist || []).includes(contact.name)))
const globalPaused = Boolean(snap.stateSet.global_safety_breaker)
const draftDisabled = !contact || tripped || blocked || globalPaused || !(S.data.providers || []).length
const sendDisabled = !contact || blocked || globalPaused
const manualVal = S.selected && Object.prototype.hasOwnProperty.call(S.manualDrafts, S.selected)
? S.manualDrafts[S.selected]
: ''
return `<div class="chat-split">
    <div class="contact-list">
      <div style="padding:8px 10px;border-bottom:1px solid var(--border)">
        <div class="field"><input id="contact-search" placeholder="搜索联系人" value="${esc(S.contactSearch)}" /></div>
      </div>
      <div class="list-scroll" id="contact-list-scroll">${contactListItems()}</div>
    </div>
    <div class="chat-center">
      ${contact ? `
        <div class="panel chat-header" id="chat-header-status">${chatHeaderStatusHtml(contact)}</div>
        ${chatStreamHtml(contact)}
        ${contactProfilePanelHtml(contact)}
        <div class="panel chat-composer" id="chat-composer-panel">
          <div id="chat-composer-status">${chatComposerStatusHtml(contact)}</div>
          <div class="field"><textarea id="manual-text" placeholder="输入要发送的内容（切换或刷新不丢草稿）">${esc(manualVal)}</textarea></div>
          <div class="chat-composer-foot">
            <button class="btn primary" id="chat-send-btn" data-act="manual-send" ${sendDisabled ? 'disabled' : ''}>发送</button>
            <button class="btn" id="chat-ai-draft-btn" data-act="ai-draft" ${draftDisabled ? 'disabled' : ''}>AI 拟回复</button>
            <span class="muted chat-composer-hint" id="manual-hint">${esc(formatLatestPreviewHint(contact))}</span>
          </div>
        </div>` : '<div class="panel"><div class="empty">从左侧选择一个联系人</div></div>'}
    </div>
    ${contact ? memoryDrawerHtml(contact) : ''}
  </div>`
}

function buildDraftCardHtml(d) {
const isProactive = UiHelpers.isProactiveDraft(d)
const val = UiHelpers.resolveRestoredInputValue({
kind: 'draft',
id: String(d.id),
persistedText: d.text || '',
draftEdits: S.draftEdits,
})
const contact = (S.data.contacts || []).find((c) => c.name === d.name)
const mem = getContactMemorySync(contact)
const snap = computeGlobalStateSnapshot(S.data)
const isFrozen = d.status === 'frozen' || Boolean(mem?.emotionBreaker?.active)
const isHighlighted = S.highlightDraftId && String(S.highlightDraftId) === String(d.id)
if (isProactive) {
const copied = Boolean(S.copiedDraftIds[d.id] || d.copiedAt)
const cooldown = HookHelpers.isContactInProactiveCooldown(S.data.proactiveCooldowns, d.name, Date.now())
const b = computeBudgetSnapshot(S.data)
const turns = Number(mem?.tierSignals?.effectiveBidirectionalTurns || 0)
const lastAt = mem?.tierSignals?.lastBidirectionalAt || ''
return `
      <div class="card${isHighlighted ? ' is-highlight' : ''}" data-draft-id="${esc(d.id)}">
        <div class="card-head">
          <span class="pill draft-type-proactive">搭话参考 · 仅复制</span>
          <strong>${esc(d.name)}</strong>
          <span class="muted tnum">${fmtTime(d.at)}</span>
          ${copied ? '<span class="pill is-locked">已复制·待发出</span>' : ''}
          <span class="spacer"></span>
          <button class="btn small primary" data-act="hook-copy" data-args='${esc(JSON.stringify({ id: d.id }))}'>${S.copiedDraftIds[d.id] === 'flash' ? '已复制 ✓' : '复制文案'}</button>
          <button class="btn small safe" data-act="hook-mark-used" data-args='${esc(JSON.stringify({ id: d.id, name: d.name }))}'>我已发出</button>
          <button class="btn small danger" data-act="hook-dismiss" data-args='${esc(JSON.stringify({ id: d.id, name: d.name, hookCategory: d.hookCategory || 'general', hookAnchor: d.hookAnchor || d.hookText || '', hookText: d.hookText || '' }))}'>忽略钩子</button>
        </div>
        <div class="muted" style="margin-bottom:4px">
          钩子来源：<strong>[${esc(d.hookCategory || '近期动态')}]</strong> ${esc(d.hookText || '无原话摘录')}
        </div>
        <div class="muted tnum" style="margin-bottom:6px">
          门控摘要：双向轮次 ${turns} · 距上次 ${relativeGapText(lastAt)} · ${cooldown.active ? '7天冷却中' : '冷却就绪'} · 今日额度 ${b.proactiveToday}/${b.proactiveMax}
        </div>
        <div class="field"><textarea data-draft-text="${esc(d.id)}" data-draft-kind="proactive">${esc(val)}</textarea></div>
      </div>`
}
const sendBlockedByState = isFrozen || Boolean(snap.stateSet.global_safety_breaker) || Boolean(snap.stateSet.cost_budget_100) || Boolean(snap.stateSet.quota_passive_capped)
const modeLabel = d.effectiveMode ? (d.effectiveMode === 'full' ? '全面' : '经济') : ''
const modeTierBadge = (modeLabel || d.mediaTier)
? `<span class="pill ${d.effectiveMode === 'full' ? 'is-mode-full' : 'is-mode-economy'}">${esc([modeLabel, d.mediaTier, d.mood === 'low' ? 'mood:low' : ''].filter(Boolean).join(' · '))}</span>`
: (d.mood === 'low' ? '<span class="pill">mood:low</span>' : '')
return `
    <div class="card${isHighlighted ? ' is-highlight' : ''}" data-draft-id="${esc(d.id)}">
      <div class="card-head">
        <span class="pill draft-type-reply">回复草稿 · 可直发</span>
        <strong>${esc(d.name)}</strong>
        <span class="muted tnum">${fmtTime(d.at)}</span>
        ${d.model ? `<span class="pill">${esc(d.model)}</span>` : ''}
        ${modeTierBadge}
        ${isFrozen ? '<span class="pill is-tripped">▲ 熔断冻结</span>' : ''}
        ${!isFrozen && snap.stateSet.cost_budget_100 ? '<span class="pill is-budget-halt">100%触顶禁发</span>' : ''}
        ${!isFrozen && snap.stateSet.quota_passive_capped ? '<span class="pill is-budget-halt">日条数已满</span>' : ''}
        <span class="spacer"></span>
        <button class="btn small primary" data-act="draft-send" data-args='${esc(JSON.stringify({ id: d.id }))}' ${sendBlockedByState ? 'disabled' : ''}>发送</button>
        <button class="btn small danger" data-act="draft-discard" data-args='${esc(JSON.stringify({ id: d.id }))}'>丢弃</button>
      </div>
      ${d.incoming ? `<div class="muted" style="margin-bottom:6px">对方来信：${esc(String(d.incoming).slice(0, 90))}</div>` : ''}
      <div class="field"><textarea data-draft-text="${esc(d.id)}" data-draft-kind="reply">${esc(val)}</textarea></div>
    </div>`
}
function getFilteredDrafts() {
const all = S.data.pendingDrafts || []
if (S.draftsTab === 'reply') return all.filter((d) => !UiHelpers.isProactiveDraft(d))
if (S.draftsTab === 'proactive') return all.filter((d) => UiHelpers.isProactiveDraft(d))
return all
}
function draftsListHtml() {
const filtered = getFilteredDrafts()
if (!filtered.length) {
if (S.draftsTab === 'proactive') {
return '<div class="panel"><div class="empty" style="padding:20px">暂无待复制搭话草稿</div></div>'
}
return '<div class="panel"><div class="empty">暂无待确认草稿<br/><span class="muted">在设置中开启"草稿模式"后，AI 回复会先到这里等你确认</span></div></div>'
}
return filtered.map(buildDraftCardHtml).join('')
}
function patchDraftsIncremental() {
const listEl = document.getElementById('drafts-list')
if (!listEl) return false
const desired = getFilteredDrafts()
if (!desired.length) {
if (listEl.contains(document.activeElement) && isTypingIn(document.activeElement)) return false
listEl.innerHTML = draftsListHtml()
return true
}
const existingById = new Map()
listEl.querySelectorAll('[data-draft-id]').forEach((el) => {
existingById.set(String(el.dataset.draftId), el)
})
if (!existingById.size) {
if (listEl.contains(document.activeElement) && isTypingIn(document.activeElement)) return false
listEl.innerHTML = draftsListHtml()
return true
}
const desiredIds = new Set(desired.map((d) => String(d.id)))
for (const [id, node] of existingById.entries()) {
if (!desiredIds.has(id) && !node.contains(document.activeElement)) node.remove()
}
let cursor = null
for (const d of desired) {
const id = String(d.id)
const tmp = document.createElement('div')
tmp.innerHTML = buildDraftCardHtml(d).trim()
const fresh = tmp.firstElementChild
const existing = existingById.get(id)
if (existing) {
const hasFocus = existing.contains(document.activeElement)
if (!hasFocus && existing.innerHTML !== fresh.innerHTML) {
const ta = existing.querySelector('[data-draft-text]')
const curVal = ta ? ta.value : null
existing.className = fresh.className
existing.innerHTML = fresh.innerHTML
if (curVal !== null) {
const nextTa = existing.querySelector('[data-draft-text]')
if (nextTa) nextTa.value = Object.prototype.hasOwnProperty.call(S.draftEdits, id) ? S.draftEdits[id] : curVal
}
}
if (!hasFocus) {
if (!cursor) {
if (listEl.firstElementChild !== existing) listEl.prepend(existing)
} else if (cursor.nextElementSibling !== existing) {
cursor.after(existing)
}
}
cursor = existing
} else {
if (!cursor) listEl.prepend(fresh)
else cursor.after(fresh)
cursor = fresh
}
}
return true
}
function draftsProactiveShellHtml() {
if (S.draftsTab !== 'proactive') return ''
const pro = S.data.settings?.proactive || {}
const enabled = Boolean(pro.enabled)
const locked = Boolean(S.data.settings?.proactiveLocked || S.data.proactiveEngine?.locked)
const lockReason = S.data.settings?.proactiveLockReason || S.data.proactiveEngine?.lockReason || ''
const b = computeBudgetSnapshot(S.data)
const capped = b.proactiveToday >= b.proactiveMax
return `
    <div class="panel">
      <div class="row" style="justify-content:space-between">
        <div>
          <strong>主动搭话模块（第一期只提醒、永不自动发）</strong>
          <div class="muted tnum">默认关闭 · 复制后需人工发送 · 今日额度 ${b.proactiveToday}/${b.proactiveMax}${capped ? '（今日已满）' : ''} · 忽略 30 天抑制</div>
        </div>
        <div class="row">
          <span class="muted">${enabled ? '已启用' : '未启用'}</span>
          <button class="switch safe ${enabled ? 'on' : ''}" data-act="toggle-proactive-enabled"></button>
        </div>
      </div>
      ${locked ? `
        <div class="mem-block" style="margin-top:8px;margin-bottom:0;background:var(--err-bg);border-color:var(--err-border)">
          <div class="row" style="justify-content:space-between">
            <span class="muted err">🔒 搭话模块已锁死${lockReason ? `（${esc(lockReason)}）` : ''}</span>
            <button class="btn small primary" data-act="unlock-proactive">确认并解除锁死</button>
          </div>
        </div>` : ''}
    </div>
    ${!enabled ? `
      <div class="panel">
        <div class="row" style="justify-content:space-between">
          <div>
            <strong>主动搭话尚未启用</strong>
            <div class="muted">开启后仅在全面模式下生成参考草稿供你复制，绝不自动直发；下方仍保留历史待处理草稿。</div>
          </div>
          <button class="btn primary small" data-act="enable-proactive-now">立即启用</button>
        </div>
      </div>` : ''}`
}
function draftsTabsHeaderHtml() {
const info = UiHelpers.summarizeDraftBadge(S.data.pendingDrafts || [])
return `
    <div class="seg">
      <button class="seg-btn ${S.draftsTab === 'all' ? 'active' : ''}" data-act="drafts-tab" data-args='{"tab":"all"}'>全部 (${info.total})</button>
      <button class="seg-btn ${S.draftsTab === 'reply' ? 'active' : ''}" data-act="drafts-tab" data-args='{"tab":"reply"}'>回复 (${info.replyCount})</button>
      <button class="seg-btn ${S.draftsTab === 'proactive' ? 'active' : ''}" data-act="drafts-tab" data-args='{"tab":"proactive"}'>搭话 (${info.proactiveCount})</button>
    </div>
    <span class="muted tnum">待发回复 ${info.replyCount} 条 · 待复制搭话 ${info.proactiveCount} 条</span>`
}
function draftsView() {
return `
    <div class="row" id="drafts-tabs-header" style="justify-content:space-between;margin-bottom:10px">${draftsTabsHeaderHtml()}</div>
    <div id="drafts-proactive-shell">${draftsProactiveShellHtml()}</div>
    <div id="drafts-list">${draftsListHtml()}</div>`
}

function tasksSparkListHtml() {
const tasks = Array.isArray(S.data.automation?.sparkTasks) ? S.data.automation.sparkTasks : []
if (!tasks.length) {
return '<div class="empty" style="padding:16px">暂无续火花任务，可在下方添加联系人定时任务</div>'
}
return `<div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
    ${tasks.map((t) => {
const freqLabel = t.freq === 'everyOtherDay' ? '隔天' : '每天'
const lastLabel = t.lastSentDate ? `上次 ${t.lastSentDate}` : '尚未发送'
return `
      <div class="g-row" data-spark-task-id="${esc(t.id)}">
        <strong>${esc(t.name)}</strong>
        <span class="pill tnum">${esc(t.time || '09:00')}</span>
        <span class="pill">${freqLabel}</span>
        <span class="muted tnum">${esc(lastLabel)}</span>
        <span class="spacer"></span>
        <button class="switch ${t.enabled ? 'on' : ''}" role="switch" aria-checked="${t.enabled ? 'true' : 'false'}" title="${t.enabled ? '已启用，点击停用' : '已停用，点击启用'}" data-act="spark-task-toggle" data-args='${esc(JSON.stringify({ id: t.id }))}'></button>
        <button class="btn small danger" data-act="spark-task-delete" data-args='${esc(JSON.stringify({ id: t.id }))}'>删除</button>
      </div>`
}).join('')}
  </div>`
}
function tasksSparkFormHtml() {
const contacts = (S.data.contacts || []).filter((c) => c && String(c.name || '').trim())
const optionsHtml = contacts.length
? contacts.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('')
: '<option value="">暂无联系人（请先同步）</option>'
return `
    <div class="row" style="margin-top:10px;align-items:flex-end">
      <div class="field" style="flex:1;min-width:160px">
        <label for="spark-task-name">联系人</label>
        <select id="spark-task-name" ${contacts.length ? '' : 'disabled'}>${optionsHtml}</select>
      </div>
      <div class="field" style="width:120px">
        <label for="spark-task-time">发送时间</label>
        <input id="spark-task-time" type="time" value="09:00" />
      </div>
      <div class="field" style="width:110px">
        <label for="spark-task-freq">频率</label>
        <select id="spark-task-freq">
          <option value="daily">每天</option>
          <option value="everyOtherDay">隔天</option>
        </select>
      </div>
      <button id="spark-task-add-btn" class="btn primary" data-act="spark-task-add" ${contacts.length ? '' : 'disabled'}>添加</button>
    </div>`
}
function tasksQueueLogsHtml() {
const logs = (S.data.logs || []).filter((l) => /spark|auto_skip|auto_recheck|proactive/.test(l.type || ''))
return renderLogGroupListHtml(logs, {
limit: 8,
emptyText: '暂无队列抢占或跳过记录',
showLoadMore: false,
expandedMap: S.expandedLogGroups,
boxed: true,
})
}
function tasksView() {
const pro = S.data.settings?.proactive || {}
const b = computeBudgetSnapshot(S.data)
return `
    <div class="panel">
      <div class="row" style="justify-content:space-between;margin-bottom:8px">
        <div>
          <h3 style="margin-bottom:2px">续火花任务</h3>
          <div class="muted">按设定时间自动给指定联系人发 1 条短消息续火花；当天已有往来、熔断或禁 AI 时自动跳过</div>
        </div>
      </div>
      <div id="tasks-spark-list">${tasksSparkListHtml()}</div>
      ${tasksSparkFormHtml()}
    </div>
    <div class="panel">
      <div class="row" style="justify-content:space-between">
        <div>
          <strong>主动搭话（只读摘要）</strong>
          <div class="muted tnum">状态：${pro.enabled ? '已开启' : '未启用（默认关闭）'} · 第一期只提醒永不自动发 · 今日额度 ${b.proactiveToday}/${b.proactiveMax} · 静默时段 ${esc(pro.quietStart || '22:30')}~${esc(pro.quietEnd || '08:30')}</div>
        </div>
        <button class="btn small" data-act="nav" data-args='{"section":"settings"}'>去设置调整</button>
      </div>
    </div>
    <div class="panel">
      <h3>队列、抢占与跳过日志</h3>
      <div id="tasks-queue-logs">${tasksQueueLogsHtml()}</div>
    </div>`
}

function trainBubble(m) {
if (m.role === 'contact') return `<div class="msg-bubble in">对方：${esc(m.text)}</div>`
if (m.role === 'ai') return `<div class="msg-bubble out" style="opacity:0.8">AI 拟：${esc(m.text)}</div>`
if (m.role === 'me') return `<div class="msg-bubble out"><strong>你${m.learned ? '（已学习 ✓）' : ''}：</strong>${esc(m.text)}</div>`
return ''
}
function trainView() {
const contacts = S.data.contacts || []
const name = S.train.name
const contact = contacts.find((c) => c.name === name)
const examples = contact?.profile?.examples || []
const learning = contact?.learning || {}
const styleSummary = learning.ownerStyle?.summary || '样本不足（多示范几条就会开始积累）'
return `<div class="ov-grid" style="grid-template-columns:300px 1fr;align-items:start">
    <div class="panel">
      <h3>训练对象</h3>
      <div class="field" style="margin-bottom:8px">
        <label>选择联系人（真实或虚拟均可）</label>
        <select id="train-contact">
          <option value="">选择…</option>
          ${contacts.map((c) => `<option value="${esc(c.name)}" ${name === c.name ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          ${name && !contacts.some((c) => c.name === name) ? `<option value="${esc(name)}" selected>${esc(name)}（虚拟）</option>` : ''}
        </select>
      </div>
      <button class="btn small" data-act="train-new-contact" style="width:100%;margin-bottom:10px">新建训练对象</button>
      <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
        <div class="g-row compact"><span class="muted" style="white-space:nowrap;flex-shrink:0">已学样例</span><span class="spacer"></span><span class="tnum" style="white-space:nowrap">${examples.length} 条</span></div>
        <div class="g-row compact"><span class="muted" style="white-space:nowrap;flex-shrink:0">历史消息</span><span class="spacer"></span><span class="tnum" style="white-space:nowrap">${learning.messages?.length || 0} 条</span></div>
        <div class="g-row compact" style="align-items:flex-start"><span class="muted" style="white-space:nowrap;flex-shrink:0">风格归纳</span><span class="spacer"></span><span style="text-align:right;word-break:break-word">${esc(styleSummary)}</span></div>
      </div>
    </div>
    <div class="panel">
      <h3>对话练习（纯本地学习，不发送给任何人）</h3>
      ${name ? `
        <div id="train-transcript" class="chat-stream" style="max-height:280px;margin-bottom:10px">
          ${S.train.log.length ? S.train.log.map(trainBubble).join('') : '<div class="muted">流程：输入一句"对方发的消息" → 让 AI 拟回复 → 你改成自己的语气确认。</div>'}
        </div>
        <div class="row" style="margin-bottom:10px">
          <input id="train-incoming" style="flex:1;background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:6px 9px" placeholder="对方发的消息，如：在干嘛呢" />
          <button class="btn small" data-act="train-incoming">对方说 →</button>
        </div>
        ${S.train.draft !== null ? `
          <div class="field"><label>AI 拟回复（可改成你的语气点"学习"）</label>
          <textarea id="train-draft">${esc(S.train.draft)}</textarea></div>
          <div class="row" style="margin-top:8px">
            <button class="btn small primary" data-act="train-learn">✓ 就这样说，学习它</button>
            <button class="btn small" data-act="train-accept">直接采用</button>
            <button class="btn small" data-act="train-redraft">重新拟一条</button>
          </div>` : `
          <button class="btn small primary" data-act="train-draft">让 AI 拟回复</button>`}
      ` : '<div class="empty">请先在左侧选择或新建一个训练对象</div>'}
    </div>
  </div>`
}

const AUDIT_CATEGORY_FILTERS = {
__cat_budget: ['budget_warn', 'budget_halt', 'budget_daily_reset', 'cost_gate_daily_reset'],
__cat_breaker: ['contact_emotion_breaker_triggered', 'contact_emotion_breaker_released', 'ai_reply_blocked_high_risk', 'global_paused', 'global_resumed'],
__cat_hooks: ['proactive_hook_used', 'proactive_hook_dismissed', 'proactive_cooldown_triggered', 'proactive_config_changed', 'proactive_unlocked', 'proactive_quality_fuse_locked', 'proactive_draft_created', 'ai_companion_draft', 'ai_companion_skipped_economy'],
}
function logsList() {
const logs = S.data.logs || []
const f = S.logFilter
const filtered = logs.filter((entry) => {
if (f.type) {
if (AUDIT_CATEGORY_FILTERS[f.type]) {
if (!AUDIT_CATEGORY_FILTERS[f.type].includes(entry.type)) return false
} else if (entry.type !== f.type) {
return false
}
}
if (f.keyword) {
const hay = `${entry.message || ''} ${JSON.stringify(entry.detail || {})}`.toLowerCase()
if (!hay.includes(f.keyword.toLowerCase())) return false
}
return true
})
return renderLogGroupListHtml(filtered, {
limit: S.logVisibleGroups || 50,
emptyText: '没有匹配的记录',
showLoadMore: true,
expandedMap: S.expandedLogGroups,
})
}
function logsView() {
const logs = S.data.logs || []
const types = [...new Set(logs.map((l) => l.type))].sort()
return `
    <div class="panel">
      <div class="row">
        <div class="field" style="width:240px"><label>分类 / 类型</label><select id="log-type">
          <option value="">全部记录</option>
          <option value="__cat_budget" ${S.logFilter.type === '__cat_budget' ? 'selected' : ''}>[审计] 预算与水位</option>
          <option value="__cat_breaker" ${S.logFilter.type === '__cat_breaker' ? 'selected' : ''}>[审计] 熔断与高风险拦截</option>
          <option value="__cat_hooks" ${S.logFilter.type === '__cat_hooks' ? 'selected' : ''}>[审计] 搭话钩子与冷却</option>
          ${types.map((t) => `<option value="${esc(t)}" ${S.logFilter.type === t ? 'selected' : ''}>${esc(LOG_LABELS[t] || t)}</option>`).join('')}
        </select></div>
        <div class="field" style="flex:1"><label>关键词</label><input id="log-keyword" value="${esc(S.logFilter.keyword)}" placeholder="搜索消息内容 / 联系人" /></div>
      </div>
    </div>
    <div class="panel" style="padding:0" id="logs-list">${logsList()}</div>`
}

function providersList() {
const providers = S.data.providers || []
if (!providers.length) return '<div class="empty" style="padding:18px">还没有配置模型。AI 回复需要至少一个 OpenAI 兼容接口。</div>'
return `<div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
    ${providers.map((p, index) => `
      <div class="g-row" style="flex-wrap:wrap">
        <strong>${esc(p.name)}</strong>
        <span class="pill">${esc(p.model)}</span>
        ${index === 0 && p.enabled !== false ? '<span class="pill is-ok">主模型</span>' : (p.enabled === false ? '<span class="pill is-warn">已停用</span>' : '<span class="pill">备模型</span>')}
        ${(p.capabilities || []).includes('vision') ? '<span class="pill is-mode-full">视觉</span>' : ''}
        <span class="muted" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.baseUrl || '')}</span>
        <span class="spacer"></span>
        <button class="btn small" data-act="provider-test" data-args='${esc(JSON.stringify({ index }))}'>测试</button>
        <button class="btn small" data-act="provider-edit" data-args='${esc(JSON.stringify({ index }))}'>编辑</button>
        ${index > 0 ? `<button class="btn small" data-act="provider-primary" data-args='${esc(JSON.stringify({ name: p.name }))}'>设为主模型</button>` : ''}
        <button class="btn small danger" data-act="provider-delete" data-args='${esc(JSON.stringify({ name: p.name }))}'>删除</button>
      </div>`).join('')}
  </div>`
}
function providerForm() {
if (S.providerEditing === null) return ''
const p = S.providerEditing >= 0 ? (S.data.providers || [])[S.providerEditing] || {} : {}
return `<div class="panel">
    <h3>${S.providerEditing >= 0 ? `编辑模型：${esc(p.name || '')}` : '添加模型接口'}</h3>
    <div class="grid2">
      <div class="field"><label>名称</label><input id="pv-name" value="${esc(p.name || '')}" placeholder="如：主力模型" /></div>
      <div class="field"><label>接口地址</label><input id="pv-base" value="${esc(p.baseUrl || '')}" placeholder="如：https://generativelanguage.googleapis.com/v1beta/openai" />
        <div class="muted" id="pv-base-preview"></div></div>
      <div class="field"><label>API Key（留空保持不变）</label><input id="pv-key" type="password" value="" placeholder="sk-..." /></div>
      <div class="field"><label>模型 ID</label>
        <div class="row" style="gap:6px">
          <input id="pv-model" list="pv-model-list" value="${esc(p.model || '')}" placeholder="填写或获取模型 ID" style="flex:1" />
          <button class="btn small" data-act="provider-fetch-models">获取列表</button>
        </div>
        <datalist id="pv-model-list">${(S.modelOptions || []).map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist>
        <div class="muted" id="pv-model-status">${esc(S.modelFetchMsg || '')}</div>
      </div>
      <div class="field"><label>能力与状态</label>
        <div class="row" style="gap:14px">
          <label class="check"><input type="checkbox" id="pv-enabled" ${p.enabled !== false ? 'checked' : ''}/> 启用该模型</label>
          <label class="check"><input type="checkbox" id="pv-vision" ${((p.capabilities || []).includes('vision')) ? 'checked' : ''}/> 支持图片/视频识别</label>
        </div>
      </div>
      <div class="field"><label>音频转写模型（可选）</label><input id="pv-trans" value="${esc(p.transcriptionModel || '')}" placeholder="whisper-1" /></div>
    </div>
    <div class="row" style="margin-top:10px">
      <button class="btn small primary" data-act="provider-save" data-args='${esc(JSON.stringify({ index: S.providerEditing }))}'>保存</button>
      <button class="btn small" data-act="provider-cancel">取消</button>
    </div>
  </div>`
}
async function refreshBasePreview() {
const input = document.getElementById('pv-base')
const box = document.getElementById('pv-base-preview')
if (!input || !box) return
const value = input.value.trim()
if (!value) { box.textContent = ''; box.className = 'muted'; return }
try {
const result = await api.ai.normalizeBaseUrl(value)
if (result?.ok) {
box.textContent = `实际请求地址：${result.baseUrl}/chat/completions`
box.className = 'muted ok'
} else {
box.textContent = result?.message || '接口地址格式不正确'
box.className = 'muted err'
}
} catch {
box.textContent = ''
box.className = 'muted'
}
}
function queueBasePreview() {
clearTimeout(S.basePreviewTimer)
S.basePreviewTimer = setTimeout(() => { refreshBasePreview() }, 250)
}
function applyModelOptions(list) {
const dl = document.getElementById('pv-model-list')
if (dl) dl.innerHTML = (list || []).map((m) => `<option value="${esc(m)}"></option>`).join('')
}
function setModelStatus(text, kind = '') {
const box = document.getElementById('pv-model-status')
if (!box) return
box.textContent = text || ''
box.className = kind ? `muted ${kind}` : 'muted'
}
function settingsLockBannerHtml() {
const snap = computeGlobalStateSnapshot(S.data)
const s = snap.stateSet
const b = snap.budget
const notes = []
let cls = 'is-locked'
if (s.global_safety_breaker) {
cls = 'is-tripped'
notes.push('全局总停/安全熔断已激活（自动化与部分设置受控）')
}
if (s.cost_budget_100) {
if (cls !== 'is-tripped') cls = 'is-budget-halt'
notes.push(`钱闸已达 100% 触顶（$${b.spentUsd.toFixed(2)}/$${b.dailyBudgetUsd.toFixed(2)}），已锁定全面模式并降格 M4`)
} else if (s.cost_budget_80) {
if (cls === 'is-locked') cls = 'is-budget-warn'
notes.push(`钱闸已达 80% 预警（${b.moneyPct}%），高消耗「全面」模式已锁定为经济模式`)
}
if (s.quota_passive_capped) {
if (cls === 'is-locked') cls = 'is-budget-halt'
notes.push(`被动回复条数已触顶（${b.todayReplies}/${b.dailyLimit}），已停自动外发仅留草稿`)
}
if (s.proactive_locked) {
if (cls === 'is-locked') cls = 'is-budget-warn'
notes.push('主动搭话模块处于连续失败/质量保险丝锁死态，需人工确认解除')
}
if (s.memory_disabled) {
notes.push('长期记忆已关闭（仅展示历史存量）')
}
if (s.tier_locked) {
notes.push(`存在已锁定的关系/档位（${snap.lockedTierContacts.length || 1} 项）`)
}
if (!notes.length) return ''
return `<div class="global-banner ${cls}" style="border-radius:10px;margin-bottom:10px">🔒 ${esc(notes.join('；'))}</div>`
}
function settingsModeControlsHtml() {
const st = S.data.settings || {}
const snap = computeGlobalStateSnapshot(S.data)
const b = snap.budget
const defaultMode = st.defaultReplyMode === 'full' ? 'full' : 'economy'
const budgetLocked = b.budgetLevel >= 80 || Boolean(snap.stateSet.global_safety_breaker)
const lockLabel = b.budgetLevel >= 100
? '🔒 100% 降格 M4'
: (b.budgetLevel >= 80 ? '🔒 80% 预算强制经济' : (snap.stateSet.global_safety_breaker ? '🔒 全局总停锁定' : ''))
return `
    <div class="g-row">
      <div>
        <div class="row" style="gap:6px">
          <span>全局默认回复模式</span>
          ${lockLabel ? `<span class="pill is-locked">${esc(lockLabel)}</span>` : ''}
        </div>
        <div class="muted">联系人无 override 且未指定档位时生效；经济：最多 4 图 / 记忆 0.5x / 关连发尾巴</div>
      </div>
      <span class="spacer"></span>
      <div class="seg">
        <button class="seg-btn ${defaultMode === 'economy' ? 'active' : ''}" data-act="set-global-mode" data-args='{"mode":"economy"}'>经济</button>
        <button class="seg-btn ${defaultMode === 'full' ? 'active' : ''}" data-act="set-global-mode" data-args='{"mode":"full"}' ${budgetLocked ? 'disabled' : ''}>全面</button>
      </div>
    </div>
    <div class="g-row compact">
      <span class="muted">当前真实账本水位（日线 $${b.dailyBudgetUsd.toFixed(2)} · 月硬墙 $${b.monthlyBudgetUsd.toFixed(0)}）</span>
      <span class="spacer"></span>
      <span class="pill ${b.budgetLevel >= 100 ? 'is-budget-halt' : b.budgetLevel >= 80 ? 'is-budget-warn' : 'is-ok'} tnum">今日 $${b.spentUsd.toFixed(2)}/${b.dailyBudgetUsd.toFixed(2)} · ${b.moneyPct}% | 本月 $${b.monthUsd.toFixed(2)}/${b.monthlyBudgetUsd.toFixed(0)}</span>
    </div>`
}
function settingsQuotaStatusHtml() {
const b = computeBudgetSnapshot(S.data)
if (b.todayReplies >= b.dailyLimit) {
return `<span class="pill is-budget-halt tnum">🔒 已触顶 ${b.todayReplies}/${b.dailyLimit}（停自动外发仅留草稿）</span>`
}
if (b.passiveWarn80) {
return `<span class="pill is-budget-warn tnum">▲ 80% 预警 ${b.todayReplies}/${b.dailyLimit}</span>`
}
return `<span class="pill is-ok tnum">正常 ${b.todayReplies}/${b.dailyLimit}</span>`
}
function settingsMemoryStatusHtml() {
const memOn = S.data.settings?.longTermMemory !== false
return memOn
? '<span class="pill is-ok">● 运行中</span>'
: '<span class="pill is-locked">🔒 长期记忆已关闭</span>'
}
function settingsProactiveCardHtml() {
const st = S.data.settings || {}
const pro = st.proactive || {}
const engine = S.data.proactiveEngine || {}
const b = computeBudgetSnapshot(S.data)
const enabled = Boolean(pro.enabled)
const dailyCap = Math.min(3, Math.max(1, Number(pro.dailyCap) || 3))
const quietStart = pro.quietStart || '22:30'
const quietEnd = pro.quietEnd || '08:30'
const cooldownDays = Number(pro.cooldownDays) || 7
const minRounds = Number(pro.minRounds) || 3
const windowMinH = Number(pro.windowMinHours) || 12
const windowMaxD = Number(pro.windowMaxDays) || 7
const locked = Boolean(st.proactiveLocked || engine.locked)
const lockReason = String(st.proactiveLockReason || engine.lockReason || '')
const failures = Number(engine.consecutiveFailures || 0)
const capped = b.proactiveToday >= dailyCap
return `
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:10px">
      <div class="g-row">
        <div>
          <div class="row" style="gap:6px">
            <strong>主动搭话总开关</strong>
            <span class="pill is-locked">第一期只提醒、永不自动发</span>
          </div>
          <div class="muted">默认关闭；仅生成提醒型草稿推入草稿箱，由人工复制粘贴发送</div>
        </div>
        <span class="spacer"></span>
        <span class="muted">${enabled ? '已开启' : '已关闭'}</span>
        <button class="switch safe ${enabled ? 'on' : ''}" id="settings-proactive-switch" data-act="toggle-proactive-enabled" title="开启或关闭主动搭话"></button>
      </div>
      <div class="g-row">
        <div>
          <div>每日上限（只读）</div>
          <div class="muted">受引擎硬顶约束（dailyCap = ${dailyCap} 条/天，点忽略不退额度）</div>
        </div>
        <span class="spacer"></span>
        <span class="pill ${capped ? 'is-budget-warn' : ''} tnum">今日已用 ${b.proactiveToday} / ${dailyCap}</span>
      </div>
      <div class="g-row">
        <div>
          <div>静默时段（只读）</div>
          <div class="muted">静默窗内不推送搭话草稿，顺延至次日窗口恢复后触发</div>
        </div>
        <span class="spacer"></span>
        <span class="pill tnum">${esc(quietStart)} – ${esc(quietEnd)}</span>
      </div>
      <div class="g-row">
        <div>
          <div>冷却与门控规则（只读）</div>
          <div class="muted">双向对话 ≥ ${minRounds} 轮 · 窗口 ${windowMinH}h–${windowMaxD}d · 同联系人 ${cooldownDays} 天冷却 · 忽略钩子 30 天抑制（连 3 次降频）</div>
        </div>
        <span class="spacer"></span>
        <span class="pill is-locked">引擎强制</span>
      </div>
      <div class="g-row">
        <div>
          <div class="row" style="gap:6px">
            <span>模块锁定状态</span>
            ${locked
? `<span class="pill is-tripped">🔒 已锁死${lockReason ? ` · ${esc(lockReason)}` : ''}（连续失败 ${failures} 次）</span>`
: '<span class="pill is-ok">● 正常未锁</span>'}
          </div>
          <div class="muted">${locked ? '连续失败或质量保险丝触发锁死，请排查后手动确认解锁' : '无异常锁定；仅在触发锁死后允许点击右侧按钮解除'}</div>
        </div>
        <span class="spacer"></span>
        <button class="btn small ${locked ? 'primary' : ''}" id="settings-proactive-unlock-btn" data-act="unlock-proactive" ${locked ? '' : 'disabled'}>确认并解除锁死</button>
      </div>
      <div class="g-row">
        <div>
          <div>二期自动发送</div>
          <div class="muted">需第一期积累足够人工审核样本与零编造记录后方可立项解锁</div>
        </div>
        <span class="spacer"></span>
        <span class="pill is-locked">🔒 二期自动发送未解锁（灰标锁定）</span>
      </div>
    </div>`
}
function settingsView() {
const st = S.data.settings || {}
const accounts = S.accounts.accounts || []
return `
    <div id="settings-lock-banner">${settingsLockBannerHtml()}</div>
    <div class="section-hd">模型（已并入设置）</div>
    ${providerForm()}
    <div class="panel">
      <div class="row" style="margin-bottom:8px">
        <strong>模型接口列表（多账号共享，按顺序故障转移）</strong>
        <span class="spacer"></span>
        <label class="check"><input type="checkbox" data-path="settings.failoverEnabled" ${st.failoverEnabled !== false ? 'checked' : ''}/> 故障转移</label>
        <button class="btn small primary" data-act="provider-new">添加模型</button>
      </div>
      <div id="providers-list">${providersList()}</div>
    </div>

    <div class="section-hd">通用与外观</div>
    <div class="panel">
      <div class="grid3">
        <div class="field"><label>主题外观</label><select data-path="appearance.theme">
          ${[['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']].map(([v, t]) => `<option value="${v}" ${(S.data.appearance.theme || 'auto') === v ? 'selected' : ''}>${t}</option>`).join('')}
        </select></div>
        <div class="field"><label>默认语气</label><input data-path="appearance.defaultTone" value="${esc(S.data.appearance.defaultTone || '')}" placeholder="留空自动跟随语境" /></div>
        <div class="field"><label>开机自启</label><select data-path="settings.launchOnStartup">
          <option value="off" ${!st.launchOnStartup ? 'selected' : ''}>关闭</option><option value="on" ${st.launchOnStartup ? 'selected' : ''}>开启</option>
        </select></div>
        <div class="field"><label>静默启动</label><select data-path="settings.startMinimized">
          <option value="off" ${!st.startMinimized ? 'selected' : ''}>关闭（正常弹出主窗口）</option><option value="on" ${st.startMinimized ? 'selected' : ''}>开启（静默最小化到托盘）</option>
        </select></div>
        <div class="field"><label>关闭窗口时</label><select data-path="settings.minimizeToTray">
          <option value="on" ${st.minimizeToTray !== false ? 'selected' : ''}>最小化到托盘</option><option value="off" ${st.minimizeToTray === false ? 'selected' : ''}>退出程序</option>
        </select></div>
      </div>
    </div>

    <div class="section-hd">回复行为与双模式预算</div>
    <div class="panel">
      <div class="g-list" id="settings-mode-controls" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:10px">
        ${settingsModeControlsHtml()}
      </div>
      <div class="grid3">
        <div class="field"><label>每日回复上限 <span id="settings-quota-status">${settingsQuotaStatusHtml()}</span></label><input data-path="automation.dailyLimit" value="${esc(S.data.automation.dailyLimit ?? 30)}" /></div>
        <div class="field"><label>单联系人每日上限</label><input data-path="automation.maxPerContactDaily" value="${esc(S.data.automation.maxPerContactDaily ?? 25)}" /></div>
        <div class="field"><label>日预算口径（美元）</label><input data-path="settings.dailyBudgetUsd" value="${esc(st.dailyBudgetUsd ?? 0.2)}" /></div>
        <div class="field"><label>第二条消息（连发）</label><select data-path="settings.twoMessageChance">
          <option value="0" ${Number(st.twoMessageChance) === 0 ? 'selected' : ''}>关闭</option>
          <option value="0.35" ${Math.abs(Number(st.twoMessageChance ?? 0.35) - 0.35) < 0.01 ? 'selected' : ''}>偶尔（35%）</option>
          <option value="0.6" ${Math.abs(Number(st.twoMessageChance) - 0.6) < 0.01 ? 'selected' : ''}>经常（60%）</option>
        </select></div>
        <div class="field"><label>轮询间隔（秒）</label><input data-path="settings.refreshInterval" value="${esc(st.refreshInterval || '5')}" /></div>
        <div class="field"><label>AI 回复先拟草稿</label><select data-path="settings.aiReplyDraftOnly">
          <option value="off" ${!st.aiReplyDraftOnly ? 'selected' : ''}>关闭（自动发送）</option><option value="on" ${st.aiReplyDraftOnly ? 'selected' : ''}>开启（去草稿页确认）</option>
        </select></div>
        <div class="field"><label>消息标注 AI 模型</label><select data-path="settings.showAiModelLabel">
          <option value="on" ${st.showAiModelLabel !== false ? 'selected' : ''}>显示【AI·模型】前缀</option><option value="off" ${st.showAiModelLabel === false ? 'selected' : ''}>不显示</option>
        </select></div>
        <div class="field"><label>低落情绪同频测试</label><select data-path="settings.moodLowTest.enabled">
          <option value="on" ${st.moodLowTest?.enabled !== false ? 'selected' : ''}>开启（轻度低落回应）</option><option value="off" ${st.moodLowTest?.enabled === false ? 'selected' : ''}>关闭（保持基线）</option>
        </select></div>
        <div class="field"><label>话题冷暖试点（v1.3）</label><select data-path="settings.topicWarmth.enabled">
          <option value="on" ${st.topicWarmth?.enabled !== false ? 'selected' : ''}>开启（仅试点联系人）</option><option value="off" ${st.topicWarmth?.enabled === false ? 'selected' : ''}>关闭（保持基线）</option>
        </select></div>
        <div class="field"><label>免打扰时段</label><select data-path="settings.quietHours">
          <option value="off" ${!st.quietHours ? 'selected' : ''}>关闭</option><option value="on" ${st.quietHours ? 'selected' : ''}>开启</option>
        </select></div>
        <div class="field"><label>免打扰开始</label><input data-path="settings.quietStart" value="${esc(st.quietStart || '23:00')}" /></div>
        <div class="field"><label>免打扰结束</label><input data-path="settings.quietEnd" value="${esc(st.quietEnd || '07:00')}" /></div>
      </div>
    </div>

    <div class="section-hd">主动搭话</div>
    <div class="panel" id="settings-proactive-card">
      ${settingsProactiveCardHtml()}
    </div>

    <div class="section-hd">媒体识别</div>
    <div class="panel">
      <div class="grid3">
        <div class="field"><label>视频回复</label><select data-path="settings.videoReplyEnabled">
          <option value="on" ${st.videoReplyEnabled !== false ? 'selected' : ''}>开启</option><option value="off" ${st.videoReplyEnabled === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>识别模式</label><select data-path="settings.videoRecognitionMode">
          <option value="smart" ${st.videoRecognitionMode !== 'comments' && st.videoRecognitionMode !== 'lite' ? 'selected' : ''}>智能（先理解再回复）</option>
          <option value="comments" ${st.videoRecognitionMode === 'comments' ? 'selected' : ''}>轻量（仅文案与评论）</option>
          <option value="lite" ${st.videoRecognitionMode === 'lite' ? 'selected' : ''}>极简（仅文字）</option>
        </select></div>
      </div>
    </div>

    <div class="section-hd">记忆、日志与通知</div>
    <div class="panel">
      <div class="grid3">
        <div class="field"><label>长期记忆 <span id="settings-memory-status">${settingsMemoryStatusHtml()}</span></label><select data-path="settings.longTermMemory">
          <option value="on" ${st.longTermMemory !== false ? 'selected' : ''}>开启（自动提炼对方信息）</option><option value="off" ${st.longTermMemory === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>自动学习新联系人</label><select data-path="settings.autoLearnContacts">
          <option value="on" ${st.autoLearnContacts !== false ? 'selected' : ''}>开启</option><option value="off" ${st.autoLearnContacts === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>日志保留（天）</label><input data-path="settings.logRetention" value="${esc(st.logRetention || '30')}" /></div>
        <div class="field"><label>写入运行记录</label><select data-path="settings.saveLogs">
          <option value="on" ${st.saveLogs !== false ? 'selected' : ''}>开启</option><option value="off" ${st.saveLogs === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>桌面通知</label><select data-path="settings.desktopNotifications">
          <option value="on" ${st.desktopNotifications !== false ? 'selected' : ''}>开启</option><option value="off" ${st.desktopNotifications === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>失败时通知</label><select data-path="settings.notifyOnFailure">
          <option value="on" ${st.notifyOnFailure !== false ? 'selected' : ''}>开启</option><option value="off" ${st.notifyOnFailure === false ? 'selected' : ''}>关闭</option>
        </select></div>
      </div>
    </div>

    <div class="section-hd">账号管理与关于</div>
    <div class="panel">
      <div class="row" style="margin-bottom:8px">
        <button class="btn small" data-act="account-add">添加账号</button>
        <span class="spacer"></span>
        <span class="muted">抖音回复助手 v${esc(S.info?.version || '')}</span>
        <button class="btn small" data-act="check-update">检查更新</button>
      </div>
      <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
        ${accounts.map((a) => `
          <div class="g-row">
            <strong>${esc(a.name)}</strong>
            <span class="pill tnum">${a.contacts || 0} 位联系人</span>
            ${S.accounts.active === a.id ? '<span class="pill is-ok">当前</span>' : ''}
            <span class="spacer"></span>
            ${S.accounts.active !== a.id ? `<button class="btn small" data-act="account-switch" data-args='${esc(JSON.stringify({ id: a.id }))}'>切换</button>` : ''}
            <button class="btn small" data-act="account-rename" data-args='${esc(JSON.stringify({ id: a.id, name: a.name }))}'>重命名</button>
            <button class="btn small" data-act="account-logout" data-args='${esc(JSON.stringify({ id: a.id }))}'>退出登录</button>
            <button class="btn small danger" data-act="account-wipe" data-args='${esc(JSON.stringify({ id: a.id }))}'>删除</button>
          </div>`).join('')}
      </div>
    </div>`
}

function render() {
if (!S.data) return
applyTheme()
captureFocusState()
captureScrolls()
const views = {
overview: overviewView,
chat: chatView,
drafts: draftsView,
tasks: tasksView,
train: trainView,
logs: logsView,
settings: settingsView,
}
const bp = getResponsiveBreakpoint()
document.getElementById('app').innerHTML = `
    <div class="layout bp-${bp.tier}">
      ${railHtml()}
      <div class="main">
        ${topbarHtml()}
        <div class="view${S.section === 'chat' ? ' is-chat' : ''}">${views[S.section] ? views[S.section]() : overviewView()}</div>
      </div>
    </div>`
restoreScrolls()
restoreFocusState()
if (document.getElementById('pv-base')) refreshBasePreview()
}
function refreshDynamic() {
if (!S.data) return
applyTheme()
const snap = computeGlobalStateSnapshot(S.data)
patchSlot('topbar-account', topbarAccountHtml())
patchSlot('topbar-status', topbarStatusHtml())
patchSlot('topbar-budget', topbarBudgetHtml())
patchSlot('topbar-mode', topbarModeHtml())
patchSlot('topbar-pause-btn', topbarPauseHtml())
patchSlot('topbar-theme', topbarThemeHtml())
patchSlot('global-banner', globalBannerHtml())
const draftInfo = UiHelpers.summarizeDraftBadge(S.data.pendingDrafts || [])
const sig = `${draftInfo.total}:${draftInfo.tone}`
if (sig !== S.lastDraftsSig) {
S.lastDraftsSig = sig
const badgeEl = document.getElementById('rail-badge-drafts')
if (badgeEl) badgeEl.outerHTML = railBadgeHtml()
const railDraftBtn = document.querySelector('.rail-item[data-args*="drafts"]')
if (railDraftBtn) railDraftBtn.title = draftInfo.title
}
const ovSig = `${snap.alertCount}:${snap.primaryStatus.cls}`
if (ovSig !== S.lastOverviewSig) {
S.lastOverviewSig = ovSig
const ovBadge = document.getElementById('rail-badge-overview')
if (ovBadge) ovBadge.outerHTML = railOverviewBadgeHtml()
}
const ldSig = `${snap.lockDot.visible}:${snap.lockDot.tone}:${snap.lockDot.title}`
if (ldSig !== S.lastLockDotSig) {
S.lastLockDotSig = ldSig
const dotEl = document.getElementById('rail-lock-dot')
if (dotEl) dotEl.outerHTML = railLockDotHtml()
}
if (S.section === 'overview') {
patchSlot('ov-health-card', ovHealthCardHtml())
patchSlot('ov-budget-card', ovBudgetCardHtml())
patchSlot('ov-todos', ovTodosHtml())
patchSlot('ov-schedule-card', ovScheduleCardHtml())
patchSlot('ov-feed', ovFeedHtml())
} else if (S.section === 'chat') {
const searchEl = document.getElementById('contact-search')
if (searchEl) S.contactSearch = searchEl.value
patchContainer('contact-list-scroll', contactListItems())
const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
const moreMenu = document.getElementById('chat-more-menu')
if (!moreMenu || !moreMenu.open) patchSlot('chat-header-status', chatHeaderStatusHtml(contact))
patchChatStreamIncremental(contact)
patchSlot('chat-composer-status', chatComposerStatusHtml(contact))
patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
const mem = getContactMemorySync(contact)
const tripped = Boolean(mem?.emotionBreaker?.active || contact?.profile?.handoff)
const blocked = Boolean(mem?.relationship_tier === 'blocked' || (contact && (S.data.automation.blacklist || []).includes(contact.name)))
const globalPaused = Boolean(snap.stateSet.global_safety_breaker)
const sendBtn = document.getElementById('chat-send-btn')
if (sendBtn) sendBtn.disabled = !contact || blocked || globalPaused
const aiBtn = document.getElementById('chat-ai-draft-btn')
if (aiBtn) aiBtn.disabled = !contact || tripped || blocked || globalPaused || !(S.data.providers || []).length
const hint = document.getElementById('manual-hint')
if (hint && contact) hint.textContent = formatLatestPreviewHint(contact)
syncResponsiveDomClasses()
} else if (S.section === 'drafts') {
patchSlot('drafts-tabs-header', draftsTabsHeaderHtml())
patchSlot('drafts-proactive-shell', draftsProactiveShellHtml())
patchDraftsIncremental()
} else if (S.section === 'tasks') {
patchSlot('tasks-spark-list', tasksSparkListHtml())
patchSlot('tasks-queue-logs', tasksQueueLogsHtml())
} else if (S.section === 'logs') {
patchContainer('logs-list', logsList())
} else if (S.section === 'settings') {
patchSlot('settings-lock-banner', settingsLockBannerHtml())
patchSlot('settings-mode-controls', settingsModeControlsHtml())
patchSlot('settings-quota-status', settingsQuotaStatusHtml())
patchSlot('settings-memory-status', settingsMemoryStatusHtml())
patchSlot('settings-proactive-card', settingsProactiveCardHtml())
patchContainer('providers-list', providersList())
}
}
async function loadAll() {
try {
const [info, accounts, state] = await Promise.all([api.getInfo(), api.accounts.list(), api.automation.getState()])
S.info = info
S.accounts = accounts
S.data = state
const status = await api.douyin.getStatus().catch(() => ({ connected: false }))
S.status = status
if (!S.selected && state.contacts?.length) S.selected = state.contacts[0].name
await preloadAllMemories()
S.chatPinnedToBottom = true
render()
if (S.section === 'chat') scrollChatStreamToBottom()
} catch (error) {
document.getElementById('app').innerHTML = `<div class="empty">初始化失败：${esc(error.message)}</div>`
}
}
try {
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
if ((S.data?.appearance?.theme || 'auto') === 'auto') {
applyTheme()
patchSlot('topbar-theme', topbarThemeHtml())
}
})
} catch {}
api.onThemeChanged?.(() => {
if ((S.data?.appearance?.theme || 'auto') === 'auto') {
applyTheme()
patchSlot('topbar-theme', topbarThemeHtml())
}
})
window.addEventListener('focus', () => {
S.ttlStamp = Date.now()
if (S.section === 'chat' && (S.drawerOpen || S.overlayDrawerOpen)) {
const contact = (S.data?.contacts || []).find((c) => c.name === S.selected)
patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
}
})
window.addEventListener('resize', () => {
syncResponsiveDomClasses()
})
setInterval(() => {
S.ttlStamp = Date.now()
if (S.section === 'chat' && (S.drawerOpen || S.overlayDrawerOpen)) {
const contact = (S.data?.contacts || []).find((c) => c.name === S.selected)
patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
}
}, 10 * 60 * 1000)
api.onDouyinEvent((event) => {
if (!S.data || (event.accountId && event.accountId !== S.accounts.active)) return
const { type, payload } = event
if (type === 'contacts' && Array.isArray(payload?.contacts)) S.data.contacts = payload.contacts
else if (type === 'drafts' && Array.isArray(payload?.drafts)) S.data.pendingDrafts = payload.drafts
else if (type === 'log' && payload) S.data.logs = [payload, ...(S.data.logs || [])].slice(0, 150)
else if (type === 'verification') S.status.verification = Boolean(payload?.required)
else if (type === 'budget_updated' && payload?.costLedger) S.data.costLedger = payload.costLedger
else if (type === 'send_recorded' && Array.isArray(payload?.sendHistory)) S.data.sendHistory = payload.sendHistory
else if (type === 'budget_daily_reset') {
if (payload?.state) S.data = payload.state
else {
if (payload?.yesterdaySummary) S.data.yesterdaySummary = payload.yesterdaySummary
if (payload?.logEntry) S.data.logs = [payload.logEntry, ...(S.data.logs || [])].slice(0, 150)
}
} else if ((type === 'state_sync' || type === 'proactive_config' || type === 'proactive_unlocked')) {
if (payload?.state) S.data = payload.state
if (payload?.memoryUpdated?.name && payload?.memoryUpdated?.memory) {
S.memoryByName[payload.memoryUpdated.name] = payload.memoryUpdated.memory
}
}
queueDynamic(300)
})
api.onNavigate?.(async (payload = {}) => {
if (!S.data) return
const section = payload.section || 'overview'
S.section = section
if (section === 'drafts') {
if (payload.tab) S.draftsTab = payload.tab
S.highlightDraftId = payload.draftId ? String(payload.draftId) : null
} else {
S.highlightDraftId = null
}
if (section === 'chat' && payload.contactName) {
S.selected = payload.contactName
if (payload.openDrawer) {
const bp = getResponsiveBreakpoint()
if (bp.drawerMode === 'overlay') S.overlayDrawerOpen = true
else S.drawerOpen = true
}
await loadContactMemory(payload.contactName)
}
render()
if (section === 'drafts' && S.highlightDraftId) {
const card = document.querySelector(`[data-draft-id="${S.highlightDraftId}"]`)
if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' })
setTimeout(() => {
if (S.highlightDraftId) {
S.highlightDraftId = null
document.querySelectorAll('.card.is-highlight').forEach((n) => n.classList.remove('is-highlight'))
}
}, 3000)
} else if (section === 'overview' && payload.scrollBudget) {
document.getElementById('ov-budget-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}
})
api.accounts.onChanged(async () => {
S.accounts = await api.accounts.list()
S.data = await api.automation.getState()
S.memoryByName = {}
S.selected = S.data?.contacts?.[0]?.name || ''
await preloadAllMemories()
render()
})
setInterval(async () => {
const status = await api.douyin.getStatus().catch(() => null)
if (status) { S.status = status; queueDynamic() }
}, 30000)
const ACTIONS = {
nav({ section, tab, scrollBudget }) {
const nextSection = section === 'models' ? 'settings' : section
if (nextSection !== S.section) S.expandedLogGroups = {}
S.section = nextSection
if (nextSection === 'chat') S.chatPinnedToBottom = true
if (tab && S.section === 'drafts') S.draftsTab = tab
render()
if (nextSection === 'chat') scrollChatStreamToBottom()
if (scrollBudget) {
document.getElementById('ov-budget-card')?.scrollIntoView({ block: 'nearest' })
}
},
async 'jump-contact'({ name }) {
S.section = 'chat'
S.selected = name
S.chatPinnedToBottom = true
const bp = getResponsiveBreakpoint()
if (bp.drawerMode === 'overlay') S.overlayDrawerOpen = true
else S.drawerOpen = true
S.ttlStamp = Date.now()
await loadContactMemory(name)
render()
scrollChatStreamToBottom()
},
async 'jump-first-tripped'() {
const tripped = getTrippedContacts(S.data)
if (tripped.length) await ACTIONS['jump-contact']({ name: tripped[0].name })
},
async 'select-contact'({ name }) {
S.selected = name
S.chatPinnedToBottom = true
S.ttlStamp = Date.now()
await loadContactMemory(name)
render()
scrollChatStreamToBottom()
},
'chat-filter'({ filter }) {
S.chatFilter = filter === 'contact' || filter === 'me' ? filter : 'all'
S.chatPinnedToBottom = true
render()
scrollChatStreamToBottom()
},
'jump-last-contact'() {
const stream = document.getElementById('chat-stream')
if (!stream) return
const incoming = [...stream.querySelectorAll('.msg-bubble.in')]
if (!incoming.length) return
const target = incoming[incoming.length - 1]
S.chatPinnedToBottom = false
target.scrollIntoView({ behavior: 'smooth', block: 'center' })
},
async 'cycle-theme'() {
const order = ['auto', 'light', 'dark']
const cur = S.data?.appearance?.theme || 'auto'
const next = order[(order.indexOf(cur) + 1) % order.length]
await saveState({ appearance: { ...(S.data.appearance || {}), theme: next } }, true)
render()
},
async 'toggle-auto'() {
await saveState({ automation: { ...S.data.automation, autoReply: !S.data.automation.autoReply } })
},
async 'toggle-pause-global'() {
await saveState({ automation: { ...S.data.automation, paused: !S.data.automation.paused } }, true)
showNotice(S.data.automation.paused ? '已触发全局暂停' : '已恢复自动回复')
},
async 'set-global-mode'({ mode }) {
const next = mode === 'full' ? 'full' : 'economy'
await saveState({ settings: { defaultReplyMode: next } })
},
async 'open-login'() {
await api.douyin.openLogin()
showNotice('登录窗口已打开')
},
async 'sync-contacts'(args, btn) {
await run(btn, async () => {
await api.douyin.syncContacts()
showNotice('联系人已同步')
})
},
async 'toggle-contact-ai'({ name }) {
const list = new Set(S.data.automation.aiDisabledContacts || [])
list.has(name) ? list.delete(name) : list.add(name)
await saveState({ automation: { ...S.data.automation, aiDisabledContacts: [...list] } })
render()
},
async 'toggle-contact-black'({ name }) {
const list = new Set(S.data.automation.blacklist || [])
list.has(name) ? list.delete(name) : list.add(name)
await saveState({ automation: { ...S.data.automation, blacklist: [...list] } })
render()
},
async 'spark-task-add'() {
const name = String(document.getElementById('spark-task-name')?.value || '').trim()
const time = String(document.getElementById('spark-task-time')?.value || '09:00').trim()
const freq = document.getElementById('spark-task-freq')?.value === 'everyOtherDay' ? 'everyOtherDay' : 'daily'
if (!name) throw new Error('请选择联系人')
if (!/^\d{2}:\d{2}$/.test(time)) throw new Error('请选择有效时间（HH:MM）')
const cur = Array.isArray(S.data.automation?.sparkTasks) ? S.data.automation.sparkTasks : []
const task = {
id: `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
name,
time,
freq,
enabled: true,
lastSentDate: '',
}
await saveState({ automation: { ...S.data.automation, sparkTasks: [...cur, task] } }, true)
showNotice(`已添加 ${name} 的续火花任务`)
},
async 'spark-task-toggle'({ id }) {
const cur = Array.isArray(S.data.automation?.sparkTasks) ? S.data.automation.sparkTasks : []
const next = cur.map((t) => (t && t.id === id ? { ...t, enabled: !t.enabled } : t))
await saveState({ automation: { ...S.data.automation, sparkTasks: next } }, true)
},
async 'spark-task-delete'({ id }) {
const cur = Array.isArray(S.data.automation?.sparkTasks) ? S.data.automation.sparkTasks : []
const next = cur.filter((t) => t && t.id !== id)
await saveState({ automation: { ...S.data.automation, sparkTasks: next } }, true)
showNotice('已删除续火花任务')
},
'toggle-profile-edit'() { S.profileEditing = !S.profileEditing; render() },
'toggle-drawer'() {
const bp = getResponsiveBreakpoint()
if (bp.drawerMode === 'overlay') {
S.overlayDrawerOpen = !S.overlayDrawerOpen
if (S.overlayDrawerOpen) S.ttlStamp = Date.now()
} else {
S.drawerOpen = !S.drawerOpen
if (S.drawerOpen) S.ttlStamp = Date.now()
}
syncResponsiveDomClasses()
},
'close-drawer'() {
const bp = getResponsiveBreakpoint()
if (bp.drawerMode === 'overlay') S.overlayDrawerOpen = false
else S.drawerOpen = false
syncResponsiveDomClasses()
},
'memory-tab'({ tab }) {
S.memoryTab = tab
const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
},
'toggle-quote'({ key }) {
S.expandedQuotes[key] = !S.expandedQuotes[key]
const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
},
async 'release-breaker'({ name }, btn) {
await run(btn, async () => {
const res = await api.memory.releaseBreaker(name, true)
if (!res?.ok) throw new Error(res?.error || '解除熔断失败')
if (res.memory) S.memoryByName[name] = res.memory
if (res.state) S.data = res.state
showNotice(`已解除 ${name} 的情绪熔断`)
render()
})
},
async 'set-contact-tier'({ name, tier }) {
const res = await api.memory.setTier(name, tier)
if (!res?.ok) throw new Error(res?.error || '设置档位失败')
if (res.memory) S.memoryByName[name] = res.memory
if (res.state) S.data = res.state
showNotice(`已设 ${name} 为${TIER_LABELS[tier] || tier}`)
render()
},
async 'toggle-tier-lock'({ name, locked }) {
const res = await api.memory.lockTier(name, locked)
if (!res?.ok) throw new Error(res?.error || '锁定切换失败')
if (res.memory) S.memoryByName[name] = res.memory
if (res.state) S.data = res.state
showNotice(locked ? '已锁定关系档位' : '已解锁关系档位')
render()
},
async 'confirm-tier-suggestion'({ name, tier }) {
await ACTIONS['set-contact-tier']({ name, tier })
},
async 'dismiss-tier-suggestion'({ name }) {
const res = await api.memory.dismissSuggestion(name)
if (res?.memory) S.memoryByName[name] = res.memory
render()
},
async 'set-contact-mode'({ name, mode }) {
const contacts = (S.data.contacts || []).map((c) => {
if (c.name !== name) return c
const profile = { ...(c.profile || {}) }
if (mode === 'economy' || mode === 'full') profile.modeOverride = mode
else delete profile.modeOverride
return { ...c, profile }
})
await saveState({ contacts }, true)
showNotice(`已设置 ${name} 模式为：${mode === 'full' ? '全面' : mode === 'economy' ? '经济' : '跟随档位'}`)
render()
},
async 'delete-memory-item'({ name, listName, index, text }) {
const res = await api.memory.deleteFact(name, listName, index, text)
if (!res?.ok) throw new Error(res?.error || '删除失败')
if (res.memory) S.memoryByName[name] = res.memory
if (res.state) S.data = res.state
showNotice('已删除该条记忆')
const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
},
async 'clear-contact-memory'({ name }) {
if (!confirm(`确定清空 ${name} 的全部记忆抽屉数据？`)) return
const res = await api.memory.clear(name)
if (res?.memory) S.memoryByName[name] = res.memory
if (res?.state) S.data = res.state
showNotice('已清空联系人记忆')
render()
},
async 'learn-contact'({ name }, btn) {
await run(btn, async () => {
await api.douyin.learnContact(name)
showNotice(`已学习 ${name} 的聊天记录`)
})
},
async 'clear-learning'({ name }) {
if (!confirm(`确定清除 ${name} 的全部学习数据？`)) return
await api.ai.clearLearning(name)
S.data = await api.automation.getState()
showNotice('学习数据已清除')
render()
},
async 'save-profile'(args, btn) {
await run(btn, async () => {
const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
if (!contact) return
const profile = { ...(contact.profile || {}) }
document.querySelectorAll('[data-cf]').forEach((el) => {
const key = el.dataset.cf
profile[key] = key === 'examples' ? el.value.split('\n').map((v) => v.trim()).filter(Boolean) : el.value.trim()
})
const contacts = (S.data.contacts || []).map((c) => (c.name === S.selected ? { ...c, profile } : c))
await saveState({ contacts }, true)
showNotice('资料已保存')
})
},
async 'manual-send'(args, btn) {
await run(btn, async () => {
const box = document.getElementById('manual-text')
const text = box?.value.trim()
if (!text) throw new Error('内容为空')
await api.douyin.sendMessage(S.selected, text)
delete S.manualDrafts[S.selected]
if (box) box.value = ''
showNotice('已发送')
})
},
async 'ai-draft'(args, btn) {
await run(btn, async () => {
const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
const result = await api.ai.draft({ contact, incoming: contact?.preview || '' })
if (result?.skipped) { showNotice(result.rejected ? 'AI 拒绝生成该回复' : 'AI 判断当前不适合回复', 'err'); return }
if (!result?.text) throw new Error(result?.error || 'AI 没有返回内容')
S.manualDrafts[S.selected] = result.text
const box = document.getElementById('manual-text')
if (box) box.value = result.text
showNotice(`已生成草稿（${result.model} · ${result.effectiveMode === 'full' ? '全面' : '经济'}）`)
})
},
'drafts-tab'({ tab }) { S.draftsTab = tab; render() },
async 'draft-send'({ id }, btn) {
await run(btn, async () => {
const draft = (S.data.pendingDrafts || []).find((d) => String(d.id) === String(id))
if (!draft) return
const text = document.querySelector(`[data-draft-text="${id}"]`)?.value.trim() || draft.text
await api.douyin.sendMessage(draft.name, text)
delete S.draftEdits[String(id)]
await saveState({ pendingDrafts: (S.data.pendingDrafts || []).filter((d) => String(d.id) !== String(id)) }, true)
showNotice('草稿已发送')
render()
})
},
async 'draft-discard'({ id }) {
if (!confirm('丢弃这条草稿？')) return
delete S.draftEdits[String(id)]
await saveState({ pendingDrafts: (S.data.pendingDrafts || []).filter((d) => String(d.id) !== String(id)) }, true)
render()
},
async 'hook-copy'({ id }) {
const draft = (S.data.pendingDrafts || []).find((d) => String(d.id) === String(id))
if (!draft) return
const text = document.querySelector(`[data-draft-text="${id}"]`)?.value ?? S.draftEdits[String(id)] ?? draft.text ?? ''
const res = await api.hooks.saveDraftEdit({ id: draft.id, text, copied: true })
if (res?.state) S.data = res.state
if (api.copyText) await api.copyText(text)
else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text).catch(() => {})
S.copiedDraftIds[id] = 'flash'
refreshDynamic()
showNotice('已复制最新文案，请自行粘贴发送后点「我已发出」')
setTimeout(() => {
if (S.copiedDraftIds[id] === 'flash') {
S.copiedDraftIds[id] = 'done'
refreshDynamic()
}
}, 1500)
},
async 'hook-mark-used'({ id, name }, btn) {
await run(btn, async () => {
const res = await api.hooks.markUsed({ draftId: id, contactName: name })
if (!res?.ok) throw new Error(res?.error || '操作失败')
delete S.draftEdits[String(id)]
if (res.state) S.data = res.state
showNotice(`已记为发出，对 ${name} 触发 7 天搭话冷却`)
render()
})
},
async 'hook-dismiss'({ id, name, hookCategory, hookAnchor, hookText }, btn) {
await run(btn, async () => {
const res = await api.hooks.dismiss({ draftId: id, contactName: name, hookCategory, hookAnchor, hookText })
if (!res?.ok) throw new Error(res?.error || '忽略失败')
delete S.draftEdits[String(id)]
if (res.state) S.data = res.state
showNotice(res.cooldownTriggered ? `已忽略（连续 3 次已自动触发 7 天降频冷却）` : '已忽略该钩子（30 天内不再重复生成）')
render()
})
},
async 'toggle-proactive-enabled'() {
const cur = Boolean(S.data.settings?.proactive?.enabled)
const res = await api.proactive.setEnabled(!cur)
if (!res?.ok) throw new Error(res?.error || '切换失败')
if (res.state) S.data = res.state
showNotice(!cur ? '已开启主动搭话（第一期只提醒、永不自动发）' : '已关闭主动搭话')
refreshDynamic()
},
async 'enable-proactive-now'() {
const res = await api.proactive.setEnabled(true)
if (!res?.ok) throw new Error(res?.error || '开启失败')
if (res.state) S.data = res.state
showNotice('已启用主动搭话（第一期只提醒、永不自动发）')
refreshDynamic()
},
async 'unlock-proactive'() {
const res = await api.proactive.unlock()
if (!res?.ok) throw new Error(res?.error || '解除锁定失败')
if (res.state) S.data = res.state
showNotice('已确认并解除搭话模块锁死')
refreshDynamic()
},
'provider-new'() { S.providerEditing = -1; S.modelOptions = []; S.modelFetchMsg = ''; render() },
'provider-cancel'() { S.providerEditing = null; S.modelOptions = []; S.modelFetchMsg = ''; render() },
'provider-edit'({ index }) { S.providerEditing = index; S.modelOptions = []; S.modelFetchMsg = ''; render() },
async 'provider-fetch-models'(_, btn) {
const baseInput = document.getElementById('pv-base')
if (!baseInput) return
const baseUrl = baseInput.value.trim()
const apiKey = document.getElementById('pv-key')?.value || ''
const index = S.providerEditing
if (!baseUrl) { setModelStatus('请先填写接口地址', 'err'); return }
if (btn) { btn.disabled = true; btn.textContent = '获取中…' }
setModelStatus('正在获取模型列表…')
try {
const result = await api.ai.fetchModels({ baseUrl, apiKey, index: index >= 0 ? index : undefined })
if (result?.ok) {
S.modelOptions = result.models || []
applyModelOptions(S.modelOptions)
S.modelFetchMsg = result.message || `已获取 ${S.modelOptions.length} 个模型`
setModelStatus(`${S.modelFetchMsg}，可下拉选择或手动输入`, 'ok')
} else {
S.modelFetchMsg = result?.message || '获取模型列表失败'
setModelStatus(S.modelFetchMsg, 'err')
}
} catch (error) {
setModelStatus(error?.message || '获取模型列表失败', 'err')
} finally {
if (btn) { btn.disabled = false; btn.textContent = '获取列表' }
}
},
async 'provider-save'({ index }, btn) {
await run(btn, async () => {
const name = document.getElementById('pv-name').value.trim()
const model = document.getElementById('pv-model').value.trim()
const baseUrl = document.getElementById('pv-base').value.trim()
const apiKey = document.getElementById('pv-key').value
if (!name || !model || !baseUrl) throw new Error('名称、模型和接口地址不能为空')
const capabilities = document.getElementById('pv-vision').checked ? ['vision'] : []
const enabled = document.getElementById('pv-enabled') ? document.getElementById('pv-enabled').checked : true
const transcriptionModel = document.getElementById('pv-trans').value.trim()
const result = await api.ai.saveProvider({ index: index >= 0 ? index : undefined, name, model, baseUrl, apiKey, enabled, capabilities, transcriptionModel })
S.data.providers = result.providers
S.providerEditing = null
showNotice('模型已保存')
render()
})
},
async 'provider-test'({ index }, btn) {
await run(btn, async () => {
const result = await api.ai.testProvider(index)
showNotice(result?.ok ? '连接成功' : `测试失败：${result?.message || '未知错误'}`, result?.ok ? 'ok' : 'err')
})
},
async 'provider-primary'({ name }) {
const result = await api.ai.setPrimaryProvider(name)
S.data.providers = result.providers
showNotice(`${name} 已设为主模型`)
render()
},
async 'provider-delete'({ name }) {
if (!confirm(`删除模型 ${name}？`)) return
const result = await api.ai.deleteProvider(name)
S.data.providers = result.providers
render()
},
async 'account-add'() {
if (!confirm('添加一个新账号？添加后请在登录窗口扫码登录。')) return
const result = await api.accounts.add()
S.accounts = { active: result.active, accounts: result.accounts }
S.data = await api.automation.getState()
render()
},
async 'account-switch'({ id }) {
const result = await api.accounts.switch(id)
S.accounts = await api.accounts.list()
S.data = result.state
S.memoryByName = {}
S.selected = S.data?.contacts?.[0]?.name || ''
await preloadAllMemories()
S.chatPinnedToBottom = true
render()
if (S.section === 'chat') scrollChatStreamToBottom()
},
async 'account-rename'({ id, name }) {
const next = await askText('新的账号名称', name)
if (!next || next === name) return
const result = await api.accounts.rename(id, next)
S.accounts = { active: S.accounts.active, accounts: result.accounts }
render()
},
async 'account-logout'({ id }) {
if (!confirm('退出该账号的抖音登录态？')) return
await api.accounts.logout(id)
S.status = await api.douyin.getStatus().catch(() => ({ connected: false }))
showNotice('已退出登录')
refreshDynamic()
},
async 'account-wipe'({ id }) {
if (!confirm('删除该账号的全部数据？此操作不可恢复！')) return
const result = await api.accounts.wipe(id)
S.accounts = { active: result.active, accounts: result.accounts }
S.data = await api.automation.getState()
render()
},
async 'train-new-contact'(args, btn) {
await run(btn, async () => {
const name = await askText('训练对象名称（虚拟联系人，不会真的发消息）', '训练·朋友')
if (!name) return
S.train.name = name
S.train.log = []
S.train.draft = null
await api.ai.trainLearn({ name, relationship: '训练对象' }).catch(() => null)
S.data = await api.automation.getState()
render()
})
},
async 'train-incoming'(args, btn) {
await run(btn, async () => {
const text = document.getElementById('train-incoming')?.value.trim()
if (!text) throw new Error('先输入对方要说的消息')
S.train.log.push({ role: 'contact', text })
S.train.lastIncoming = text
S.train.draft = null
await api.ai.trainLearn({ name: S.train.name, incoming: text })
render()
document.getElementById('train-incoming')?.focus()
})
},
async 'train-draft'(args, btn) {
await run(btn, async () => {
const incoming = S.train.lastIncoming
if (!incoming) throw new Error('先输入对方发的消息')
const contact = (S.data.contacts || []).find((c) => c.name === S.train.name) || { id: S.train.name, name: S.train.name, profile: { relationship: '训练对象' }, learning: { messages: [], facts: [], topicLog: [], mediaLog: [] } }
const result = await api.ai.draft({ contact, incoming })
if (result?.skipped) { showNotice(result.rejected ? 'AI 拒绝生成' : 'AI 没有生成内容', 'err'); return }
if (!result?.text) throw new Error(result?.error || 'AI 没有返回内容')
S.train.draft = result.text
S.train.log.push({ role: 'ai', text: result.text })
render()
})
},
async 'train-learn'(args, btn) {
await run(btn, async () => {
const edited = document.getElementById('train-draft')?.value.trim()
if (!edited) throw new Error('内容为空')
const r = await api.ai.trainLearn({ name: S.train.name, incoming: S.train.lastIncoming, userText: edited })
S.train.log.push({ role: 'me', text: edited, learned: true })
S.train.draft = null
S.data = await api.automation.getState()
render()
showNotice(`已学习 ✓（样例 ${r?.examplesCount ?? '?'} 条）`)
})
},
async 'train-accept'(args, btn) {
await run(btn, async () => {
const draft = document.getElementById('train-draft')?.value.trim()
if (!draft) throw new Error('内容为空')
await api.ai.trainLearn({ name: S.train.name, acceptAiText: draft })
S.train.log.push({ role: 'me', text: draft, learned: false })
S.train.draft = null
render()
showNotice('已采用（语气未学习）')
})
},
async 'train-redraft'(args, btn) {
await run(btn, async () => {
const incoming = S.train.lastIncoming
if (!incoming) throw new Error('先输入对方发的消息')
const contact = (S.data.contacts || []).find((c) => c.name === S.train.name) || { id: S.train.name, name: S.train.name, profile: { relationship: '训练对象' }, learning: { messages: [], facts: [], topicLog: [], mediaLog: [] } }
const result = await api.ai.draft({ contact, incoming })
if (!result?.text) throw new Error(result?.error || 'AI 没有返回内容')
S.train.draft = result.text
S.train.log.push({ role: 'ai', text: result.text })
render()
})
},
async 'check-update'(args, btn) {
await run(btn, async () => {
const result = await api.checkUpdate()
showNotice(result?.hasUpdate ? `发现新版本 ${result.latestVersion}` : '当前已是最新版本')
})
},
'toggle-log-group'({ id }) {
if (!id) return
S.expandedLogGroups[id] = !S.expandedLogGroups[id]
if (S.section === 'logs') patchContainer('logs-list', logsList())
else if (S.section === 'overview') patchSlot('ov-feed', ovFeedHtml())
else if (S.section === 'tasks') patchSlot('tasks-queue-logs', tasksQueueLogsHtml())
},
'logs-load-more'() {
S.logVisibleGroups = (S.logVisibleGroups || 50) + 50
patchContainer('logs-list', logsList())
},
}
function askText(title, defaultValue = '') {
return new Promise((resolve) => {
const overlay = document.createElement('div')
overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:99'
overlay.innerHTML = `<div style="background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:16px;width:360px">
      <div style="margin-bottom:8px;font-weight:600">${esc(title)}</div>
      <input id="asktext-input" style="width:100%;background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:7px 9px" value="${esc(defaultValue)}" />
      <div class="row" style="margin-top:10px;justify-content:flex-end">
        <button class="btn small" id="asktext-cancel">取消</button>
        <button class="btn small primary" id="asktext-ok">确定</button>
      </div>
    </div>`
document.body.appendChild(overlay)
const input = overlay.querySelector('#asktext-input')
input.focus(); input.select()
const close = (value) => { overlay.remove(); resolve(value) }
overlay.querySelector('#asktext-ok').onclick = () => close(input.value.trim())
overlay.querySelector('#asktext-cancel').onclick = () => close(null)
input.addEventListener('keydown', (e) => { if (e.key === 'Enter') close(input.value.trim()); if (e.key === 'Escape') close(null) })
})
}
async function run(btn, fn) {
if (btn) btn.disabled = true
try {
await fn()
} catch (error) {
showNotice(error.message || String(error), 'err')
} finally {
if (btn) btn.disabled = false
}
}
document.addEventListener('click', (event) => {
const openMenu = document.querySelector('details.more-menu[open]')
if (openMenu && (!openMenu.contains(event.target) || event.target.closest('.more-menu-item'))) {
openMenu.open = false
}
const target = event.target.closest('[data-act]')
if (!target || target.disabled) return
const action = ACTIONS[target.dataset.act]
if (!action) return
let args = {}
try { args = target.dataset.args ? JSON.parse(target.dataset.args) : {} } catch { args = {} }
Promise.resolve(action(args, target)).catch((error) => showNotice(error.message || String(error), 'err'))
})
document.addEventListener('scroll', (event) => {
const el = event.target
if (el && el.id === 'chat-stream') {
S.chatPinnedToBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) <= 48
}
}, true)
document.addEventListener('change', async (event) => {
const el = event.target
if (el.matches('[data-act-change="switch-account"]')) {
ACTIONS['account-switch']({ id: el.value })
return
}
if (el.matches('#train-contact')) {
S.train.name = el.value
S.train.log = []
S.train.draft = null
render()
return
}
if (el.matches('#log-type')) { S.logFilter.type = el.value; S.logVisibleGroups = 50; patchContainer('logs-list', logsList()); return }
if (!el.matches('[data-path]')) return
const path = el.dataset.path
let value = el.value
if (el.type === 'checkbox') value = el.checked
else if (el.tagName === 'SELECT') value = value === 'on' ? true : value === 'off' ? false : value
else if (/^\d+(\.\d+)?$/.test(value) && /Chance|Limit|Interval|Minutes|Retention|PerDay|Usd/.test(path)) value = Number(value)
const patch = {}
setPath(patch, path, value)
await saveState(patch)
if (path === 'appearance.theme') render()
})
const draftDebounceTimers = new Map()
document.addEventListener('input', (event) => {
const el = event.target
if (el.matches('#contact-search')) {
S.contactSearch = el.value
patchContainer('contact-list-scroll', contactListItems())
return
}
if (el.matches('#manual-text') && S.selected) {
S.manualDrafts[S.selected] = el.value
return
}
if (el.matches('[data-draft-text]')) {
const id = el.dataset.draftText
S.draftEdits[id] = el.value
if (el.dataset.draftKind === 'proactive' && api.hooks?.saveDraftEdit) {
clearTimeout(draftDebounceTimers.get(id))
draftDebounceTimers.set(id, setTimeout(async () => {
draftDebounceTimers.delete(id)
const res = await api.hooks.saveDraftEdit({ id, text: el.value }).catch(() => null)
if (res?.state) S.data = res.state
}, 400))
}
return
}
if (el.matches('#log-keyword')) {
S.logFilter.keyword = el.value
S.logVisibleGroups = 50
patchContainer('logs-list', logsList())
return
}
if (el.matches('#pv-base')) { queueBasePreview(); return }
})
document.addEventListener('focusout', (event) => {
const el = event.target
if (!el || !el.matches) return
if (el.matches('[data-draft-text][data-draft-kind="proactive"]') && api.hooks?.saveDraftEdit) {
const id = el.dataset.draftText
clearTimeout(draftDebounceTimers.get(id))
draftDebounceTimers.delete(id)
api.hooks.saveDraftEdit({ id, text: el.value }).then((res) => {
if (res?.state) S.data = res.state
}).catch(() => {})
return
}
if (!el.matches('#pv-base, #pv-key')) return
const baseUrl = (document.getElementById('pv-base')?.value || '').trim()
const key = document.getElementById('pv-key')?.value || ''
if (!baseUrl) return
if (!key && !(S.providerEditing >= 0)) return
clearTimeout(modelAutoTimer)
modelAutoTimer = setTimeout(() => { ACTIONS['provider-fetch-models']({}, null) }, 400)
})
let modelAutoTimer = null
loadAll()
