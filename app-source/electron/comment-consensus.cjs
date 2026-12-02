// 评论共识引擎与裁决层（Step 4，严格按 design-conclusions-20261201.md 量化门槛）：
// - 过滤水评后取赞数前 10；
// - max_digg >= 20：入围线 赞 >= 10 且 >= 最高赞 15%，需 >= 2 票（正常 1 独立账号 = 1 票，需 >= 2 独立账号同向）；
// - 作者置顶 / 作者有效解释 = 2 票可单独成立；作者点赞认同的粉丝评论升 2 票；
// - 总赞 5–19：放宽到 赞 >= 3 且 >= 最高赞 30%（有效评论 >= 3 条，或作者解释/作者赞同例外）；
// - 最高赞 < 5 或有效评论 < 3 条 -> 共识关（null），只留作者解释例外；
// - 评论区正反分裂 -> 评论权重清零，只认画面与口播；
// - 裁决权：画面+音频管物理事实（一票否决）；评论只管亚文化解码/群体共鸣/反转识别/情绪定调；严禁把网友猜测真人私事当事实复述。

const LOW_INFO_COMMENT_RE = /^(?:666+|111+|233+|哈哈+|哈哈哈+|笑死|牛|强|绝|赞|顶|好|太好了|打卡|路过|来了|第一|沙发|前排|蹲|求|厉害|nb|yyds|\[[^\]]{1,8}\]|[\p{Extended_Pictographic}\uFE0F\u200D\s!！?？.。~～]+)$/iu
const PRIVATE_RUMOR_RE = /(?:私下|私生活|出轨|离婚|分手|家暴|黑料|整容|有钱人|富二代|背景|关系户|真实身份|扒出来|听说他|听说她|据说他|据说她)/
const SKEPTIC_STANCE_RE = /(?:假的|摆拍|剧本|演的|p图|合成|ai生成|ai做的|胡说|扯淡|不对|错了|翻车|骗人|造假|根本不是|不可能|反了|算错了)/i
const SUPPORT_STANCE_RE = /(?:真的|笑死|绝了|太真实|共鸣|泪目|破防|致敬|看懂了|反转|搜魂|神评|确实|同款|太像了|没错|支持|感动|好听|厉害了)/i

function isLowInfoOrFillerComment(text = '') {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return true
  const stripped = s.replace(/@[\S]+/g, '').replace(/\[[^\]]+\]/g, '').trim()
  if ([...stripped].length < 3) return true
  if (LOW_INFO_COMMENT_RE.test(s) || LOW_INFO_COMMENT_RE.test(stripped)) return true
  return false
}

function normalizeCommentItem(raw, idx = 0) {
  if (typeof raw === 'string') {
    const text = raw.replace(/\s+/g, ' ').trim()
    return {
      index: idx,
      text,
      hasMetrics: false,
      diggCount: null,
      userId: '',
      isAuthor: false,
      isPinned: false,
      isAuthorLiked: false,
      stance: '',
    }
  }
  if (!raw || typeof raw !== 'object') return null
  const text = String(raw.text || raw.content || raw.comment_text || '').replace(/\s+/g, ' ').trim()
  const rawDigg = raw.diggCount ?? raw.digg_count ?? raw.likes ?? raw.likeCount
  const hasMetrics = rawDigg !== undefined && rawDigg !== null && Number.isFinite(Number(rawDigg))
  const diggCount = hasMetrics ? Math.max(0, Math.floor(Number(rawDigg))) : null
  const userId = String(raw.userId ?? raw.user_id ?? raw.authorId ?? raw.secUid ?? raw.sec_uid ?? '').trim()
  const isAuthor = Boolean(raw.isAuthor ?? raw.is_author ?? raw.authorReply ?? raw.isAuthorExplanation)
  const isPinned = Boolean(raw.isPinned ?? raw.pinned ?? raw.isTop ?? raw.stickLabel ?? raw.stick_label)
  const isAuthorLiked = Boolean(raw.isAuthorLiked ?? raw.is_author_digged ?? raw.isAuthorDigged ?? raw.authorLiked ?? raw.authorDigged)
  const stance = String(raw.stance || raw.polarity || '').trim().toLowerCase()
  return {
    index: idx,
    text,
    hasMetrics,
    diggCount,
    userId,
    isAuthor,
    isPinned,
    isAuthorLiked,
    stance,
  }
}

function inferCommentStance(item) {
  if (item.stance === 'pro' || item.stance === 'positive' || item.stance === 'support' || item.stance === 'agree') return 'pro'
  if (item.stance === 'con' || item.stance === 'negative' || item.stance === 'oppose' || item.stance === 'disagree' || item.stance === 'skeptic') return 'con'
  if (item.stance === 'neutral') return 'neutral'
  const t = String(item.text || '')
  const hasCon = SKEPTIC_STANCE_RE.test(t)
  const hasPro = SUPPORT_STANCE_RE.test(t)
  if (hasCon && !hasPro) return 'con'
  if (hasPro && !hasCon) return 'pro'
  return 'aligned'
}

function evaluateCommentConsensus(rawComments = [], options = {}) {
  const normalized = (Array.isArray(rawComments) ? rawComments : [])
    .map((item, idx) => normalizeCommentItem(item, idx))
    .filter((item) => item && item.text && !isLowInfoOrFillerComment(item.text))

  if (!normalized.length) {
    return {
      enabled: false,
      consensus: null,
      reason: 'no_valid_comments',
      split: false,
      weight: 0,
      maxDigg: 0,
      validCount: 0,
      qualifyingComments: [],
      authorExplanation: null,
      hasPrivateRumorRisk: false,
    }
  }

  // 若来自自动化现成纯字符串列表（缺赞数指标），诚实声明缺少赞数指标而非造假赞数
  const metricComments = normalized.filter((c) => c.hasMetrics)
  if (!metricComments.length) {
    const authorOnly = normalized.find((c) => c.isAuthor && c.text.length >= 4) || null
    if (authorOnly) {
      return {
        enabled: true,
        consensus: {
          mode: 'author_explanation_only',
          summary: authorOnly.text,
          dominantStance: inferCommentStance(authorOnly),
          totalVotes: 2,
          independentAccounts: 1,
          qualifyingCount: 1,
        },
        reason: 'author_explanation_exception',
        split: false,
        weight: 1,
        maxDigg: 0,
        validCount: normalized.length,
        qualifyingComments: [{ ...authorOnly, votes: 2 }],
        authorExplanation: authorOnly.text,
        hasPrivateRumorRisk: PRIVATE_RUMOR_RE.test(authorOnly.text),
      }
    }
    return {
      enabled: false,
      consensus: null,
      reason: 'missing_comment_metrics',
      split: false,
      weight: 0,
      maxDigg: 0,
      validCount: normalized.length,
      qualifyingComments: [],
      authorExplanation: null,
      hasPrivateRumorRisk: normalized.some((c) => PRIVATE_RUMOR_RE.test(c.text)),
    }
  }

  // 取赞数前 10（作者置顶/有效解释保留纳入）
  const sorted = [...metricComments].sort((a, b) => {
    const pinDiff = (b.isAuthor && b.isPinned ? 1 : 0) - (a.isAuthor && a.isPinned ? 1 : 0)
    if (pinDiff !== 0) return pinDiff
    return (b.diggCount || 0) - (a.diggCount || 0)
  })
  const top10 = sorted.slice(0, 10)
  const maxDigg = Math.max(0, ...top10.map((c) => c.diggCount || 0))
  const validCount = top10.length

  const authorPinned = top10.find((c) => c.isAuthor && (c.isPinned || c.text.length >= 4))
    || metricComments.find((c) => c.isAuthor && (c.isPinned || c.text.length >= 4))
    || null

  // 门槛 1：最高赞 < 5 或 有效评论 < 3 条 -> 共识关（null），只留作者解释例外
  if (maxDigg < 5 || validCount < 3) {
    if (authorPinned) {
      return {
        enabled: true,
        consensus: {
          mode: 'author_explanation_only',
          summary: authorPinned.text,
          dominantStance: inferCommentStance(authorPinned),
          totalVotes: 2,
          independentAccounts: 1,
          qualifyingCount: 1,
        },
        reason: 'author_explanation_exception',
        split: false,
        weight: 1,
        maxDigg,
        validCount,
        qualifyingComments: [{ ...authorPinned, votes: 2 }],
        authorExplanation: authorPinned.text,
        hasPrivateRumorRisk: PRIVATE_RUMOR_RE.test(authorPinned.text),
      }
    }
    return {
      enabled: false,
      consensus: null,
      reason: maxDigg < 5 ? 'max_digg_below_5' : 'valid_comments_below_3',
      split: false,
      weight: 0,
      maxDigg,
      validCount,
      qualifyingComments: [],
      authorExplanation: null,
      hasPrivateRumorRisk: top10.some((c) => PRIVATE_RUMOR_RE.test(c.text)),
    }
  }

  // 门槛 2：计算入围线
  const isStandardGate = maxDigg >= 20
  const minDiggRequired = isStandardGate ? Math.max(10, maxDigg * 0.15) : Math.max(3, maxDigg * 0.30)

  const qualifying = []
  for (const item of top10) {
    const authorValid = item.isAuthor && (item.isPinned || item.text.length >= 4)
    const meetsDigg = (item.diggCount || 0) >= minDiggRequired
    // 作者点赞认同的粉丝评论升 2 票（若也有一定互动或作者背书即可入围）
    const authorLikedValid = item.isAuthorLiked && (meetsDigg || (item.diggCount || 0) >= 1)
    if (!authorValid && !meetsDigg && !authorLikedValid) continue

    const votes = authorValid ? 2 : (item.isAuthorLiked ? 2 : 1)
    qualifying.push({
      ...item,
      votes,
      stanceGroup: inferCommentStance(item),
      accountKey: item.userId || `anon:${item.index}`,
    })
  }

  if (!qualifying.length) {
    return {
      enabled: false,
      consensus: null,
      reason: 'no_qualifying_comments',
      split: false,
      weight: 0,
      maxDigg,
      validCount,
      qualifyingComments: [],
      authorExplanation: authorPinned ? authorPinned.text : null,
      hasPrivateRumorRisk: top10.some((c) => PRIVATE_RUMOR_RE.test(c.text)),
    }
  }

  // 独立账号去重计票 & 正反分裂检测
  const stanceBuckets = new Map()
  const accountSeenGlobal = new Set()
  for (const q of qualifying) {
    const key = `${q.stanceGroup}:${q.accountKey}`
    if (accountSeenGlobal.has(key)) continue
    accountSeenGlobal.add(key)
    const bucket = stanceBuckets.get(q.stanceGroup) || { votes: 0, accounts: new Set(), items: [] }
    bucket.votes += q.votes
    bucket.accounts.add(q.accountKey)
    bucket.items.push(q)
    stanceBuckets.set(q.stanceGroup, bucket)
  }

  const proVotes = stanceBuckets.get('pro')?.votes || 0
  const conVotes = stanceBuckets.get('con')?.votes || 0
  // 正反分裂：pro 与 con 两侧均有入围评论且少数方票数 >= 多数方 40%（或两侧均 >= 2 票）
  const isPolarized = proVotes > 0 && conVotes > 0 && (
    (proVotes >= 2 && conVotes >= 2)
    || Math.min(proVotes, conVotes) >= Math.max(proVotes, conVotes) * 0.4
  )
  if (isPolarized) {
    return {
      enabled: false,
      consensus: null,
      reason: 'polarized_split_zeroed',
      split: true,
      weight: 0,
      maxDigg,
      validCount,
      qualifyingComments: qualifying,
      authorExplanation: authorPinned ? authorPinned.text : null,
      hasPrivateRumorRisk: qualifying.some((c) => PRIVATE_RUMOR_RE.test(c.text)),
    }
  }

  // 找到主导方向（若非分裂，aligned 与主导 pro/con 合并计票）
  const dominantExplicit = proVotes >= conVotes ? 'pro' : 'con'
  const explicitVotes = proVotes + conVotes
  const alignedBucket = stanceBuckets.get('aligned')
  const totalVotes = (explicitVotes > 0 ? Math.max(proVotes, conVotes) : 0) + (alignedBucket?.votes || 0)
  const dominantAccounts = new Set([
    ...(explicitVotes > 0 ? (stanceBuckets.get(dominantExplicit)?.accounts || []) : []),
    ...(alignedBucket?.accounts || []),
  ])
  const hasTwoVoteBoost = qualifying.some((q) => q.votes >= 2)

  // max_digg >= 20 时，非作者/非作者赞同的普通评论必须 >= 2 个独立账号同向才成立（即总票数 >= 2 且若无 2 票加持则独立账号 >= 2）
  if (totalVotes < 2 || (!hasTwoVoteBoost && dominantAccounts.size < 2)) {
    return {
      enabled: false,
      consensus: null,
      reason: 'insufficient_independent_accounts',
      split: false,
      weight: 0,
      maxDigg,
      validCount,
      qualifyingComments: qualifying,
      authorExplanation: authorPinned ? authorPinned.text : null,
      hasPrivateRumorRisk: qualifying.some((c) => PRIVATE_RUMOR_RE.test(c.text)),
    }
  }

  const dominantItems = qualifying.filter((q) => q.stanceGroup === 'aligned' || q.stanceGroup === dominantExplicit)
  const summary = dominantItems.slice(0, 3).map((q) => q.text).join('；')
  const hasPrivateRumorRisk = dominantItems.some((q) => PRIVATE_RUMOR_RE.test(q.text))

  return {
    enabled: true,
    consensus: {
      mode: isStandardGate ? 'standard_consensus' : 'relaxed_consensus',
      summary,
      dominantStance: explicitVotes > 0 ? dominantExplicit : 'aligned',
      totalVotes,
      independentAccounts: dominantAccounts.size,
      qualifyingCount: dominantItems.length,
      topComments: dominantItems.slice(0, 5).map((q) => ({
        text: q.text,
        diggCount: q.diggCount,
        votes: q.votes,
        isAuthor: q.isAuthor,
        isAuthorLiked: q.isAuthorLiked,
      })),
    },
    reason: 'consensus_reached',
    split: false,
    weight: 1,
    maxDigg,
    validCount,
    qualifyingComments: dominantItems,
    authorExplanation: authorPinned ? authorPinned.text : null,
    hasPrivateRumorRisk,
  }
}

// 裁决层：物理事实以画面+ASR 一票否决；评论只供亚文化解码/共鸣/反转/定调；禁复述真人私事猜测
function arbitrateVisualAndConsensus({
  visualFacts = '',
  asrText = '',
  consensusResult = null,
  physicalConflict = false,
} = {}) {
  const hasConsensus = Boolean(consensusResult?.enabled && consensusResult?.consensus)
  const vetoedByVisualAudio = Boolean(physicalConflict && hasConsensus)
  const hasPrivateRumorRisk = Boolean(consensusResult?.hasPrivateRumorRisk)

  const directives = [
    '物理事实（人物物品、动作过程、屏幕花字、口播原话）严格以画面与本地 ASR 为唯一准绳；评论若歪曲物理事实，画面与音频一票否决。',
    '绝对禁止把网友对真人私事的猜测、八卦或脑补当成事实复述。',
  ]
  if (consensusResult?.split) {
    directives.push('评论区正反分裂，已将评论权重清零，仅依据画面与口播做中性自然回应。')
  } else if (!hasConsensus) {
    directives.push('当前未达到评论共识门槛，忽略评论区噪音，以画面、文案和口播为主。')
  } else if (vetoedByVisualAudio) {
    directives.push('检测到评论描述与画面/口播物理事实冲突：已触发一票否决，只可轻描淡写调侃网友玩梗或直接忽略，严禁采纳错误事实。')
  } else {
    directives.push('评论共识仅用于亚文化解码、群体共鸣、反转识别与情绪定调（采纳方向，不照搬脑补细节）。')
  }

  return {
    useConsensus: hasConsensus && !vetoedByVisualAudio,
    vetoedByVisualAudio,
    splitZeroed: Boolean(consensusResult?.split),
    forbidPrivateLifeRumors: true,
    hasPrivateRumorRisk,
    physicalBasis: [String(visualFacts || '').trim(), String(asrText || '').trim()].filter(Boolean).join('\n'),
    consensusSummary: hasConsensus && !vetoedByVisualAudio ? consensusResult.consensus.summary : '',
    authorExplanation: consensusResult?.authorExplanation || '',
    directives,
  }
}

module.exports = {
  isLowInfoOrFillerComment,
  normalizeCommentItem,
  evaluateCommentConsensus,
  arbitrateVisualAndConsensus,
}
