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
