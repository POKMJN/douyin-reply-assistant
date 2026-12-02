// 作品级两段式缓存（WorkCache）：
// - core 理解缓存：成功结果 180 天；失败/降级结果仅写 1 小时防重复缓存（不污染长期缓存）。
// - consensus 评论共识缓存：14 天；共识过期只增量重拉评论不重跑视频（经济模式只读不刷新）。
// - 缓存命中不产生模型调用与费用。
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const DAY_MS = 24 * 60 * 60 * 1000
const CORE_CACHE_TTL_MS = 180 * DAY_MS
const CONSENSUS_CACHE_TTL_MS = 14 * DAY_MS
const DEGRADED_CACHE_TTL_MS = 60 * 60 * 1000
const MAX_CACHE_ENTRIES = 1000

function extractAwemeId(input = '') {
  const s = String(input || '').trim()
  if (!s) return ''
  if (/^\d{15,22}$/.test(s)) return s
  const m = s.match(/(?:modal_id=|\/(?:video|note)\/)(\d{15,22})/) || s.match(/\b(\d{17,20})\b/)
  return m ? m[1] : ''
}

function resolveWorkKey({ workKey = '', awemeId = '', shareUrl = '', videoPath = '', title = '', description = '' } = {}) {
  if (workKey && String(workKey).trim()) return String(workKey).trim()
  const id = extractAwemeId(awemeId) || extractAwemeId(shareUrl)
  if (id) return `aweme:${id}`
  const basis = String(shareUrl || videoPath || `${title}|${description}` || '').trim()
  if (!basis) return ''
  return `hash:${createHash('sha256').update(basis).digest('hex').slice(0, 24)}`
}

class WorkCacheStore {
  constructor({ cacheFile = '', storage = null } = {}) {
    this.cacheFile = cacheFile || (storage?.filePath ? path.join(path.dirname(storage.filePath), 'work-cache.json') : '')
    this.entries = new Map()
    this.loaded = false
    if (this.cacheFile) this.load()
  }

  load() {
    this.loaded = true
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return
    try {
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'))
      const items = raw && typeof raw === 'object' ? (raw.entries || raw) : {}
      for (const [k, v] of Object.entries(items)) {
        if (k && v && typeof v === 'object') this.entries.set(k, v)
      }
    } catch {
      this.entries = new Map()
    }
  }

  persist() {
    if (!this.cacheFile) return
    const obj = {}
    const list = [...this.entries.entries()]
      .sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0))
      .slice(0, MAX_CACHE_ENTRIES)
    for (const [k, v] of list) obj[k] = v
    const tmp = `${this.cacheFile}.tmp`
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true })
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: obj }), 'utf8')
      fs.renameSync(tmp, this.cacheFile)
    } catch {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {}
    }
  }

  get(workKey, { now = Date.now() } = {}) {
    const key = String(workKey || '').trim()
    if (!key) {
      return { hitCore: false, hitConsensus: false, core: null, consensus: null, isDegraded: false }
    }
    const entry = this.entries.get(key)
    if (!entry) {
      return { hitCore: false, hitConsensus: false, core: null, consensus: null, isDegraded: false }
    }

    const core = entry.core || null
    const coreValid = Boolean(core && Number(core.expiresAt || 0) > now)
    const consensus = entry.consensus || null
    const consensusValid = Boolean(consensus && Number(consensus.expiresAt || 0) > now)

    return {
      workKey: key,
      hitCore: coreValid,
      hitConsensus: consensusValid,
      core: coreValid ? core.data : null,
      coreMeta: coreValid ? { cachedAt: core.cachedAt, expiresAt: core.expiresAt, degraded: Boolean(core.degraded) } : null,
      consensus: consensusValid ? consensus.data : null,
      consensusMeta: consensusValid ? { cachedAt: consensus.cachedAt, expiresAt: consensus.expiresAt } : null,
      isDegraded: Boolean(coreValid && core.degraded),
      coreExpired: Boolean(core && !coreValid),
      consensusExpired: Boolean(consensus && !consensusValid),
    }
  }

  setCore(workKey, data, { now = Date.now(), degraded = false } = {}) {
    const key = String(workKey || '').trim()
    if (!key || !data) return null
    const ttl = degraded ? DEGRADED_CACHE_TTL_MS : CORE_CACHE_TTL_MS
    const prev = this.entries.get(key) || {}
    const next = {
      ...prev,
      updatedAt: now,
      core: {
        cachedAt: now,
        expiresAt: now + ttl,
        degraded: Boolean(degraded),
        data,
      },
    }
    this.entries.set(key, next)
    this.persist()
    return next
  }

  setConsensus(workKey, data, { now = Date.now() } = {}) {
    const key = String(workKey || '').trim()
    if (!key) return null
    const prev = this.entries.get(key) || {}
    const next = {
      ...prev,
      updatedAt: now,
      consensus: {
        cachedAt: now,
        expiresAt: now + CONSENSUS_CACHE_TTL_MS,
        data,
      },
    }
    this.entries.set(key, next)
    this.persist()
    return next
  }

  clear(workKey = '') {
    if (workKey) this.entries.delete(String(workKey))
    else this.entries.clear()
    this.persist()
  }
}

module.exports = {
  DAY_MS,
  CORE_CACHE_TTL_MS,
  CONSENSUS_CACHE_TTL_MS,
  DEGRADED_CACHE_TTL_MS,
  extractAwemeId,
  resolveWorkKey,
  WorkCacheStore,
}
