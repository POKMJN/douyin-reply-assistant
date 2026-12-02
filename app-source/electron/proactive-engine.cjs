// 主动触达一期（提醒型）引擎：
// - 纯模块：仅允许依赖 hook-suppression / mode-resolver / node:crypto；
// - 物理隔离：严禁 require automation.cjs，严禁引入任何发送接口、窗口句柄或发信函数引用；
// - 全部 I/O、模型调用与时钟/随机源通过依赖注入完成，保证零网络确定性单测。

const crypto = require('node:crypto')
const {
  DAY_MS,
  computeHookKey,
  isHookDismissed,
  isContactInProactiveCooldown,
} = require('./hook-suppression.cjs')
const { resolveEffectiveMode } = require('./mode-resolver.cjs')

const MAX_DETECTED_HOOKS = 100
const MAX_RECENT_OUTCOMES = 5
const MAX_PENDING_DRAFTS = 50
const VALID_OUTCOMES = new Set(['ok', 'false_positive', 'fabrication'])

const DEFAULT_PROACTIVE_SETTINGS = Object.freeze({
  enabled: false,
  dailyCap: 3,
  quietStart: '22:30',
  quietEnd: '08:30',
  delayMinMinutes: 15,
  delayMaxMinutes: 45,
  cooldownDays: 7,
  minRounds: 3,
  windowMinHours: 12,
  windowMaxDays: 7,
})

function localDateKey(nowMs = Date.now()) {
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now())
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function emptyProactiveEngineState() {
  return {
    triggeredHooks: {},
    detectedHooks: [],
    pending: [],
    daily: { date: '', count: 0 },
    consecutiveFailures: 0,
    locked: false,
    lockReason: '',
    recentOutcomes: [],
    lastScanAt: 0,
  }
}

function normalizeProactiveEngineState(raw = {}) {
  const base = emptyProactiveEngineState()
  if (!raw || typeof raw !== 'object') return base
  const dailyRaw = raw.daily && typeof raw.daily === 'object' ? raw.daily : {}
  return {
    triggeredHooks: raw.triggeredHooks && typeof raw.triggeredHooks === 'object' && !Array.isArray(raw.triggeredHooks)
      ? { ...raw.triggeredHooks }
      : {},
    detectedHooks: Array.isArray(raw.detectedHooks) ? raw.detectedHooks.slice(-MAX_DETECTED_HOOKS) : [],
    pending: Array.isArray(raw.pending) ? [...raw.pending] : [],
    daily: {
      date: String(dailyRaw.date || ''),
      count: Math.max(0, Number(dailyRaw.count) || 0),
    },
    consecutiveFailures: Math.max(0, Number(raw.consecutiveFailures) || 0),
    locked: Boolean(raw.locked),
    lockReason: String(raw.lockReason || ''),
    recentOutcomes: Array.isArray(raw.recentOutcomes) ? raw.recentOutcomes.slice(-MAX_RECENT_OUTCOMES) : [],
    lastScanAt: Math.max(0, Number(raw.lastScanAt) || 0),
  }
}

// ---------------- 系统/模板/占位文本过滤（参考 D08 过滤口径） ----------------

const PLACEHOLDER_ONLY_RE = /^(?:分享\s*\[[^\]]+\]|\[(?:分享[^\]]*|视频|图集|图文|图片|动图|评论|语音|表情|续火花|早上好|早安|晚安|嗨|哈喽|困)\])(?:\s*\[[^\]]+\])*$/
const PLATFORM_TEMPLATE_RE = /(?:不用等.*去多闪互聊|火花当天重燃|\d+\s*天后火花将消失|火花将消失|再连续聊\s*\d+\s*天可恢复|(?:对方|你)?(?:领取|点亮)了?火星|火星已点亮|拍了拍(?:你|我)|开启了?朋友验证|开启了?免打扰|你们已成为好友|以上是打招呼的内容|对方撤回了一条消息|你撤回了一条消息)/i

function isSystemOrTemplateText(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (!t) return true
  if (PLACEHOLDER_ONLY_RE.test(t)) return true
  if (PLATFORM_TEMPLATE_RE.test(t)) return true
  return false
}

// ---------------- 白名单钩子规则表 ----------------

const HOOK_RULES = [
  {
    rule_id: 'plan_then',
    category: 'plan_then',
    pattern: /(?:等我|等咱)[^，。！？!?\n；;]{1,16}?(?:就发你|发给你(?:看)?|给你看|给你|再聊|再说|跟你说|告诉你|找你)|(?:弄完|做完|拍完|忙完|写完|收拾完|下班了|到家了|到了)[^，。！？!?\n；;]{0,14}?(?:就发你|发给你(?:看)?|给你看|给你|再聊|再说|跟你说|告诉你)/,
  },
  {
    rule_id: 'future_send',
    category: 'future_send',
    pattern: /(?:(?:我|咱|咱们)?(?:等会儿?|等下|晚点|过会|过会儿|回头|明天|后天|周末|下班|到家|拍了|拍完|弄完|整理好?|找找|翻出来)(?:就|再)?(?:发你|发给你(?:看)?|发过来|传给你|寄给你)|发给你看)/,
  },
  {
    rule_id: 'future_show',
    category: 'future_show',
    pattern: /(?:(?:明天|到时候|晚点|回头|下次|改天|等会|拍了|拍完|弄好)(?:再)?给你看|让你看看|给你瞧瞧)/,
  },
  {
    rule_id: 'busy_now_return',
    category: 'busy_now_return',
    pattern: /(?:(?:我)?先去忙(?:了|会|一会儿)?|先忙了|去忙了.{0,4}回头|忙完再说|先去干活.{0,6}回头|先去(?:做|弄|处理|开会|上课|上班|吃饭|洗澡|睡觉).{0,8}(?:回头|晚点|等会|再聊|再说))/,
  },
  {
    rule_id: 'defer_chat',
    category: 'defer_chat',
    pattern: /(?:(?:晚点|回头|晚些|等会儿?|过会儿?|得空|有空|忙完|下班|明天|改天|下次)(?:有空|得空)?再(?:聊|说)|晚点(?:有空)?聊|回头(?:再)?聊|有空再聊|得空再聊)/,
  },
]

const QUESTION_SENTENCE_RE = /[?？]\s*$|(?:吗|嘛|行不行|好不好|可不可以|能不能|要不要|对不对|是不是|方便吗|有空吗|行吗)\s*$/
const SECOND_OR_THIRD_PERSON_DIRECTIVE_RE = /^(?:你|您|他|她|让|叫|帮我|给我)|(?:你(?:晚点|回头|明天|等下|先去|先忙|有空)|发给我|发我一下|发我看看|给我发|给我看|等你.{0,8}再)/
const FULFILLED_DELIVERY_RE = /(?:发你了|发过去了|发给你了|给你发过去了|刚发的|刚发过去|看到了吗|收到了吗|发完[了啦]|已发[送过]?)/
// 延后语确定性判据：延后时间词与后续动作词两组必须同时命中才算「带延后语」；单有「回头」而无后续动作词不算。
const DEFERRAL_TIME_RE = /(?:晚点|有空|回头|改天|到时候|明天|过两天|下次)/
const DEFERRAL_ACTION_RE = /(?:再聊|再说|再聚|联系|发你|发给你|给你看|给你发)/

function hasDeferralPhrase(text) {
  const t = String(text || '').trim()
  if (!t) return false
  return DEFERRAL_TIME_RE.test(t) && DEFERRAL_ACTION_RE.test(t)
}

/**
 * 计算双向有效轮次：
 * 轮次定义：一轮 = 对方块（连续 role==='contact'）+ 我方块（连续 role==='me'）各至少一段的完整往返，
 * 先剔除平台推广模板与系统提示，再按 role 块交替合并后取 Math.floor(blocks.length / 2) = min(contactBlocks, meBlocks)。
 */
function countConversationRounds(messages = []) {
  const list = Array.isArray(messages) ? messages : []
  const blocks = []
  for (const m of list) {
    if (!m || (m.role !== 'contact' && m.role !== 'me')) continue
    if (m.role === 'contact' && PLATFORM_TEMPLATE_RE.test(String(m.text || ''))) continue
    const last = blocks[blocks.length - 1]
    if (!last || last.role !== m.role) {
      blocks.push({ role: m.role, items: [m] })
    } else {
      last.items.push(m)
    }
  }
  return Math.floor(blocks.length / 2)
}

/**
 * 提取对方（role === 'contact'）最后一个连续发言块；
 * 若会话最后一条不是对方所发（或无消息），返回空数组。
 */
function extractLastContactBlock(messages = []) {
  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && (m.role === 'contact' || m.role === 'me'))
  if (!list.length) return []
  if (list[list.length - 1].role !== 'contact') return []
  const block = []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].role !== 'contact') break
    block.unshift(list[i])
  }
  return block
}

/**
 * 解析对方最后一条消息时间戳（毫秒）。优先消息自身 at/sentAt/timestamp，
 * 其次联系人级 lastIncomingAt / turn.lastIncomingAt / learning.updatedAt。
 */
function resolveLastContactMessageAt(contact = {}, lastBlock = []) {
  for (let i = lastBlock.length - 1; i >= 0; i -= 1) {
    const m = lastBlock[i]
    const raw = m?.at || m?.sentAt || m?.timestamp
    if (raw !== undefined && raw !== null && raw !== '') {
      const ms = typeof raw === 'number' ? raw : new Date(raw).getTime()
      if (Number.isFinite(ms) && ms > 0) return ms
    }
  }
  const candidates = [
    contact?.lastIncomingAt,
    contact?.turn?.lastIncomingAt,
    contact?.lastMessageAt,
    contact?.turn?.lastMessageAt,
    contact?.learning?.lastIncomingAt,
    contact?.learning?.updatedAt,
  ]
  for (const raw of candidates) {
    if (raw !== undefined && raw !== null && raw !== '') {
      const ms = typeof raw === 'number' ? raw : new Date(raw).getTime()
      if (Number.isFinite(ms) && ms > 0) return ms
    }
  }
  return Number.NaN
}

/**
 * 在对方最后一个连续发言块内检测白名单钩子。
 * 规则：
 * 1) 先过滤系统/模板/占位文本；
 * 2) 问句、第二/三人称指使句不命中；
 * 3) 命中后检查钩子之后任一文本片段是否出现已交付表述（发你了/发过去了/看到了吗/刚发的等），
 *    命中则标 fulfilled=true，不触发但仍留痕。
 */
function detectHookInMessages(messages = [], { contactName = '' } = {}) {
  const lastBlock = extractLastContactBlock(messages)
  if (!lastBlock.length) return null

  const cleanMsgs = lastBlock
    .map((m) => ({ ...m, cleanText: String(m.text || '').replace(/\[[^\]]+\]/g, ' ').replace(/\s+/g, ' ').trim(), rawText: String(m.text || '').trim() }))
    .filter((m) => m.rawText && !isSystemOrTemplateText(m.rawText) && m.cleanText)

  if (!cleanMsgs.length) return null

  let found = null
  let foundMsgIdx = -1
  let foundAfterTail = ''

  for (let i = 0; i < cleanMsgs.length; i += 1) {
    const msg = cleanMsgs[i]
    const sentences = msg.cleanText.split(/[。！？!?\n；;]+/).map((s) => s.trim()).filter(Boolean)
    // 同时保留原始带标点分割以准确判断末尾问号
    const rawSentences = msg.rawText.split(/(?<=[。！？!?\n；;])/).map((s) => s.trim()).filter(Boolean)

    for (let sIdx = 0; sIdx < rawSentences.length; sIdx += 1) {
      const rawSent = rawSentences[sIdx]
      const cleanedSent = rawSent.replace(/\[[^\]]+\]/g, ' ').replace(/[。！？!?\n；;]+$/g, '').replace(/\s+/g, ' ').trim()
      if (!cleanedSent || isSystemOrTemplateText(cleanedSent)) continue
      if (/[?？]\s*$/.test(rawSent) || QUESTION_SENTENCE_RE.test(cleanedSent)) continue

      // 拆成逗号分句再判定，避免整句混入非第一人称问句干扰；对 plan_then 先测整句
      const clauses = cleanedSent.split(/[，,]+/).map((c) => c.trim()).filter(Boolean)
      for (const rule of HOOK_RULES) {
        const targets = rule.rule_id === 'plan_then' ? [cleanedSent, ...clauses] : [...clauses, cleanedSent]
        let matchedPhrase = ''
        for (const t of targets) {
          if (QUESTION_SENTENCE_RE.test(t)) continue
          if (SECOND_OR_THIRD_PERSON_DIRECTIVE_RE.test(t)) continue
          const m = t.match(rule.pattern)
          if (m) {
            matchedPhrase = m[0].trim()
            break
          }
        }
        if (matchedPhrase) {
          const hitOffset = rawSent.indexOf(matchedPhrase)
          const sameSentenceRest = hitOffset >= 0 ? rawSent.slice(hitOffset + matchedPhrase.length) : ''
          const laterInSameMsg = rawSentences.slice(sIdx + 1).join(' ')
          foundAfterTail = `${sameSentenceRest} ${laterInSameMsg}`.trim()
          foundMsgIdx = i
          found = {
            rule_id: rule.rule_id,
            hookCategory: rule.category,
            hookAnchor: matchedPhrase,
            hookText: matchedPhrase,
            sourceMessage: msg.rawText,
          }
          break
        }
      }
      if (found) break
    }
    if (found) break
  }

  if (!found) return null

  const laterMsgsText = cleanMsgs.slice(foundMsgIdx + 1).map((m) => m.rawText).join(' ')
  const afterCorpus = `${foundAfterTail} ${laterMsgsText}`.trim()
  const fulfilled = FULFILLED_DELIVERY_RE.test(afterCorpus)

  const hookKey = contactName
    ? computeHookKey({
        contactName,
        hookCategory: found.hookCategory,
        hookAnchor: found.hookAnchor,
        hookText: found.hookText,
      })
    : ''

  return {
    ...found,
    hookKey,
    fulfilled,
  }
}

// ---------------- 静默窗与延迟计算 ----------------

function parseHHMM(str, fallbackMinutes) {
  const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return fallbackMinutes
  const hh = Math.min(23, Math.max(0, Number(m[1])))
  const mm = Math.min(59, Math.max(0, Number(m[2])))
  return hh * 60 + mm
}

function computeEligibleAt(nowMs, proSettings, rngFn) {
  const d = new Date(nowMs)
  const curMin = d.getHours() * 60 + d.getMinutes()
  const startMin = parseHHMM(proSettings.quietStart || '22:30', 22 * 60 + 30)
  const endMin = parseHHMM(proSettings.quietEnd || '08:30', 8 * 60 + 30)

  const inQuiet = startMin > endMin
    ? (curMin >= startMin || curMin < endMin)
    : (startMin < endMin && curMin >= startMin && curMin < endMin)

  const minDelay = Math.max(0, Number(proSettings.delayMinMinutes ?? 15) || 15)
  const maxDelay = Math.max(minDelay, Number(proSettings.delayMaxMinutes ?? 45) || 45)
  const rawR = Number(typeof rngFn === 'function' ? rngFn() : Math.random())
  const r = Number.isFinite(rawR) ? Math.min(1, Math.max(0, rawR)) : 0.5
  const delayMs = Math.round((minDelay + r * (maxDelay - minDelay)) * 60 * 1000)

  if (!inQuiet) {
    return { inQuiet: false, eligibleAt: nowMs + delayMs, delayMs }
  }

  // 在静默窗内：对齐到本次静默窗结束时间 + 随机延迟
  const endHour = Math.floor(endMin / 60)
  const endMinute = endMin % 60
  const quietEndDate = new Date(nowMs)
  quietEndDate.setHours(endHour, endMinute, 0, 0)
  if (startMin > endMin && curMin >= startMin) {
    // 22:30–23:59 -> 次日 08:30
    quietEndDate.setDate(quietEndDate.getDate() + 1)
  }
  return {
    inQuiet: true,
    eligibleAt: quietEndDate.getTime() + delayMs,
    delayMs,
  }
}

// ---------------- 预算与Blocked判定 ----------------

function computeBudgetLevelFromState(state = {}) {
  const settings = state.settings || {}
  const simulated = Math.max(0, Number(settings.simulatedBudgetLevel || 0) || 0)
  const gateMode = settings.costGateMode === 'shadow' ? 'shadow' : 'enforced'
  if (gateMode === 'shadow') return simulated
  const ledger = state.costLedger || {}
  const todayUsd = Math.max(0, Number(ledger.todayUsd || 0) || 0)
  const monthUsd = Math.max(0, Number(ledger.monthUsd || 0) || 0)
  const monthlyBudget = Math.max(0.01, Number(settings.monthlyBudgetUsd ?? 5) || 5)
  const dailyBudget = Math.max(0.01, Number(settings.dailyBudgetUsd ?? 0.2) || 0.2)
  if (monthUsd >= monthlyBudget || todayUsd >= dailyBudget) return Math.max(100, simulated)
  const pct = Math.round((todayUsd / dailyBudget) * 100)
  return Math.max(pct, simulated)
}

function isContactBlocked(contact = {}, state = {}) {
  const name = String(contact?.name || '').trim()
  if (!name) return true
  if (/^\d+$/.test(name)) return true
  const auto = state.automation || {}
  if (Array.isArray(auto.blacklist) && auto.blacklist.includes(name)) return true
  if (Array.isArray(auto.aiDisabledContacts) && auto.aiDisabledContacts.includes(name)) return true
  if (contact.profile?.handoff === true) return true
  if (contact.profile?.relationshipTier === 'blocked') return true
  if (contact.profile?.emotionBreaker?.active === true) return true
  if (contact.emotionBreaker?.active === true) return true
  if (contact.memory?.relationship_tier === 'blocked') return true
  if (contact.memory?.emotionBreaker?.active === true) return true
  return false
}

// ---------------- 质量保险丝 ----------------

/**
 * 质量保险丝：记录每次人工反馈或系统核验结局（ok / false_positive / fabrication）。
 * 维护最近 5 条窗口；若窗口内 false_positive >= 2 或 fabrication >= 1，立即锁死主动触达。
 */
function recordOutcome(state = {}, outcome, { now = Date.now() } = {}) {
  if (!VALID_OUTCOMES.has(outcome)) {
    throw new Error(`非法 outcome: ${outcome}（仅允许 ok / false_positive / fabrication）`)
  }
  const engine = normalizeProactiveEngineState(state?.proactiveEngine)
  const iso = new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()).toISOString()
  const recentOutcomes = [...engine.recentOutcomes, { outcome, at: iso }].slice(-MAX_RECENT_OUTCOMES)

  let fpCount = 0
  let fabCount = 0
  for (const item of recentOutcomes) {
    const val = typeof item === 'string' ? item : item?.outcome
    if (val === 'false_positive') fpCount += 1
    else if (val === 'fabrication') fabCount += 1
  }

  let locked = engine.locked
  let lockReason = engine.lockReason
  if (fabCount >= 1) {
    locked = true
    lockReason = 'quality_fuse_fabrication'
  } else if (fpCount >= 2) {
    locked = true
    lockReason = 'quality_fuse_false_positive_2_of_5'
  }

  const nextEngine = {
    ...engine,
    recentOutcomes,
    locked,
    lockReason,
  }

  const patch = { proactiveEngine: nextEngine }
  if (locked) {
    patch.settings = {
      ...(state?.settings || {}),
      proactiveLocked: true,
      proactiveLockReason: lockReason,
    }
  }

  return {
    locked,
    lockReason,
    recentOutcomes,
    fpCount,
    fabCount,
    patch,
  }
}

// ---------------- 否决解析 ----------------

const POLITENESS_VETO_REASON_RE = /(?:客套|收尾|寒暄|告别|礼貌(?:结束|告别|收尾|性)|结束对话)/

function classifyVetoReasonCode(veto, reason, hookText = '') {
  const r = String(reason || '').trim()
  if (!veto) return ''
  if (POLITENESS_VETO_REASON_RE.test(r)) {
    return hasDeferralPhrase(hookText) ? 'politeness_with_defer' : 'politeness_no_defer'
  }
  return r || 'vetoed'
}

function parseVetoResult(raw, { hookText = '' } = {}) {
  if (raw && typeof raw === 'object' && typeof raw.veto === 'boolean') {
    const reason = String(raw.reason || '')
    const reasonCode = raw.reasonCode ? String(raw.reasonCode) : classifyVetoReasonCode(raw.veto, reason, hookText)
    return { veto: raw.veto, reason, reasonCode, parseFailed: false }
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    try {
      const obj = JSON.parse(cleaned)
      if (obj && typeof obj === 'object' && typeof obj.veto === 'boolean') {
        const reason = String(obj.reason || '')
        const reasonCode = obj.reasonCode ? String(obj.reasonCode) : classifyVetoReasonCode(obj.veto, reason, hookText)
        return { veto: obj.veto, reason, reasonCode, parseFailed: false }
      }
    } catch { /* fail-closed below */ }
  }
  return {
    veto: true,
    reason: 'veto_unparseable_fail_closed',
    reasonCode: 'veto_unparseable_fail_closed',
    parseFailed: true,
  }
}

// ---------------- 引擎工厂 ----------------

function createProactiveEngine({
  now = () => Date.now(),
  rng = () => Math.random(),
  callVeto = null,
  generateDraft = null,
  getState,
  patchState,
  hasPendingPassiveWork = () => false,
  getBudgetLevel = null,
  log = () => {},
} = {}) {
  if (typeof getState !== 'function' || typeof patchState !== 'function') {
    throw new Error('createProactiveEngine 需要注入 getState 与 patchState')
  }

  function appendDetected(engine, record) {
    return [...engine.detectedHooks, record].slice(-MAX_DETECTED_HOOKS)
  }

  function evaluateContactGates(contact, state, engine, proSettings, nowMs, { simulateClockInWindow = false } = {}) {
    if (isContactBlocked(contact, state)) {
      return { ok: false, reason: 'blocked_contact' }
    }
    const messages = Array.isArray(contact?.learning?.messages) ? contact.learning.messages : []
    const rounds = countConversationRounds(messages)
    const minRounds = Math.max(1, Number(proSettings.minRounds ?? 3) || 3)
    if (rounds < minRounds) {
      return { ok: false, reason: 'rounds_lt_3', rounds }
    }
    const lastBlock = extractLastContactBlock(messages)
    if (!lastBlock.length) {
      return { ok: false, reason: 'last_not_from_contact' }
    }

    if (!simulateClockInWindow) {
      const lastAtMs = resolveLastContactMessageAt(contact, lastBlock)
      const minGapMs = Math.max(0, Number(proSettings.windowMinHours ?? 12)) * 60 * 60 * 1000
      const maxGapMs = Math.max(1, Number(proSettings.windowMaxDays ?? 7)) * DAY_MS
      if (!Number.isFinite(lastAtMs)) {
        return { ok: false, reason: 'too_fresh', detail: 'missing_timestamp' }
      }
      const gapMs = nowMs - lastAtMs
      if (gapMs < minGapMs) {
        return { ok: false, reason: 'too_fresh', gapMs }
      }
      if (gapMs > maxGapMs) {
        return { ok: false, reason: 'cold_expired', gapMs }
      }
    }

    const cooldown = isContactInProactiveCooldown(state.proactiveCooldowns, contact.name, nowMs)
    if (cooldown.active) {
      return { ok: false, reason: 'contact_cooldown', until: cooldown.until }
    }

    const hook = detectHookInMessages(messages, { contactName: contact.name })
    if (!hook) {
      return { ok: false, reason: 'no_hook' }
    }
    if (hook.fulfilled) {
      return { ok: false, reason: 'hook_fulfilled', hook, fulfilled: true }
    }

    if (engine.triggeredHooks && Object.prototype.hasOwnProperty.call(engine.triggeredHooks, hook.hookKey)) {
      return { ok: false, reason: 'hook_triggered_once', hook }
    }

    const dismissed = isHookDismissed(state.dismissedHooks, {
      hookKey: hook.hookKey,
      contactName: contact.name,
      hookCategory: hook.hookCategory,
      hookAnchor: hook.hookAnchor,
      hookText: hook.hookText,
    }, nowMs)
    if (dismissed.hit) {
      return { ok: false, reason: 'hook_dismissed', hook }
    }

    const today = localDateKey(nowMs)
    const dailyCount = engine.daily?.date === today ? Number(engine.daily.count || 0) : 0
    const dailyCap = Math.max(1, Number(proSettings.dailyCap ?? 3) || 3)
    if (dailyCount >= dailyCap) {
      return { ok: false, reason: 'daily_cap', hook }
    }

    const budgetLevel = typeof getBudgetLevel === 'function'
      ? Number(getBudgetLevel({ state, contact, now: nowMs }) || 0)
      : computeBudgetLevelFromState(state)
    const contactTier = contact?.memory?.relationship_tier || contact?.profile?.relationshipTier || ''
    const modeConfig = resolveEffectiveMode({
      budgetLevel,
      contactOverride: contact?.profile?.modeOverride || '',
      contactTier,
      globalDefault: state.settings?.defaultReplyMode || 'economy',
    })

    if (budgetLevel >= 100 || modeConfig.tierCap === 'M4') {
      return { ok: false, reason: 'budget_blocked', hook, modeConfig, budgetLevel }
    }
    if (!modeConfig.proactiveEnabled) {
      return { ok: false, reason: 'mode_record_only', hook, modeConfig, budgetLevel }
    }

    return { ok: true, hook, rounds, modeConfig, budgetLevel }
  }

  /**
   * 仅执行规则检测与非时钟/全门控评估（供离线回放复用）。
   */
  function evaluateContactForPlayback(contact, state, { simulateClockInWindow = true, nowMs = now() } = {}) {
    const engine = normalizeProactiveEngineState(state?.proactiveEngine)
    const proSettings = { ...DEFAULT_PROACTIVE_SETTINGS, ...(state?.settings?.proactive || {}) }
    return evaluateContactGates(contact, state, engine, proSettings, nowMs, { simulateClockInWindow })
  }

  async function scan() {
    const nowMs = Number(now())
    const today = localDateKey(nowMs)
    const state = getState()
    const settings = state?.settings || {}
    const proSettings = { ...DEFAULT_PROACTIVE_SETTINGS, ...(settings.proactive || {}) }
    let engine = normalizeProactiveEngineState(state?.proactiveEngine)

    // 1. 开关未启用：严格惰性（零模型调用、零草稿、零状态变更）
    if (!proSettings.enabled) {
      return { ok: true, skipped: true, reason: 'disabled', decisions: [] }
    }

    // 2. 人工解锁同步口径：
    // 若外部（如 UI 设置/草稿箱点击「解除锁定」）已将 settings.proactiveLocked 置为 false，
    // 而引擎自身的 proactiveEngine.locked 仍为 true，则本轮开头同步清零 locked、lockReason 与 consecutiveFailures。
    let unlockedSynced = false
    if (engine.locked && settings.proactiveLocked === false) {
      engine = {
        ...engine,
        locked: false,
        lockReason: '',
        consecutiveFailures: 0,
      }
      unlockedSynced = true
    }

    // 3. 锁死门控：严格惰性
    if (settings.proactiveLocked === true || engine.locked) {
      return { ok: true, skipped: true, reason: 'locked', decisions: [] }
    }

    // 4. 被动待处理让路：整轮跳过，不留痕不计失败
    if (hasPendingPassiveWork()) {
      return { ok: true, skipped: true, reason: 'passive_pending', decisions: [] }
    }

    // 跨日重置 daily 计数
    if (engine.daily.date !== today) {
      engine = { ...engine, daily: { date: today, count: 0 } }
    }

    const decisions = []
    let pendingDrafts = Array.isArray(state?.pendingDrafts) ? [...state.pendingDrafts] : []
    let proactiveCooldowns = { ...(state?.proactiveCooldowns || {}) }
    let draftsPushed = 0
    let workingState = { ...state, proactiveEngine: engine, pendingDrafts, proactiveCooldowns }

    const syncFuseIfTriggered = () => {
      // 若 generateDraft 内部触发了 onFabrication 落盘了锁死状态，保留之不被旧引用覆盖
      try {
        const latest = getState()
        const latestEngine = normalizeProactiveEngineState(latest?.proactiveEngine)
        if (latestEngine.recentOutcomes.length > engine.recentOutcomes.length || (latestEngine.locked && latestEngine.lockReason.startsWith('quality_fuse'))) {
          engine = {
            ...engine,
            recentOutcomes: latestEngine.recentOutcomes,
            locked: latestEngine.locked,
            lockReason: latestEngine.lockReason,
          }
          if (latestEngine.locked) {
            workingState.settings = {
              ...(workingState.settings || settings),
              proactiveLocked: true,
              proactiveLockReason: latestEngine.lockReason,
            }
          }
        }
      } catch { /* ignore */ }
    }

    try {
      const contacts = Array.isArray(state?.contacts) ? state.contacts : []
      const contactByName = new Map(contacts.filter((c) => c?.name).map((c) => [c.name, c]))

      // Phase 1: 处理已到点（eligibleAt <= nowMs）的 pending 队列
      const remainingPending = []
      for (const item of engine.pending) {
        if (!item || !item.contactName || !item.hookKey) continue
        if (Number(item.eligibleAt) > nowMs) {
          remainingPending.push(item)
          continue
        }
        const contact = contactByName.get(item.contactName)
        if (!contact) {
          decisions.push({ contactName: item.contactName, hookKey: item.hookKey, status: 'dropped', reason: 'contact_missing' })
          continue
        }

        const evalRes = evaluateContactGates(contact, workingState, engine, proSettings, nowMs)
        if (!evalRes.ok) {
          if (evalRes.reason === 'mode_record_only' || evalRes.reason === 'budget_blocked') {
            engine.detectedHooks = appendDetected(engine, {
              contactName: contact.name,
              ruleId: evalRes.hook?.rule_id || item.ruleId || '',
              hookKey: item.hookKey,
              hookText: evalRes.hook?.hookText || item.hookText || '',
              at: new Date(nowMs).toISOString(),
              recordOnly: true,
              reason: evalRes.reason,
            })
          }
          decisions.push({ contactName: contact.name, hookKey: item.hookKey, status: 'rejected', reason: evalRes.reason })
          continue
        }

        const hook = evalRes.hook
        if (hook.hookKey !== item.hookKey) {
          decisions.push({ contactName: contact.name, hookKey: item.hookKey, status: 'superseded', reason: 'hook_changed' })
          continue
        }

        // 调用模型一票否决（任何抛错立即中止本轮并累计失败次数，零重试）
        const messages = Array.isArray(contact.learning?.messages) ? contact.learning.messages : []
        const rawVeto = typeof callVeto === 'function'
          ? await callVeto({ contact, hookText: hook.hookText, hook, contextMessages: messages.slice(-12), now: nowMs })
          : { veto: true, reason: 'no_veto_handler' }
        const veto = parseVetoResult(rawVeto, { hookText: hook.hookText })

        if (veto.veto) {
          engine.detectedHooks = appendDetected(engine, {
            contactName: contact.name,
            ruleId: hook.rule_id,
            hookKey: hook.hookKey,
            hookCategory: hook.hookCategory,
            hookAnchor: hook.hookAnchor,
            hookText: hook.hookText,
            at: new Date(nowMs).toISOString(),
            vetoed: true,
            vetoReason: veto.reason || 'vetoed',
            vetoReasonCode: veto.reasonCode || veto.reason || 'vetoed',
          })
          decisions.push({
            contactName: contact.name,
            hookKey: hook.hookKey,
            status: 'vetoed',
            reason: veto.reason,
            reasonCode: veto.reasonCode,
          })
          log('proactive_hook_vetoed', `已否决 ${contact.name} 的搭话钩子：${veto.reason}`, {
            name: contact.name,
            hookKey: hook.hookKey,
            reason: veto.reason,
            reasonCode: veto.reasonCode,
          })
          continue
        }

        // 调用草稿生成（返回 null / 校验不过跳过留痕但不算链路失败；抛错按链路失败中止）
        const draftRes = typeof generateDraft === 'function'
          ? await generateDraft({
              contact,
              hook,
              memoryContext: contact.memory || null,
              now: nowMs,
            })
          : null
        syncFuseIfTriggered()

        if (!draftRes || draftRes.ok === false || !String(draftRes.text || '').trim()) {
          engine.detectedHooks = appendDetected(engine, {
            contactName: contact.name,
            ruleId: hook.rule_id,
            hookKey: hook.hookKey,
            hookCategory: hook.hookCategory,
            hookAnchor: hook.hookAnchor,
            hookText: hook.hookText,
            at: new Date(nowMs).toISOString(),
            draftSkipped: true,
            reason: draftRes?.reason || 'draft_rejected_or_null',
          })
          decisions.push({ contactName: contact.name, hookKey: hook.hookKey, status: 'draft_skipped', reason: draftRes?.reason || 'draft_rejected_or_null' })
          if (engine.locked) break
          continue
        }

        const nowIso = new Date(nowMs).toISOString()
        const draftId = `pro-${nowMs}-${crypto.randomBytes(3).toString('hex')}`
        const draftEntry = {
          id: draftId,
          kind: 'proactive',
          at: nowIso,
          name: contact.name,
          text: String(draftRes.text).trim(),
          originalText: String(draftRes.text).trim(),
          status: 'pending',
          hookKey: hook.hookKey,
          hookCategory: hook.hookCategory,
          hookAnchor: hook.hookAnchor,
          hookText: hook.hookText,
          ruleId: hook.rule_id,
          openerType: draftRes.openerType || 'unknown',
          model: draftRes.model || 'gemini-4-hydrogen',
          source: 'proactive_engine',
        }

        pendingDrafts = [draftEntry, ...pendingDrafts].slice(0, MAX_PENDING_DRAFTS)
        const cooldownDays = Math.max(1, Number(proSettings.cooldownDays ?? 7) || 7)
        proactiveCooldowns = {
          ...proactiveCooldowns,
          [contact.name]: {
            until: new Date(nowMs + cooldownDays * DAY_MS).toISOString(),
            reason: 'proactive_draft',
            triggeredAt: nowIso,
          },
        }
        engine.triggeredHooks = {
          ...engine.triggeredHooks,
          [hook.hookKey]: nowIso,
        }
        engine.daily = {
          date: today,
          count: engine.daily.count + 1,
        }
        engine.detectedHooks = appendDetected(engine, {
          contactName: contact.name,
          ruleId: hook.rule_id,
          hookKey: hook.hookKey,
          hookCategory: hook.hookCategory,
          hookAnchor: hook.hookAnchor,
          hookText: hook.hookText,
          at: nowIso,
          drafted: true,
          draftId,
        })
        workingState = { ...workingState, proactiveEngine: engine, pendingDrafts, proactiveCooldowns }
        draftsPushed += 1
        decisions.push({ contactName: contact.name, hookKey: hook.hookKey, status: 'drafted', draftId })
        log('proactive_draft_created', `已为 ${contact.name} 生成主动触达草稿（仅提醒待复制）`, { name: contact.name, hookKey: hook.hookKey, ruleId: hook.rule_id, draftId })
      }
      engine.pending = remainingPending

      // Phase 2: 扫描联系人列表，将合格新钩子排入 pending（若本轮尚未锁死）
      if (!engine.locked) {
        const pendingHookKeys = new Set(engine.pending.map((p) => p.hookKey))
        const pendingContacts = new Set(engine.pending.map((p) => p.contactName))

        for (const contact of contacts) {
          if (!contact?.name) continue
          if (pendingContacts.has(contact.name)) continue

          const evalRes = evaluateContactGates(contact, workingState, engine, proSettings, nowMs)
          if (!evalRes.ok) {
            if (evalRes.fulfilled && evalRes.hook) {
              engine.detectedHooks = appendDetected(engine, {
                contactName: contact.name,
                ruleId: evalRes.hook.rule_id,
                hookKey: evalRes.hook.hookKey,
                hookText: evalRes.hook.hookText,
                at: new Date(nowMs).toISOString(),
                fulfilled: true,
              })
            } else if ((evalRes.reason === 'mode_record_only' || evalRes.reason === 'budget_blocked') && evalRes.hook) {
              engine.detectedHooks = appendDetected(engine, {
                contactName: contact.name,
                ruleId: evalRes.hook.rule_id,
                hookKey: evalRes.hook.hookKey,
                hookCategory: evalRes.hook.hookCategory,
                hookAnchor: evalRes.hook.hookAnchor,
                hookText: evalRes.hook.hookText,
                at: new Date(nowMs).toISOString(),
                recordOnly: true,
                reason: evalRes.reason,
              })
            }
            if (evalRes.reason !== 'no_hook') {
              decisions.push({ contactName: contact.name, status: 'rejected', reason: evalRes.reason })
            }
            continue
          }

          const hook = evalRes.hook
          if (pendingHookKeys.has(hook.hookKey)) continue
          const sched = computeEligibleAt(nowMs, proSettings, rng)
          engine.pending.push({
            contactName: contact.name,
            hookKey: hook.hookKey,
            hookCategory: hook.hookCategory,
            hookAnchor: hook.hookAnchor,
            hookText: hook.hookText,
            ruleId: hook.rule_id,
            eligibleAt: sched.eligibleAt,
          })
          pendingHookKeys.add(hook.hookKey)
          pendingContacts.add(contact.name)
          engine.detectedHooks = appendDetected(engine, {
            contactName: contact.name,
            ruleId: hook.rule_id,
            hookKey: hook.hookKey,
            hookCategory: hook.hookCategory,
            hookAnchor: hook.hookAnchor,
            hookText: hook.hookText,
            at: new Date(nowMs).toISOString(),
            scheduledAt: sched.eligibleAt,
            inQuietWindow: sched.inQuiet,
          })
          decisions.push({
            contactName: contact.name,
            hookKey: hook.hookKey,
            status: 'scheduled',
            eligibleAt: sched.eligibleAt,
            inQuietWindow: sched.inQuiet,
          })
        }
      }

      // 整轮无抛错完成：连续失败计数清零（未锁死情况下）
      if (!engine.locked) {
        engine.consecutiveFailures = 0
      }
      engine.lastScanAt = nowMs

      const patch = {
        proactiveEngine: engine,
        pendingDrafts,
        proactiveCooldowns,
      }
      if (workingState.settings) {
        patch.settings = workingState.settings
      } else if (unlockedSynced) {
        patch.settings = { ...settings, proactiveLocked: false, proactiveLockReason: '' }
      }
      await patchState(patch)

      return {
        ok: true,
        skipped: false,
        draftsPushed,
        pendingCount: engine.pending.length,
        locked: engine.locked,
        decisions,
      }
    } catch (err) {
      // 零重试与连续失败锁死：任何注入依赖抛错即刻中止本轮，不重试
      const nextFailures = engine.consecutiveFailures + 1
      const shouldLock = nextFailures >= 2
      const reason = `consecutive_failures_${nextFailures}:${String(err?.message || err || 'unknown').slice(0, 100)}`
      const failedEngine = {
        ...engine,
        consecutiveFailures: nextFailures,
        locked: shouldLock ? true : engine.locked,
        lockReason: shouldLock ? reason : engine.lockReason,
        lastScanAt: nowMs,
      }
      const failPatch = { proactiveEngine: failedEngine }
      if (shouldLock) {
        failPatch.settings = {
          ...settings,
          proactiveLocked: true,
          proactiveLockReason: reason,
        }
      } else if (unlockedSynced) {
        failPatch.settings = {
          ...settings,
          proactiveLocked: false,
          proactiveLockReason: '',
        }
      }
      try { await patchState(failPatch) } catch { /* 存储失败不再二次抛出 */ }
      log(
        shouldLock ? 'proactive_locked' : 'proactive_scan_failure',
        shouldLock ? `主动触达连续失败 ${nextFailures} 次，已自动锁死：${reason}` : `主动触达扫描异常（第 ${nextFailures} 次，未重试）：${err?.message || err}`,
        { consecutiveFailures: nextFailures, locked: shouldLock, error: err?.message || String(err) },
      )
      return {
        ok: false,
        aborted: true,
        error: err?.message || String(err),
        consecutiveFailures: nextFailures,
        locked: shouldLock,
        decisions,
      }
    }
  }

  return {
    scan,
    evaluateContactForPlayback,
  }
}

module.exports = {
  DAY_MS,
  DEFAULT_PROACTIVE_SETTINGS,
  HOOK_RULES,
  MAX_DETECTED_HOOKS,
  MAX_RECENT_OUTCOMES,
  MAX_PENDING_DRAFTS,
  localDateKey,
  emptyProactiveEngineState,
  normalizeProactiveEngineState,
  isSystemOrTemplateText,
  countConversationRounds,
  extractLastContactBlock,
  resolveLastContactMessageAt,
  detectHookInMessages,
  computeEligibleAt,
  computeBudgetLevelFromState,
  isContactBlocked,
  recordOutcome,
  hasDeferralPhrase,
  classifyVetoReasonCode,
  parseVetoResult,
  createProactiveEngine,
}
