// 话题冷暖判定 + 素材清洗溯源 + 试点风格/Emoji 门控模块（纯规则，零模型调用，零 Electron/网络依赖）。
// 仅对试点联系人（settings.topicWarmth.pilotContacts，默认 ['有鼻子有眼👀']）生效；
// 非试点联系人直接返回 null，调用方不得因此改变任何行为。

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_PILOT_CONTACTS = Object.freeze(['有鼻子有眼👀'])
const PILOT_START_DATE = '2026-12-08'
const MATERIAL_COOLDOWN_DAYS = 14
const PENDING_EXPIRE_MS = 48 * 60 * 60 * 1000
const ANCHOR_REPEAT_WINDOW_DAYS = 14
const ANCHOR_REPEAT_MAX_DELIVERIES = 2
const MAX_DAILY_TOPIC_SWITCH = 1
const MAX_WEEKLY_PURE_EMOJI = 2

const EVENT_SLOT_PATTERNS = Object.freeze([
  { slot: 'health_checkup', keyword: '体检', re: /体检/, answerRe: /(?:早(?:就|都)?出来了|已经?出来|当然正常|都正常|挺正常|很正常|没啥事|没事|没问题|一切正常|结果正常)/ },
  { slot: 'job_onboarding', keyword: '入职', re: /入职/, answerRe: /(?:还算?顺利|挺顺利|很顺利|挺顺手|很顺手|挺顺当|已入职|入职了|适应了|挺忙的|还行吧)/ },
  { slot: 'interview', keyword: '面试', re: /面试/, answerRe: /(?:通过了|过了|挂了|没过|录用了|拿到?offer|等通知|挺顺利|很顺利|结束了)/i },
  { slot: 'exam', keyword: '考试', re: /考试|考研|考公|驾照|科目[一二三四]/, answerRe: /(?:通过了|考过了|过了|没过|挂了|上岸了|考完了|出成绩|拿证了|结束了)/ },
  { slot: 'medical_event', keyword: '复查', re: /手术|住院|急诊|看病|复查|化验/, answerRe: /(?:出院了|康复了|好多了|没事了|没啥事|挺正常|都正常|复查完|结束了|好了)/ },
  { slot: 'moving', keyword: '搬家', re: /搬家|租房|退租/, answerRe: /(?:搬完了|安顿好|退完了|签好了|搞定了|收拾完|结束了)/ },
  { slot: 'business_trip', keyword: '出差', re: /出差/, answerRe: /(?:回来了|到家了|结束了|忙完了|办完了|搞定了)/ },
])

const OUTCOME_FACT_RE = /(?:结果(?:都|挺|很|还)?(?:正常|出来|还好|没事|还行|不错|已出|挺好)|做过.{0,8}且.{0,8}(?:正常|没事|顺利|好了)|已(?:经)?(?:出来|完成|结束|搞定|办完|入职|通过|康复|出院|搬完|拿到|复查完)|(?:顺利|正常|合格|没事|没啥事|没问题|好了|康复|出院|搞定|办妥|结束了|都出来了|出来了呀|当然正常))/
const ANSWER_RESULT_RE = /(?:早(?:就|都)?出来了|已经?出来|当然正常|都正常|挺正常|很正常|没啥事|没事|没问题|一切正常|结果正常|顺利|办完了|搞定了|结束了|通过了|出院了|康复了|搬完了|入职了|已经去了|去过了)/
const GENERIC_ANCHOR_STOP_WORDS = new Set([
  '关系', '朋友', '同学', '大学同学', '喜欢', '爱看', '爱吃', '爱喝', '平时', '最近', '近期',
  '时候', '一下', '什么', '东西', '事情', '感觉', '觉得', '知道', '今天', '昨天', '前天',
  '工作', '视频', '图集', '图片', '消息', '回复', '聊天', '分享', '关注', '提到', '表示',
  '对方', '长期', '多次', '习惯', '状态', '内容', '进行', '要求', '使用',
])

const GARBAGE_MARKDOWN_RE = /(?:^|\s)#{1,6}\s+|\*\*[^*\n]{2,}\*\*|^```/
const GARBAGE_GUIDE_RE = /(?:现在怎么处理|第一步[:：]|第二步[:：]|第三步[:：]|千万别再发第\s*\d+\s*条|已经连发\s*\d+\s*条)/
const GARBAGE_PROMPT_RE = /(?:Given the instructions|Is there anything new confirmed|I've already established|Let me\b|Note:|Analysis:|Summary:|Based on the conversation|Here are the extracted|already mentioned|no new facts|system prompt|output_format|extract facts|as an ai|json format)/i
const GARBAGE_TEMPLATE_RE = /^对方长期(?:仅|只)回复["“']?(?:早上好|嗨|你好)/
const GARBAGE_EN_MULTI_WORD_RE = /[a-zA-Z]{2,}(?:\s+[a-zA-Z'’]{2,}){3,}/
const MAX_FACT_LENGTH = 48

const STOP_CONTENT_WORDS = new Set([
  '我们', '你们', '他们', '她们', '它们', '这个', '那个', '这些', '那些', '什么', '怎么', '怎样', '咋样',
  '为什么', '为啥', '今天', '昨天', '明天', '前天', '后天', '现在', '刚才', '刚刚', '时候', '以后', '之前',
  '早上好', '早安', '晚上好', '晚安', '哈喽', '你好', '您好', '在吗', '在不', '可以', '没有', '不是', '就是',
  '还是', '或者', '因为', '所以', '但是', '虽然', '然后', '如果', '觉得', '知道', '感觉', '以为', '应该',
  '可能', '大概', '真的', '确实', '其实', '反正', '不过', '已经', '一直', '一起', '一下', '一些', '一点',
  '有点', '有些', '东西', '事情', '这边', '那边', '自己', '对方', '那行吧', '行吧', '好吧', '好的', '嗯嗯',
  '哈哈', '哈哈哈', '笑死', '收到', '知道', '没事', '没啥', '还行', '还好', '一般', '差不多', '随便',
])

const FACT_NOISE_RE = /最近没有?消息|忽略(?:了)?(?:对方|回答)|没有?(?:提到|提及|涉及|记录)|无法(?:确认|判断|提炼)|根据(?:要求|提示|上下文|以上)|值得记住|长期记忆|聊天记录|这次对话|本次对话|待确认|样本不足|对方(?:没说|未说)/
const NEGATIVE_PSEUDO_FACT_RE = /^(?:对方|她|他|本人)?(?:未提及|没有提及|未曾|并未|从未|未透露|没有透露|未说明|没有说明|未涉及|没有涉及|无明确|暂无|未记录|没有记录)/
const NEGATIVE_PSEUDO_CLAUSE_RE = /(?:未提及|没有提及|未曾提及|没有提到|未提到).{0,24}(?:工作|家庭|健康|兴趣|规划|城市|信息|偏好|习惯)/
const REASONING_LEAK_RE = /^(?:Given the instructions|I'm now |I will |Let me |Note:|Analysis:|Summary:)|Is there anything new confirmed\?/i

const CLOSING_SIGNAL_RE = /^(?:那行吧|行吧|那行叭|行叭|那好吧|好吧|好的吧|嗯嗯?|哦哦?|噢噢?|行|好|成|可以|知道了|收到|拜拜|再见|先这样|晚点聊|改天聊|不聊了|先忙了|去忙了|先睡了|睡了)[呀啊啦哈吧呗~～。！!.,，\s]*$/
const CLOSING_PHRASE_CONTAINS_RE = /(?:先这样吧|先不聊了|我先忙了|去忙了先|改天再聊|下次再聊|回头再聊|那先这样)/
const GREETING_ONLY_RE = /^(?:\[?(?:早上好|早安|早呀|早啊|早|晚上好|晚安|嗨|嗨呀|哈喽|hello|hi|续火花)\]?[\s!！。.~～呀啊哈]*)+$/i
const BRACKET_STICKER_RE = /^(?:\[[^\]]{1,12}\])+$/
const UNICODE_EMOJI_RE = /\p{Extended_Pictographic}/u
const UNICODE_EMOJI_GLOBAL_RE = /\p{Extended_Pictographic}/gu
const PURE_UNICODE_EMOJI_RE = /^[\s\p{Extended_Pictographic}\uFE0F\u200D]+$/u

const DISPUTE_OR_QUESTIONING_RE = /(?:是不是人机|人机|机器人|人工客服|转人工|自动回复|ai吧|是不是ai|敷衍|别装了|骗人|假不假|有病|神经病|烦死了|烦不烦|少废话|不想聊|什么态度|闭嘴|滚)/i
const SERIOUS_CONTEXT_RE = /(?:去世|过世|生病|住院|手术|急救|抢救|分手|离婚|裁员|失业|抑郁|崩溃|对不起|道歉|严肃|出事了)/

function toMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (val instanceof Date && Number.isFinite(val.getTime())) return val.getTime()
  if (typeof val === 'string' && val.trim()) {
    const t = Date.parse(val)
    if (Number.isFinite(t)) return t
  }
  return NaN
}

function localDateStr(nowInput = Date.now()) {
  const ms = Number.isFinite(Number(nowInput)) ? Number(nowInput) : Date.now()
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function stripAiTag(text) {
  return String(text || '')
    .replace(/^【\s*AI\s*[·•\-:][^】]*】\s*/gi, '')
    .replace(/^\[\s*AI\s*[·•\-:][^\]]*\]\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isNonChineseDominant(text) {
  const value = String(text || '')
  const zh = (value.match(/[\u4e00-\u9fff]/g) || []).length
  const en = (value.match(/[A-Za-z]/g) || []).length
  return en >= 8 && en > zh
}

function isPureEmojiReply(text) {
  const s = String(text || '').trim()
  if (!s) return false
  if (/[\u4e00-\u9fa5a-zA-Z0-9]/.test(s)) return false
  if (!UNICODE_EMOJI_RE.test(s)) return false
  if (!PURE_UNICODE_EMOJI_RE.test(s)) return false
  const stripped = s.replace(/\s+/g, '')
  const graphemeCount = typeof Intl !== 'undefined' && Intl.Segmenter
    ? [...new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(stripped)].length
    : (stripped.match(UNICODE_EMOJI_GLOBAL_RE) || []).length
  return graphemeCount >= 1 && graphemeCount <= 2
}

function isGreetingOrEmojiOnly(text) {
  const s = stripAiTag(text)
  if (!s) return true
  if (GREETING_ONLY_RE.test(s)) return true
  if (BRACKET_STICKER_RE.test(s)) return true
  if (PURE_UNICODE_EMOJI_RE.test(s) && UNICODE_EMOJI_RE.test(s)) return true
  const withoutStickersAndEmoji = s
    .replace(/\[[^\]]{1,12}\]/g, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D\s!！。.~～,，]+/gu, '')
    .trim()
  if (!withoutStickersAndEmoji) return true
  return GREETING_ONLY_RE.test(withoutStickersAndEmoji)
}

function isMorningGreetingMessage(msg) {
  const text = stripAiTag(msg?.text || '')
  if (!text) return false
  if (GREETING_ONLY_RE.test(text) || BRACKET_STICKER_RE.test(text)) {
    if (/早|嗨|哈喽|hello|hi|续火花/i.test(text)) return true
  }
  if (msg?.role === 'me') {
    const ms = toMs(msg.at || msg.sentAt || msg.ts)
    const hour = Number.isFinite(ms) ? new Date(ms).getHours() : -1
    if ((hour >= 5 && hour <= 11) || hour === -1) {
      if (/^(?:早呀|早安|早上好|哈喽早呀|周[一二三四五六日天]早呀)/.test(text)) return true
    }
  }
  return false
}

function isClosingPhrase(text) {
  const s = stripAiTag(text)
  if (!s) return false
  if (CLOSING_SIGNAL_RE.test(s)) return true
  if (CLOSING_PHRASE_CONTAINS_RE.test(s) && [...s].length <= 14) return true
  return false
}

function isQuestionMessage(text) {
  const s = stripAiTag(text)
  if (!s) return false
  if (/[?？]/.test(s)) return true
  if (/(?:吗|咋样|怎么样|怎样|啥|什么|为什么|为啥|是不是|有没有|可不可以|能不能|行不行|好不好|对不对|真的假的|真的吗|多久|几点|哪里|哪儿|谁|几个|多少)(?:[呀啊啦哈吧呗~～。！!.,，\s]|$)/.test(s)) {
    return true
  }
  if (/^(?:咋|怎么|为啥|为什么|是不是|有没有|能不能|可不可以|哪个|哪儿|哪里|啥时候|什么时候|谁|几)/.test(s)) {
    return true
  }
  // 「呢」作为疑问词（排除「挺好呢」「在家呢」这类陈述软化）
  if (/(?:^|[，,\s])(?:你|他|她|那你|这个|那个|然后|后来|接下来|怎么|咋|为啥|为什么|去哪|干嘛|啥)呢[呀啊吧\s]*$/.test(s)) {
    return true
  }
  return false
}

function isSubstantiveShortReply(text) {
  const s = stripAiTag(text)
  if (!s) return false
  if (isQuestionMessage(s)) return true
  if (isClosingPhrase(s) || isGreetingOrEmojiOnly(s)) return false
  const nonSubstantiveRe = /^(?:还行|还好|一般|差不多|没事|没啥|不知道|不清楚|随便|都可以|看情况|再说吧|是吗|对呀|好呀|行啊|嗯呢|可以呀|还行吧|还好吧|就这样|没怎么|一般般|挺好的?|还不错|凑合)(?:[呀啊啦哈吧呗~～。！!.,，\s]*)$/
  if (nonSubstantiveRe.test(s)) return false
  return true
}

function extractContentWords(text) {
  const s = stripAiTag(text)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .trim()
  if (!s) return []
  const words = new Set()
  const ascii = s.match(/[a-zA-Z0-9]{2,}/g) || []
  for (const w of ascii) {
    const low = w.toLowerCase()
    if (!STOP_CONTENT_WORDS.has(low)) words.add(low)
  }
  const zhChunks = s.match(/[\u4e00-\u9fa5]{2,}/g) || []
  for (const chunk of chunksOrEmpty(zhChunks)) {
    if (STOP_CONTENT_WORDS.has(chunk)) continue
    words.add(chunk)
    if (chunk.length > 2) {
      for (let i = 0; i <= chunk.length - 2; i += 1) {
        const bg = chunk.slice(i, i + 2)
        if (!STOP_CONTENT_WORDS.has(bg) && !/^[你我他她它们的是了在有和就也都把被给让对向从跟与及着过啊呀呢吧嘛哦哈嘿嗯唉]+$/.test(bg)) {
          words.add(bg)
        }
      }
    }
  }
  return [...words]
}

function chunksOrEmpty(arr) {
  return Array.isArray(arr) ? arr : []
}

function isTopicWarmthPilot(contact, settings = null) {
  if (!contact) return false
  if (typeof contact === 'object' && (contact.isPublicComment || contact.publicComment)) return false
  const cfg = settings && typeof settings === 'object' && settings.topicWarmth
    ? settings.topicWarmth
    : { enabled: true, pilotContacts: [...DEFAULT_PILOT_CONTACTS] }
  if (cfg.enabled === false) return false
  const pilots = Array.isArray(cfg.pilotContacts) ? cfg.pilotContacts : DEFAULT_PILOT_CONTACTS
  const name = String(typeof contact === 'string' ? contact : contact?.name || '').trim()
  return Boolean(name && pilots.includes(name))
}

function emptyTopicWarmthState() {
  return {
    pilotStartDate: PILOT_START_DATE,
    dailySwitchDate: '',
    dailySwitchCount: 0,
    materialLedger: [],
    resolvedMaterials: [],
    resolvedEventSlots: [],
    emojiOnlyTimestamps: [],
    lastTopicSwitch: null,
    lastWarmth: null,
  }
}

function normalizeTopicWarmthState(raw = {}) {
  if (!raw || typeof raw !== 'object') return emptyTopicWarmthState()
  const ledger = Array.isArray(raw.materialLedger)
    ? raw.materialLedger
      .filter((item) => item && typeof item === 'object' && item.id)
      .map((item) => ({
        id: String(item.id),
        text: String(item.text || '').slice(0, 120),
        sourceType: String(item.sourceType || ''),
        category: String(item.category || ''),
        channel: String(item.channel || 'reply'),
        deliveredAt: String(item.deliveredAt || ''),
        caught: item.caught === true ? true : (item.caught === false ? false : null),
        settledAt: String(item.settledAt || ''),
        settleReason: String(item.settleReason || ''),
      }))
      .slice(-40)
    : []
  const resolvedMaterials = Array.isArray(raw.resolvedMaterials)
    ? [...new Set(raw.resolvedMaterials.map((x) => String(x || '').trim()).filter(Boolean))].slice(-80)
    : []
  const resolvedEventSlots = Array.isArray(raw.resolvedEventSlots)
    ? [...new Set(raw.resolvedEventSlots.map((x) => String(x || '').trim()).filter(Boolean))].slice(-40)
    : []
  const emojiTs = Array.isArray(raw.emojiOnlyTimestamps)
    ? raw.emojiOnlyTimestamps.filter((ts) => typeof ts === 'string' && Number.isFinite(Date.parse(ts))).slice(-30)
    : []
  return {
    pilotStartDate: String(raw.pilotStartDate || PILOT_START_DATE),
    dailySwitchDate: typeof raw.dailySwitchDate === 'string' ? raw.dailySwitchDate : '',
    dailySwitchCount: Math.max(0, Math.floor(Number(raw.dailySwitchCount || 0) || 0)),
    materialLedger: ledger,
    resolvedMaterials,
    resolvedEventSlots,
    emojiOnlyTimestamps: emojiTs,
    lastTopicSwitch: raw.lastTopicSwitch && typeof raw.lastTopicSwitch === 'object' ? { ...raw.lastTopicSwitch } : null,
    lastWarmth: raw.lastWarmth && typeof raw.lastWarmth === 'object' ? { ...raw.lastWarmth } : null,
  }
}

function normalizeMessagesList(messages = [], incoming = '', incomingMeta = {}, nowMs = Date.now()) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m === 'object')
    .map((m) => ({
      role: m.role === 'me' ? 'me' : 'contact',
      text: stripAiTag(m.text || ''),
      at: m.at || m.sentAt || m.ts || '',
      tsMs: toMs(m.at || m.sentAt || m.ts),
      isMediaCard: Boolean(m.isMediaCard || m.mediaKind),
      videoPageTitle: String(m.videoPageTitle || m.title || '').trim(),
    }))
    .filter((m) => m.text || m.videoPageTitle)

  const inc = stripAiTag(incoming)
  const incAt = incomingMeta?.sentAt || incomingMeta?.incomingSentAt || incomingMeta?.messageAt || incomingMeta?.timestamp || ''
  const incTs = Number.isFinite(toMs(incAt)) ? toMs(incAt) : nowMs
  if (inc) {
    const last = list.at(-1)
    if (!(last && last.role === 'contact' && last.text === inc)) {
      list.push({
        role: 'contact',
        text: inc,
        at: incAt || new Date(incTs).toISOString(),
        tsMs: incTs,
        isMediaCard: Boolean(incomingMeta?.isMediaCard),
        videoPageTitle: String(incomingMeta?.videoPageTitle || '').trim(),
      })
    }
  }
  return list
}

/**
 * 每天第一次晨间问候往来排除在窗口外（若剔除后仍有非问候实质消息；若全程只有问候/表情则保留以便 S5 捕获连续无实质问候）。
 */
function excludeFirstDailyMorningGreeting(messages = []) {
  const seenDayMe = new Set()
  const seenDayContact = new Set()
  const kept = []
  const excluded = []
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    const dayKey = Number.isFinite(msg.tsMs) ? localDateStr(msg.tsMs) : 'nodate'
    if (isMorningGreetingMessage(msg)) {
      if (msg.role === 'me' && !seenDayMe.has(dayKey)) {
        seenDayMe.add(dayKey)
        excluded.push(msg)
        continue
      }
      if (msg.role === 'contact' && !seenDayContact.has(dayKey)) {
        seenDayContact.add(dayKey)
        excluded.push(msg)
        continue
      }
    }
    kept.push(msg)
  }
  const hasSubstantiveContact = kept.some((m) => m.role === 'contact' && !isGreetingOrEmojiOnly(m.text))
  if (!hasSubstantiveContact) {
    return { messages: [...messages], excluded: [], keptOriginalForGreetingOnly: true }
  }
  return { messages: kept, excluded, keptOriginalForGreetingOnly: false }
}

/**
 * 将消息按交替轮次分组（双方各一条/块算一轮）。
 */
function groupIntoRounds(messages = []) {
  const turns = []
  for (const m of messages) {
    const prev = turns.at(-1)
    if (prev && prev.role === m.role) {
      prev.messages.push(m)
      prev.text = `${prev.text}\n${m.text}`.trim()
      prev.endTsMs = Number.isFinite(m.tsMs) ? m.tsMs : prev.endTsMs
    } else {
      turns.push({
        role: m.role,
        messages: [m],
        text: m.text,
        startTsMs: m.tsMs,
        endTsMs: m.tsMs,
      })
    }
  }
  const rounds = []
  let i = 0
  while (i < turns.length) {
    const cur = turns[i]
    const next = turns[i + 1]
    if (next && next.role !== cur.role) {
      rounds.push({
        turns: [cur, next],
        meText: cur.role === 'me' ? cur.text : next.text,
        contactText: cur.role === 'contact' ? cur.text : next.text,
        endTsMs: Number.isFinite(next.endTsMs) ? next.endTsMs : cur.endTsMs,
      })
      i += 2
    } else {
      rounds.push({
        turns: [cur],
        meText: cur.role === 'me' ? cur.text : '',
        contactText: cur.role === 'contact' ? cur.text : '',
        endTsMs: cur.endTsMs,
      })
      i += 1
    }
  }
  return rounds
}

function buildObservationWindow(messages = [], nowMs = Date.now()) {
  const rounds = groupIntoRounds(messages)
  const last5Rounds = rounds.slice(-5)
  const hasAnyTs = last5Rounds.some((r) => Number.isFinite(r.endTsMs))
  const cutoff24h = nowMs - DAY_MS
  const windowRounds = hasAnyTs
    ? last5Rounds.filter((r) => !Number.isFinite(r.endTsMs) || r.endTsMs >= cutoff24h)
    : last5Rounds
  const prior5Rounds = rounds.slice(Math.max(0, rounds.length - windowRounds.length - 5), rounds.length - windowRounds.length)
  return { allRounds: rounds, windowRounds, prior5Rounds }
}

/**
 * 纯规则冷暖判定引擎。
 * 非试点联系人或开关关闭时直接返回 null。
 */
function evaluateTopicWarmth({
  contact = {},
  incoming = '',
  messages = null,
  incomingMeta = {},
  styleBaseline = {},
  topicWarmthState = null,
  settings = null,
  now = Date.now(),
} = {}) {
  if (!isTopicWarmthPilot(contact, settings)) return null

  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const today = localDateStr(nowMs)
  const rawList = Array.isArray(messages) ? messages : (contact?.learning?.messages || [])
  const normalizedMsgs = normalizeMessagesList(rawList, incoming, incomingMeta, nowMs)
  const { messages: filteredMsgs, excluded: excludedMorningMsgs, keptOriginalForGreetingOnly } = excludeFirstDailyMorningGreeting(normalizedMsgs)
  const { windowRounds, prior5Rounds } = buildObservationWindow(filteredMsgs, nowMs)

  const contactMsgsFiltered = filteredMsgs.filter((m) => m.role === 'contact')
  const nonGreetingContactMsgs = contactMsgsFiltered.filter((m) => !isGreetingOrEmojiOnly(m.text))
  const windowContactMsgs = windowRounds.flatMap((r) => r.turns.filter((t) => t.role === 'contact').flatMap((t) => t.messages))
  const windowNonGreetingContact = windowContactMsgs.filter((m) => !isGreetingOrEmojiOnly(m.text))

  // S1: 回复变短
  let s1Drop40 = false
  let s1Short3 = false
  if (windowNonGreetingContact.length >= 3 || (!keptOriginalForGreetingOnly && nonGreetingContactMsgs.length >= 3 && windowContactMsgs.some((m) => !isGreetingOrEmojiOnly(m.text)))) {
    const recent3 = (windowNonGreetingContact.length >= 3 ? windowNonGreetingContact : nonGreetingContactMsgs).slice(-3)
    const recent3Avg = recent3.reduce((s, m) => s + [...m.text].length, 0) / 3
    const cutIdx = nonGreetingContactMsgs.length - 3
    const prior10 = cutIdx > 0 ? nonGreetingContactMsgs.slice(Math.max(0, cutIdx - 10), cutIdx) : []
    const baselineAvgLen = prior10.length > 0
      ? prior10.reduce((s, m) => s + [...m.text].length, 0) / prior10.length
      : Number(styleBaseline?.avgLength || contact?.learning?.contactStyle?.avgLength || 0)

    if (baselineAvgLen > 0 && recent3Avg <= baselineAvgLen * 0.6) {
      s1Drop40 = true
    }
    if (recent3.every((m) => [...m.text].length <= 5 && !isSubstantiveShortReply(m.text))) {
      s1Short3 = true
    }
  }
  const s1Raw = s1Drop40 || s1Short3

  // S2: 回得变慢
  const replyGaps = []
  for (let i = 0; i < filteredMsgs.length; i += 1) {
    const cur = filteredMsgs[i]
    if (cur.role !== 'contact' || !Number.isFinite(cur.tsMs)) continue
    let prevMe = null
    for (let j = i - 1; j >= 0; j -= 1) {
      if (filteredMsgs[j].role === 'me' && Number.isFinite(filteredMsgs[j].tsMs)) {
        prevMe = filteredMsgs[j]
        break
      }
      if (filteredMsgs[j].role === 'contact') break
    }
    if (prevMe && cur.tsMs >= prevMe.tsMs) {
      replyGaps.push({ gapMs: cur.tsMs - prevMe.tsMs, tsMs: cur.tsMs })
    }
  }
  let s2 = false
  const latestContactMsg = contactMsgsFiltered.at(-1)
  const latestGapEntry = replyGaps.at(-1)
  const latestHasGap = Boolean(latestGapEntry && latestContactMsg && Number.isFinite(latestContactMsg.tsMs) && latestGapEntry.tsMs === latestContactMsg.tsMs)
  if (latestHasGap) {
    const lastGap = latestGapEntry.gapMs
    const priorGaps = replyGaps.slice(0, -1).map((g) => g.gapMs)
    const explicitBaselineGap = Number(styleBaseline?.avgReplyIntervalMs || styleBaseline?.avgReplyGapMs || 0)
    if (explicitBaselineGap > 0) {
      s2 = lastGap >= explicitBaselineGap * 2
    } else if (priorGaps.length >= 2) {
      const avgPrior = priorGaps.reduce((s, g) => s + g, 0) / priorGaps.length
      if (avgPrior > 0 && lastGap >= avgPrior * 2) s2 = true
    } else if (priorGaps.length === 1) {
      if (lastGap > 60 * 60 * 1000 && priorGaps[0] < 15 * 60 * 1000) s2 = true
    }
  }

  // S3: 不反问（连续 3 轮她没提任何问题）
  const contactTurnsForS3 = windowRounds.map((r) => r.contactText).filter(Boolean)
  let noQuestionStreak = 0
  for (let i = contactTurnsForS3.length - 1; i >= 0; i -= 1) {
    if (!isQuestionMessage(contactTurnsForS3[i])) noQuestionStreak += 1
    else break
  }
  const s3 = noQuestionStreak >= 3

  // S4: 话题词循环（同一话题实词在最近 5 轮出现 >=3 次且无新信息增量）
  let s4 = false
  let loopedWord = ''
  if (windowRounds.length >= 3) {
    const roundWordSets = windowRounds.map((r) => new Set([
      ...extractContentWords(r.meText),
      ...extractContentWords(r.contactText),
    ]))
    const wordCounts = new Map()
    for (const set of roundWordSets) {
      for (const w of set) wordCounts.set(w, (wordCounts.get(w) || 0) + 1)
    }
    const repeated = [...wordCounts.entries()].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1])
    if (repeated.length > 0) {
      const latestRoundContactWords = extractContentWords(windowRounds.at(-1)?.contactText || '')
      const priorWordPool = new Set()
      if (prior5Rounds.length > 0) {
        for (const r of prior5Rounds) {
          for (const w of extractContentWords(`${r.meText} ${r.contactText}`)) priorWordPool.add(w)
        }
      } else {
        for (const r of windowRounds.slice(0, -1)) {
          for (const w of extractContentWords(`${r.meText} ${r.contactText}`)) priorWordPool.add(w)
        }
      }
      const hasNewIncrement = latestRoundContactWords.some((w) => !priorWordPool.has(w))
      if (!hasNewIncrement) {
        s4 = true
        loopedWord = repeated[0][0]
      }
    }
  }

  // S5: 收尾信号（出现收尾词，或连续只发 [早上好]/[嗨]/纯表情无实质内容）
  const allContactMsgs = normalizedMsgs.filter((m) => m.role === 'contact')
  const latestAllContact = allContactMsgs.at(-1)
  const s5Closing = Boolean(latestContactMsg && isClosingPhrase(latestContactMsg.text))
  let greetingOnlyStreak = 0
  for (let i = allContactMsgs.length - 1; i >= 0; i -= 1) {
    if (isGreetingOrEmojiOnly(allContactMsgs[i].text)) greetingOnlyStreak += 1
    else break
  }
  const s5GreetingStreak = greetingOnlyStreak >= 2
  const s5 = s5Closing || s5GreetingStreak

  // S1 须与 S3/S4/S5 至少一个同时成立才计入
  const s1 = Boolean(s1Raw && (s3 || s4 || s5))

  const signals = []
  if (s1) signals.push('S1')
  if (s2) signals.push('S2')
  if (s3) signals.push('S3')
  if (s4) signals.push('S4')
  if (s5) signals.push('S5')

  const s1to4Count = [s1, s2, s3, s4].filter(Boolean).length
  const latestContactText = latestContactMsg?.text || latestAllContact?.text || ''
  const latestHasQuestion = isQuestionMessage(latestContactText)
  const priorForHot = new Set(prior5Rounds.flatMap((r) => extractContentWords(`${r.meText} ${r.contactText}`)))
  const latestWords = extractContentWords(latestContactText)
  const latestHasSubstantiveNew = latestWords.some((w) => !priorForHot.has(w)) && [...latestContactText].length >= 16

  let verdict = 'hot'
  if ((s5 && s1to4Count >= 1) || s1to4Count >= 3) {
    verdict = 'cold'
  } else if (s1to4Count >= 1 && s1to4Count <= 2) {
    if (!s5 && (latestHasQuestion || (latestHasSubstantiveNew && !s1Raw))) {
      verdict = 'hot'
    } else {
      verdict = 'warm'
    }
  } else {
    verdict = 'hot'
  }

  // 触发点 B：我方上一条（无论是否换话题）她没接
  // v1.3.5 修复：
  // 1) hot 判定下 unreceivedPrevious 不强制换话题；
  // 2) 贴纸/纯表情/收尾信号不算「未接住」。
  const stateNorm = normalizeTopicWarmthState(topicWarmthState)
  const latestAll = normalizedMsgs.at(-1)
  const lastDelivered = stateNorm.materialLedger.at(-1)
  let unreceivedPrevious = false
  if (verdict !== 'hot') {
    const latestIsStickerOrClosing = Boolean(
      latestAll?.role === 'contact' && (isGreetingOrEmojiOnly(latestAll.text) || isClosingPhrase(latestAll.text)),
    )
    if (lastDelivered && lastDelivered.caught === false) {
      unreceivedPrevious = true
    } else if (lastDelivered && lastDelivered.caught === null && latestAll?.role === 'contact' && !latestIsStickerOrClosing) {
      const matWords = extractContentWords(lastDelivered.text)
      const caughtNow = matWords.some((w) => latestAll.text.includes(w)) || [...latestAll.text].length >= 12
      if (!caughtNow) unreceivedPrevious = true
    } else if (latestAll?.role === 'me' && s5GreetingStreak) {
      unreceivedPrevious = true
    }
  }

  const canSwitchTopicToday = stateNorm.dailySwitchDate !== today || stateNorm.dailySwitchCount < MAX_DAILY_TOPIC_SWITCH
  const disputeOrQuestioning = DISPUTE_OR_QUESTIONING_RE.test(latestContactText) || DISPUTE_OR_QUESTIONING_RE.test(String(incoming || ''))
  const seriousContext = SERIOUS_CONTEXT_RE.test(latestContactText) || SERIOUS_CONTEXT_RE.test(String(incoming || ''))

  return {
    verdict,
    signals,
    rawSignals: { s1Raw, s1Drop40, s1Short3, s1, s2, s3, s4, s5, s5Closing, s5GreetingStreak },
    loopedWord,
    excludedMorningCount: excludedMorningMsgs.length,
    windowRoundsCount: windowRounds.length,
    unreceivedPrevious,
    canSwitchTopicToday,
    disputeOrQuestioning,
    seriousContext,
    latestHasQuestion,
    today,
  }
}

// ---- 素材清洗视图（非破坏性，不改写原始记忆） ----

function verifySourceQuoteLocal(sourceQuote, contactMessages = []) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim()
  const q = norm(sourceQuote)
  if (!q || [...q].length < 2) return false
  return contactMessages.some((m) => m && m.role !== 'me' && norm(m.text).includes(q))
}

function normalizeFactForDedup(text) {
  return String(text || '')
    .replace(/[「」『』“”"'‘’。，,！!？?、；;：:\s]/g, '')
    .replace(/^(?:对方|她|他|本人)/, '')
    .replace(/^长期(?:只|仅|多)?/, '')
    .replace(/居住在/g, '住在')
    .replace(/爱看/g, '喜欢看')
    .replace(/爱吃/g, '喜欢吃')
    .replace(/爱喝/g, '喜欢喝')
    .replace(/喜爱/g, '喜欢')
    .replace(/(?:仅|多)(?=回复)/g, '只')
    .replace(/没有/g, '没')
    .trim()
}

function jaccardBigrams(a, b) {
  if (!a || !b) return 0
  if (a === b || a.includes(b) || b.includes(a)) return 1
  const toSet = (s) => {
    const set = new Set()
    for (let i = 0; i <= s.length - 2; i += 1) set.add(s.slice(i, i + 2))
    return set
  }
  const sa = toSet(a)
  const sb = toSet(b)
  if (!sa.size || !sb.size) return 0
  let inter = 0
  for (const bg of sa) if (sb.has(bg)) inter += 1
  return inter / (sa.size + sb.size - inter)
}

function detectFactSlotAndPolarity(text) {
  const s = String(text || '').trim()
  const isNegative = /^(?:不|没|未)/.test(s) || /(?:不喜欢|不爱|没去|未去|未提及|没有)/.test(s)
  if (/(?:居住在?|住在|老家在|定居在|搬到|搬去|城市)/.test(s) || /^(?:对方|她|他)?(?:在|来自)(?:银川|北京|上海|广州|深圳|杭州|成都|郑州|西安|南京|武汉|重庆)/.test(s)) {
    return { slot: 'location', negative: isNegative }
  }
  if (/(?:职业|工作|上班|公司|行业)/.test(s)) {
    return { slot: 'occupation', negative: isNegative }
  }
  const prefMatch = s.match(/(?:不?喜欢|不?爱看|不?爱吃|不?爱喝|讨厌)(.{2,10})/)
  if (prefMatch) {
    return { slot: `pref:${prefMatch[1]}`, negative: isNegative }
  }
  return { slot: '', negative: isNegative }
}

function detectEventSlot(text) {
  const s = String(text || '').trim()
  if (!s) return ''
  for (const item of EVENT_SLOT_PATTERNS) {
    if (item.re.test(s)) return item.slot
  }
  return ''
}

function getEventKeywordForSlot(slot) {
  const hit = EVENT_SLOT_PATTERNS.find((x) => x.slot === slot)
  return hit ? hit.keyword : ''
}

function isOutcomeFactText(text) {
  const s = String(text || '').trim()
  if (!s) return false
  return OUTCOME_FACT_RE.test(s)
}

function isOneOffEventMaterial(item) {
  if (!item || typeof item !== 'object') return false
  const cat = String(item.category || '').trim()
  if (cat === 'history_event' || item.eventType === 'one_off') return true
  return Boolean(detectEventSlot(item.text))
}

function classifyGarbageFact(rawText) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim()
  if (!text) return { garbage: true, reason: 'empty' }
  if (GARBAGE_MARKDOWN_RE.test(text)) return { garbage: true, reason: 'markdown_residual' }
  if (GARBAGE_GUIDE_RE.test(text)) return { garbage: true, reason: 'guide_template_residual' }
  if (GARBAGE_PROMPT_RE.test(text) || GARBAGE_EN_MULTI_WORD_RE.test(text) || isNonChineseDominant(text) || REASONING_LEAK_RE.test(text)) {
    return { garbage: true, reason: 'english_prompt_residual' }
  }
  if (GARBAGE_TEMPLATE_RE.test(text)) return { garbage: true, reason: 'template_sentence' }
  if ([...text].length > MAX_FACT_LENGTH) return { garbage: true, reason: 'too_long' }
  return { garbage: false, reason: '' }
}

function isGarbageFactText(rawText) {
  return classifyGarbageFact(rawText).garbage
}

/**
 * 存量垃圾事实清理（纯函数、幂等，不修改入参）。
 */
function cleanLegacyFactItems(facts = []) {
  const list = Array.isArray(facts) ? facts : []
  const kept = []
  const removed = []
  for (const item of list) {
    const text = typeof item === 'string' ? item : String(item?.text || '')
    const cls = classifyGarbageFact(text)
    if (cls.garbage) {
      removed.push({ text: text.slice(0, 120), reason: cls.reason })
      continue
    }
    if (NEGATIVE_PSEUDO_FACT_RE.test(text) || NEGATIVE_PSEUDO_CLAUSE_RE.test(text) || FACT_NOISE_RE.test(text)) {
      removed.push({ text: text.slice(0, 120), reason: 'negative_or_noise_pseudo_fact' })
      continue
    }
    kept.push(item)
  }
  return { facts: kept, removed, changed: removed.length > 0 }
}

function extractMaterialAnchors(text) {
  const s = stripAiTag(text)
  if (!s) return []
  const anchors = new Set()
  const slot = detectEventSlot(s)
  if (slot) {
    const kw = getEventKeywordForSlot(slot)
    if (kw) anchors.add(kw)
  }
  const stripped = s
    .replace(/^(?:关系[：:]|月?\d{1,2}日|\d{1,2}月\d{1,2}日|近期|最近|之前|以前|喜欢看|喜欢吃|喜欢喝|喜欢|爱看|爱吃|爱喝|居住在|住在|做过|去了|去过)/, '')
    .trim()
  for (const w of extractContentWords(stripped || s)) {
    if (w.length < 2 || w.length > 6) continue
    if (/^\d+日?$/.test(w) || /^月\d+/.test(w) || /\d+月/.test(w)) continue
    if (GENERIC_ANCHOR_STOP_WORDS.has(w)) continue
    anchors.add(w)
  }
  return [...anchors]
}

function primaryAnchorForMaterial(text) {
  const anchors = extractMaterialAnchors(text)
  return anchors[0] || ''
}

function countRecentAnchorDeliveries(topicWarmthState, now = Date.now(), windowDays = ANCHOR_REPEAT_WINDOW_DAYS) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const cutoff = nowMs - windowDays * DAY_MS
  const norm = normalizeTopicWarmthState(topicWarmthState)
  const byAnchor = new Map()
  const byId = new Map()
  for (const entry of norm.materialLedger) {
    const dMs = toMs(entry.deliveredAt)
    if (!Number.isFinite(dMs) || dMs < cutoff || dMs > nowMs + DAY_MS) continue
    byId.set(entry.id, (byId.get(entry.id) || 0) + 1)
    const anchors = extractMaterialAnchors(entry.text)
    for (const a of anchors) {
      byAnchor.set(a, (byAnchor.get(a) || 0) + 1)
    }
  }
  return { byAnchor, byId }
}

function findSlotAnswerInHistory(slotObj, list = []) {
  const ansRe = slotObj.answerRe || ANSWER_RESULT_RE
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i]
    if (m.role !== 'me' || !slotObj.re.test(m.text)) continue
    let contactSeen = 0
    for (let j = i + 1; j < list.length; j += 1) {
      const after = list[j]
      if (after.role !== 'contact') continue
      if (Number.isFinite(m.tsMs) && Number.isFinite(after.tsMs) && (after.tsMs - m.tsMs > PENDING_EXPIRE_MS)) break
      contactSeen += 1
      if (contactSeen > 3) break
      if (ansRe.test(after.text)) {
        return after.text.slice(0, 60)
      }
    }
  }
  for (const m of list) {
    if (m.role === 'contact' && slotObj.re.test(m.text) && ansRe.test(m.text)) {
      return m.text.slice(0, 60)
    }
  }
  return ''
}

/**
 * 判断候选回复是否为问句且其答案已在历史对话中由对方回答过。
 */
function isQuestionAlreadyAnsweredInHistory(replyText, messages = []) {
  const reply = stripAiTag(replyText)
  if (!reply || !isQuestionMessage(reply)) return { answered: false, slot: '', matchedAnswer: '', matchedKeyword: '' }
  const slot = detectEventSlot(reply)
  const list = normalizeMessagesList(messages, '', {}, Date.now())
  if (slot) {
    const slotObj = EVENT_SLOT_PATTERNS.find((x) => x.slot === slot)
    const matchedAnswer = findSlotAnswerInHistory(slotObj, list)
    if (matchedAnswer) {
      return { answered: true, slot, matchedAnswer, matchedKeyword: slotObj.keyword }
    }
  }
  return { answered: false, slot: '', matchedAnswer: '', matchedKeyword: '' }
}

/**
 * 锚点级复读守卫（纯函数）：
 * 1) 回复命中 14 天内已递出 >=2 次的锚点词（不看 caught 值）→ 拦截；
 * 2) 回复是问句且其答案已在历史对话中出现 → 拦截。
 */
function checkAnchorRepeatGuard(replyText, {
  topicWarmthState = null,
  messages = [],
  now = Date.now(),
  windowDays = ANCHOR_REPEAT_WINDOW_DAYS,
  maxDeliveries = ANCHOR_REPEAT_MAX_DELIVERIES,
} = {}) {
  const reply = stripAiTag(replyText)
  if (!reply) return { blocked: false, reason: '', hit: '', count: 0, matchedAnswer: '' }

  const { byAnchor } = countRecentAnchorDeliveries(topicWarmthState, now, windowDays)
  const sortedAnchors = [...byAnchor.entries()]
    .filter(([anchor, count]) => count >= maxDeliveries && anchor && !GENERIC_ANCHOR_STOP_WORDS.has(anchor))
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
  for (const [anchor, count] of sortedAnchors) {
    if (reply.includes(anchor)) {
      return { blocked: true, reason: 'anchor_repeat_guard', hit: anchor, count, matchedAnswer: '' }
    }
  }

  const answered = isQuestionAlreadyAnsweredInHistory(reply, messages)
  if (answered.answered) {
    return {
      blocked: true,
      reason: 'answered_question_repeat_guard',
      hit: answered.matchedKeyword || answered.slot,
      count: 0,
      matchedAnswer: answered.matchedAnswer,
    }
  }

  return { blocked: false, reason: '', hit: '', count: 0, matchedAnswer: '' }
}

function pickShortClosingFallback(incoming = '') {
  const s = stripAiTag(incoming)
  if (/睡|晚安|困/.test(s)) return '嗯，早点睡呀'
  if (/忙/.test(s)) return '行，先忙你的吧'
  return '好嘞，先这样呀'
}

function isTraceableMaterial(item, contactMessages = []) {
  const text = String(item?.text || '').trim()
  if (!text) return false
  if (item.sourceType === 'profile_background') return true
  if (item.sourceType === 'media_card') {
    return verifySourceQuoteLocal(text, contactMessages) || Boolean(item.directFromContactMedia)
  }
  const quote = String(item?.source_quote || '').replace(/\s+/g, ' ').trim()
  // v1.3.5 事实质量闸：无 source_quote 的 learning.facts 一律禁用进入素材池
  if (item.sourceType === 'learning_fact') {
    if (!quote || [...quote].length < 2) return false
    if (contactMessages.length > 0 && verifySourceQuoteLocal(quote, contactMessages)) return true
    if (item.verified === true) return true
    return false
  }
  if (quote) {
    if (contactMessages.length > 0 && verifySourceQuoteLocal(quote, contactMessages)) return true
    if (item.verified === true && quote.length >= 2) return true
    return false
  }
  if (item.verified === true) return true
  // 无 source_quote 时，必须能逐字对应到她本人某条消息
  if (verifySourceQuoteLocal(text, contactMessages)) return true
  const stripped = text.replace(/^(?:对方|她|他)?(?:居住在|住在|喜欢|爱看|爱吃|爱喝|去过|去了)/, '').trim()
  if ([...stripped].length >= 2 && verifySourceQuoteLocal(stripped, contactMessages)) return true
  return false
}

/**
 * 生成清洗后的话题素材池（非破坏性只读视图）。
 * 优先级：①近期新事实 ②长期兴趣与背景 ③本次会话她实际发过的视频/作品卡标题。
 */
function cleanTopicMaterials({
  contact = {},
  contactMemory = null,
  messages = null,
  media = null,
  topicWarmthState = null,
  now = Date.now(),
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const rawMsgs = Array.isArray(messages) ? messages : (contact?.learning?.messages || [])
  const contactMsgs = normalizeMessagesList(rawMsgs, '', {}, nowMs).filter((m) => m.role === 'contact')
  const stateNorm = normalizeTopicWarmthState(topicWarmthState || contactMemory?.topicWarmth || contact?.topicWarmth)

  const rawCandidates = []
  const pushItem = (raw, priority, sourceType) => {
    if (!raw) return
    const obj = typeof raw === 'string' ? { text: raw } : raw
    const text = String(obj.text || '').replace(/\s+/g, ' ').trim()
    if (!text) return
    const tsMs = toMs(obj.at || obj.updatedAt || '')
    rawCandidates.push({
      id: `${sourceType}:${normalizeFactForDedup(text).slice(0, 24)}`,
      text,
      source_quote: String(obj.source_quote || '').trim(),
      category: String(obj.category || '').trim(),
      eventType: String(obj.eventType || '').trim(),
      resolved: Boolean(obj.resolved),
      verified: Boolean(obj.verified),
      at: obj.at || '',
      tsMs,
      hasExplicitTimestamp: Number.isFinite(tsMs),
      priority,
      sourceType,
      directFromContactMedia: Boolean(obj.directFromContactMedia),
    })
  }

  // ① 近期新事实（contactMemory + learning.facts）
  for (const src of [contactMemory, contact?.memory]) {
    if (!src) continue
    for (const f of [...(src.facts || []), ...(src.mentionedEvents || []), ...(src.preferences || []), ...(src.unfinishedTopics || [])]) {
      const fTs = toMs(f?.at)
      const isRecent = Number.isFinite(fTs) && (nowMs - fTs <= 14 * DAY_MS)
      pushItem(f, isRecent ? 1 : 2, 'memory_fact')
    }
  }
  for (const f of (Array.isArray(contact?.learning?.facts) ? contact.learning.facts : [])) {
    const fTs = toMs(f?.at)
    const isRecent = Number.isFinite(fTs) && (nowMs - fTs <= 14 * DAY_MS)
    pushItem(f, isRecent ? 1 : 2, 'learning_fact')
  }

  // ② 长期兴趣与背景（profile）
  const profile = contact?.profile || {}
  if (profile.personality) pushItem({ text: profile.personality }, 2, 'profile_background')
  if (profile.preferences) pushItem({ text: profile.preferences }, 2, 'profile_background')
  if (profile.relationship) pushItem({ text: `关系：${profile.relationship}` }, 2.2, 'profile_background')

  // ③ 本次会话里她实际发过的视频/作品卡标题
  if (media?.videoPageTitle && !isGreetingOrEmojiOnly(media.videoPageTitle)) {
    pushItem({ text: media.videoPageTitle, at: new Date(nowMs).toISOString(), directFromContactMedia: true }, 3, 'media_card')
  }
  for (const m of contactMsgs) {
    if (m.videoPageTitle && !isGreetingOrEmojiOnly(m.videoPageTitle)) {
      pushItem({ text: m.videoPageTitle, at: m.at, directFromContactMedia: true }, 3, 'media_card')
    }
  }

  // 预先收集结果类事实涉及的事件槽位（用于同槽位旧事件关闭）
  const outcomeSlotsInCandidates = new Set()
  for (const item of rawCandidates) {
    const slot = detectEventSlot(item.text)
    if (slot && isOutcomeFactText(item.text)) {
      outcomeSlotsInCandidates.add(slot)
    }
  }
  const resolvedMatSet = new Set(stateNorm.resolvedMaterials)
  const resolvedSlotSet = new Set([...stateNorm.resolvedEventSlots, ...outcomeSlotsInCandidates])

  const rejected = []
  const passedFilter = []
  for (const item of rawCandidates) {
    const garbageCls = classifyGarbageFact(item.text)
    if (garbageCls.garbage) {
      rejected.push({ item, reason: garbageCls.reason === 'english_prompt_residual' ? 'english_reasoning_leak' : garbageCls.reason })
      continue
    }
    if (NEGATIVE_PSEUDO_FACT_RE.test(item.text) || NEGATIVE_PSEUDO_CLAUSE_RE.test(item.text) || FACT_NOISE_RE.test(item.text)) {
      rejected.push({ item, reason: 'negative_or_noise_pseudo_fact' })
      continue
    }
    if (item.resolved) {
      rejected.push({ item, reason: 'event_resolved_or_retired' })
      continue
    }
    const itemNormKey = normalizeFactForDedup(item.text)
    if (resolvedMatSet.has(item.id) || (itemNormKey && resolvedMatSet.has(itemNormKey))) {
      rejected.push({ item, reason: 'event_resolved_or_retired' })
      continue
    }
    const eventSlot = detectEventSlot(item.text)
    if (eventSlot && resolvedSlotSet.has(eventSlot)) {
      rejected.push({ item, reason: outcomeSlotsInCandidates.has(eventSlot) ? 'event_resolved_by_outcome' : 'event_resolved_or_retired' })
      continue
    }
    if (!isTraceableMaterial(item, contactMsgs)) {
      rejected.push({ item, reason: 'unverified_source_quote' })
      continue
    }
    passedFilter.push(item)
  }

  // 矛盾消解：同一槽位存在冲突时，带明确时间戳的肯定事实优先
  const bySlot = new Map()
  const slotless = []
  for (const item of passedFilter) {
    const { slot, negative } = detectFactSlotAndPolarity(item.text)
    if (!slot) {
      slotless.push(item)
      continue
    }
    const existing = bySlot.get(slot)
    if (!existing) {
      bySlot.set(slot, { item, negative })
      continue
    }
    const preferNew = (() => {
      if (existing.negative !== negative) {
        // 肯定事实且有时间戳优先；至少肯定事实优先
        if (!negative && item.hasExplicitTimestamp) return true
        if (existing.negative && !negative) return true
        if (!existing.negative && negative) return false
      }
      if (item.hasExplicitTimestamp !== existing.item.hasExplicitTimestamp) {
        return item.hasExplicitTimestamp
      }
      if (item.hasExplicitTimestamp && existing.item.hasExplicitTimestamp) {
        return item.tsMs > existing.item.tsMs
      }
      return item.priority < existing.item.priority
    })()
    if (preferNew) {
      rejected.push({ item: existing.item, reason: 'contradiction_superseded' })
      bySlot.set(slot, { item, negative })
    } else {
      rejected.push({ item, reason: 'contradiction_superseded' })
    }
  }
  const contradictionResolved = [...slotless, ...[...bySlot.values()].map((v) => v.item)]

  // 近义重复去重（规范化文本比对）
  const deduped = []
  for (const item of contradictionResolved) {
    const norm = normalizeFactForDedup(item.text)
    if (!norm) continue
    const dupIdx = deduped.findIndex((kept) => {
      const kn = normalizeFactForDedup(kept.text)
      return jaccardBigrams(kn, norm) >= 0.78
    })
    if (dupIdx < 0) {
      deduped.push(item)
    } else {
      const prev = deduped[dupIdx]
      const keepNew = (item.hasExplicitTimestamp && !prev.hasExplicitTimestamp)
        || (item.priority < prev.priority)
        || (item.priority === prev.priority && item.text.length > prev.text.length)
      if (keepNew) {
        rejected.push({ item: prev, reason: 'near_duplicate' })
        deduped[dupIdx] = item
      } else {
        rejected.push({ item, reason: 'near_duplicate' })
      }
    }
  }

  // 按优先级（① > ② > ③）与时间倒序排序
  deduped.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    return (b.tsMs || 0) - (a.tsMs || 0)
  })

  // v1.3.5 冷却规则：
  // 1) 素材一经递出即冷却 14 天，不看 caught 值（true / false / null 均冷却）；
  // 2) caught=true 的一次性事件型素材（history_event 或命中 EVENT_SLOT_PATTERNS）直接退役退出素材池。
  const cooldownCutoff = nowMs - MATERIAL_COOLDOWN_DAYS * DAY_MS
  const { byId: deliveredById } = countRecentAnchorDeliveries(stateNorm, nowMs, MATERIAL_COOLDOWN_DAYS)
  const cooledDown = []
  const available = []
  for (const item of deduped) {
    const itemNorm = normalizeFactForDedup(item.text)
    const retiredByCaughtEvent = isOneOffEventMaterial(item) && stateNorm.materialLedger.some((entry) => (
      entry.caught === true && (entry.id === item.id || normalizeFactForDedup(entry.text) === itemNorm)
    ))
    if (retiredByCaughtEvent) {
      rejected.push({ item, reason: 'event_retired_after_caught' })
      continue
    }
    const hitCooldown = stateNorm.materialLedger.some((entry) => {
      const dMs = toMs(entry.deliveredAt)
      if (!Number.isFinite(dMs) || dMs < cooldownCutoff) return false
      return entry.id === item.id || normalizeFactForDedup(entry.text) === itemNorm
    })
    const enriched = {
      ...item,
      anchor: primaryAnchorForMaterial(item.text),
      deliveredCount: deliveredById.get(item.id) || 0,
    }
    if (hitCooldown) cooledDown.push(enriched)
    else available.push(enriched)
  }

  return {
    available,
    cooledDown,
    allCleaned: deduped,
    rejected,
  }
}

// ---- 台账更新与 Emoji 硬闸 ----

/**
 * 结算台账中所有 caught=null 的 pending 条目（不只最后一条）：
 * - 超过 48 小时未结算的按 caught=false（settleReason='expired_48h'）处理；
 * - 否则若有新来信（incoming 非空），按是否接住（非问候/贴纸/收尾且命中锚点词或 >=12 字）结算；
 * - caught=true 的一次性事件型素材自动标记进 resolvedMaterials / resolvedEventSlots。
 */
function settlePendingMaterialOnIncoming(topicWarmthState, incoming = '', nowMs = Date.now()) {
  const norm = normalizeTopicWarmthState(topicWarmthState)
  const resolvedNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const clean = stripAiTag(incoming)
  const hasIncoming = Boolean(clean)
  const incomingIsNonCatchable = !hasIncoming || isGreetingOrEmojiOnly(clean) || isClosingPhrase(clean)
  const nextLedger = [...norm.materialLedger]
  const resolvedMatSet = new Set(norm.resolvedMaterials)
  const resolvedSlotSet = new Set(norm.resolvedEventSlots)
  const settledAll = []
  let settledLast = null

  for (let i = 0; i < nextLedger.length; i += 1) {
    const entry = nextLedger[i]
    if (entry.caught !== null) continue
    const deliveredMs = toMs(entry.deliveredAt)
    const isExpired = Number.isFinite(deliveredMs) && (resolvedNow - deliveredMs >= PENDING_EXPIRE_MS)
    if (!isExpired && !hasIncoming) continue

    let caught = false
    let settleReason = 'expired_48h'
    if (!isExpired) {
      const matWords = extractContentWords(entry.text)
      caught = Boolean(
        !incomingIsNonCatchable
        && (matWords.some((w) => clean.includes(w)) || [...clean].length >= 12),
      )
      settleReason = caught ? 'incoming_caught' : 'incoming_not_caught'
    }
    const updatedEntry = {
      ...entry,
      caught,
      settledAt: new Date(resolvedNow).toISOString(),
      settleReason,
    }
    nextLedger[i] = updatedEntry
    settledAll.push(updatedEntry)
    settledLast = updatedEntry

    if (caught && isOneOffEventMaterial(updatedEntry)) {
      resolvedMatSet.add(updatedEntry.id)
      const slot = detectEventSlot(updatedEntry.text)
      if (slot) resolvedSlotSet.add(slot)
    }
  }

  if (settledAll.length === 0) {
    return { state: norm, settled: null, settledAll: [] }
  }
  return {
    state: {
      ...norm,
      materialLedger: nextLedger,
      resolvedMaterials: [...resolvedMatSet].slice(-80),
      resolvedEventSlots: [...resolvedSlotSet].slice(-40),
    },
    settled: settledLast,
    settledAll,
  }
}

/**
 * 存量迁移（纯函数、完全幂等）：
 * 1) 超过 48 小时的 caught=null 台账条目按 caught=false 结算；
 * 2) 已被对方回答过的一次性事件关闭（台账 caught=true 或之后有实质回复 / 同槽位已有结果类事实 / 历史消息已出现明确答案）；
 * 3) 重复运行不产生任何副作用。
 */
function migrateTopicWarmthState(topicWarmthState, {
  facts = [],
  memory = null,
  messages = [],
  now = Date.now(),
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const base = normalizeTopicWarmthState(topicWarmthState)
  const beforeJson = JSON.stringify(base)

  const expiredRes = settlePendingMaterialOnIncoming(base, '', nowMs)
  const nextState = expiredRes.state
  const expiredSettledCount = expiredRes.settledAll.length

  const resolvedMatSet = new Set(nextState.resolvedMaterials)
  const resolvedSlotSet = new Set(nextState.resolvedEventSlots)
  const newlyResolvedMaterials = []
  const newlyResolvedSlots = []

  const markMat = (id) => {
    const key = String(id || '').trim()
    if (!key || resolvedMatSet.has(key)) return
    resolvedMatSet.add(key)
    newlyResolvedMaterials.push(key)
  }
  const markSlot = (slot) => {
    const key = String(slot || '').trim()
    if (!key || resolvedSlotSet.has(key)) return
    resolvedSlotSet.add(key)
    newlyResolvedSlots.push(key)
  }

  // 规则 A：台账里已有 caught=true 的一次性事件素材（且有实质回复或已结算）
  const normMsgs = normalizeMessagesList(messages, '', {}, nowMs)
  for (const entry of nextState.materialLedger) {
    if (entry.caught !== true) continue
    if (!isOneOffEventMaterial(entry)) continue
    const deliveredMs = toMs(entry.deliveredAt)
    const hasSubstantiveAfter = normMsgs.length === 0
      || !Number.isFinite(deliveredMs)
      || normMsgs.some((m) => (
        m.role === 'contact'
        && Number.isFinite(m.tsMs)
        && m.tsMs >= deliveredMs
        && !isGreetingOrEmojiOnly(m.text)
        && !isClosingPhrase(m.text)
      ))
    if (hasSubstantiveAfter) {
      markMat(entry.id)
      const slot = detectEventSlot(entry.text)
      if (slot) markSlot(slot)
    }
  }

  // 规则 B：已有同槽位结果类事实
  const allFactTexts = [
    ...(Array.isArray(facts) ? facts : []),
    ...(Array.isArray(memory?.facts) ? memory.facts : []),
    ...(Array.isArray(memory?.mentionedEvents) ? memory.mentionedEvents : []),
    ...(Array.isArray(memory?.unfinishedTopics) ? memory.unfinishedTopics : []),
  ].map((f) => (typeof f === 'string' ? f : String(f?.text || ''))).filter(Boolean)
  for (const ft of allFactTexts) {
    const slot = detectEventSlot(ft)
    if (slot && isOutcomeFactText(ft)) {
      markSlot(slot)
    }
  }

  // 规则 C：历史对话中我方问过该槽位，对方随后（3 条/48h 内）已给出该槽位的明确答案
  for (const item of EVENT_SLOT_PATTERNS) {
    if (resolvedSlotSet.has(item.slot)) continue
    if (findSlotAnswerInHistory(item, normMsgs)) {
      markSlot(item.slot)
    }
  }

  const finalState = {
    ...nextState,
    resolvedMaterials: [...resolvedMatSet].slice(-80),
    resolvedEventSlots: [...resolvedSlotSet].slice(-40),
  }
  const changed = JSON.stringify(finalState) !== beforeJson
  return {
    state: finalState,
    changed,
    newlyResolvedMaterials,
    newlyResolvedSlots,
    expiredSettledCount,
  }
}

function recordDeliveredMaterial(topicWarmthState, material, { channel = 'reply', now = Date.now() } = {}) {
  const norm = normalizeTopicWarmthState(topicWarmthState)
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const today = localDateStr(nowMs)
  const prevCount = norm.dailySwitchDate === today ? norm.dailySwitchCount : 0
  const entry = {
    id: String(material?.id || `mat:${normalizeFactForDedup(material?.text || '').slice(0, 24)}`),
    text: String(material?.text || '').slice(0, 120),
    sourceType: String(material?.sourceType || ''),
    category: String(material?.category || ''),
    channel,
    deliveredAt: new Date(nowMs).toISOString(),
    caught: null,
    settledAt: '',
    settleReason: '',
  }
  return {
    ...norm,
    dailySwitchDate: today,
    dailySwitchCount: prevCount + 1,
    materialLedger: [...norm.materialLedger, entry].slice(-40),
    lastTopicSwitch: {
      at: entry.deliveredAt,
      materialId: entry.id,
      text: entry.text,
      channel,
    },
  }
}

function evaluatePureEmojiGate({
  incoming = '',
  isSeriousOrDispute = false,
  moodLowApplied = false,
  hardSignals = null,
  topicWarmthState = null,
  isSpark = false,
  now = Date.now(),
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const norm = normalizeTopicWarmthState(topicWarmthState)
  const weekCutoff = nowMs - 7 * DAY_MS
  const recentWeekly = norm.emojiOnlyTimestamps.filter((ts) => {
    const ms = toMs(ts)
    return Number.isFinite(ms) && ms >= weekCutoff && ms <= nowMs
  })
  const weeklyPureEmojiUsed = recentWeekly.length
  const weeklyPureEmojiRemaining = Math.max(0, MAX_WEEKLY_PURE_EMOJI - weeklyPureEmojiUsed)

  const blockedByMoodOrRisk = Boolean(moodLowApplied || hardSignals?.hit || isSeriousOrDispute)
  const allowEmoji = !blockedByMoodOrRisk
  const allowPureEmoji = !isSpark && allowEmoji && weeklyPureEmojiUsed < MAX_WEEKLY_PURE_EMOJI
  const incomingIsEmojiOrEmotion = isGreetingOrEmojiOnly(incoming) || isPureEmojiReply(incoming)

  return {
    allowEmoji,
    allowPureEmoji,
    weeklyPureEmojiUsed,
    weeklyPureEmojiRemaining,
    blockedReason: blockedByMoodOrRisk
      ? (moodLowApplied ? 'mood_low' : (isSeriousOrDispute ? 'serious_or_dispute' : 'hard_signal'))
      : (weeklyPureEmojiUsed >= MAX_WEEKLY_PURE_EMOJI ? 'weekly_limit_reached' : ''),
    incomingIsEmojiOrEmotion,
  }
}

function recordPureEmojiUsage(topicWarmthState, now = Date.now()) {
  const norm = normalizeTopicWarmthState(topicWarmthState)
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const keepCutoff = nowMs - 14 * DAY_MS
  const kept = norm.emojiOnlyTimestamps.filter((ts) => {
    const ms = toMs(ts)
    return Number.isFinite(ms) && ms >= keepCutoff
  })
  kept.push(new Date(nowMs).toISOString())
  return {
    ...norm,
    emojiOnlyTimestamps: kept.slice(-30),
  }
}

// ---- 试点专用 Prompt 注入块 ----

function buildPilotStyleBlock({ disableJoke = false, moodLow = false } = {}) {
  const jokeLine = (disableJoke || moodLow)
    ? '- 当前触发低落/严肃规则（既有 mood:low 规则优先）：严禁调侃、严禁玩笑、严禁使用 Emoji，不得用轻松语气覆盖低落同频约束。'
    : '- 轻调侃不争辩：可以极轻地调侃一句，禁止任何自证式整句（例如严禁说「我这真是自己敲的」「我真是本人」）。'
  return `<pilot_style_fusion>
【试点联系人专属风格融合】
- 短句为主：单条只写 1–2 个短句，平实不端着，绝对不写客套整句。
- 接具体信息：优先点名她话里或已核实记忆里的具体细节，不泛泛而谈。
${jokeLine}
- 语气词（呀/呢/吧）按内容自然使用，不每句硬挂、不堆砌。
</pilot_style_fusion>`
}

function buildPilotEmojiBlock({ allowEmoji = true, allowPureEmoji = true, isSeriousOrDispute = false, moodLow = false } = {}) {
  if (moodLow || !allowEmoji) {
    return `<pilot_emoji_rules>
【Emoji 硬闸（当前关闭）】
- ${moodLow ? '当前处于 mood:low 低落同频模式（既有规则优先）：' : '当前处于严肃/争执/质疑场景：'}严禁使用任何 Emoji 或表情符号，严禁只回表情，严禁带 Emoji 调侃。
</pilot_emoji_rules>`
  }
  const pureRule = allowPureEmoji
    ? '- 允许只回 1 个 Emoji（仅当她先发纯表情/贴纸，或纯情绪表达时适用）；严肃、争执、她明确质疑时不许只回表情、不许带 Emoji 调侃。'
    : '- 本周纯 Emoji 回复已达上限（每周 <= 2 次）：禁止只回表情，本次必须输出带实质内容的中文短句。'
  return `<pilot_emoji_rules>
【试点 Emoji 使用规范】
- 可以使用 Emoji，但严格按内容选择，目标频段为全部回复的 10%–30% 带 Emoji，不要为了凑数硬加。
${pureRule}
${isSeriousOrDispute ? '- 当前存在严肃或质疑倾向：严禁只回表情，严禁带 Emoji 调侃。' : ''}
</pilot_emoji_rules>`
}

function buildPilotTopicGuidance({ warmthResult, selectedMaterial = null, canSwitchTopic = false, isSpark = false } = {}) {
  if (!warmthResult) return ''
  const verdict = warmthResult.verdict
  const needsSwitch = (verdict === 'cold' || warmthResult.unreceivedPrevious) && verdict !== 'hot'
  const lines = ['<pilot_topic_warmth>']
  if (needsSwitch && canSwitchTopic && selectedMaterial) {
    lines.push(`【话题冷暖判定：${verdict === 'cold' ? '冷' : '上条未接住'} → 自然换话题】`)
    if (warmthResult.disputeOrQuestioning) {
      lines.push('- 死话题属于争执/质疑类：先用极短 1 句自然带过（绝不自证、绝不争辩），再立刻用下方真实素材自然切入新话题。')
    } else {
      lines.push('- 不再延续刚才的冷掉/未接住话题，改用下方真实记忆素材自然开场。')
    }
    lines.push(`- 本次唯一指定新话题素材：「${selectedMaterial.text}」${selectedMaterial.source_quote ? `（原话出处：「${selectedMaterial.source_quote}」）` : ''}`)
    lines.push('- 严禁说「换个话题」「聊点别的」「不说这个了」等生硬转折，必须像熟人随口想起一件事一样自然开场。')
    if (isSpark) {
      lines.push('- 续火花任务：第一句 <= 30 字且必须包含该新话题素材中的具体锚点词，全篇最多 1 个问句放在末尾。')
    }
  } else if (needsSwitch && canSwitchTopic && !selectedMaterial) {
    lines.push('【话题冷暖判定：冷（无可用新素材 → 简短收住）】')
    lines.push('- 当前没有可用且未冷却的新话题素材；绝对不要换话题、不要重提旧话题、不要编造新话题，用 1 句简短平实的话收住即可，不追问。')
  } else if (needsSwitch) {
    lines.push('【话题冷暖判定：冷（今日换话题次数已达上限）】')
    lines.push('- 今天已换过一次话题，不再强行开新话题；用 1 句简短平实的话收住即可，不追问、不长篇展开。')
  } else if (verdict === 'warm') {
    lines.push('【话题冷暖判定：温】')
    lines.push('- 不要换话题；就着当前话头把回复收短（尽量 1 个短句），不要追问，不要连环提问。')
  } else {
    lines.push('【话题冷暖判定：热】')
    lines.push('- 绝不主动换话题！')
    lines.push('- 她主动给出了具体信息或新话题，回复必须直接引用并接住她话里的具体细节（谁/什么事/具体物件/地点），严禁只给「恭喜」「真棒」「太好了」这类通用空洞回复。')
  }
  lines.push('</pilot_topic_warmth>')
  return lines.join('\n')
}

module.exports = {
  DAY_MS,
  DEFAULT_PILOT_CONTACTS,
  PILOT_START_DATE,
  MATERIAL_COOLDOWN_DAYS,
  PENDING_EXPIRE_MS,
  ANCHOR_REPEAT_WINDOW_DAYS,
  ANCHOR_REPEAT_MAX_DELIVERIES,
  MAX_DAILY_TOPIC_SWITCH,
  MAX_WEEKLY_PURE_EMOJI,
  EVENT_SLOT_PATTERNS,
  detectEventSlot,
  isOutcomeFactText,
  isOneOffEventMaterial,
  classifyGarbageFact,
  isGarbageFactText,
  cleanLegacyFactItems,
  extractMaterialAnchors,
  primaryAnchorForMaterial,
  countRecentAnchorDeliveries,
  isQuestionAlreadyAnsweredInHistory,
  checkAnchorRepeatGuard,
  pickShortClosingFallback,
  isNonChineseDominant,
  isPureEmojiReply,
  isGreetingOrEmojiOnly,
  isClosingPhrase,
  isQuestionMessage,
  isTopicWarmthPilot,
  emptyTopicWarmthState,
  normalizeTopicWarmthState,
  excludeFirstDailyMorningGreeting,
  evaluateTopicWarmth,
  cleanTopicMaterials,
  settlePendingMaterialOnIncoming,
  migrateTopicWarmthState,
  recordDeliveredMaterial,
  evaluatePureEmojiGate,
  recordPureEmojiUsage,
  buildPilotStyleBlock,
  buildPilotEmojiBlock,
  buildPilotTopicGuidance,
}
