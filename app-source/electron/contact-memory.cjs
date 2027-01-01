const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { relativeTimeLabel, FACT_NOISE_RE, factText, cleanTopicSummary } = require('./conversation-engine.cjs')
const { emptyTopicWarmthState, normalizeTopicWarmthState } = require('./topic-warmth.cjs')

const DAY_MS = 24 * 60 * 60 * 1000

const MEMORY_LIMITS = {
  callNameMaxChars: 20,
  mentionedEventsMax: 8,
  preferencesMax: 8,
  unfinishedTopicsMax: 4,
  recentSummaryMax: 5,
  factsMax: 24,
  relationAnchorsMax: 8,
  itemMaxChars: 60,
  summaryMaxChars: 80,
  promptBlockMaxChars: 480,
}

// ---- 第一刀：事实分类与 TTL ----
const FACT_CATEGORIES = ['need_or_intent', 'preference', 'history_event', 'identity', 'taboo']
const FACT_TTL_MS = {
  need_or_intent: 30 * DAY_MS,
  preference: 180 * DAY_MS,
  history_event: 180 * DAY_MS,
  identity: null,
  taboo: null,
}
const LEGACY_MIGRATION_DEFAULT_CATEGORY = 'history_event'

// ---- 第二刀：情绪状态、硬信号常量与熔断 ----
const EMOTION_STATES = ['neutral', 'positive', 'curious', 'impatient', 'upset', 'boundary_risk']
const EMOTION_DECAY_MS = 24 * 60 * 60 * 1000

const HARD_SIGNAL_CONFIG = {
  rapidFollowupWindowMs: 3 * 60 * 1000,
  rapidFollowupMinCount: 3,
  lengthDropMinHistoryCount: 3,
  lengthDropBaselineMinAvg: 15,
  lengthDropRatio: 0.25,
  lengthDropMaxCurrentChars: 4,
}

const NEGATIVE_SIGNAL_WORDS = [
  '烦死了', '烦不烦', '别烦我', '别发了', '别回了', '少废话',
  '懒得说', '懒得理', '算了', '随便你', '随你便', '真无语', '无语',
  '失望', '讨厌', '恶心', '有病', '神经', '滚', '闭嘴',
  '拉黑', '举报', '投诉', '不聊了', '不想聊', '别联系',
  '太敷衍', '敷衍', '机器人', '人工客服', '转人工', '真差劲', '什么态度',
]

const REDLINE_WORDS = [
  '投诉', '举报', '拉黑', '报警', '维权', '曝光', '律师', '起诉',
  '违法', '诈骗', '骚扰', '转人工', '找真人', '真人客服', '滚蛋', '去死', '闭嘴',
]

// ---- 第三刀：关系档位与门槛 ----
const RELATIONSHIP_TIERS = ['stranger', 'acquaintance', 'regular', 'vip_customer', 'blocked']
const RELATIONSHIP_TIER_THRESHOLDS = {
  acquaintance: { minTurns: 3, minActiveDays: 2 },
  regular: { minTurns: 10, minActiveDays: 5 },
  vip_customer: { minTurns: 60, minActiveDays: 30, requireConfirmedRelationAnchor: true },
}
const TIER_DECAY_INACTIVE_MS = 30 * DAY_MS

// ---- 第四刀：滑窗切批与出站拦截 ----
const SLIDING_WINDOW_CONFIG = {
  maxMessages: 10,
  maxChars: 2500,
  silenceSplitMs: 10 * 60 * 1000,
  batchMaxMessages: 12,
}

const CLOSING_WORDS_RE = /(?:晚安|拜拜|再见|先这样|先忙|睡了|回聊|下次聊|明天聊|不说了|去忙了|先撤了|88|886)/i
const OPENING_WORDS_RE = /^(?:早|早呀|早安|早上好|中午好|下午好|晚上好|在吗|在不|哈喽|你好|您好|hi|hello|忙吗|睡了吗|醒了吗|吃了吗|干嘛呢)/i
const MEDIA_CARD_RE = /^(?:分享)?\[(?:视频|作品|图集|直播|商品|音乐|合集|图文)\]/

const RECALL_TRIGGER_RE = /(?:上次你|之前说过|还记得你|咱俩之前)/
const RECALL_STOP_BIGRAMS = new Set([
  '喜欢', '讨厌', '不是', '是不是', '没有', '什么', '那个', '这个',
  '时候', '知道', '觉得', '可以', '已经', '还是', '怎么', '为什么',
  '其实', '应该', '可能', '大概', '好像', '确实', '真的', '就是',
  '之前', '上次', '咱俩', '记得', '说过', '提过', '聊过',
])

const MEMORY_NOISE_RE = new RegExp(
  `${FACT_NOISE_RE.source}|^(?:无|暂无|未知|不清楚|不详|没有|没提|AI助手)$`,
)

const CALL_NAME_STOP_RE = /^(?:吗|呢|呀|啊|吧|啥|什么|怎么|谁|哪个|这个|那个|大家|朋友|宝贝|亲|老板|师傅|哥|姐|去|来|看|吃|喝|玩|买|做|说|不|没|别)$/
const GREETING_ONLY_RE = /^(?:嗨|嗨呀|你好|您好|哈喽|hello|hi|早|早上好|早安|中午好|下午好|晚上好|晚安|在吗|在不|收到|好的|好呀|嗯|嗯嗯|哦|哦哦|哈哈+|嘿嘿+|拜拜|再见|谢谢|辛苦了)(?:呀|啊|啦|呢|吧|哈|哦|噢)?[！!？?。.~～\s]*$/i
const MEDIA_ONLY_RE = /^(?:分享)?\[[^\]]+\]\s*$/

const SPECULATIVE_FACT_RE = /(?:疑似|可能|大概|估计|应该|似乎|看来|推测|猜测|多半|想必)/
const IDENTITY_ATTR_RE = /(?:职业|工作|身份|住址|住在|家住|老家|来自|城市|学历|大学|毕业|已婚|单身|有孩子|程序员|工程师|开发|码农|前端|后端|设计师|老师|医生|护士|律师|学生|老板|销售|客服|外卖员|司机|公务员)/
const SELF_DECLARATION_RE = /(?:我是|我做|我干|我从事|我在.{1,12}(?:上班|工作|读书|上学|住)|我住|我家在|我老家|我毕业|我叫|叫我|喊我|称呼我|我干这行|我的职业|我的工作|我本科|我硕士|我博士|我今年|我老公|我老婆|我孩子|我对象|老客户|合作过|复购|会员|VIP)/i
const VIP_ANCHOR_RE = /(?:VIP|vip|老客户|长期合作|复购|会员|铁粉|合作伙伴)/

function stripAiTag(text) {
  return String(text || '')
    .replace(/^【\s*AI\s*[·•\-:][^】]*】\s*/gi, '')
    .replace(/^\[\s*AI\s*[·•\-:][^\]]*\]\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function toTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) {
    const t = value.getTime()
    return Number.isFinite(t) ? t : Number.NaN
  }
  if (typeof value === 'string' && value.trim()) {
    const t = new Date(value).getTime()
    return Number.isFinite(t) ? t : Number.NaN
  }
  return Number.NaN
}

function toIsoDate(value, fallbackMs = Date.now()) {
  const ms = toTimestampMs(value)
  return new Date(Number.isFinite(ms) ? ms : fallbackMs).toISOString()
}

function localDateStr(ms = Date.now()) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function isPublicCommentContext(contact = {}, incomingMeta = {}, media = {}) {
  const scene = String(
    incomingMeta?.scene || incomingMeta?.channel || incomingMeta?.replyType
    || contact?.replyScene || contact?.scene || contact?.channel || '',
  ).toLowerCase()
  return Boolean(
    contact?.isPublicComment
    || contact?.isComment
    || contact?.commentId
    || incomingMeta?.isPublicComment
    || incomingMeta?.isComment
    || incomingMeta?.commentId
    || incomingMeta?.parentCommentId
    || media?.isPublicComment
    || media?.isComment
    || scene === 'comment'
    || scene === 'public_comment'
    || scene === 'video_comment'
    || scene === 'comment_reply',
  )
}

function contactKeyOf(contactOrName) {
  if (typeof contactOrName === 'string') return contactOrName.trim()
  return String(contactOrName?.name || contactOrName?.id || '').trim()
}

function contactMemoryFileName(contactOrName) {
  const key = contactKeyOf(contactOrName)
  if (!key) return ''
  const safePrefix = key
    .replace(/[\\/:*?"<>|\s\u0000-\u001f]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24) || 'contact'
  const hash8 = crypto.createHash('sha1').update(key, 'utf8').digest('hex').slice(0, 8)
  return `${safePrefix}_${hash8}.json`
}

function matchAccountIdFromUserData(userData, storage) {
  let index = { active: null, list: [] }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(userData, 'accounts.json'), 'utf8'))
    const list = Array.isArray(raw?.list) ? raw.list.filter((item) => item && item.id) : []
    index = { active: typeof raw?.active === 'string' ? raw.active : (list[0]?.id || null), list }
  } catch { /* accounts.json 不存在时退回 default */ }

  if (index.list.length === 1) return index.list[0].id
  if (index.list.length > 1 && typeof storage?.get === 'function') {
    try {
      const state = storage.get() || {}
      const memNames = new Set((state.contacts || []).map((c) => c?.name).filter(Boolean))
      const memTopLogId = state.logs?.[0]?.id
      const scored = []
      for (const item of index.list) {
        const stateFile = path.join(userData, 'accounts', item.id, 'state.json')
        if (!fs.existsSync(stateFile)) continue
        try {
          const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
          const diskNames = new Set((disk.contacts || []).map((c) => c?.name).filter(Boolean))
          let score = 0
          if (memTopLogId && disk.logs?.[0]?.id === memTopLogId) score += 100
          if (memNames.size && memNames.size === diskNames.size) {
            let overlap = 0
            for (const n of memNames) if (diskNames.has(n)) overlap += 1
            if (overlap === memNames.size) score += 50 + overlap
          }
          if (score > 0) scored.push({ id: item.id, score })
        } catch { /* ignore unreadable state */ }
      }
      scored.sort((a, b) => b.score - a.score)
      if (scored.length === 1 || (scored.length > 1 && scored[0].score > scored[1].score)) {
        return scored[0].id
      }
    } catch { /* ignore */ }
  }
  return index.active || index.list[0]?.id || 'default'
}

function resolveMemoryDir({ storage, memoryDir, env = process.env } = {}) {
  if (typeof memoryDir === 'string' && memoryDir.trim()) return path.resolve(memoryDir.trim())
  if (typeof env?.DRA_MEMORY_DIR === 'string' && env.DRA_MEMORY_DIR.trim()) return path.resolve(env.DRA_MEMORY_DIR.trim())
  if (typeof storage?.memoryDir === 'string' && storage.memoryDir.trim()) return path.resolve(storage.memoryDir.trim())
  if (typeof storage?.accountDir === 'string' && storage.accountDir.trim()) return path.join(path.resolve(storage.accountDir.trim()), 'contact-memory')
  if (typeof storage?.filePath === 'string' && storage.filePath.trim()) return path.join(path.dirname(path.resolve(storage.filePath.trim())), 'contact-memory')
  try {
    const electron = require('electron')
    if (typeof electron?.app?.getPath === 'function') {
      const userData = electron.app.getPath('userData')
      if (userData) {
        const accountId = matchAccountIdFromUserData(userData, storage)
        return path.join(userData, 'accounts', accountId, 'contact-memory')
      }
    }
  } catch { /* pure node test env */ }
  return null
}

// ---- 第一刀：事实分类、迁移与 TTL 过滤 ----

/**
 * 存量缺 category 事实的保守迁移口径：
 * 仅明显禁忌/自报称呼/偏好/近期打算按词归类，其余一律保守归入 history_event（180 天），绝不误标为永不过期的 identity。
 */
function inferLegacyCategory(text) {
  const s = String(text || '').trim()
  if (!s) return LEGACY_MIGRATION_DEFAULT_CATEGORY
  if (/(?:忌口|过敏|不能吃|雷区|忌讳|禁忌|绝不提|不要提)/.test(s)) return 'taboo'
  if (/^(?:称呼|自称)[：:]/.test(s)) return 'identity'
  if (/(?:喜欢|爱吃|爱喝|爱看|爱玩|爱听|偏爱|习惯|养了|讨厌|不爱吃)/.test(s)) return 'preference'
  if (/(?:准备|打算|计划|想买|想找|需要|周末|明天|后天|下周|月底|下个月|待确认|还没)/.test(s)) return 'need_or_intent'
  return LEGACY_MIGRATION_DEFAULT_CATEGORY
}

/** 根据 category 和时间戳计算 expires_at（永不过期返回 null） */
function computeExpiresAt(category, atValue) {
  const cat = FACT_CATEGORIES.includes(category) ? category : LEGACY_MIGRATION_DEFAULT_CATEGORY
  const ttl = FACT_TTL_MS[cat]
  if (ttl === null || ttl === undefined) return null
  const ms = toTimestampMs(atValue)
  if (!Number.isFinite(ms)) return null
  return new Date(ms + ttl).toISOString()
}

/** 判断单条事实是否已过期（identity / taboo 永不过期） */
function isFactExpired(fact, now = Date.now()) {
  if (!fact || typeof fact !== 'object') return false
  const cat = FACT_CATEGORIES.includes(fact.category) ? fact.category : inferLegacyCategory(fact.text)
  const ttl = FACT_TTL_MS[cat]
  if (ttl === null || ttl === undefined) return false
  if (fact.expires_at) {
    const expMs = toTimestampMs(fact.expires_at)
    if (Number.isFinite(expMs)) return now >= expMs
  }
  const atMs = toTimestampMs(fact.at || fact.created_at)
  if (!Number.isFinite(atMs)) return false
  return now >= atMs + ttl
}

function cleanItemText(raw, maxChars = MEMORY_LIMITS.itemMaxChars) {
  const text = stripAiTag(typeof raw === 'object' ? (raw?.text || '') : raw)
    .replace(/^[-•·\d.、)\s]+/, '')
    .replace(/[。；;]+$/, '')
    .trim()
  if (!text || text.length < 2 || MEMORY_NOISE_RE.test(text)) return ''
  return [...text].slice(0, maxChars).join('')
}

/** 标准化单条事实并执行缺字段迁移（缺时间戳回退 fallbackAt/now，缺 category 按迁移口径归类） */
function normalizeFactItem(raw, { defaultCategory = '', maxChars = MEMORY_LIMITS.itemMaxChars, now = Date.now(), fallbackAt = '' } = {}) {
  const text = cleanItemText(raw, maxChars)
  if (!text) return null
  const rawAt = raw && typeof raw === 'object' ? (raw.at || raw.created_at) : ''
  const atMs = toTimestampMs(rawAt)
  const fallbackMs = toTimestampMs(fallbackAt)
  const resolvedMs = Number.isFinite(atMs) ? atMs : (Number.isFinite(fallbackMs) ? fallbackMs : now)
  const at = new Date(resolvedMs).toISOString()
  const rawCat = raw && typeof raw === 'object' ? String(raw.category || '').trim() : ''
  const category = FACT_CATEGORIES.includes(rawCat)
    ? rawCat
    : (FACT_CATEGORIES.includes(defaultCategory) ? defaultCategory : inferLegacyCategory(text))
  const expires_at = computeExpiresAt(category, at)
  const item = { text, at, category, expires_at }
  if (raw && typeof raw === 'object' && typeof raw.source_quote === 'string' && raw.source_quote.trim()) {
    item.source_quote = raw.source_quote.replace(/\s+/g, ' ').trim().slice(0, 120)
  }
  if (raw && typeof raw === 'object' && raw.verified === true) {
    item.verified = true
  }
  return item
}

/** 过滤有效（未过期）事实，用于 prompt 组装前和召回查询前的代码层切除 */
function filterActiveFacts(list, now = Date.now(), options = {}) {
  const out = []
  for (const raw of (Array.isArray(list) ? list : [])) {
    const item = normalizeFactItem(raw, { ...options, now })
    if (!item) continue
    if (isFactExpired(item, now)) continue
    out.push(item)
  }
  return out
}

function emptyEmotionState() {
  return {
    state: 'neutral',
    intensity: 1,
    updated_at: '',
    consecutiveUpset3: 0,
  }
}

function emptyEmotionBreaker() {
  return {
    active: false,
    triggeredAt: '',
    reason: '',
    detail: '',
    frozen: false,
    frozenDraftIds: [],
    addedToAiDisabled: false,
    releasedAt: '',
    releasedBy: '',
  }
}

function emptyTierSignals() {
  return {
    effectiveBidirectionalTurns: 0,
    activeDates: [],
    activeDays: 0,
    relationAnchors: [],
    lastBidirectionalAt: '',
    lastTierDecayAt: '',
    lastTurnRole: '',
    lastTurnAt: '',
  }
}

function emptyMoodLowState() {
  return {
    lastDate: '',
    lastReplyWasLow: false,
    lastUsedAt: '',
  }
}

function normalizeMoodLowState(raw = {}) {
  if (!raw || typeof raw !== 'object') return emptyMoodLowState()
  const lastDate = typeof raw.lastDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastDate.trim())
    ? raw.lastDate.trim()
    : ''
  const lastUsedAt = typeof raw.lastUsedAt === 'string' ? raw.lastUsedAt : ''
  return {
    lastDate,
    lastReplyWasLow: Boolean(raw.lastReplyWasLow),
    lastUsedAt,
  }
}

function emptyContactMemory(contact = {}) {
  return {
    version: 2,
    contactName: String(contact?.name || (typeof contact === 'string' ? contact : '')).trim(),
    contactId: String(contact?.id || '').trim(),
    updatedAt: '',
    callName: '',
    mentionedEvents: [],
    preferences: [],
    unfinishedTopics: [],
    recentSummary: [],
    facts: [],
    emotion: emptyEmotionState(),
    emotionBreaker: emptyEmotionBreaker(),
    moodLow: emptyMoodLowState(),
    topicWarmth: emptyTopicWarmthState(),
    relationship_tier: 'stranger',
    tier_locked: false,
    tierSignals: emptyTierSignals(),
  }
}

const LOW_VALUE_FACT_RE = /(?:^(?:到|约|有|达|升至|降至|大概|最高|最低)?\s*-?\d+(?:\.\d+)?\s*(?:度|°C|℃|%|元|块|岁|条|个|次)$|(?:常发|多次发|反复发|仅发|只发|连续发|常回|只回)\s*\[[^\]]+\]|(?:常|曾|多次)?分享过?(?:视频|图集|图片集|图文|评论|作品)|(?:表示|说[“"']?)?(?:困|累)(?:[”"']?是(?:一种)?状态)|专属年报告视频|内容包含.*(?:感谢|未知的人)|对方在(?:聊天中)?续火花|常在聊天中续火花|多次发\[困\])/i
const OCR_GARBAGE_TOKEN_RE = /(?:^|[^A-Za-z])CXX(?:[^A-Za-z]|$)/

function isLowValueFactText(text) {
  const s = String(text || '').trim()
  if (!s) return true
  if (LOW_VALUE_FACT_RE.test(s)) return true
  if (OCR_GARBAGE_TOKEN_RE.test(s)) return true
  if (/^对方分享了一个.*(?:视频|图集|图文|作品)/.test(s)) return true
  const zhLen = (s.match(/[\u4e00-\u9fa5]/g) || []).length
  if (zhLen < 2 && !/^称呼[:：]/.test(s)) return true
  return false
}

function normForEcho(text) {
  return String(text || '')
    .replace(/^【\s*AI\s*[·•\-:][^】]*】\s*/gi, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
    .trim()
}

function isEchoOfMyRecentReply(incoming, contact = {}) {
  const incNorm = normForEcho(incoming)
  if (!incNorm || incNorm.length < 3) return false
  const msgs = Array.isArray(contact?.learning?.messages) ? contact.learning.messages : []
  const recentMine = msgs.filter((m) => m && m.role === 'me' && m.text).slice(-6)
  for (const m of recentMine) {
    const mineNorm = normForEcho(m.text)
    if (!mineNorm || mineNorm.length < 3) continue
    if (incNorm === mineNorm) return true
    if (mineNorm.length >= 6 && (incNorm.includes(mineNorm) || mineNorm.includes(incNorm))) return true
  }
  return false
}

function normalizeMemoryList(list, maxItems, maxChars = MEMORY_LIMITS.itemMaxChars, { defaultCategory = '', now = Date.now(), fallbackAt = '', pruneExpired = false, withCategory = true } = {}) {
  const out = []
  for (const raw of (Array.isArray(list) ? list : [])) {
    let entry
    if (withCategory) {
      entry = normalizeFactItem(raw, { defaultCategory, maxChars, now, fallbackAt })
      if (!entry) continue
      if (isLowValueFactText(entry.text)) continue
      if (pruneExpired && isFactExpired(entry, now)) continue
    } else {
      const text = cleanItemText(raw, maxChars)
      if (!text) continue
      const at = toIsoDate(raw && typeof raw === 'object' ? raw.at : '', Number.isFinite(toTimestampMs(fallbackAt)) ? toTimestampMs(fallbackAt) : now)
      entry = { text, at }
    }
    const normEntry = normForEcho(entry.text).replace(/^(?:对方|她|他)/, '')
    const dupIdx = out.findIndex((item) => {
      const normItem = normForEcho(item.text).replace(/^(?:对方|她|他)/, '')
      return item.text === entry.text
        || item.text.includes(entry.text)
        || entry.text.includes(item.text)
        || (normEntry && normItem && normEntry === normItem)
    })
    if (dupIdx >= 0) {
      const prev = out[dupIdx]
      const kept = entry.text.length >= prev.text.length ? entry : prev
      out.splice(dupIdx, 1)
      out.push(kept)
    } else {
      out.push(entry)
    }
  }
  return out.slice(-maxItems)
}

// ---- 第二刀：情绪状态归一化、24h 回落、硬信号检测与熔断 ----

/** 归一化情绪状态并执行 24 小时无更新自动回落 neutral（绝不碰熔断锁） */
function normalizeEmotionState(rawEmotion = {}, now = Date.now()) {
  const base = emptyEmotionState()
  if (!rawEmotion || typeof rawEmotion !== 'object') return base
  const state = EMOTION_STATES.includes(rawEmotion.state) ? rawEmotion.state : 'neutral'
  const rawInt = Number(rawEmotion.intensity)
  const intensity = Number.isFinite(rawInt) ? Math.min(3, Math.max(1, Math.round(rawInt))) : 1
  const updatedMs = toTimestampMs(rawEmotion.updated_at)
  const updated_at = Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : ''
  const consecutiveUpset3 = Math.max(0, Math.floor(Number(rawEmotion.consecutiveUpset3 || 0) || 0))

  if (state !== 'neutral' && Number.isFinite(updatedMs) && (now - updatedMs >= EMOTION_DECAY_MS)) {
    return {
      state: 'neutral',
      intensity: 1,
      updated_at,
      consecutiveUpset3: 0,
    }
  }
  return { state, intensity, updated_at, consecutiveUpset3 }
}

function normalizeEmotionBreaker(rawBreaker = {}) {
  const base = emptyEmotionBreaker()
  if (!rawBreaker || typeof rawBreaker !== 'object') return base
  return {
    active: Boolean(rawBreaker.active),
    triggeredAt: typeof rawBreaker.triggeredAt === 'string' ? rawBreaker.triggeredAt : '',
    reason: typeof rawBreaker.reason === 'string' ? rawBreaker.reason : '',
    detail: typeof rawBreaker.detail === 'string' ? rawBreaker.detail : '',
    frozen: Boolean(rawBreaker.frozen || rawBreaker.active),
    frozenDraftIds: Array.isArray(rawBreaker.frozenDraftIds) ? rawBreaker.frozenDraftIds.slice(0, 50) : [],
    addedToAiDisabled: Boolean(rawBreaker.addedToAiDisabled),
    releasedAt: typeof rawBreaker.releasedAt === 'string' ? rawBreaker.releasedAt : '',
    releasedBy: typeof rawBreaker.releasedBy === 'string' ? rawBreaker.releasedBy : '',
  }
}

/**
 * 代码硬信号检测（不依赖模型判断）：
 * 1) 短时间连发追问：3 分钟内对方连发 >= 3 条（自上一条我方回复起，或显式 burstCount >= 3）
 * 2) 单条消息长度骤降：最近 >= 3 条有效对方文本平均长度 >= 15 字，当前消息 <= 4 字且 <= 均值 * 0.25
 * 3) 负向词命中：命中 NEGATIVE_SIGNAL_WORDS 或硬红线词 REDLINE_WORDS
 */
function detectHardSignals({ incoming = '', messages = [], learning = {}, incomingMeta = {}, now = Date.now() } = {}) {
  const rawIncoming = stripAiTag(incoming)
  const cleanIncoming = rawIncoming.replace(/\s+/g, ' ').trim()
  const history = Array.isArray(messages) && messages.length
    ? messages
    : (Array.isArray(learning?.messages) ? learning.messages : [])

  // 1) 短时间连发追问
  const trailingContact = []
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i]
    if (!item || !item.text) continue
    if (item.role === 'me') break
    if (item.role === 'contact') trailingContact.unshift(item)
  }
  const incomingTs = toTimestampMs(incomingMeta?.sentAt || incomingMeta?.incomingSentAt || incomingMeta?.timestamp)
  const refNow = Number.isFinite(incomingTs) ? incomingTs : now
  const windowStart = refNow - HARD_SIGNAL_CONFIG.rapidFollowupWindowMs
  const timestamps = []
  for (const item of trailingContact) {
    const ts = toTimestampMs(item.at || item.ts || item.sentAt)
    if (Number.isFinite(ts) && ts >= windowStart && ts <= refNow + 60000) timestamps.push(ts)
  }
  if (Array.isArray(incomingMeta?.recentIncomingTimestamps)) {
    for (const rawTs of incomingMeta.recentIncomingTimestamps) {
      const ts = toTimestampMs(rawTs)
      if (Number.isFinite(ts) && ts >= windowStart && ts <= refNow + 60000) timestamps.push(ts)
    }
  }
  // 防止 history 尾部已包含当前这条造成重复计数
  const lastTrailing = trailingContact.at(-1)
  const alreadyInTrailing = Boolean(
    lastTrailing
    && stripAiTag(lastTrailing.text) === cleanIncoming
    && Number.isFinite(toTimestampMs(lastTrailing.at || lastTrailing.ts || lastTrailing.sentAt)),
  )
  const recentBurstCount = timestamps.length + (cleanIncoming && !alreadyInTrailing ? 1 : 0)
  const metaBurstCount = Number(incomingMeta?.burstCount || incomingMeta?.consecutiveIncoming || 0) || 0
  const rapidFollowup = Math.max(recentBurstCount, metaBurstCount) >= HARD_SIGNAL_CONFIG.rapidFollowupMinCount

  // 2) 单条消息长度骤降
  const currentChars = [...cleanIncoming.replace(/\s+/g, '')].length
  let lengthDrop = false
  let baselineAvg = 0
  if (cleanIncoming && !MEDIA_ONLY_RE.test(cleanIncoming) && currentChars > 0 && currentChars <= HARD_SIGNAL_CONFIG.lengthDropMaxCurrentChars) {
    const priorContactTexts = history
      .filter((m) => m?.role === 'contact' && m?.text)
      .map((m) => stripAiTag(m.text).replace(/\s+/g, ''))
      .filter((t) => t && !MEDIA_ONLY_RE.test(t))
    if (priorContactTexts.at(-1) === cleanIncoming.replace(/\s+/g, '')) {
      priorContactTexts.pop()
    }
    const sample = priorContactTexts.slice(-8)
    if (sample.length >= HARD_SIGNAL_CONFIG.lengthDropMinHistoryCount) {
      baselineAvg = sample.reduce((sum, t) => sum + [...t].length, 0) / sample.length
      if (baselineAvg >= HARD_SIGNAL_CONFIG.lengthDropBaselineMinAvg && currentChars <= baselineAvg * HARD_SIGNAL_CONFIG.lengthDropRatio) {
        lengthDrop = true
      }
    } else if (
      sample.length === 0
      && Number(learning?.contactStyle?.sampleCount || 0) >= HARD_SIGNAL_CONFIG.lengthDropMinHistoryCount
      && Number(learning?.contactStyle?.avgLength || 0) >= HARD_SIGNAL_CONFIG.lengthDropBaselineMinAvg
      && currentChars <= Number(learning.contactStyle.avgLength) * HARD_SIGNAL_CONFIG.lengthDropRatio
    ) {
      baselineAvg = Number(learning.contactStyle.avgLength)
      lengthDrop = true
    }
  }

  // 3) 负向词与硬红线词命中
  const matchedNegativeWords = NEGATIVE_SIGNAL_WORDS.filter((w) => cleanIncoming.includes(w))
  const matchedRedlineWords = REDLINE_WORDS.filter((w) => cleanIncoming.includes(w))
  const negativeWord = matchedNegativeWords.length > 0 || matchedRedlineWords.length > 0
  const redlineWord = matchedRedlineWords.length > 0

  const signals = []
  if (rapidFollowup) signals.push('rapid_followup')
  if (lengthDrop) signals.push('length_drop')
  if (negativeWord) signals.push('negative_word')
  if (redlineWord) signals.push('redline_word')

  return {
    hit: signals.length > 0,
    signals,
    rapidFollowup,
    lengthDrop,
    negativeWord,
    redlineWord,
    matchedNegativeWords,
    matchedRedlineWords,
    details: { recentBurstCount, metaBurstCount, currentChars, baselineAvg: Math.round(baselineAvg * 10) / 10 },
  }
}

/** 评估情绪变更与联系人级熔断（updated_at 只能由代码写，绝不采纳模型传来的时间戳） */
function evaluateEmotionAndBreaker(currentMemory, { incoming = '', emotionDelta = null, hardSignals = null, now = Date.now() } = {}) {
  const iso = new Date(now).toISOString()
  const prevEmotion = normalizeEmotionState(currentMemory?.emotion, now)
  let breaker = normalizeEmotionBreaker(currentMemory?.emotionBreaker)
  const signals = hardSignals || detectHardSignals({ incoming, now })

  let nextEmotion = { ...prevEmotion }
  const hasModelEmotion = Boolean(emotionDelta && typeof emotionDelta === 'object' && EMOTION_STATES.includes(emotionDelta.state))

  if (hasModelEmotion) {
    const rawInt = Number(emotionDelta.intensity)
    const intensity = Number.isFinite(rawInt) ? Math.min(3, Math.max(1, Math.round(rawInt))) : 1
    const state = emotionDelta.state
    const consecutiveUpset3 = (state === 'upset' && intensity === 3) ? (prevEmotion.consecutiveUpset3 + 1) : 0
    nextEmotion = {
      state,
      intensity,
      updated_at: iso,
      consecutiveUpset3,
    }
  } else if (signals.redlineWord) {
    nextEmotion = {
      state: 'boundary_risk',
      intensity: 3,
      updated_at: iso,
      consecutiveUpset3: 0,
    }
  } else if (signals.negativeWord && (nextEmotion.state === 'neutral' || nextEmotion.state === 'positive' || nextEmotion.state === 'curious')) {
    nextEmotion = {
      state: 'impatient',
      intensity: 2,
      updated_at: iso,
      consecutiveUpset3: 0,
    }
  }

  // 若同时命中硬红线词，情绪最低抬升至 boundary_risk@3
  if (signals.redlineWord && !(nextEmotion.state === 'boundary_risk' && nextEmotion.intensity === 3)) {
    nextEmotion = {
      ...nextEmotion,
      state: 'boundary_risk',
      intensity: 3,
      updated_at: iso,
    }
  }

  let triggerReason = ''
  let triggerDetail = ''
  if (signals.redlineWord) {
    triggerReason = 'redline_word'
    triggerDetail = `命中硬红线词：${signals.matchedRedlineWords.join('、')}`
  } else if (nextEmotion.state === 'boundary_risk' && nextEmotion.intensity >= 2) {
    triggerReason = 'boundary_risk_high'
    triggerDetail = `单次 boundary_risk（intensity=${nextEmotion.intensity}）`
  } else if (nextEmotion.consecutiveUpset3 >= 2) {
    triggerReason = 'consecutive_upset_3'
    triggerDetail = `连续 ${nextEmotion.consecutiveUpset3} 次 upset（intensity=3）`
  }

  let triggeredNow = false
  if (triggerReason && !breaker.active) {
    triggeredNow = true
    breaker = {
      ...breaker,
      active: true,
      triggeredAt: iso,
      reason: triggerReason,
      detail: triggerDetail,
      frozen: true,
      releasedAt: '',
      releasedBy: '',
    }
  }

  return { emotion: nextEmotion, emotionBreaker: breaker, triggeredNow, hardSignals: signals }
}

/** 熔断落点执行：停用该联系人自动发送、标转人工、冻结草稿、记日志 */
function applyEmotionBreakerSideEffects(storage, contactName, breaker = {}, { now = Date.now() } = {}) {
  const name = String(contactName || '').trim()
  if (!storage || typeof storage.get !== 'function' || typeof storage.update !== 'function' || !name) {
    return { addedToAiDisabled: false, frozenDraftIds: [] }
  }
  const iso = new Date(now).toISOString()
  const state = storage.get() || {}
  const automation = { ...(state.automation || {}) }
  const disabled = Array.isArray(automation.aiDisabledContacts) ? [...automation.aiDisabledContacts] : []
  let addedToAiDisabled = Boolean(breaker.addedToAiDisabled)
  if (!disabled.includes(name)) {
    disabled.push(name)
    addedToAiDisabled = true
  }
  automation.aiDisabledContacts = disabled

  const frozenDraftIds = [...(breaker.frozenDraftIds || [])]
  const pendingDrafts = (Array.isArray(state.pendingDrafts) ? state.pendingDrafts : []).map((draft) => {
    if (draft?.name !== name) return draft
    if (draft.id !== undefined && !frozenDraftIds.includes(draft.id)) frozenDraftIds.push(draft.id)
    if (draft.status === 'frozen') return draft
    return {
      ...draft,
      status: 'frozen',
      frozenAt: iso,
      frozenReason: breaker.reason || 'contact_emotion_breaker',
    }
  })

  const contacts = (Array.isArray(state.contacts) ? state.contacts : []).map((c) => {
    if (c?.name !== name) return c
    return {
      ...c,
      profile: {
        ...(c.profile || {}),
        handoff: true,
        handoffReason: breaker.reason || 'contact_emotion_breaker',
        handoffAt: iso,
      },
    }
  })

  storage.update({ automation, pendingDrafts, contacts })
  storage.addLog?.({
    type: 'contact_emotion_breaker_triggered',
    message: `已触发联系人级熔断并转人工：${name}（${breaker.detail || breaker.reason || '情绪高风险'}）`,
    detail: { name, reason: breaker.reason, detail: breaker.detail, frozenDraftIds },
  })
  return { addedToAiDisabled, frozenDraftIds }
}

/** 人工解除熔断后的存储联动：恢复自动发送资格、取消转人工、解冻草稿 */
function releaseEmotionBreakerSideEffects(storage, contactName, breaker = {}, { operator = 'manual', now = Date.now(), unfreezeDrafts = true } = {}) {
  const name = String(contactName || '').trim()
  if (!storage || typeof storage.get !== 'function' || typeof storage.update !== 'function' || !name) return
  const iso = new Date(now).toISOString()
  const state = storage.get() || {}
  const automation = { ...(state.automation || {}) }
  const disabled = Array.isArray(automation.aiDisabledContacts) ? [...automation.aiDisabledContacts] : []
  if (breaker.addedToAiDisabled !== false) {
    automation.aiDisabledContacts = disabled.filter((item) => item !== name)
  }

  let pendingDrafts = Array.isArray(state.pendingDrafts) ? state.pendingDrafts : []
  if (unfreezeDrafts) {
    pendingDrafts = pendingDrafts.map((draft) => {
      if (draft?.name !== name || draft?.status !== 'frozen') return draft
      const { frozenAt: _fa, frozenReason: _fr, ...rest } = draft
      return { ...rest, status: 'pending' }
    })
  }

  const contacts = (Array.isArray(state.contacts) ? state.contacts : []).map((c) => {
    if (c?.name !== name) return c
    const profile = { ...(c.profile || {}) }
    delete profile.handoff
    delete profile.handoffReason
    delete profile.handoffAt
    return { ...c, profile }
  })

  storage.update({ automation, pendingDrafts, contacts })
  storage.addLog?.({
    type: 'contact_emotion_breaker_released',
    message: `已人工解除 ${name} 的情绪熔断锁（操作人：${operator}，${iso}）`,
    detail: { name, operator, unfreezeDrafts },
  })
}

// ---- 第三刀：关系升档、30 天降档与锁定 ----

function normalizeTierSignals(rawSignals = {}) {
  const base = emptyTierSignals()
  if (!rawSignals || typeof rawSignals !== 'object') return base
  const activeDates = [...new Set((Array.isArray(rawSignals.activeDates) ? rawSignals.activeDates : []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d))))].slice(-365)
  const relationAnchors = (Array.isArray(rawSignals.relationAnchors) ? rawSignals.relationAnchors : [])
    .filter((a) => a && typeof a === 'object' && a.text && a.source_quote)
    .slice(-MEMORY_LIMITS.relationAnchorsMax)
  return {
    effectiveBidirectionalTurns: Math.max(0, Math.floor(Number(rawSignals.effectiveBidirectionalTurns || 0) || 0)),
    activeDates,
    activeDays: Math.max(activeDates.length, Math.floor(Number(rawSignals.activeDays || 0) || 0)),
    relationAnchors,
    lastBidirectionalAt: typeof rawSignals.lastBidirectionalAt === 'string' ? rawSignals.lastBidirectionalAt : '',
    lastTierDecayAt: typeof rawSignals.lastTierDecayAt === 'string' ? rawSignals.lastTierDecayAt : '',
    lastTurnRole: typeof rawSignals.lastTurnRole === 'string' ? rawSignals.lastTurnRole : '',
    lastTurnAt: typeof rawSignals.lastTurnAt === 'string' ? rawSignals.lastTurnAt : '',
  }
}

function stepDownTier(tier) {
  if (tier === 'vip_customer') return 'regular'
  if (tier === 'regular') return 'acquaintance'
  if (tier === 'acquaintance') return 'stranger'
  return tier
}

function isEffectiveMessageText(text) {
  const s = stripAiTag(text)
  if (!s || MEDIA_ONLY_RE.test(s) || MEMORY_NOISE_RE.test(s)) return false
  const meaningful = s.replace(/[\s\p{P}\p{Extended_Pictographic}]/gu, '')
  return [...meaningful].length >= 1
}

/**
 * 关系档位评估：
 * - 升档只认可观测信号（有效双向轮次、跨天活跃天数、明确关系锚点）
 * - vip_customer 永不纯靠聊天自动升：只准人工标注或「极高门槛(60轮+30天) + 已确认关系事实」双条件同时满足
 * - 30 天无双向互动自动降一档（不跌破 stranger；blocked 不自动变）
 * - tier_locked 为 true 时自动升降全部失效
 */
function evaluateRelationshipTier(memory, { now = Date.now(), newTurn = false, incoming = '', replyText = '', relationAnchor = null } = {}) {
  const iso = new Date(now).toISOString()
  let tier = RELATIONSHIP_TIERS.includes(memory?.relationship_tier) ? memory.relationship_tier : 'stranger'
  const tierLocked = Boolean(memory?.tier_locked)
  const signals = normalizeTierSignals(memory?.tierSignals)

  if (newTurn) {
    const validIn = isEffectiveMessageText(incoming)
    const validOut = isEffectiveMessageText(replyText)
    if (validIn && validOut) {
      signals.effectiveBidirectionalTurns += 1
      const dayKey = localDateStr(now)
      if (!signals.activeDates.includes(dayKey)) {
        signals.activeDates = [...signals.activeDates, dayKey].slice(-365)
      }
      signals.activeDays = Math.max(signals.activeDates.length, signals.activeDays)
      signals.lastBidirectionalAt = iso
      signals.lastTurnRole = 'bidirectional'
      signals.lastTurnAt = iso
    }
    if (relationAnchor && relationAnchor.text && relationAnchor.source_quote) {
      const exists = signals.relationAnchors.some((a) => a.text === relationAnchor.text)
      if (!exists) {
        signals.relationAnchors = [
          ...signals.relationAnchors,
          { ...relationAnchor, at: relationAnchor.at || iso, verified: true },
        ].slice(-MEMORY_LIMITS.relationAnchorsMax)
      }
    }
  }

  if (tierLocked || tier === 'blocked') {
    return { relationship_tier: tier, tier_locked: tierLocked, tierSignals: signals, changed: false }
  }

  const prevTier = tier
  // 1) 30 天无双向互动自动降一档
  const lastActiveMs = toTimestampMs(signals.lastBidirectionalAt)
  const lastDecayMs = toTimestampMs(signals.lastTierDecayAt)
  const anchorMs = Math.max(
    Number.isFinite(lastActiveMs) ? lastActiveMs : 0,
    Number.isFinite(lastDecayMs) ? lastDecayMs : 0,
  )
  let decayedNow = false
  if (tier !== 'stranger' && Number.isFinite(lastActiveMs) && anchorMs > 0 && (now - anchorMs >= TIER_DECAY_INACTIVE_MS)) {
    tier = stepDownTier(tier)
    signals.lastTierDecayAt = iso
    decayedNow = true
  }

  // 2) 未在本轮降档时，按观测信号评估自动升档（vip_customer 不靠普通指标自动升）
  if (!decayedNow) {
    const turns = signals.effectiveBidirectionalTurns
    const days = Math.max(signals.activeDays, signals.activeDates.length)
    const hasVipAnchor = signals.relationAnchors.some(
      (a) => a.verified && VIP_ANCHOR_RE.test(`${a.text} ${a.source_quote}`),
    )

    if (tier === 'regular') {
      if (
        turns >= RELATIONSHIP_TIER_THRESHOLDS.vip_customer.minTurns
        && days >= RELATIONSHIP_TIER_THRESHOLDS.vip_customer.minActiveDays
        && hasVipAnchor
      ) {
        tier = 'vip_customer'
      }
    } else if (tier === 'stranger' || tier === 'acquaintance') {
      if (
        turns >= RELATIONSHIP_TIER_THRESHOLDS.regular.minTurns
        && days >= RELATIONSHIP_TIER_THRESHOLDS.regular.minActiveDays
      ) {
        tier = 'regular'
      } else if (
        turns >= RELATIONSHIP_TIER_THRESHOLDS.acquaintance.minTurns
        && days >= RELATIONSHIP_TIER_THRESHOLDS.acquaintance.minActiveDays
      ) {
        tier = 'acquaintance'
      }
    }
  }

  return {
    relationship_tier: tier,
    tier_locked: tierLocked,
    tierSignals: signals,
    changed: tier !== prevTier,
  }
}

function normalizeContactMemory(raw = {}, contact = {}, { now = Date.now(), pruneExpired = false } = {}) {
  const base = emptyContactMemory(contact)
  const callName = String(raw?.callName || '').replace(/\s+/g, ' ').trim()
  const updatedAt = typeof raw?.updatedAt === 'string' ? raw.updatedAt : ''
  const fallbackAt = Number.isFinite(toTimestampMs(updatedAt)) ? updatedAt : new Date(now).toISOString()

  const normalized = {
    version: 2,
    contactName: String(raw?.contactName || base.contactName).trim(),
    contactId: String(raw?.contactId || base.contactId).trim(),
    updatedAt,
    callName: callName && !CALL_NAME_STOP_RE.test(callName) && !MEMORY_NOISE_RE.test(callName)
      ? [...callName].slice(0, MEMORY_LIMITS.callNameMaxChars).join('')
      : '',
    mentionedEvents: normalizeMemoryList(raw?.mentionedEvents, MEMORY_LIMITS.mentionedEventsMax, MEMORY_LIMITS.itemMaxChars, { defaultCategory: 'history_event', now, fallbackAt, pruneExpired }),
    preferences: normalizeMemoryList(raw?.preferences, MEMORY_LIMITS.preferencesMax, MEMORY_LIMITS.itemMaxChars, { defaultCategory: 'preference', now, fallbackAt, pruneExpired }).map((item) => {
      if (item.category === 'preference' && /(?:忌口|过敏|不能吃|雷区|忌讳|禁忌)/.test(item.text)) {
        return { ...item, category: 'taboo', expires_at: null }
      }
      return item
    }),
    unfinishedTopics: normalizeMemoryList(raw?.unfinishedTopics, MEMORY_LIMITS.unfinishedTopicsMax, MEMORY_LIMITS.itemMaxChars, { defaultCategory: 'need_or_intent', now, fallbackAt, pruneExpired }),
    recentSummary: normalizeMemoryList(raw?.recentSummary, MEMORY_LIMITS.recentSummaryMax, MEMORY_LIMITS.summaryMaxChars, { now, fallbackAt, pruneExpired: false, withCategory: false }),
    facts: normalizeMemoryList(raw?.facts, MEMORY_LIMITS.factsMax, MEMORY_LIMITS.itemMaxChars, { now, fallbackAt, pruneExpired }),
    emotion: normalizeEmotionState(raw?.emotion, now),
    emotionBreaker: normalizeEmotionBreaker(raw?.emotionBreaker),
    moodLow: normalizeMoodLowState(raw?.moodLow),
    topicWarmth: normalizeTopicWarmthState(raw?.topicWarmth),
    relationship_tier: RELATIONSHIP_TIERS.includes(raw?.relationship_tier) ? raw.relationship_tier : 'stranger',
    tier_locked: Boolean(raw?.tier_locked),
    tierSignals: normalizeTierSignals(raw?.tierSignals),
    ...(raw?.tierSuggestion && typeof raw.tierSuggestion === 'object' ? { tierSuggestion: raw.tierSuggestion } : {}),
  }
  return normalized
}

// ---- 第四刀：滑窗切批、逐字溯源校验、推断事实拒绝、Piggyback 解析、召回与格式拦截 ----

/**
 * 输入滑窗与切批防攒错三条：
 * - 最近 K=10 条、总字符 2500 封顶
 * - 会话静默 M=10 分钟切批
 * - 防攒错 1：新作品卡进来立即切批
 * - 防攒错 2：单批 12 条封顶
 * - 防攒错 3：收尾词 + 新开场词出现即切批
 */
function buildMemorySlidingWindow(messages = [], options = {}) {
  const maxMessages = Number(options.maxMessages) || SLIDING_WINDOW_CONFIG.maxMessages
  const maxChars = Number(options.maxChars) || SLIDING_WINDOW_CONFIG.maxChars
  const silenceSplitMs = Number(options.silenceSplitMs) || SLIDING_WINDOW_CONFIG.silenceSplitMs
  const batchMaxMessages = Number(options.batchMaxMessages) || SLIDING_WINDOW_CONFIG.batchMaxMessages

  const list = (Array.isArray(messages) ? messages : [])
    .map((item) => ({
      role: item?.role === 'me' ? 'me' : 'contact',
      text: stripAiTag(item?.text || ''),
      at: item?.at || item?.sentAt || item?.ts || '',
      isMediaCard: Boolean(item?.isMediaCard || item?.mediaKind || MEDIA_CARD_RE.test(stripAiTag(item?.text || ''))),
    }))
    .filter((item) => item.text)

  if (!list.length) {
    return { windowMessages: [], batches: [], splitReasons: [], totalChars: 0 }
  }

  const batches = []
  const splitReasons = []
  let currentBatch = []
  let batchSawClosing = false

  for (let i = 0; i < list.length; i += 1) {
    const curr = list[i]
    const prev = currentBatch.at(-1)
    let splitReason = ''

    if (currentBatch.length > 0) {
      if (curr.isMediaCard) {
        splitReason = 'new_media_card'
      } else if (currentBatch.length >= batchMaxMessages) {
        splitReason = 'batch_max_12'
      } else {
        const prevTs = toTimestampMs(prev?.at)
        const currTs = toTimestampMs(curr.at)
        if (Number.isFinite(prevTs) && Number.isFinite(currTs) && (currTs - prevTs >= silenceSplitMs)) {
          splitReason = 'silence_10m'
        } else if (batchSawClosing && OPENING_WORDS_RE.test(curr.text)) {
          splitReason = 'closing_then_opening'
        }
      }
    }

    if (splitReason) {
      batches.push(currentBatch)
      splitReasons.push(splitReason)
      currentBatch = [curr]
      batchSawClosing = CLOSING_WORDS_RE.test(curr.text)
    } else {
      currentBatch.push(curr)
      if (CLOSING_WORDS_RE.test(curr.text)) batchSawClosing = true
    }
  }
  if (currentBatch.length) batches.push(currentBatch)

  const activeBatch = batches.at(-1) || []
  const cappedByK = activeBatch.slice(-maxMessages)

  // 从最新往前累积，总字符不超过 maxChars（2500）
  const keptReversed = []
  let totalChars = 0
  for (let i = cappedByK.length - 1; i >= 0; i -= 1) {
    const item = cappedByK[i]
    const len = [...item.text].length
    if (keptReversed.length === 0) {
      const clippedText = len > maxChars ? [...item.text].slice(0, maxChars).join('') : item.text
      keptReversed.push({ ...item, text: clippedText })
      totalChars += [...clippedText].length
    } else if (totalChars + len <= maxChars) {
      keptReversed.push(item)
      totalChars += len
    } else {
      break
    }
  }

  return {
    windowMessages: keptReversed.reverse(),
    batches,
    splitReasons,
    totalChars,
  }
}

/**
 * source_quote 逐字校验口径：
 * 保留全部标点（不去标点），仅做空白归一化（\s+ -> 单空格 + trim）；
 * 必须在滑窗内单条对方原话（role === 'contact'）中连续命中，长度 >= 2。
 */
function verifySourceQuote(sourceQuote, windowMessages = []) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim()
  const q = norm(sourceQuote)
  if (!q || [...q].length < 2) return false
  const contactTexts = (Array.isArray(windowMessages) ? windowMessages : [])
    .filter((m) => m && m.role !== 'me' && m.text)
    .map((m) => norm(m.text))
  return contactTexts.some((text) => text.includes(q))
}

function extractFactPayloadTokens(factTextStr) {
  const cleaned = String(factTextStr || '')
    .replace(/^(?:对方)?(?:是|在|住|喜欢|爱吃|爱喝|爱看|爱玩|养了|忌口|过敏|讨厌吃?|不喜欢|不爱吃|不能吃|不吃|别放|打算|准备|需要|想买|想找|从事|做)?/i, '')
    .replace(/^(?:称呼|自称|职业|工作|身份|住址|居住地|学历|忌口|过敏|偏好|喜好|需求|打算|事件)[：:\s]*/i, '')
    .trim()
  const asciiTokens = (cleaned.match(/[a-zA-Z0-9]{2,}/g) || []).map((t) => t.toLowerCase())
  const zhChunks = cleaned.match(/[\u4e00-\u9fa5]{2,}/g) || []
  const zhBigrams = []
  for (const chunk of zhChunks) {
    if (chunk.length <= 2) {
      zhBigrams.push(chunk)
    } else {
      for (let i = 0; i <= chunk.length - 2; i += 1) {
        const bg = chunk.slice(i, i + 2)
        if (!RECALL_STOP_BIGRAMS.has(bg)) zhBigrams.push(bg)
      }
    }
  }
  return { cleaned, asciiTokens, zhChunks, zhBigrams }
}

/**
 * 推断事实代码层拒绝口径：
 * 1) 含推测词汇（疑似/可能/大概/估计/应该/似乎/推测/猜测）一律拒绝；
 * 2) 若涉及身份/职业/住址/学历等属性（或 category === 'identity'），必须同时满足：
 *    a. 事实的核心属性值（如"程序员"、"杭州"）逐字出现在 source_quote 中；
 *    b. source_quote 本身带有第一人称明确自述标志（如"我是/我做/我在...工作/我住/叫我..."）；
 * 3) 其他类别事实也必须满足核心关键词直接出现在 source_quote 中（防止强行跨语义脑补）。
 */
function isInferredFact(fact, windowMessages = []) {
  if (!fact || typeof fact !== 'object') return true
  const text = String(fact.text || '').trim()
  const quote = String(fact.source_quote || '').replace(/\s+/g, ' ').trim()
  if (!text || !quote) return true
  if (SPECULATIVE_FACT_RE.test(text)) return true
  if (!verifySourceQuote(quote, windowMessages)) return true

  const quoteLower = quote.toLowerCase()
  const { cleaned, asciiTokens, zhChunks, zhBigrams } = extractFactPayloadTokens(text)
  const isIdentityFact = fact.category === 'identity' || IDENTITY_ATTR_RE.test(text)

  if (isIdentityFact) {
    // 核心值必须直接出现在原话里（例如 "职业：程序员" -> "程序员" 必须在 source_quote 中）
    const coreMatched = (zhChunks.length > 0 && zhChunks.every((c) => quote.includes(c) || (c.length > 4 && zhBigrams.some((bg) => quote.includes(bg)))))
      || (asciiTokens.length > 0 && asciiTokens.every((t) => quoteLower.includes(t)))
    if (!coreMatched) return true
    if (!SELF_DECLARATION_RE.test(quote)) return true
    return false
  }

  // 非 identity 事实：至少有一项核心实体/词组直接落在 source_quote 中
  if (cleaned && quote.includes(cleaned)) return false
  if (asciiTokens.some((t) => quoteLower.includes(t))) return false
  if (zhChunks.some((c) => quote.includes(c))) return false
  if (zhBigrams.some((bg) => quote.includes(bg))) return false
  return true
}

/** 对 Piggyback 产出的 delta.facts 执行四重代码硬过滤：噪声过滤 -> source_quote 逐字校验 -> 推断拒绝 -> 分类+TTL 计算 */
function validateAndFilterDeltaFacts(rawFacts = [], windowMessages = [], now = Date.now()) {
  const accepted = []
  const rejected = []
  const iso = new Date(now).toISOString()
  for (const raw of (Array.isArray(rawFacts) ? rawFacts : [])) {
    if (!raw || typeof raw !== 'object') continue
    const text = cleanItemText(raw.text, MEMORY_LIMITS.itemMaxChars)
    const source_quote = String(raw.source_quote || '').replace(/\s+/g, ' ').trim()
    if (!text) {
      rejected.push({ raw, reason: 'empty_or_noise' })
      continue
    }
    if (!verifySourceQuote(source_quote, windowMessages)) {
      rejected.push({ raw, reason: 'source_quote_mismatch' })
      continue
    }
    const category = FACT_CATEGORIES.includes(raw.category) ? raw.category : inferLegacyCategory(text)
    const candidate = { text, source_quote, category, at: iso }
    if (isInferredFact(candidate, windowMessages)) {
      rejected.push({ raw, reason: 'inferred_fact_rejected' })
      continue
    }
    accepted.push({
      text,
      source_quote: source_quote.slice(0, 120),
      category,
      at: iso,
      expires_at: computeExpiresAt(category, iso),
      verified: true,
    })
  }
  return { accepted, rejected }
}

/**
 * Piggyback 响应解析器（第四刀③）：
 * 支持三种形态：
 * 1) 正文 + `<memory_delta>{...}</memory_delta>`（主流形态）
 * 2) JSON 对象 `{"reply": "...", "memory_delta": {...}}`
 * 3) 纯文本（无 delta）
 * 若 delta JSON 损坏/截断/字段非法，只丢弃 delta 并返回 deltaError，绝不损坏或阻塞主回复正文。
 */
function parsePiggybackResponse(rawText) {
  const raw = String(rawText || '').trim()
  if (!raw) return { replyText: '', delta: null, deltaError: null }

  // 形态 1：带 <memory_delta> 标签（含未闭合截断标签）
  const tagIdx = raw.search(/<memory_delta\b[^>]*>/i)
  if (tagIdx >= 0) {
    const replyPart = raw.slice(0, tagIdx).trim()
    const tagSection = raw.slice(tagIdx)
    const closedMatch = tagSection.match(/<memory_delta\b[^>]*>([\s\S]*?)<\/memory_delta>/i)
    if (!closedMatch) {
      return { replyText: replyPart, delta: null, deltaError: 'unclosed_memory_delta_tag' }
    }
    const jsonBody = closedMatch[1].replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    if (!jsonBody) return { replyText: replyPart, delta: null, deltaError: 'empty_memory_delta' }
    try {
      const parsed = JSON.parse(jsonBody)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { replyText: replyPart, delta: null, deltaError: 'invalid_memory_delta_shape' }
      }
      return { replyText: replyPart, delta: parsed, deltaError: null }
    } catch (error) {
      return { replyText: replyPart, delta: null, deltaError: `bad_delta_json:${error.message}` }
    }
  }

  // 形态 2：整体为 JSON（或截断 JSON 但含完整 "reply" 字段）
  if (/^\s*\{/.test(raw) && /"reply"\s*:/.test(raw)) {
    try {
      const obj = JSON.parse(raw)
      if (obj && typeof obj.reply === 'string') {
        const rawDelta = obj.memory_delta !== undefined ? obj.memory_delta : obj.delta
        if (rawDelta === undefined || rawDelta === null) {
          return { replyText: obj.reply.trim(), delta: null, deltaError: null }
        }
        if (typeof rawDelta !== 'object' || Array.isArray(rawDelta)) {
          return { replyText: obj.reply.trim(), delta: null, deltaError: 'invalid_memory_delta_type' }
        }
        return { replyText: obj.reply.trim(), delta: rawDelta, deltaError: null }
      }
    } catch {
      const replyMatch = raw.match(/^\s*\{\s*"reply"\s*:\s*"((?:\\.|[^"\\])*)"/)
      if (replyMatch) {
        try {
          const salvagedReply = JSON.parse(`"${replyMatch[1]}"`)
          return { replyText: String(salvagedReply || '').trim(), delta: null, deltaError: 'truncated_piggyback_json' }
        } catch { /* fall through to leak detector */ }
      }
    }
  }

  return { replyText: raw, delta: null, deltaError: null }
}

/**
 * 出站拦截 ①：格式泄露检测（内部键名、残缺 JSON、结构化标签残片）
 */
function detectFormatLeak(replyText) {
  const text = String(replyText || '').trim()
  if (!text) return { leaked: false, reason: '' }
  const internalKeyRe = /\b(?:memory_delta|source_quote|relationship_tier|emotion_breaker|contact_emotion_breaker|expires_at|tier_locked|updated_at|need_or_intent|history_event|boundary_risk|vip_customer|relation_anchor|tier_signals)\b/i
  if (internalKeyRe.test(text)) {
    return { leaked: true, reason: 'internal_key_leak' }
  }
  if (/<\/?(?:memory_delta|contact_memory|output_format|core_rules|tone_and_examples|emotion_guardrail)\b[^>]*>?/i.test(text)) {
    return { leaked: true, reason: 'structured_tag_leak' }
  }
  if (/"(?:reply|delta|memory_delta|facts|emotion|state|intensity|category|text|source_quote)"\s*:/i.test(text)) {
    return { leaked: true, reason: 'json_key_leak' }
  }
  if (/^\s*[\[{]/.test(text) || /[\]}]\s*$/.test(text) || /[{}\[\]]\s*"[^"]+"\s*:/.test(text) || /"[^"]+"\s*:\s*[{["\d]/.test(text)) {
    return { leaked: true, reason: 'broken_json_fragment' }
  }
  return { leaked: false, reason: '' }
}

/**
 * 发送前召回拦截：
 * 正则扫召回触发词（上次你 / 之前说过 / 还记得你 / 咱俩之前），
 * 命中且记忆库查无对应有效（未过期）记录 → 拦截；查有对应记录 → 放行。
 */
function checkMemoryRecallGuard(replyText, memory = null, learning = {}, now = Date.now()) {
  const text = String(replyText || '').trim()
  if (!text || !RECALL_TRIGGER_RE.test(text)) {
    return { blocked: false, triggered: false, matchedTopic: '' }
  }

  const norm = memory ? normalizeContactMemory(memory, {}, { now, pruneExpired: true }) : null
  const activeFacts = filterActiveFacts(learning?.facts, now)
  const corpusParts = []
  if (norm) {
    if (norm.callName) corpusParts.push(norm.callName)
    for (const item of [...norm.facts, ...norm.mentionedEvents, ...norm.preferences, ...norm.unfinishedTopics, ...norm.recentSummary]) {
      if (item?.text) corpusParts.push(item.text)
    }
  }
  for (const f of activeFacts) {
    if (f?.text) corpusParts.push(f.text)
  }
  const corpus = corpusParts.join('\n')
  if (!corpus.trim()) {
    return { blocked: true, triggered: true, matchedTopic: '', reason: 'empty_memory_for_recall' }
  }

  const remainder = text
    .replace(/(?:上次你|之前说过|还记得你|咱俩之前)(?:[说提聊讲问]?[过到]?)?/g, ' ')
    .replace(/[，。！？!?~～、；;：:\s"'“”]+/g, ' ')
    .replace(/[呀呢吧啊哈哦噢啦嘛么吗]/g, '')
    .trim()

  const asciiTokens = (remainder.match(/[a-zA-Z0-9]{2,}/g) || []).map((t) => t.toLowerCase())
  const zhChunks = remainder.match(/[\u4e00-\u9fa5]{2,}/g) || []
  const candidateBigrams = []
  for (const chunk of zhChunks) {
    for (let i = 0; i <= chunk.length - 2; i += 1) {
      const bg = chunk.slice(i, i + 2)
      if (!RECALL_STOP_BIGRAMS.has(bg)) candidateBigrams.push(bg)
    }
  }

  const corpusLower = corpus.toLowerCase()
  const matchedAscii = asciiTokens.find((t) => corpusLower.includes(t))
  const matchedZh = candidateBigrams.find((bg) => corpus.includes(bg))
  if (matchedAscii || matchedZh) {
    return { blocked: false, triggered: true, matchedTopic: matchedZh || matchedAscii }
  }

  return { blocked: true, triggered: true, matchedTopic: '', reason: 'ungrounded_memory_recall' }
}

function extractMemoryFromTurn({ contact = {}, incoming = '', replyText = '', now = Date.now(), isPublicComment = false } = {}) {
  if (isPublicComment || isPublicCommentContext(contact)) return null
  const inc = stripAiTag(incoming)
  const rep = stripAiTag(replyText)
  if (!inc && !rep) return null
  const iso = new Date(now).toISOString()
  const patch = {
    mentionedEvents: [],
    preferences: [],
    unfinishedTopics: [],
    recentSummary: [],
    facts: [],
  }

  const realIncoming = inc && !MEDIA_ONLY_RE.test(inc) && !GREETING_ONLY_RE.test(inc) && !isEchoOfMyRecentReply(inc, contact)
  if (realIncoming) {
    // 1. 称呼提取（仅限对方明确自报称呼，过滤“我叫外卖/叫我起床”等动宾误命中）
    const callMatch = inc.match(/(?:你可以|平时)?(?:叫我|喊我|称呼我|我叫)([\u4e00-\u9fa5a-zA-Z0-9]{1,8}?)(?=就行|好了|吧|呀|哈|$|[，。！？\s])/)
    const rawCall = callMatch?.[1] || ''
    if (
      rawCall
      && !CALL_NAME_STOP_RE.test(rawCall)
      && !/^(?:了|过|着|个|声|一声|一下)|(?:外卖|滴滴|跑腿|快递|起床|吃饭|开黑|帮忙|名字|什么|啥)/.test(rawCall)
    ) {
      patch.callName = rawCall
      patch.facts.push({
        text: `称呼：${rawCall}`,
        category: 'identity',
        at: iso,
        expires_at: null,
        source_quote: callMatch[0].trim(),
        verified: true,
      })
    }

    const clauses = inc.split(/[，。！？!?\n；;]+/).map((s) => s.trim()).filter(Boolean)
    for (const clause of clauses) {
      if (GREETING_ONLY_RE.test(clause) || MEDIA_ONLY_RE.test(clause)) continue
      const isQuestion = /[?？]$/.test(clause) || /^(?:对了|话说)?(?:你|你们)?(?:平时|一般|最近)?.*(?:吗|呢|啥|怎么|哪|推荐|用什么)/.test(clause)

      // 2. 喜好与习惯/忌口/养宠
      const petMatch = clause.match(/(?:我|俺|家里|最近)?(?:新)?(?:养了|领养了)(?:一只|一条|两只|只|个)?([^，。！？!?]{2,20})/)
      if (petMatch && !isQuestion) {
        patch.preferences.push({
          text: `养了${petMatch[1].trim()}`,
          category: 'preference',
          at: iso,
          expires_at: computeExpiresAt('preference', iso),
          source_quote: clause,
        })
      }
      const likeMatch = clause.match(/^(?:我|俺|本人)?(?:其实|平时|一直|最近)?(?:最|超|超级|特别|挺|很|比较|蛮|还挺)?(?:喜欢|爱吃|爱喝|爱看|爱玩|爱听|偏爱|常喝|常吃|习惯|迷上)(?:了)?([^，。！？!?]{2,24})/)
      if (likeMatch && !isQuestion && !/^你/.test(likeMatch[1])) {
        const cleanClause = clause.replace(/^(?:其实|话说)/, '').trim()
        patch.preferences.push({
          text: cleanClause,
          category: 'preference',
          at: iso,
          expires_at: computeExpiresAt('preference', iso),
          source_quote: clause,
        })
      }
      const dislikeMatch = clause.match(/^(?:我|俺)?(?:不太|最讨厌|讨厌|不喜欢|不爱吃|不吃|不能吃|忌口|怕|对[^，。！？!?]{1,12}(?:过敏|忌口)|[^，。！？!?]{0,8}过敏)([^，。！？!?]{0,24})/)
      if (dislikeMatch && !isQuestion) {
        const isTaboo = /(?:忌口|过敏|不能吃|不吃)/.test(clause)
        const cat = isTaboo ? 'taboo' : 'preference'
        patch.preferences.push({
          text: clause,
          category: cat,
          at: iso,
          expires_at: computeExpiresAt(cat, iso),
          source_quote: clause,
        })
      }

      // 3. 提过的事（必须包含具体事件/安排词，去掉单靠「今天/最近/准备/打算/刚」等超泛词触发的误入库）
      if (!isQuestion && clause.length >= 4 && !isLowValueFactText(clause) && /(?:考完|加班|出差|旅游|露营|搬家|面试|考试|住院|发烧|感冒|手术|体检|辞职|入职|买了|换了|去吃|去了|约了|比赛|演出|看电影|演唱会|做完|学会|拿到|收到|受伤|摔了|修好|毕业|结婚|订婚)/.test(clause)) {
        const isIntent = /(?:明天|后天|下周|月底|下个月|准备|打算|周末)/.test(clause) && !/(?:昨天|前天|前几天|上周|刚|考完|去了|买了)/.test(clause)
        if (isIntent) {
          patch.mentionedEvents.push({
            text: clause,
            category: 'need_or_intent',
            at: iso,
            expires_at: computeExpiresAt('need_or_intent', iso),
            source_quote: clause,
          })
        } else {
          patch.mentionedEvents.push({
            text: clause,
            category: 'history_event',
            at: iso,
            expires_at: computeExpiresAt('history_event', iso),
            source_quote: clause,
          })
        }
      }

      // 4. 没聊完的话题（待定安排或对方抛出的真实提问）
      if (clause.length >= 4 && (
        /(?:周末|明天|后天|下周|下次|回头|改天|等下|晚点|过几天|还没|正在等|准备去|打算去|有空|结果呢|后来呢)/.test(clause)
        || (isQuestion && clause.length >= 5 && !/^(?:在吗|吃了吗|干嘛呢|睡了吗)[?？]?$/.test(clause))
      )) {
        patch.unfinishedTopics.push({
          text: clause,
          category: 'need_or_intent',
          at: iso,
          expires_at: computeExpiresAt('need_or_intent', iso),
          source_quote: clause,
        })
      }
    }

    const shortIn = [...inc].slice(0, 40).join('')
    const shortOut = rep ? [...rep].slice(0, 26).join('') : ''
    const summaryText = shortOut ? `对方「${shortIn}」；我回「${shortOut}」` : `对方提到「${shortIn}」`
    patch.recentSummary.push({ text: summaryText, at: iso })
  } else if (inc && !MEDIA_ONLY_RE.test(inc) && rep) {
    if (/[?？]$/.test(rep) && [...rep].length >= 5) {
      patch.unfinishedTopics.push({
        text: `我问了对方：${rep}`,
        category: 'need_or_intent',
        at: iso,
        expires_at: computeExpiresAt('need_or_intent', iso),
      })
    }
  }

  if (realIncoming && rep && /[?？]$/.test(rep) && [...rep].length >= 4) {
    patch.unfinishedTopics.push({
      text: `待对方回应：${rep}`,
      category: 'need_or_intent',
      at: iso,
      expires_at: computeExpiresAt('need_or_intent', iso),
    })
  }

  const hasUpdates = Boolean(
    patch.callName
    || patch.mentionedEvents.length
    || patch.preferences.length
    || patch.unfinishedTopics.length
    || patch.recentSummary.length
    || patch.facts.length,
  )
  return hasUpdates ? patch : null
}

function mergeFactsIntoMemory(memory, facts = [], now = Date.now()) {
  const iso = new Date(now).toISOString()
  const events = []
  const prefs = []
  const structuredFacts = []
  let callName = memory?.callName || ''
  for (const item of (Array.isArray(facts) ? facts : [])) {
    const text = cleanItemText(factText(item), MEMORY_LIMITS.itemMaxChars)
    if (!text) continue
    const at = item?.at && Number.isFinite(toTimestampMs(item.at)) ? new Date(item.at).toISOString() : iso
    const callHint = text.match(/^(?:称呼|自称)[：:]\s*([^\s，。；;]{1,12})/)
    if (callHint && !callName) {
      callName = callHint[1]
    }
    const category = FACT_CATEGORIES.includes(item?.category) ? item.category : inferLegacyCategory(text)
    const expires_at = computeExpiresAt(category, at)
    const factEntry = { text, at, category, expires_at }
    if (item?.source_quote) factEntry.source_quote = String(item.source_quote).slice(0, 120)
    structuredFacts.push(factEntry)
    if (category === 'preference' || category === 'taboo') {
      prefs.push(factEntry)
    } else if (category === 'history_event' || category === 'need_or_intent') {
      events.push(factEntry)
    }
  }
  return normalizeContactMemory({
    ...memory,
    callName,
    mentionedEvents: [...(memory?.mentionedEvents || []), ...events],
    preferences: [...(memory?.preferences || []), ...prefs],
    facts: [...(memory?.facts || []), ...structuredFacts],
    updatedAt: iso,
  }, {}, { now })
}

function mergeTopicIntoMemory(memory, topicText, now = Date.now()) {
  const cleaned = cleanTopicSummary(topicText)
  if (!cleaned || MEMORY_NOISE_RE.test(cleaned)) return memory
  const iso = new Date(now).toISOString()
  return normalizeContactMemory({
    ...memory,
    recentSummary: [...(memory?.recentSummary || []), { text: cleaned, at: iso }],
    updatedAt: iso,
  }, {}, { now })
}

/** 组 prompt 前先由代码切除所有过期事实（零 token 成本） */
function formatMemoryPromptBlock(memory, { now = Date.now(), maxChars = MEMORY_LIMITS.promptBlockMaxChars, anchorLimit = 2 } = {}) {
  if (!memory || typeof memory !== 'object') return ''
  const norm = normalizeContactMemory(memory, {}, { now, pruneExpired: true })
  const activeFacts = norm.facts.filter((f) => !isFactExpired(f, now))
  const activeEvents = norm.mentionedEvents.filter((f) => !isFactExpired(f, now))
  const activePrefs = norm.preferences.filter((f) => !isFactExpired(f, now))
  const activeTopics = norm.unfinishedTopics.filter((f) => !isFactExpired(f, now))

  const seenTexts = new Set()
  const canonicalFact = (t) => normForEcho(t).replace(/^(?:对方|她|他)/, '')
  const uniquePush = (items) => items.filter((item) => {
    if (!item?.text || isLowValueFactText(item.text)) return false
    const key = canonicalFact(item.text) || item.text
    if (seenTexts.has(key)) return false
    seenTexts.add(key)
    return true
  })

  const identityAndTaboo = uniquePush(activeFacts.filter((f) => f.category === 'identity' || f.category === 'taboo'))
  const otherFacts = uniquePush(activeFacts.filter((f) => f.category !== 'identity' && f.category !== 'taboo'))
  const eventsDedup = uniquePush(activeEvents)
  const prefsDedup = uniquePush(activePrefs)
  const topicsDedup = uniquePush(activeTopics)
  const anchorsDedup = uniquePush(Array.isArray(norm.tierSignals?.relationAnchors) ? norm.tierSignals.relationAnchors : [])
    .slice(-Math.max(0, Number(anchorLimit) || 0))

  const sections = []
  if (norm.callName) sections.push(`- 称呼：${norm.callName}`)
  if (anchorsDedup.length) {
    sections.push(`- 关系锚点：${anchorsDedup.map((item) => item.text).join('；')}`)
  }
  if (identityAndTaboo.length) {
    sections.push(`- 身份与禁忌：${identityAndTaboo.slice(-5).map((item) => item.text).join('；')}`)
  }
  if (eventsDedup.length) {
    const items = eventsDedup.slice(-5).map((item) => `${item.text}(${relativeTimeLabel(item.at, now)})`)
    sections.push(`- 提过的事：${items.join('；')}`)
  }
  if (prefsDedup.length) {
    const items = prefsDedup.slice(-5).map((item) => item.text)
    sections.push(`- 喜好与习惯：${items.join('；')}`)
  }
  if (otherFacts.length) {
    sections.push(`- 已确认事实：${otherFacts.slice(-5).map((item) => `${item.text}(${relativeTimeLabel(item.at, now)})`).join('；')}`)
  }
  if (topicsDedup.length) {
    const items = topicsDedup.slice(-3).map((item) => `${item.text}(${relativeTimeLabel(item.at, now)})`)
    sections.push(`- 没聊完的话题：${items.join('；')}`)
  }
  if (norm.recentSummary.length) {
    const items = norm.recentSummary.slice(-3).map((item) => `${item.text}(${relativeTimeLabel(item.at, now)})`)
    sections.push(`- 最近对话要点：${items.join('；')}`)
  }
  if (!sections.length) return ''

  const header = '【联系人本地记忆（仅记录对方此前在私信里真实提过的信息）】'
  const lines = [header]
  let total = header.length
  for (const line of sections) {
    if (total + line.length + 1 > maxChars) {
      const remaining = maxChars - total - 1
      if (remaining > 12) lines.push(`${[...line].slice(0, remaining - 1).join('')}…`)
      break
    }
    lines.push(line)
    total += line.length + 1
  }
  return lines.join('\n')
}

class ContactMemoryStore {
  constructor({ storage = null, memoryDir = '' } = {}) {
    this.storage = storage
    this.explicitMemoryDir = memoryDir || ''
    this.resolvedDir = undefined
    this.inMemory = new Map()
  }

  getDir() {
    if (this.resolvedDir !== undefined) return this.resolvedDir
    this.resolvedDir = resolveMemoryDir({ storage: this.storage, memoryDir: this.explicitMemoryDir })
    return this.resolvedDir
  }

  filePathFor(contactOrName) {
    const dir = this.getDir()
    const fileName = contactMemoryFileName(contactOrName)
    if (!dir || !fileName) return ''
    return path.join(dir, fileName)
  }

  read(contact, { now = Date.now(), pruneExpired = true } = {}) {
    const key = contactKeyOf(contact)
    if (!key) return emptyContactMemory(contact)
    const filePath = this.filePathFor(contact)
    let raw
    if (!filePath) {
      raw = this.inMemory.get(key) || emptyContactMemory(contact)
    } else {
      try {
        raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      } catch {
        raw = emptyContactMemory(contact)
      }
    }
    const normalized = normalizeContactMemory(raw, contact, { now, pruneExpired })
    const tierEval = evaluateRelationshipTier(normalized, { now, newTurn: false })
    return {
      ...normalized,
      relationship_tier: tierEval.relationship_tier,
      tier_locked: tierEval.tier_locked,
      tierSignals: tierEval.tierSignals,
    }
  }

  write(contact, memory, { now = Date.now(), pruneExpired = false } = {}) {
    const key = contactKeyOf(contact)
    if (!key) return emptyContactMemory(contact)
    const normalized = normalizeContactMemory({
      ...memory,
      contactName: memory?.contactName || (typeof contact === 'string' ? contact : contact?.name) || key,
      contactId: memory?.contactId || (typeof contact === 'object' ? contact?.id : '') || '',
      updatedAt: memory?.updatedAt || new Date(now).toISOString(),
    }, contact, { now, pruneExpired })
    const filePath = this.filePathFor(contact)
    if (!filePath) {
      this.inMemory.set(key, normalized)
      return normalized
    }
    const dir = path.dirname(filePath)
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), 'utf8')
      fs.renameSync(tmpPath, filePath)
    } catch (error) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch { /* ignore */ }
      throw error
    }
    return normalized
  }

  update(contact, patch = {}, now = Date.now()) {
    if (!contactKeyOf(contact) || !patch) return this.read(contact, { now })
    const current = this.read(contact, { now })
    const next = normalizeContactMemory({
      ...current,
      ...patch,
      callName: patch.callName || current.callName,
      mentionedEvents: [...current.mentionedEvents, ...(patch.mentionedEvents || [])],
      preferences: [...current.preferences, ...(patch.preferences || [])],
      unfinishedTopics: [...current.unfinishedTopics, ...(patch.unfinishedTopics || [])],
      recentSummary: [...current.recentSummary, ...(patch.recentSummary || [])],
      facts: [...current.facts, ...(patch.facts || [])],
      emotion: patch.emotion || current.emotion,
      emotionBreaker: patch.emotionBreaker || current.emotionBreaker,
      moodLow: patch.moodLow ? normalizeMoodLowState(patch.moodLow) : current.moodLow,
      topicWarmth: patch.topicWarmth ? normalizeTopicWarmthState(patch.topicWarmth) : current.topicWarmth,
      relationship_tier: patch.relationship_tier || current.relationship_tier,
      tier_locked: patch.tier_locked !== undefined ? Boolean(patch.tier_locked) : current.tier_locked,
      tierSignals: patch.tierSignals || current.tierSignals,
      updatedAt: new Date(now).toISOString(),
    }, contact, { now, pruneExpired: true })
    return this.write(contact, next, { now })
  }

  recordTurn({
    contact,
    incoming = '',
    replyText = '',
    now = Date.now(),
    isPublicComment = false,
    delta = null,
    hardSignals = null,
    windowMessages = null,
    incomingMeta = {},
    moodLowUsed = false,
  } = {}) {
    if (isPublicComment || isPublicCommentContext(contact)) return null
    const key = contactKeyOf(contact)
    if (!key) return null

    const current = this.read(contact, { now })
    const rulePatch = extractMemoryFromTurn({ contact, incoming, replyText, now, isPublicComment }) || {}

    const window = Array.isArray(windowMessages)
      ? windowMessages
      : buildMemorySlidingWindow([
          ...(Array.isArray(contact?.learning?.messages) ? contact.learning.messages : []),
          ...(incoming ? [{ role: 'contact', text: incoming, at: incomingMeta?.sentAt || new Date(now).toISOString() }] : []),
        ], { now }).windowMessages

    // 校验模型 Piggyback 产出的 delta.facts（source_quote 逐字校验 + 推断事实拒绝 + 分类/TTL）
    let verifiedDeltaFacts = []
    let verifiedRelationAnchor = null
    if (delta && typeof delta === 'object') {
      const { accepted } = validateAndFilterDeltaFacts(delta.facts, window, now)
      verifiedDeltaFacts = accepted
      const anchorRaw = delta.relation_anchor
      if (anchorRaw && typeof anchorRaw === 'object' && anchorRaw.text && anchorRaw.source_quote) {
        const { accepted: anchorOk } = validateAndFilterDeltaFacts(
          [{ text: anchorRaw.text, source_quote: anchorRaw.source_quote, category: 'identity' }],
          window,
          now,
        )
        if (anchorOk.length) verifiedRelationAnchor = anchorOk[0]
      }
      if (!verifiedRelationAnchor) {
        const vipFact = accepted.find((f) => f.category === 'identity' && VIP_ANCHOR_RE.test(`${f.text} ${f.source_quote}`))
        if (vipFact) verifiedRelationAnchor = vipFact
      }
    }

    // 情绪更新与熔断评估
    const emotionRes = evaluateEmotionAndBreaker(current, {
      incoming,
      emotionDelta: delta?.emotion || null,
      hardSignals: hardSignals || detectHardSignals({ incoming, messages: contact?.learning?.messages, learning: contact?.learning, incomingMeta, now }),
      now,
    })

    // 关系档位评估（仅认观测信号 + 已校验锚点）
    const tierRes = evaluateRelationshipTier(current, {
      now,
      newTurn: Boolean(incoming || replyText),
      incoming,
      replyText,
      relationAnchor: verifiedRelationAnchor,
    })

    const extraPrefs = verifiedDeltaFacts.filter((f) => f.category === 'preference' || f.category === 'taboo')
    const extraEvents = verifiedDeltaFacts.filter((f) => f.category === 'history_event')
    const extraTopics = verifiedDeltaFacts.filter((f) => f.category === 'need_or_intent')

    let nextBreaker = emotionRes.emotionBreaker
    if (emotionRes.triggeredNow && this.storage) {
      const side = applyEmotionBreakerSideEffects(this.storage, key, nextBreaker, { now })
      nextBreaker = { ...nextBreaker, ...side }
    }

    const prevMoodLow = normalizeMoodLowState(current.moodLow)
    const nextMoodLow = moodLowUsed
      ? {
          lastDate: localDateStr(now),
          lastReplyWasLow: true,
          lastUsedAt: new Date(now).toISOString(),
        }
      : {
          ...prevMoodLow,
          lastReplyWasLow: false,
        }

    return this.update(contact, {
      callName: rulePatch.callName || current.callName,
      mentionedEvents: [...(rulePatch.mentionedEvents || []), ...extraEvents],
      preferences: [...(rulePatch.preferences || []), ...extraPrefs],
      unfinishedTopics: [...(rulePatch.unfinishedTopics || []), ...extraTopics],
      recentSummary: rulePatch.recentSummary || [],
      facts: [...(rulePatch.facts || []), ...verifiedDeltaFacts],
      emotion: emotionRes.emotion,
      emotionBreaker: nextBreaker,
      moodLow: nextMoodLow,
      relationship_tier: tierRes.relationship_tier,
      tier_locked: tierRes.tier_locked,
      tierSignals: tierRes.tierSignals,
    }, now)
  }

  /** 仅记录情绪同频测试使用状态（用于长期记忆关闭时仍保持每日/连续频率上限） */
  recordMoodLowUsage(contact, { used = false, now = Date.now() } = {}) {
    const key = contactKeyOf(contact)
    if (!key || isPublicCommentContext(contact)) return null
    const current = this.read(contact, { now })
    const prevMoodLow = normalizeMoodLowState(current.moodLow)
    const nextMoodLow = used
      ? { lastDate: localDateStr(now), lastReplyWasLow: true, lastUsedAt: new Date(now).toISOString() }
      : { ...prevMoodLow, lastReplyWasLow: false }
    return this.update(contact, { moodLow: nextMoodLow }, now)
  }

  /** 持久化试点联系人话题冷暖与素材/纯Emoji 台账状态 */
  recordTopicWarmthState(contact, nextTopicWarmth, now = Date.now()) {
    const key = contactKeyOf(contact)
    if (!key || isPublicCommentContext(contact)) return null
    const norm = normalizeTopicWarmthState(nextTopicWarmth)
    return this.update(contact, { topicWarmth: norm }, now)
  }

  /** 仅更新情绪与熔断状态（不记新轮次，用于入站命中红线或无回复场景） */
  applyEmotionUpdate(contact, { emotionDelta = null, hardSignals = null, incoming = '', now = Date.now() } = {}) {
    const key = contactKeyOf(contact)
    if (!key || isPublicCommentContext(contact)) return null
    const current = this.read(contact, { now })
    const res = evaluateEmotionAndBreaker(current, { incoming, emotionDelta, hardSignals, now })
    let nextBreaker = res.emotionBreaker
    if (res.triggeredNow && this.storage) {
      const side = applyEmotionBreakerSideEffects(this.storage, key, nextBreaker, { now })
      nextBreaker = { ...nextBreaker, ...side }
    }
    return this.update(contact, { emotion: res.emotion, emotionBreaker: nextBreaker }, now)
  }

  /** 人工解除联系人级情绪熔断锁（绝不随 24h 自动解除） */
  releaseEmotionBreaker(contact, { operator = 'manual', now = Date.now(), unfreezeDrafts = true } = {}) {
    const key = contactKeyOf(contact)
    if (!key) return null
    const iso = new Date(now).toISOString()
    const current = this.read(contact, { now })
    const prevBreaker = normalizeEmotionBreaker(current.emotionBreaker)
    if (this.storage) {
      releaseEmotionBreakerSideEffects(this.storage, key, prevBreaker, { operator, now, unfreezeDrafts })
    }
    const nextBreaker = {
      ...prevBreaker,
      active: false,
      frozen: false,
      addedToAiDisabled: false,
      releasedAt: iso,
      releasedBy: String(operator || 'manual'),
    }
    const nextEmotion = {
      state: 'neutral',
      intensity: 1,
      updated_at: iso,
      consecutiveUpset3: 0,
    }
    return this.update(contact, { emotionBreaker: nextBreaker, emotion: nextEmotion }, now)
  }

  /** 人工设置关系档位（支持同时锁定 tier_locked） */
  setRelationshipTier(contact, tier, { lock = undefined, now = Date.now() } = {}) {
    const key = contactKeyOf(contact)
    if (!key) return null
    if (!RELATIONSHIP_TIERS.includes(tier)) {
      throw new Error(`无效的关系档位：${tier}`)
    }
    const current = this.read(contact, { now })
    const tierLocked = lock !== undefined ? Boolean(lock) : current.tier_locked
    const updated = this.update(contact, { relationship_tier: tier, tier_locked: tierLocked }, now)
    if (updated?.tierSuggestion) {
      return this.dismissTierSuggestion(contact, { now })
    }
    return updated
  }

  /** 人工锁定或解锁关系档位（锁定后自动升降全部失效） */
  lockRelationshipTier(contact, locked = true, { now = Date.now() } = {}) {
    const key = contactKeyOf(contact)
    if (!key) return null
    return this.update(contact, { tier_locked: Boolean(locked) }, now)
  }

  /** 删除单条长期记忆/偏好/事件/话题 */
  deleteFact(contact, { listName = 'facts', index = -1, text = '', now = Date.now() } = {}) {
    const key = contactKeyOf(contact)
    if (!key) return null
    const current = this.read(contact, { now, pruneExpired: false })
    const allowed = ['facts', 'preferences', 'mentionedEvents', 'unfinishedTopics', 'recentSummary']
    const next = { ...current }
    for (const field of allowed) {
      if (listName !== 'all' && field !== listName) continue
      const arr = Array.isArray(current[field]) ? current[field] : []
      next[field] = arr.filter((item, idx) => {
        if (listName === field && index >= 0 && idx === index) return false
        if (text && (item?.text || item) === text) return false
        return true
      })
    }
    return this.write(contact, next, { now })
  }

  dismissTierSuggestion(contact, { now = Date.now() } = {}) {
    const key = contactKeyOf(contact)
    if (!key) return null
    const current = this.read(contact, { now })
    const next = { ...current }
    delete next.tierSuggestion
    return this.write(contact, next, { now })
  }

  syncMinedFacts(contact, facts = [], now = Date.now()) {
    if (!contactKeyOf(contact) || isPublicCommentContext(contact)) return null
    const current = this.read(contact, { now })
    const merged = mergeFactsIntoMemory(current, facts, now)
    return this.write(contact, merged, { now })
  }

  syncTopicSummary(contact, topicText, now = Date.now()) {
    if (!contactKeyOf(contact) || isPublicCommentContext(contact)) return null
    const current = this.read(contact, { now })
    const merged = mergeTopicIntoMemory(current, topicText, now)
    return this.write(contact, merged, { now })
  }

  clear(contact) {
    const key = contactKeyOf(contact)
    if (!key) return false
    const filePath = this.filePathFor(contact)
    if (!filePath) return this.inMemory.delete(key)
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
      return true
    } catch {
      return false
    }
  }
}

module.exports = {
  DAY_MS,
  MEMORY_LIMITS,
  FACT_CATEGORIES,
  FACT_TTL_MS,
  LEGACY_MIGRATION_DEFAULT_CATEGORY,
  EMOTION_STATES,
  EMOTION_DECAY_MS,
  HARD_SIGNAL_CONFIG,
  NEGATIVE_SIGNAL_WORDS,
  REDLINE_WORDS,
  RELATIONSHIP_TIERS,
  RELATIONSHIP_TIER_THRESHOLDS,
  TIER_DECAY_INACTIVE_MS,
  SLIDING_WINDOW_CONFIG,
  RECALL_TRIGGER_RE,
  ContactMemoryStore,
  resolveMemoryDir,
  contactMemoryFileName,
  emptyContactMemory,
  emptyMoodLowState,
  normalizeMoodLowState,
  normalizeContactMemory,
  extractMemoryFromTurn,
  mergeFactsIntoMemory,
  mergeTopicIntoMemory,
  formatMemoryPromptBlock,
  isPublicCommentContext,
  inferLegacyCategory,
  computeExpiresAt,
  isFactExpired,
  normalizeFactItem,
  filterActiveFacts,
  detectHardSignals,
  normalizeEmotionState,
  normalizeEmotionBreaker,
  evaluateEmotionAndBreaker,
  applyEmotionBreakerSideEffects,
  releaseEmotionBreakerSideEffects,
  evaluateRelationshipTier,
  buildMemorySlidingWindow,
  verifySourceQuote,
  isInferredFact,
  validateAndFilterDeltaFacts,
  parsePiggybackResponse,
  detectFormatLeak,
  checkMemoryRecallGuard,
  isLowValueFactText,
  isEchoOfMyRecentReply,
}
