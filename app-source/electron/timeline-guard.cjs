// 显式时间线注入与生成后校验模块（纯规则，零模型调用，零 Electron/网络依赖）。
// 仅对试点联系人生效（主回复 + 她的续火花任务）。

const DAY_MS = 24 * 60 * 60 * 1000

const TIME_STOP_TOKENS = new Set([
  '今天', '昨天', '明天', '前天', '后天', '上次', '上周', '这周', '下周', '最近', '刚才', '刚刚',
  '时候', '那个', '这个', '后来', '还是', '还得', '再去', '弄完', '做完', '完了', '一下', '怎么',
  '怎样', '咋样', '什么', '不是', '是不是', '有没有', '可不可以', '能不能', '已经', '现在', '当时',
])

const UNSTATED_FOLLOWUP_RE = /(?:结果|报告|疼不疼|痛不痛|顺利吗|排队|人多吗|贵不贵|多少钱|几点回来|好不好吃|怎么样了)/

function toMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (val instanceof Date && Number.isFinite(val.getTime())) return val.getTime()
  if (typeof val === 'string' && val.trim()) {
    const t = Date.parse(val)
    if (Number.isFinite(t)) return t
  }
  return NaN
}

function localDateKey(msInput = Date.now()) {
  const ms = Number.isFinite(Number(msInput)) ? Number(msInput) : Date.now()
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatLocalTimestamp(msInput) {
  const ms = toMs(msInput)
  if (!Number.isFinite(ms)) return '时间未知'
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${day} ${hh}:${mm}`
}

function parseDateKeyUtcMs(dateKey) {
  const m = String(dateKey || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

function calendarDaysBetween(fromKey, toKey) {
  const a = parseDateKeyUtcMs(fromKey)
  const b = parseDateKeyUtcMs(toKey)
  if (a === null || b === null) return null
  return Math.round((b - a) / DAY_MS)
}

function stripAiTag(text) {
  return String(text || '')
    .replace(/^【\s*AI\s*[·•\-:][^】]*】\s*/gi, '')
    .replace(/^\[\s*AI\s*[·•\-:][^\]]*\]\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractTopicTokens(text) {
  const s = stripAiTag(text)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .trim()
  if (!s) return []
  const tokens = new Set()
  for (const w of (s.match(/[a-zA-Z0-9]{2,}/g) || [])) {
    const low = w.toLowerCase()
    if (!TIME_STOP_TOKENS.has(low)) tokens.add(low)
  }
  const chunks = s.match(/[\u4e00-\u9fa5]{2,}/g) || []
  for (const chunk of chunks) {
    if (!TIME_STOP_TOKENS.has(chunk)) tokens.add(chunk)
    const stripped = chunk.replace(/[你我他她它们的是了在有和就也都把被给让对向从跟与及着过啊呀呢吧嘛哦哈嘿嗯唉这那去来]/g, ' ').trim()
    for (const part of stripped.split(/\s+/)) {
      if (part.length >= 2 && !TIME_STOP_TOKENS.has(part)) tokens.add(part)
    }
    if (chunk.length > 2) {
      for (let i = 0; i <= chunk.length - 2; i += 1) {
        const bg = chunk.slice(i, i + 2)
        if (!TIME_STOP_TOKENS.has(bg) && !/^[你我他她它们的是了在有和就也都把被给让对向从跟与及着过啊呀呢吧嘛哦哈嘿嗯唉去来]+$/.test(bg)) {
          tokens.add(bg)
        }
      }
    }
  }
  return [...tokens]
}

/**
 * 提示层：生成显式时间线块（今天日期 + 最近 10 条消息各自真实时间戳 + 换算表 + 时间词硬规则）。
 */
function buildExplicitTimelineBlock(messages = [], nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const todayKey = localDateKey(ts)
  const yesterdayKey = localDateKey(ts - DAY_MS)
  const dayBeforeKey = localDateKey(ts - 2 * DAY_MS)
  const tomorrowKey = localDateKey(ts + DAY_MS)

  const recent10 = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m === 'object' && stripAiTag(m.text || ''))
    .slice(-10)

  const msgLines = recent10.length
    ? recent10.map((m) => {
        const who = m.role === 'me' ? '我' : '她'
        const stamp = formatLocalTimestamp(m.at || m.sentAt || m.ts)
        return `- [${stamp}] ${who}：${stripAiTag(m.text)}`
      }).join('\n')
    : '- （暂无带时间戳的历史消息）'

  return `<pilot_explicit_timeline>
【显式时间线与日期换算（必须严格遵守）】
- 今天日期：${todayKey}
- 日期换算表：前天 = ${dayBeforeKey} ｜ 昨天 = ${yesterdayKey} ｜ 今天 = ${todayKey} ｜ 明天 = ${tomorrowKey}
- 最近消息真实时间戳（最多 10 条）：
${msgLines}
- 时间词铁律：
  1. 发生在昨天（${yesterdayKey}）的事只能叫「昨天」，严禁叫「上次」或「前几天」。
  2. 「明天」只指日历次日（${tomorrowKey}）；若她在历史消息里说过「明天去」，按那条消息的日期换算到今天/昨天，不许照抄成「明天」。
  3. 不确定具体是哪天时，宁可不写时间词，绝对不许猜。
  4. 她在上面消息里已经明确回答或说清过的时间、安排或去向，严禁再次追问。
</pilot_explicit_timeline>`
}

function isQuestionText(text) {
  const s = stripAiTag(text)
  if (!s) return false
  if (/[?？]/.test(s)) return true
  return /(?:吗|咋样|怎么样|啥|什么|为什么|为啥|是不是|有没有|可不可以|能不能|行不行|好不好|什么时候|几点|哪里|哪儿|还得.+呀|再去呀)(?:[呀啊啦哈吧呗~～。！!.,，\s]|$)/.test(s)
}

/**
 * 从对话抽取「她已回答过的问题 → 答案」清单（含显式问答对与她的明确行程/状态陈述）。
 */
function extractAnsweredQAs(messages = [], nowMs = Date.now()) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m === 'object' && stripAiTag(m.text || ''))
  const qas = []

  for (let i = 0; i < list.length; i += 1) {
    const cur = list[i]
    const curText = stripAiTag(cur.text)
    const curTs = toMs(cur.at || cur.sentAt || cur.ts)
    const curDateKey = Number.isFinite(curTs) ? localDateKey(curTs) : ''

    if (cur.role === 'me' && isQuestionText(curText)) {
      const next = list[i + 1]
      if (next && next.role === 'contact') {
        const ansText = stripAiTag(next.text)
        const ansTs = toMs(next.at || next.sentAt || next.ts)
        const ansDateKey = Number.isFinite(ansTs) ? localDateKey(ansTs) : ''
        const combinedTokens = [...new Set([...extractTopicTokens(curText), ...extractTopicTokens(ansText)])]
        if (combinedTokens.length > 0 && [...ansText].length >= 2) {
          qas.push({
            kind: 'qa',
            question: curText,
            answer: ansText,
            topicTokens: combinedTokens,
            answeredAt: next.at || next.sentAt || next.ts || '',
            answerDateKey: ansDateKey,
            hasFutureSchedule: /(?:明天|后天|下周|周[一二三四五六日天]|还要去|再去|还得去)/.test(ansText),
            hasDoneState: /(?:去了|弄完了|做完了|办完了|搞定了|结束了|完成了|看完了|买好了)/.test(ansText),
          })
        }
      }
    }

    if (cur.role === 'contact') {
      const hasScheduleOrState = /(?:(?:今天|昨天|刚才|已经|明天|后天|周[一二三四五六日天]|下周)[^，。！？]{0,12}(?:去|来|买|办|考|看|吃|回|体检|上班|出差)|(?:弄完|做完|办完|搞定|结束|完成|去了|不去|没去)了?)/.test(curText)
      if (hasScheduleOrState) {
        const tokens = extractTopicTokens(curText)
        if (tokens.length > 0) {
          qas.push({
            kind: 'stated_fact',
            question: '',
            answer: curText,
            topicTokens: tokens,
            answeredAt: cur.at || cur.sentAt || cur.ts || '',
            answerDateKey: curDateKey,
            hasFutureSchedule: /(?:明天|后天|下周|周[一二三四五六日天]|还要去|再去|还得去)/.test(curText),
            hasDoneState: /(?:去了|弄完了|做完了|办完了|搞定了|结束了|完成了|看完了|买好了)/.test(curText),
          })
        }
      }
    }
  }

  return qas
}

function findMatchedMessageDaysAgo(clauseText, messages = [], todayKey = '') {
  const clauseTokens = extractTopicTokens(clauseText)
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m === 'object' && stripAiTag(m.text || ''))

  let bestMatch = null
  let bestScore = 0
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i]
    const text = stripAiTag(msg.text)
    const msgTokens = extractTopicTokens(text)
    const overlap = clauseTokens.filter((t) => msgTokens.includes(t) || text.includes(t))
    if (overlap.length > bestScore) {
      bestScore = overlap.length
      bestMatch = msg
    }
  }

  if (!bestMatch || bestScore === 0) return { matched: false, daysAgo: null, matchedText: '', hasTomorrowIntent: false }
  const ts = toMs(bestMatch.at || bestMatch.sentAt || bestMatch.ts)
  if (!Number.isFinite(ts)) {
    return { matched: true, daysAgo: null, matchedText: stripAiTag(bestMatch.text), hasTomorrowIntent: false }
  }
  const msgDateKey = localDateKey(ts)
  const daysAgo = calendarDaysBetween(msgDateKey, todayKey)
  const matchedText = stripAiTag(bestMatch.text)
  const hasTomorrowIntent = /明天/.test(matchedText)
  return { matched: true, daysAgo, matchedText, hasTomorrowIntent }
}

function correctTimeWordForDaysAgo(word, daysAgo, hasTomorrowIntent) {
  if (daysAgo === null) {
    // 无有效时间戳时，若草稿写了具体相对日词（昨天/前天/明天/上周），删去以免猜错
    if (word === '上次') return '上次'
    return ''
  }
  if (word === '上次') {
    if (daysAgo === 1) return '昨天'
    if (daysAgo === 0) return '今天'
    return '上次'
  }
  if (word === '昨天') {
    if (daysAgo === 1) return '昨天'
    if (daysAgo === 0) return '今天'
    if (daysAgo === 2) return '前天'
    return daysAgo >= 3 && daysAgo <= 6 ? '前几天' : ''
  }
  if (word === '前天') {
    if (daysAgo === 2) return '前天'
    if (daysAgo === 1) return '昨天'
    if (daysAgo === 0) return '今天'
    return daysAgo >= 3 && daysAgo <= 6 ? '前几天' : ''
  }
  if (word === '上周') {
    if (daysAgo >= 5) return '上周'
    if (daysAgo === 2) return '前天'
    if (daysAgo === 1) return '昨天'
    if (daysAgo === 0) return '今天'
    return '前几天'
  }
  if (word === '明天') {
    if (daysAgo === 1 && hasTomorrowIntent) return '今天'
    if (daysAgo === -1) return '明天'
    return ''
  }
  return word
}

function isReaskingAnsweredQA(sentence, answeredQAs = []) {
  if (!isQuestionText(sentence)) return false
  if (UNSTATED_FOLLOWUP_RE.test(sentence)) return false
  const sTokens = extractTopicTokens(sentence)
  if (!sTokens.length) return false

  for (const qa of answeredQAs) {
    const shared = sTokens.filter((t) => qa.topicTokens.includes(t))
    if (!shared.length) continue

    // 1) 同类疑问点重复问（何时/是否去/是否弄完/去不去/还得去吗）
    const asksScheduleOrCompletion = /(?:什么时候|几点|哪天|去了吗|去了没|去不去|还得再去|还要去|再去吗|弄完了|做完了|办完了|搞定了|还是.+去)/.test(sentence)
    if (asksScheduleOrCompletion && (qa.hasFutureSchedule || qa.hasDoneState || qa.kind === 'qa')) {
      return { matched: true, qa, shared }
    }
    // 2) 我方之前已经问过相似问题并得到了她的回答
    if (qa.kind === 'qa' && qa.question) {
      const qTokens = extractTopicTokens(qa.question)
      const qOverlap = sTokens.filter((t) => qTokens.includes(t))
      if (qOverlap.length >= 1) {
        return { matched: true, qa, shared }
      }
    }
  }
  return { matched: false }
}

function cleanupTextAfterRemovals(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^[，,、。！？!?\s]+/, '')
    .replace(/[，,、\s]+([。！？!?])/g, '$1')
    .replace(/[，,、\s]+$/, '')
    .trim()
}

/**
 * 校验层：
 * ① 时间词（上次/昨天/明天/前天/上周）对照时间戳换算，错的改写为正确时间词或删去该时间词；
 * ② 已答问题：草稿重问已答问题的，删去该问句；删后草稿为空的整条丢弃（discarded=true）。
 */
function guardDraftTimeline({
  draftText = '',
  messages = [],
  now = Date.now(),
} = {}) {
  const originalText = String(draftText || '').trim()
  if (!originalText) {
    return { ok: false, text: '', originalText, modified: false, discarded: true, actions: [], timeFixes: [], removedQuestions: [] }
  }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const todayKey = localDateKey(nowMs)
  const normMsgs = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m === 'object' && stripAiTag(m.text || ''))

  const actions = []
  const timeFixes = []
  const removedQuestions = []

  // ① 时间词对照时间戳换算与改写/删除
  const TIME_WORD_RE = /(上次|昨天|前天|明天|上周)/g
  const firstSegments = originalText.match(/[^。！？!?]+[。！？!?]?/g) || [originalText]
  const timeFixedSegments = firstSegments.map((seg) => {
    return seg.replace(TIME_WORD_RE, (word) => {
      const matchInfo = findMatchedMessageDaysAgo(seg, normMsgs, todayKey)
      if (!matchInfo.matched) return word
      const replacement = correctTimeWordForDaysAgo(word, matchInfo.daysAgo, matchInfo.hasTomorrowIntent)
      if (replacement !== word) {
        timeFixes.push({ from: word, to: replacement, daysAgo: matchInfo.daysAgo })
        actions.push({ type: 'time_word_fix', from: word, to: replacement, daysAgo: matchInfo.daysAgo })
      }
      return replacement
    })
  })

  let currentText = cleanupTextAfterRemovals(timeFixedSegments.join(''))
  const meaningfulAfterTime = currentText.replace(/[\s\p{P}\p{Extended_Pictographic}]/gu, '')
  if (!currentText || [...meaningfulAfterTime].length < 2) {
    return {
      ok: false,
      text: '',
      originalText,
      modified: true,
      discarded: true,
      actions,
      timeFixes,
      removedQuestions,
    }
  }

  // ② 已答问题：草稿重问已答问题的，删去该问句；删后草稿为空的整条丢弃
  const answeredQAs = extractAnsweredQAs(normMsgs, nowMs)
  const rawSentences = currentText.match(/[^。！？!?]+[。！？!?]?/g) || [currentText]
  const keptSentences = []

  for (const seg of rawSentences) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    const reask = isReaskingAnsweredQA(trimmed, answeredQAs)
    if (reask.matched) {
      const commaParts = trimmed.split(/([，,])/)
      if (commaParts.length >= 3 && !/还是|或者/.test(trimmed)) {
        const lastClause = commaParts.at(-1) || ''
        const leadPart = commaParts.slice(0, -2).join('')
        const leadHasTopic = reask.shared.some((t) => leadPart.includes(t))
        if (!leadHasTopic && isQuestionText(lastClause)) {
          removedQuestions.push({ removed: lastClause, qaAnswer: reask.qa.answer })
          actions.push({ type: 'removed_answered_question', removed: lastClause })
          keptSentences.push(leadPart)
          continue
        }
      }
      removedQuestions.push({ removed: trimmed, qaAnswer: reask.qa.answer })
      actions.push({ type: 'removed_answered_question', removed: trimmed })
      continue
    }
    keptSentences.push(trimmed)
  }

  currentText = cleanupTextAfterRemovals(keptSentences.join(''))
  const meaningfulFinal = currentText.replace(/[\s\p{P}\p{Extended_Pictographic}]/gu, '')
  if (!currentText || [...meaningfulFinal].length < 2) {
    return {
      ok: false,
      text: '',
      originalText,
      modified: true,
      discarded: true,
      actions,
      timeFixes,
      removedQuestions,
    }
  }

  return {
    ok: true,
    text: currentText,
    originalText,
    modified: currentText !== originalText,
    discarded: false,
    actions,
    timeFixes,
    removedQuestions,
  }
}

module.exports = {
  DAY_MS,
  localDateKey,
  formatLocalTimestamp,
  calendarDaysBetween,
  buildExplicitTimelineBlock,
  extractAnsweredQAs,
  guardDraftTimeline,
}
