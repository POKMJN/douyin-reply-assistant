// 情绪模块小测试门控（纯代码判定，零模型调用，零 Electron/网络依赖）。
// 仅在普通私信回复的草稿路径判定是否允许带最轻一档的低落同频语气；
// 主动搭话与定时续火花严禁调用或注入。

function localDateStr(nowInput = Date.now()) {
  const ms = Number.isFinite(Number(nowInput)) ? Number(nowInput) : Date.now()
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function stripAiLabelPrefix(text) {
  return String(text || '')
    .replace(/^【\s*AI\s*[·•\-:][^】]*】\s*/gi, '')
    .replace(/^\[\s*AI\s*[·•\-:][^\]]*\]\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 仅提取对方最近消息块文本（绝不扫描我方 role === 'me' 的消息）。
 * 若传入 messages 数组，只取最后一条我方消息之后连续的对方消息块并拼上 incoming。
 */
function extractRecentContactBlockText(incoming = '', messages = []) {
  const parts = []
  const list = Array.isArray(messages) ? messages : []
  const trailingContact = []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i]
    if (!item || typeof item !== 'object') continue
    if (item.role === 'me') break
    if (item.role !== 'contact') continue
    const t = stripAiLabelPrefix(item.text || '')
    if (t) trailingContact.unshift(t)
  }
  for (const t of trailingContact) parts.push(t)
  const inc = stripAiLabelPrefix(incoming)
  if (inc && parts.at(-1) !== inc) parts.push(inc)
  return parts.join('\n').trim()
}

/**
 * 归一化输入文本：若调用方误传消息对象数组，仍强制只保留 role !== 'me' 的文本。
 */
function normalizeIncomingContactText(incomingText) {
  if (Array.isArray(incomingText)) {
    return incomingText
      .filter((item) => {
        if (typeof item === 'string') return true
        if (item && typeof item === 'object') return item.role !== 'me'
        return false
      })
      .map((item) => stripAiLabelPrefix(typeof item === 'string' ? item : item?.text || ''))
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  return stripAiLabelPrefix(incomingText)
}

// 冲助手发火 / 不耐烦升级 / 红线信号（优先级高于低落同频测试）
const YIELD_ESCALATION_PATTERNS = [
  /烦死了/,
  /烦不烦/,
  /别烦我/,
  /别发了/,
  /别回了/,
  /少废话/,
  /少来这套/,
  /闭嘴/,
  /滚蛋/,
  /(?:^|[\s，,。！!？?])滚(?:$|[\s，,。！!？?了啊呀吧])/,
  /去死/,
  /有病/,
  /神经病/,
  /太?敷衍/,
  /机器人/,
  /人工客服/,
  /转人工/,
  /真人客服/,
  /真差劲/,
  /什么态度/,
  /不想聊了?/,
  /不聊了/,
  /别联系/,
  /拉黑/,
  /举报/,
  /投诉/,
  /听不懂人话/,
  /听不懂吗/,
  /问你话呢/,
  /回得这么慢/,
  /怎么才回/,
  /别装了/,
  /有完没完/,
  /到底行不行/,
  /懒得理/,
  /懒得说/,
  /你烦不烦/,
  /讨厌你/,
  /恶心/,
  /我特么/,
  /他妈的?/,
]

function findYieldEscalationSignals(text, hardSignals = null) {
  const matched = []
  if (hardSignals?.redlineWord) matched.push('hard_redline')
  if (hardSignals?.negativeWord) matched.push('hard_negative')
  const clean = String(text || '').trim()
  if (clean) {
    for (const re of YIELD_ESCALATION_PATTERNS) {
      const m = clean.match(re)
      if (m) matched.push(m[0])
    }
  }
  return [...new Set(matched)]
}

// 保守低落/疲惫/难过词表：仅扫描剥离非低落复合词与否定词后的对方消息文本
const NON_MOOD_COMPOUND_RE = /(?:累计|积累|连累|拖累|累赘|别太累|别累着|困难|困境|困住|困惑|困扰|困局|围困|脱困|解困|丧事|丧失|丧命|不累|没累|不困|没困|不难受|没难受|不难过|没难过|没失眠|没分手|没被骂|没有想哭|别难过|别难受|别哭)/g

const LOW_MOOD_RULES = [
  { id: 'xinlei', re: /心累/ },
  { id: 'nanshou', re: /难受/ },
  { id: 'nanguo', re: /难过/ },
  { id: 'xiangku', re: /想哭/ },
  { id: 'meiyisi', re: /没意思/ },
  { id: 'chengbuzhu', re: /撑不住|扛不住|熬不住/ },
  { id: 'beima', re: /被.{0,6}骂|挨骂/ },
  { id: 'fenshou', re: /分手/ },
  { id: 'shimian', re: /失眠|睡不着|没睡好/ },
  { id: 'emo', re: /(?<![a-z0-9])emo(?![a-z0-9])/i },
  { id: 'sang', re: /好丧|太丧|有点丧|挺丧|丧丧|沮丧/ },
  { id: 'weiqu_bengkui', re: /委屈|崩溃|快崩了|疲惫/ },
  { id: 'lei', re: /累/ },
  { id: 'kun', re: /困/ },
]

function findLowMoodSignals(text) {
  const raw = String(text || '').trim()
  if (!raw) return []
  const sanitized = raw.replace(NON_MOOD_COMPOUND_RE, ' ')
  const matched = []
  for (const rule of LOW_MOOD_RULES) {
    if (rule.re.test(sanitized)) matched.push(rule.id)
  }
  return matched
}

/**
 * 纯代码门控函数：判定当前回复是否允许注入轻度低落同频指令。
 * @returns {{ allow: boolean, reason: string, matchedSignals?: string[], matchedYieldSignals?: string[], today?: string }}
 */
function evaluateMoodLowGate({
  incomingText = '',
  emotion = null,
  contactFlags = {},
  moodLowState = null,
  enabled = false,
  hardSignals = null,
  now = Date.now(),
} = {}) {
  const today = localDateStr(now)

  // 1. 开关关闭：行为与基线完全一致
  if (enabled !== true) {
    return { allow: false, reason: 'switch_disabled', today }
  }

  // 2. 公开评论不启用
  if (contactFlags?.publicComment) {
    return { allow: false, reason: 'public_comment', today }
  }

  // 3. 高风险/禁用联系人标志（aiDisabled / 熔断 / blocked / handoff / blacklist）永不触发
  if (contactFlags?.aiDisabled) {
    return { allow: false, reason: 'contact_ai_disabled', today }
  }
  if (contactFlags?.emotionBreakerActive || contactFlags?.emotionBreaker?.active) {
    return { allow: false, reason: 'contact_emotion_breaker', today }
  }
  if (
    contactFlags?.blocked
    || contactFlags?.relationshipTier === 'blocked'
    || contactFlags?.relationship_tier === 'blocked'
  ) {
    return { allow: false, reason: 'contact_blocked', today }
  }
  if (contactFlags?.handoff) {
    return { allow: false, reason: 'contact_handoff', today }
  }
  if (contactFlags?.blacklisted) {
    return { allow: false, reason: 'contact_blacklisted', today }
  }

  // 4. 联系人现有情绪状态为 upset / boundary_risk → 永不触发（让路规则）
  const emotionState = typeof emotion === 'string'
    ? emotion.trim()
    : String(emotion?.state || 'neutral').trim()
  if (emotionState === 'upset' || emotionState === 'boundary_risk') {
    return { allow: false, reason: `emotion_${emotionState}`, today }
  }

  // 5. 同一消息块出现冲助手发火 / 不耐烦升级信号 → 永不触发（让路规则优先级高于低落测试）
  const cleanContactText = normalizeIncomingContactText(incomingText)
  const yieldSignals = findYieldEscalationSignals(cleanContactText, hardSignals)
  if (yieldSignals.length > 0) {
    return {
      allow: false,
      reason: 'yield_escalation_signal',
      matchedYieldSignals: yieldSignals,
      today,
    }
  }

  // 6. 频率上限：绝不连续两次回复都低落；同一联系人每天最多 1 次
  if (moodLowState?.lastReplyWasLow === true) {
    return { allow: false, reason: 'consecutive_low_blocked', today }
  }
  if (moodLowState?.lastDate && String(moodLowState.lastDate).trim() === today) {
    return { allow: false, reason: 'daily_limit_reached', today }
  }

  // 7. 触发信号检测（仅扫对方消息文本）
  if (!cleanContactText) {
    return { allow: false, reason: 'empty_incoming', today }
  }
  const matchedSignals = findLowMoodSignals(cleanContactText)
  if (!matchedSignals.length) {
    return { allow: false, reason: 'no_low_mood_signal', today }
  }

  return {
    allow: true,
    reason: 'low_mood_signal_matched',
    matchedSignals,
    today,
  }
}

module.exports = {
  localDateStr,
  extractRecentContactBlockText,
  normalizeIncomingContactText,
  findYieldEscalationSignals,
  findLowMoodSignals,
  evaluateMoodLowGate,
}
