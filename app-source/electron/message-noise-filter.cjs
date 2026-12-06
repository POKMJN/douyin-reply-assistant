'use strict'

const MEDIA_CARD_BRACKET_RE = /^\[(?:视频|图集|图文|图片|照片|动图|GIF|媒体|分享|链接|作品|商品|直播|音乐|名片)\]$/i
const PURE_BRACKET_TOKENS_RE = /^(?:\[[^\[\]\r\n]{1,24}\]\s*)+$/
const PURE_EMOJI_RE = /^[\p{Emoji_Presentation}\p{Extended_Pictographic}\u200d\ufe0f\u20e3\s]+$/u
const PURE_PUNCT_RE = /^[\p{P}\p{S}\s]+$/u

const SYSTEM_NOTICE_PATTERNS = [
  /(?:对方|你)?(?:领取|点亮)了?火星|火星已点亮|拍了拍(?:你|我)|开启了?朋友验证|开启了?免打扰/i,
  /^(?:["“]?[^\s"”]{1,32}["”]?\s*)?(?:加入了群聊|退出了群聊|被移出了?群聊|离开了群聊|解散了群聊|开启了群禁言|关闭了群禁言)[。！!]*$/,
  /^(?:["“]?[^\s"”]{1,32}["”]?\s*)?邀请.{1,40}加入了?群聊[。！!]*$/,
  /^(?:["“]?[^\s"”]{1,32}["”]?\s*)?(?:修改|更改|更新)了?群名(?:称)?为/,
  /^(?:你|["“]?[^\s"”]{1,32}["”]?\s*)撤回了一条消息[。！!]*$/,
  /^(?:你已添加了?.{1,30}现在可以开始聊天了|以上是打招呼的内容|消息已发出，但被对方拒收)[。！!]*$/,
  /^(?:系统提示|系统消息|群通知|群公告)(?:[:：].*)?$/,
  /^(?:群主|管理员)已(?:开启|关闭).{1,24}$/,
]

const TYPING_INDICATOR_PATTERNS = [
  /^(?:对方)?正在(?:输入|打字|编辑|语音输入|说话|录制语音|发送)(?:中)?[…\.。!！]*$/,
  /^正在[…\.。]*$/,
  /^\[正在(?:输入|打字|说话|语音)[^\]]*\]$/,
]

const GROUP_FRAGMENT_NOISE_RE = /^(?:快速|已读|未读|详情|查看|查看详情|展开|收起|加载中|点击查看|置顶|折叠|撤回|新消息|暂不支持该消息类型|\[暂不支持该消息类型\])$/i

const PURE_MEDIA_PREVIEW_RE = /^(?:\[?\s*(?:视频|媒体|图集|图文|图片|照片|动图|表情|GIF)\s*\]?|分享\s*@?[^\s，,。；;：:]{1,48}\s*的(?:作品|视频|评论|图文)|分享\s*\[?\s*(?:视频|媒体|图集|图文|图片|评论)\s*\]?|分享(?:了)?(?:视频|作品|评论|链接|商品|直播|音乐|图文)|发来一个视频|发来了一段|视频卡片|媒体卡片|来自视频|播放|作品|[▶⏵]|\d{1,3}["秒]?|暂不支持该消息类型|\[暂不支持该消息类型\])$/i
const MEDIA_MARKER_RE = /(?:\[?\s*(?:视频|媒体|图集|图文|图片|照片|动图|表情|GIF)\s*\]?|分享\s*@?[^\s，,。；;：:]{1,48}\s*的(?:作品|视频|评论|图文)|分享\s*\[?\s*(?:视频|媒体|图集|图文|图片|评论)\s*\]?|分享(?:了)?(?:视频|作品|评论|链接|商品|直播|音乐|图文)|发来一个视频|发来了一段|视频卡片|媒体卡片|来自视频|播放|作品|看这个|你看看|[▶⏵]|\d{1,3}["秒]?)/ig

function hasReplyableMediaText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  if (!text || PURE_MEDIA_PREVIEW_RE.test(text) || /暂不支持该消息类型/i.test(text)) return false
  const remainder = text.replace(MEDIA_MARKER_RE, '').replace(/暂不支持该消息类型/g, '').replace(/\s+/g, '').trim()
  return remainder.length > 0
}

function isGroupContactHint(contactName = '') {
  const name = String(contactName || '').trim()
  if (!name) return false
  return /(?:群聊?|交流群|粉丝群|开黑群)(?:\(\d+\))?$/.test(name) || /\(\d+\)$/.test(name)
}

function stripGroupSenderPrefix(text, { isGroup = false, sender = '' } = {}) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  if (sender) {
    const escaped = String(sender).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`^${escaped}\\s*[:：]\\s*`)
    if (re.test(raw)) return raw.replace(re, '').trim()
  }
  if (isGroup) {
    const m = raw.match(/^([^\s:：]{1,24})\s*[:：]\s*(.+)$/)
    if (m && !/^https?$/i.test(m[1])) return m[2].trim()
  }
  return raw
}

/**
 * Pure message noise filter before AI/queue ingestion.
 * Returns { drop: boolean, reason: string }.
 */
function filterIncomingMessageNoise(input) {
  const obj = (input && typeof input === 'object') ? input : { text: input }
  const raw = String(obj.text ?? obj.preview ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return { drop: true, reason: 'empty_message' }

  if (obj.role === 'system' || obj.isSystem === true) {
    return { drop: true, reason: 'system_notice' }
  }

  for (const re of SYSTEM_NOTICE_PATTERNS) {
    if (re.test(raw)) {
      return { drop: true, reason: 'group_system_notice' }
    }
  }

  const contactName = String(obj.contactName ?? obj.name ?? '').trim()
  const isGroup = Boolean(obj.isGroup === true || obj.chatType === 'group' || isGroupContactHint(contactName))
  const bodyText = stripGroupSenderPrefix(raw, { isGroup, sender: obj.sender })

  for (const re of SYSTEM_NOTICE_PATTERNS) {
    if (re.test(bodyText)) {
      return { drop: true, reason: 'group_system_notice' }
    }
  }

  for (const re of TYPING_INDICATOR_PATTERNS) {
    if (re.test(raw) || re.test(bodyText)) {
      return { drop: true, reason: 'typing_indicator' }
    }
  }

  if (obj.mediaTextFallback === true || obj.mediaCaptured === false) {
    if (!hasReplyableMediaText(bodyText)) {
      return { drop: true, reason: 'unseen_media_fallback' }
    }
  }

  const allowMediaCardCapture = obj.allowMediaCardCapture === true
  if (PURE_BRACKET_TOKENS_RE.test(bodyText)) {
    const tokens = bodyText.match(/\[[^\[\]\r\n]{1,24}\]/g) || []
    const allAllowedMediaCards = allowMediaCardCapture
      && tokens.length > 0
      && tokens.every((tok) => MEDIA_CARD_BRACKET_RE.test(tok))
    if (!allAllowedMediaCards) {
      return { drop: true, reason: 'sticker_or_emoji_only' }
    }
  }

  if (isGroup && PURE_EMOJI_RE.test(bodyText)) {
    return { drop: true, reason: 'sticker_or_emoji_only' }
  }

  if (isGroup || obj.noiseMarked === true) {
    if (GROUP_FRAGMENT_NOISE_RE.test(bodyText) || PURE_PUNCT_RE.test(bodyText)) {
      return { drop: true, reason: 'group_fragment_noise' }
    }
  }

  return { drop: false, reason: '' }
}

const UNSEEN_MEDIA_JUDGMENT_RE = /(?:这|那个?)视频(?:里)?(?:讲啥|讲的是|讲了|说的是|演的是|拍的是|是啥|什么内容)|视频里(?:这|那|他|她|它|怎么|好|真)|画面里(?:有|是|看到|看着)|看(?:了|完)?(?:这|那)(?:个|段)?视频/i

function isUnseenMediaJudgmentReply(replyText) {
  const clean = String(replyText || '').replace(/^(?:【[^】]+】|\[[^\]]+\])\s*/, '').trim()
  if (!clean) return false
  return UNSEEN_MEDIA_JUDGMENT_RE.test(clean)
}

function normalizeTextForDedup(text) {
  return String(text || '')
    .replace(/^(?:【[^】]+】|\[AI\s*·[^\]]+\])\s*/i, '')
    .replace(/[\p{P}\p{S}\s]+/gu, '')
    .toLowerCase()
    .trim()
}

function bigrams(str) {
  const out = []
  for (let i = 0; i < str.length - 1; i += 1) {
    out.push(str.slice(i, i + 2))
  }
  return out
}

function computeTextSimilarity(a, b) {
  const na = normalizeTextForDedup(a)
  const nb = normalizeTextForDedup(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (Math.min(na.length, nb.length) <= 3) return 0
  const ba = bigrams(na)
  const bb = bigrams(nb)
  if (!ba.length || !bb.length) return 0
  const counts = new Map()
  for (const g of ba) counts.set(g, (counts.get(g) || 0) + 1)
  let intersection = 0
  for (const g of bb) {
    const c = counts.get(g) || 0
    if (c > 0) {
      intersection += 1
      counts.set(g, c - 1)
    }
  }
  return (2 * intersection) / (ba.length + bb.length)
}

function isNearDuplicateText(a, b, threshold = 0.85) {
  return computeTextSimilarity(a, b) >= threshold
}

class DraftDedupStore {
  constructor({ windowMs = 5 * 60 * 1000, keyTtlMs = 24 * 60 * 60 * 1000, maxEntries = 200, initialRecords = [] } = {}) {
    this.windowMs = Math.max(1000, Number(windowMs) || 5 * 60 * 1000)
    this.keyTtlMs = Math.max(this.windowMs, Number(keyTtlMs) || 24 * 60 * 60 * 1000)
    this.maxEntries = Math.max(20, Number(maxEntries) || 200)
    this.keyMap = new Map()
    this.recentByContact = new Map()
    this.importRecords(initialRecords)
  }

  _compoundKey(contact, messageKey) {
    return `${String(contact || '').trim()}\u241f${String(messageKey || '').trim()}`
  }

  prune(now = Date.now()) {
    for (const [k, at] of this.keyMap.entries()) {
      if (!Number.isFinite(at) || now - at > this.keyTtlMs) {
        this.keyMap.delete(k)
      }
    }
    for (const [contact, list] of this.recentByContact.entries()) {
      const kept = list.filter((rec) => Number.isFinite(rec.at) && now - rec.at <= this.windowMs)
      if (kept.length) this.recentByContact.set(contact, kept)
      else this.recentByContact.delete(contact)
    }
  }

  hasKey(contact, messageKey, now = Date.now()) {
    if (!contact || !messageKey) return false
    this.prune(now)
    return this.keyMap.has(this._compoundKey(contact, messageKey))
  }

  isNearDuplicateIncoming(contact, incomingText, now = Date.now(), threshold = 0.85) {
    const name = String(contact || '').trim()
    const norm = normalizeTextForDedup(incomingText)
    if (!name || !norm) return { duplicate: false }
    this.prune(now)
    const list = this.recentByContact.get(name) || []
    for (const rec of list) {
      if (rec.incomingText && isNearDuplicateText(incomingText, rec.incomingText, threshold)) {
        return { duplicate: true, match: rec }
      }
    }
    return { duplicate: false }
  }

  isNearDuplicateDraft(contact, draftText, now = Date.now(), threshold = 0.85) {
    const name = String(contact || '').trim()
    const norm = normalizeTextForDedup(draftText)
    if (!name || !norm) return { duplicate: false }
    this.prune(now)
    const list = this.recentByContact.get(name) || []
    for (const rec of list) {
      if (rec.draftText && isNearDuplicateText(draftText, rec.draftText, threshold)) {
        return { duplicate: true, match: rec }
      }
    }
    return { duplicate: false }
  }

  record({ contact, key, incomingText = '', draftText = '', now = Date.now() } = {}) {
    const name = String(contact || '').trim()
    if (!name) return
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
    this.prune(at)
    if (key) {
      this.keyMap.set(this._compoundKey(name, key), at)
    }
    const list = this.recentByContact.get(name) || []
    list.push({
      contact: name,
      key: String(key || ''),
      incomingText: String(incomingText || ''),
      draftText: String(draftText || ''),
      at,
    })
    if (list.length > 30) list.splice(0, list.length - 30)
    this.recentByContact.set(name, list)
  }

  exportRecords(now = Date.now()) {
    this.prune(now)
    const records = []
    for (const list of this.recentByContact.values()) {
      records.push(...list)
    }
    // Also preserve key-only entries older than windowMs but within keyTtlMs
    const seenKeys = new Set(records.map((r) => this._compoundKey(r.contact, r.key)))
    for (const [ckey, at] of this.keyMap.entries()) {
      if (seenKeys.has(ckey)) continue
      const sep = ckey.indexOf('\u241f')
      if (sep < 0) continue
      records.push({
        contact: ckey.slice(0, sep),
        key: ckey.slice(sep + 1),
        incomingText: '',
        draftText: '',
        at,
      })
    }
    return records.sort((a, b) => a.at - b.at).slice(-this.maxEntries)
  }

  importRecords(records = [], now = Date.now()) {
    if (!Array.isArray(records)) return
    for (const rec of records) {
      if (!rec || !rec.contact) continue
      const at = Number(rec.at) || 0
      if (!at || now - at > this.keyTtlMs) continue
      if (rec.key) this.keyMap.set(this._compoundKey(rec.contact, rec.key), at)
      if (now - at <= this.windowMs && (rec.incomingText || rec.draftText)) {
        const list = this.recentByContact.get(rec.contact) || []
        list.push({
          contact: rec.contact,
          key: String(rec.key || ''),
          incomingText: String(rec.incomingText || ''),
          draftText: String(rec.draftText || ''),
          at,
        })
        this.recentByContact.set(rec.contact, list)
      }
    }
  }
}

module.exports = {
  filterIncomingMessageNoise,
  hasReplyableMediaText,
  isGroupContactHint,
  isUnseenMediaJudgmentReply,
  normalizeTextForDedup,
  computeTextSimilarity,
  isNearDuplicateText,
  DraftDedupStore,
}
