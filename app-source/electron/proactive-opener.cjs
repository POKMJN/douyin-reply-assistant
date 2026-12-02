// 主动触达开场策略与校验器（纯模块，零外部/Electron 依赖）。
// 定义四型开场（callback / thread_continue / light_share / easy_choice）、通用规则、
// 六类禁用型（BANNED_OPENERS），并提供 validateOpener 与 STRATEGY_TEXT。

const OPENER_TYPES = Object.freeze({
  callback: {
    id: 'callback',
    name: '回扣型',
    definition: '第一句直接点名钩子里对方许诺的那件具体东西（照片/视频/结果/东西），表示还惦记着，把话头递回去。',
    example: '你说要发我的那组照片，我还留着位置等着看呢',
  },
  thread_continue: {
    id: 'thread_continue',
    name: '续话型',
    definition: '接记忆里未聊完的话题或对方提过的近况，用一个具体细节问其后续进展。',
    example: '你上次说在弄的那个东西，后来咋样啦？',
  },
  light_share: {
    id: 'light_share',
    name: '轻分享型',
    definition: '先递一小块与对方兴趣相关的新信息或见闻（必须来自记忆锚点或钩子语境，不许编造外部事实），再留一个好答的问题。',
    example: '看你之前提过银川这几天降温，出门还冷不冷呀？',
  },
  easy_choice: {
    id: 'easy_choice',
    name: '二选一型',
    definition: '把回复成本压到最低，给二选一或有/没有式问法，对方回一个词就能接上。',
    example: '那组照片后来挑好了，还是还没来得及整理呀？',
  },
})

const BANNED_OPENERS = Object.freeze({
  empty_praise: {
    code: 'empty_praise',
    name: '空夸开场',
    description: '无锚点夸赞开场（如“你好厉害”“你真棒”“好久不见你真好”等）。',
  },
  interrogation: {
    code: 'interrogation',
    name: '查户口',
    description: '连续或堆叠个人隐私/情况提问（多大、哪里人、做什么工作、在哪上班等）。',
  },
  guilt_pressure: {
    code: 'guilt_pressure',
    name: '负罪施压',
    description: '带责备或情绪勒索（你怎么不理我、是不是把我忘了、等你好久了等）。',
  },
  debt_reminder: {
    code: 'debt_reminder',
    name: '干提醒',
    description: '讨债式提醒（提醒你一下、别忘了你答应、你还欠等）。',
  },
  broadcast_checkin: {
    code: 'broadcast_checkin',
    name: '群发感',
    description: '无锚点通用寒暄（仅“在吗”“最近怎么样”“最近忙吗”“好久不见”等）。',
  },
  monologue: {
    code: 'monologue',
    name: '自说自话',
    description: '第一段超过 60 字且无问句、无话头递给对方。',
  },
})

const STRATEGY_TEXT = `【主动触达开场策略（提醒型草稿，永不自动发送）】
一、四型开场白（择一使用）：
1. 回扣型（callback）：${OPENER_TYPES.callback.definition} 例：「${OPENER_TYPES.callback.example}」
2. 续话型（thread_continue）：${OPENER_TYPES.thread_continue.definition} 例：「${OPENER_TYPES.thread_continue.example}」
3. 轻分享型（light_share）：${OPENER_TYPES.light_share.definition}
4. 二选一型（easy_choice）：${OPENER_TYPES.easy_choice.definition}

二、通用硬规则：
- 第一句必须带具体锚点（与钩子原话 hookText 或联系人已核实记忆锚点共享至少 2 个字的实词）。
- 第一句不超过 30 字。
- 全篇最多 1 个问句，且问句必须放在末尾。
- 语气贴合联系人历史风格（styleMessages），口语自然，像平时熟人顺口接话。
- 绝对不许以夸赞开场。
- 只允许引用钩子原话与已核实记忆里的事实/未完话题，严禁编造对方没说过的新事件、新经历或外部事实。

三、六类禁用开场（命中即拒）：
1. 空夸开场（empty_praise）：禁止“你好厉害 / 你真棒 / 好久不见你真好”类无锚点夸赞。
2. 查户口（interrogation）：禁止“多大 / 哪里人 / 做什么工作 / 在哪上班”类连续或隐私盘问。
3. 负罪施压（guilt_pressure）：禁止“你怎么不理我 / 是不是把我忘了 / 等你好久了”类责备施压。
4. 干提醒（debt_reminder）：禁止“提醒你一下 / 别忘了你答应 / 你还欠”类讨债口吻。
5. 群发感（broadcast_checkin）：禁止仅发“在吗 / 最近怎么样 / 好久不见”类无锚点寒暄。
6. 自说自话（monologue）：禁止第一段超过 60 字且不留问句与话头。`

const STOP_CHARS_RE = /[你我他她它们的是了在有和就也都把被给让对向从跟与及着过啊呀呢吧嘛哦哈嘿嗯唉这那]/g
const GENERIC_NON_ANCHOR_WORDS = new Set([
  '你', '我', '他', '她', '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '哈',
  '这个', '那个', '什么', '怎么', '怎样', '咋样', '最近', '今天', '明天', '昨天',
  '现在', '以后', '之后', '之前', '时候', '一下', '一些', '一点', '还是', '或者',
  '可以', '是不是', '有没有', '好不好', '行不行', '咱们', '我们', '你们',
])

const EMPTY_PRAISE_RE = /^(?:好久不见[，,！!\s]*(?:你真好|你还是这么|越来越|真漂亮|真帅)|(?:你|您)?(?:真棒|好厉害|你好厉害|太厉害了|太棒了|太优秀了|真优秀|真好看|好有才|太牛了|真贴心|人真好)(?:呀|啊|呢|了)?[！!。.~～\s]*)/
const INTERROGATION_ITEMS_RE = /(?:你?多大|几岁了?|哪里人|老家哪|做什么工作|干啥工作|在哪上班|哪个公司|住在哪里|住哪片|工资多少|赚多少|有对象吗|结婚了吗|单身吗)/g
const GUILT_PRESSURE_RE = /(?:你怎么不理我|怎么都不理我|是不是把我忘了|把我都忘了|等你好久了|怎么一直不回|都不搭理我|是不是不想理我|故意不回|好几天不理|咋不回我消息)/
const DEBT_REMINDER_RE = /(?:提醒你一下|别忘了你答应|你还欠|说好的.{1,14}(?:呢怎么没|怎么还没)|不是说好.{1,14}吗怎么|你答应过我|记着点你说的|别食言)/
const BROADCAST_CHECKIN_RE = /^(?:哈喽|嗨|你好|在吗|在不在|忙吗|最近忙吗|最近怎么样|最近咋样|好久不见|吃了吗|早安|早上好|晚安|睡了吗)[呀啊呢吗？?！!。.~～\s]*$/

/**
 * 提取文本中的 >=2 字实词/二字片段，用于锚点重合校验。
 */
function extractAnchorTokens(text) {
  const raw = String(text || '').trim()
  if (!raw) return []
  const tokens = new Set()

  const ascii = raw.match(/[a-zA-Z0-9]{2,}/g) || []
  for (const t of ascii) tokens.add(t.toLowerCase())

  const zhChunks = raw.match(/[\u4e00-\u9fa5]{2,}/g) || []
  for (const chunk of zhChunks) {
    if (!GENERIC_NON_ANCHOR_WORDS.has(chunk)) {
      tokens.add(chunk)
    }
    const stripped = chunk.replace(STOP_CHARS_RE, ' ').trim()
    for (const part of stripped.split(/\s+/)) {
      if (part.length >= 2 && !GENERIC_NON_ANCHOR_WORDS.has(part)) {
        tokens.add(part)
        for (let i = 0; i <= part.length - 2; i += 1) {
          const bg = part.slice(i, i + 2)
          if (!GENERIC_NON_ANCHOR_WORDS.has(bg)) tokens.add(bg)
        }
      }
    }
    if (chunk.length >= 2) {
      for (let i = 0; i <= chunk.length - 2; i += 1) {
        const bg = chunk.slice(i, i + 2)
        if (!GENERIC_NON_ANCHOR_WORDS.has(bg) && !/^[你我他她它们的是了在有和就也都把被给让对向从跟与及着过啊呀呢吧嘛哦哈嘿嗯唉]+$/.test(bg)) {
          tokens.add(bg)
        }
      }
    }
  }
  return [...tokens]
}

function splitFirstSentence(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return ''
  const parts = trimmed.split(/[。！？!?\n；;]+/).map((s) => s.trim()).filter(Boolean)
  return parts[0] || trimmed
}

function splitFirstParagraph(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return ''
  return trimmed.split(/\r?\n/)[0].trim()
}

function classifyOpenerType(text, { hookText = '', anchors = [] } = {}) {
  const full = String(text || '').trim()
  if (!full) return 'unknown'
  const hookTokens = extractAnchorTokens(hookText)
  const anchorTokens = extractAnchorTokens(Array.isArray(anchors) ? anchors.join('\n') : '')
  const sharesHook = hookTokens.some((t) => full.toLowerCase().includes(t))
  const sharesAnchor = anchorTokens.some((t) => full.toLowerCase().includes(t))

  if (/(?:还是|或者|有没有|是不是|选哪个|先.+还是先)/.test(full)) {
    return 'easy_choice'
  }
  if (sharesHook && /(?:你说要|说好|答应|等着看|留着|发我|发过来|给我看|挑好|拍好|到家|弄完|忙完|有空)/.test(full)) {
    return 'callback'
  }
  if ((sharesAnchor || sharesHook) && /(?:上次|之前|后来|咋样|怎么样|进展|修好|弄得|处理得|解决)/.test(full)) {
    return 'thread_continue'
  }
  if ((sharesAnchor || sharesHook) && /[，,].*[?？]$/.test(full)) {
    return 'light_share'
  }
  if (sharesHook) return 'callback'
  if (sharesAnchor) return 'thread_continue'
  return 'unknown'
}

/**
 * 校验主动触达开场白是否符合策略规范。
 * @param {string} text
 * @param {{ hookText?: string, anchors?: string[] }} options
 * @returns {{ ok: boolean, violations: string[], openerType: string }}
 */
function validateOpener(text, { hookText = '', anchors = [] } = {}) {
  const full = String(text || '').trim()
  const violations = []
  const add = (code) => {
    if (!violations.includes(code)) violations.push(code)
  }

  if (!full) {
    return { ok: false, violations: ['empty_text'], openerType: 'unknown' }
  }

  const firstSentence = splitFirstSentence(full)
  const firstPara = splitFirstParagraph(full)

  // 1. 禁用型规则检测
  if (EMPTY_PRAISE_RE.test(firstSentence) || /^(?:你真棒|你好厉害|好久不见你真好|你太厉害了|你真优秀)/.test(full)) {
    add('empty_praise')
  }

  const interrogationMatches = full.match(INTERROGATION_ITEMS_RE) || []
  if (interrogationMatches.length >= 2 || /(?:你是哪里人|你多大|做什么工作|在哪上班)/.test(full)) {
    add('interrogation')
  }

  if (GUILT_PRESSURE_RE.test(full)) {
    add('guilt_pressure')
  }

  if (DEBT_REMINDER_RE.test(full)) {
    add('debt_reminder')
  }

  if (BROADCAST_CHECKIN_RE.test(full)) {
    add('broadcast_checkin')
  }

  const firstParaChars = [...firstPara].length
  const hasPromptingEnd = /[?？]$/.test(firstPara) || /(?:你呢|咋样|怎么样|忙吗|方便吗|行吗)[？?呀啊呢吧]*$/.test(firstPara)
  if (firstParaChars > 60 && !/[?？]/.test(firstPara) && !hasPromptingEnd) {
    add('monologue')
  }

  // 2. 通用结构规则：第一句 <= 30 字
  if ([...firstSentence].length > 30) {
    add('first_sentence_too_long')
  }

  // 3. 问句数量 <= 1 且必须在末尾
  const qMarks = [...full.matchAll(/[?？]/g)]
  if (qMarks.length > 1) {
    add('multiple_questions')
  } else if (qMarks.length === 1) {
    const idx = qMarks[0].index
    const afterQ = full.slice(idx + 1).replace(/[\s"'”’）)】\]]+/g, '')
    if (afterQ.length > 0) {
      add('question_not_at_end')
    }
  }

  // 4. 锚点约束：第一句必须与 hookText 或记忆 anchors 共享 >=2 字实词
  const anchorMaterials = [
    String(hookText || '').trim(),
    ...(Array.isArray(anchors) ? anchors : [anchors]).map((a) => String(a || '').trim()),
  ].filter(Boolean)
  const expectedTokens = extractAnchorTokens(anchorMaterials.join('\n'))
  if (expectedTokens.length > 0) {
    const firstLower = firstSentence.toLowerCase()
    const hasAnchorHit = expectedTokens.some((tok) => firstLower.includes(tok))
    if (!hasAnchorHit) {
      add('no_anchor')
    }
  }

  const openerType = classifyOpenerType(full, { hookText, anchors })
  return {
    ok: violations.length === 0,
    violations,
    openerType,
  }
}

module.exports = {
  OPENER_TYPES,
  BANNED_OPENERS,
  STRATEGY_TEXT,
  extractAnchorTokens,
  validateOpener,
  classifyOpenerType,
}
