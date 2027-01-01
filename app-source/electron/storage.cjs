const fs = require('node:fs')
const path = require('node:path')
const { sweepExpiredDismissedHooks } = require('./hook-suppression.cjs')
const { emptyCostLedger } = require('./cost-gate.cjs')
const { emptyProactiveEngineState, normalizeProactiveEngineState, DEFAULT_PROACTIVE_SETTINGS } = require('./proactive-engine.cjs')
const { cleanLegacyFactItems, migrateTopicWarmthState } = require('./topic-warmth.cjs')

// v2 数据模型。相对 v0.7.x 的变化：
// - 移除：话题库(topicPool)、话题代问(inquiries)、视频分享(videoShare)、远程面板配置、
//   外观自定义（字号/强调色/背景色/动效/模糊）——均属死代码或性能负担。
// - 新增：contacts[].turn（轮次状态机持久化状态）、learning.mediaLog（视频上下文权重层）。
// - 旧字段在 read() 迁移时剥离，联系人学习数据（messages/facts/topicLog/styleMessages）完整保留。
const defaults = {
  version: 2,
  automation: { autoReply: false, paused: false, sparks: [], sparkTasks: [], dailyLimit: 30, maxPerContactDaily: 25, blacklist: [], aiDisabledContacts: [] },
  contacts: [],
  providers: [],
  aiSkills: [],
  logs: [],
  sendHistory: [],
  pendingDrafts: [],
  dismissedHooks: [],
  proactiveCooldowns: {},
  proactiveDismissStreaks: {},
  proactiveState: { date: '', sentToday: 0, lastSentAt: 0, sentContacts: [] },
  proactiveEngine: emptyProactiveEngineState(),
  costLedger: emptyCostLedger(),
  dailyQuotaMeta: { date: '', lastResetAt: '' },
  yesterdaySummary: null,
  lastSeenPairs: [],
  lastSentPairs: [],
  fallbackGreetingLedger: [],
  sparkSentLedger: [],
  appearance: { theme: 'auto', defaultTone: '' },
  settings: {
    launchOnStartup: false, startMinimized: false, minimizeToTray: true, confirmBeforeSend: true,
    desktopNotifications: true, soundNotifications: false, notifyOnSuccess: true, notifyOnFailure: true,
    autoLearnContacts: true, refreshInterval: '5', quietHours: false, quietStart: '23:00', quietEnd: '07:00',
    // 媒体识别（沿用旧字段名，automation 层零改动复用）
    videoReplyEnabled: true, videoRecognitionEnabled: true, videoLowConfidenceReply: true, videoAnalysisFirst: true, videoRecognitionMode: 'smart',
    // v2 默认关闭多候选：单候选 + 一次自然化重写足够，减少一半 API 调用与延迟
    multiCandidateReply: false,
    // 双消息（允许而非必须）：每次回复按此概率补一条更短的随口话；0 = 关闭
    twoMessageChance: 0.35,
    saveLogs: true, logRetention: '30', showAiModelLabel: true, aiReplyDraftOnly: false, failoverEnabled: true,
    longTermMemory: true,
    defaultReplyMode: 'economy',
    analysisModel: 'gemini-3.8-flash',
    costGateMode: 'enforced',
    monthlyBudgetUsd: 5,
    dailyBudgetUsd: 0.2,
    shadowHardCapUsd: 15,
    proactiveLocked: false,
    proactiveLockReason: '',
    proactiveChat: { enabled: false, maxPerDay: 2, windowStart: '10:00', windowEnd: '22:00', minIntervalMinutes: 180, sendToDraft: false },
    proactive: { ...DEFAULT_PROACTIVE_SETTINGS },
    moodLowTest: { enabled: true },
    topicWarmth: {
      enabled: true,
      pilotContacts: [],
      pilotStartDate: '2026-12-08',
    },
  },
}

const emptyTurn = () => ({ lastHandledKey: '', lastOutgoingAt: 0 })

// 联系人规范化：补齐 turn / profile / learning 缺失字段，剥离已下线功能的残留数据
function normalizeContact(contact) {
  if (!contact || typeof contact !== 'object' || !contact.name) return null
  const profile = { ...(contact.profile || {}) }
  delete profile.videoShare
  if (profile.modeOverride !== 'economy' && profile.modeOverride !== 'full') {
    delete profile.modeOverride
  }
  const learning = { ...(contact.learning || {}) }
  const rawMessages = Array.isArray(learning.messages) ? learning.messages : []
  const rawFacts = Array.isArray(learning.facts) ? learning.facts : []
  const cleanedFacts = cleanLegacyFactItems(rawFacts).facts
  const hasTopicWarmth = Boolean(contact.topicWarmth && typeof contact.topicWarmth === 'object')
  const migratedTopicWarmth = hasTopicWarmth
    ? migrateTopicWarmthState(contact.topicWarmth, {
        facts: cleanedFacts,
        memory: contact.memory || null,
        messages: rawMessages,
      }).state
    : undefined
  return {
    ...contact,
    profile,
    learning: {
      ...learning,
      messages: rawMessages,
      topicLog: Array.isArray(learning.topicLog) ? learning.topicLog : [],
      mediaLog: Array.isArray(learning.mediaLog) ? learning.mediaLog : [],
      facts: cleanedFacts,
    },
    ...(hasTopicWarmth ? { topicWarmth: migratedTopicWarmth } : {}),
    turn: { ...emptyTurn(), ...(contact.turn || {}) },
  }
}

// 历史日志净化：旧版本写入的启动消息带内部构建标记，对用户无意义且不该出现在界面
const cleanLegacyLogValue = (value) => {
  if (typeof value === 'string') return value.replace(/（重构版[^）]*）/g, '').replace(/rebuild\S*/gi, '').trim()
  if (Array.isArray(value)) return value.map(cleanLegacyLogValue)
  if (value && typeof value === 'object') {
    // build 字段整体删除（内部构建标记，不面向用户）
    const { build: _build, ...rest } = value
    return Object.fromEntries(Object.entries(rest).map(([key, item]) => [key, cleanLegacyLogValue(item)]))
  }
  return value
}
const cleanLegacyLogEntry = (entry) => {
  if (!entry || typeof entry !== 'object') return entry
  return cleanLegacyLogValue({ ...entry })
}

function isPlainObject(item) {
  return item !== null && typeof item === 'object' && !Array.isArray(item)
}

function deepMerge(target, source) {
  if (!source || typeof source !== 'object') return target
  const output = { ...(target || {}) }
  for (const key of Object.keys(source)) {
    const srcVal = source[key]
    const tgtVal = target ? target[key] : undefined
    if (isPlainObject(srcVal) && isPlainObject(tgtVal)) {
      output[key] = deepMerge(tgtVal, srcVal)
    } else {
      output[key] = srcVal
    }
  }
  return output
}

function normalizeSparkTime(value) {
  const m = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return '09:00'
  const hh = Math.min(23, Math.max(0, Number(m[1])))
  const mm = Math.min(59, Math.max(0, Number(m[2])))
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

function normalizeSparkTask(task, fallbackIdx = 0) {
  if (!task || typeof task !== 'object') return null
  const name = String(task.name || '').trim()
  if (!name) return null
  const rawId = String(task.id || '').trim()
  return {
    id: rawId || `st-${fallbackIdx + 1}`,
    name,
    time: normalizeSparkTime(task.time),
    freq: task.freq === 'everyOtherDay' ? 'everyOtherDay' : 'daily',
    enabled: Boolean(task.enabled),
    lastSentDate: String(task.lastSentDate || '').trim(),
  }
}

function normalizeSparkTasks(list) {
  if (!Array.isArray(list)) return []
  return list.map((item, idx) => normalizeSparkTask(item, idx)).filter(Boolean)
}

// 迁移：旧版 state.json → v2。宽容读取（旧字段存在即剥离），学习数据原样保留。
function migrateLegacy(input) {
  const saved = input && typeof input === 'object' ? input : {}
  const legacyAutomation = saved.automation || {}
  const automation = {
    ...defaults.automation,
    autoReply: Boolean(legacyAutomation.autoReply),
    paused: Boolean(legacyAutomation.paused),
    sparks: Array.isArray(legacyAutomation.sparks)
      ? legacyAutomation.sparks.filter((task) => task && String(task.kind || 'text') !== 'videoShare' && task.name)
      : [],
    sparkTasks: normalizeSparkTasks(legacyAutomation.sparkTasks),
    dailyLimit: Number(legacyAutomation.dailyLimit) || defaults.automation.dailyLimit,
    maxPerContactDaily: Number(legacyAutomation.maxPerContactDaily) || defaults.automation.maxPerContactDaily,
    blacklist: Array.isArray(legacyAutomation.blacklist) ? legacyAutomation.blacklist : [],
    aiDisabledContacts: Array.isArray(legacyAutomation.aiDisabledContacts) ? legacyAutomation.aiDisabledContacts : [],
  }
  const appearance = {
    theme: saved.appearance?.theme === 'dark' ? 'dark' : (saved.appearance?.theme === 'light' ? 'light' : 'auto'),
    defaultTone: String(saved.appearance?.defaultTone || '')
  }
  const contacts = (Array.isArray(saved.contacts) ? saved.contacts : []).map(normalizeContact).filter(Boolean)
  const savedSettings = saved.settings || {}
  const { weatherCity: _removedWeatherCity, simulatedBudgetLevel: _removedSimulatedBudgetLevel, ...cleanSettings } = savedSettings
  return {
    ...structuredClone(defaults),
    contacts,
    providers: Array.isArray(saved.providers) ? saved.providers : [],
    aiSkills: Array.isArray(saved.aiSkills) ? saved.aiSkills : [],
    logs: (Array.isArray(saved.logs) ? saved.logs : []).slice(0, 200).map(cleanLegacyLogEntry),
    sendHistory: Array.isArray(saved.sendHistory) ? saved.sendHistory : [],
    pendingDrafts: Array.isArray(saved.pendingDrafts) ? saved.pendingDrafts.slice(0, 50) : [],
    dismissedHooks: sweepExpiredDismissedHooks(Array.isArray(saved.dismissedHooks) ? saved.dismissedHooks : []),
    proactiveCooldowns: isPlainObject(saved.proactiveCooldowns) ? saved.proactiveCooldowns : {},
    proactiveDismissStreaks: isPlainObject(saved.proactiveDismissStreaks) ? saved.proactiveDismissStreaks : {},
    proactiveState: saved.proactiveState && typeof saved.proactiveState === 'object' ? saved.proactiveState : structuredClone(defaults.proactiveState),
    proactiveEngine: normalizeProactiveEngineState(saved.proactiveEngine),
    costLedger: isPlainObject(saved.costLedger) ? { ...emptyCostLedger(), ...saved.costLedger } : emptyCostLedger(),
    dailyQuotaMeta: isPlainObject(saved.dailyQuotaMeta) ? { date: String(saved.dailyQuotaMeta.date || ''), lastResetAt: String(saved.dailyQuotaMeta.lastResetAt || '') } : { date: '', lastResetAt: '' },
    yesterdaySummary: isPlainObject(saved.yesterdaySummary) ? { ...saved.yesterdaySummary } : null,
    lastSeenPairs: Array.isArray(saved.lastSeenPairs) ? saved.lastSeenPairs : [],
    lastSentPairs: Array.isArray(saved.lastSentPairs) ? saved.lastSentPairs : [],
    fallbackGreetingLedger: Array.isArray(saved.fallbackGreetingLedger) ? saved.fallbackGreetingLedger.slice(-200) : [],
    sparkSentLedger: Array.isArray(saved.sparkSentLedger) ? saved.sparkSentLedger.slice(-200) : [],
    appearance,
    automation,
    settings: {
      ...defaults.settings,
      ...cleanSettings,
      proactiveChat: {
        ...defaults.settings.proactiveChat,
        ...(cleanSettings.proactiveChat || {}),
      },
      proactive: {
        ...defaults.settings.proactive,
        ...(isPlainObject(cleanSettings.proactive) ? cleanSettings.proactive : {}),
      },
      moodLowTest: {
        ...defaults.settings.moodLowTest,
        ...(isPlainObject(cleanSettings.moodLowTest) ? cleanSettings.moodLowTest : {}),
      },
      topicWarmth: {
        ...defaults.settings.topicWarmth,
        ...(isPlainObject(cleanSettings.topicWarmth) ? cleanSettings.topicWarmth : {}),
        pilotContacts: Array.isArray(cleanSettings.topicWarmth?.pilotContacts)
          ? cleanSettings.topicWarmth.pilotContacts.filter((x) => typeof x === 'string' && x.trim())
          : [...defaults.settings.topicWarmth.pilotContacts],
      },
    },
  }
}

class JsonStorage {
  constructor(userDataPath) {
    this.filePath = path.join(userDataPath, 'state.json')
    this.recoveredFrom = null
    // 启动时滚动备份上一会话状态（保留 2 代）：数据损坏时可回滚；仅备份可解析的 JSON
    this.backupPreviousState()
    this.state = this.read()
  }

  backupPreviousState() {
    try {
      if (!fs.existsSync(this.filePath)) return
      // 损坏的 state.json 绝不覆盖可用的 state.prev.json
      const raw = fs.readFileSync(this.filePath, 'utf8')
      JSON.parse(raw)
      const dir = path.dirname(this.filePath)
      const prev = path.join(dir, 'state.prev.json')
      const prev2 = path.join(dir, 'state.prev2.json')
      try { if (fs.existsSync(prev)) fs.copyFileSync(prev, prev2) } catch { /* 轮转失败不阻塞启动 */ }
      try { fs.copyFileSync(this.filePath, prev) } catch { /* 备份失败不阻塞启动 */ }
    } catch { /* 当前主文件损坏或备份失败不阻塞启动 */ }
  }

  _tryReadCandidate(candidatePath) {
    if (!fs.existsSync(candidatePath)) return { ok: false, missing: true }
    const saved = JSON.parse(fs.readFileSync(candidatePath, 'utf8'))
    return { ok: true, state: migrateLegacy(saved || {}) }
  }

  read() {
    const dir = path.dirname(this.filePath)
    const candidates = [
      { label: 'state.json', path: this.filePath },
      { label: 'state.prev.json', path: path.join(dir, 'state.prev.json') },
      { label: 'state.prev2.json', path: path.join(dir, 'state.prev2.json') },
    ]
    let mainCorrupt = false
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i]
      try {
        const res = this._tryReadCandidate(c.path)
        if (!res.ok) continue
        if (i > 0) {
          this.recoveredFrom = c.label
          const warnLog = {
            id: Date.now(),
            at: new Date().toISOString(),
            type: 'storage_recovered',
            message: `检测到 state.json 损坏，已自动从 ${c.label} 恢复状态`,
            detail: { recoveredFrom: c.label },
          }
          res.state.logs = [warnLog, ...(res.state.logs || [])].slice(0, 150)
        }
        return res.state
      } catch {
        if (i === 0) mainCorrupt = true
      }
    }
    if (mainCorrupt) this.recoveredFrom = 'defaults'
    return structuredClone(defaults)
  }

  get() {
    return structuredClone(this.state)
  }

  update(patch) {
    this.state = deepMerge(this.state, patch || {})
    // deepMerge 对普通对象会递归合并，传入 {} 无法清零映射键；这里对 costLedger 的日度映射/明细做显式替换
    if (patch?.costLedger && isPlainObject(patch.costLedger)) {
      const nextLedger = { ...(this.state.costLedger || {}) }
      if (Object.prototype.hasOwnProperty.call(patch.costLedger, 'byModel') && isPlainObject(patch.costLedger.byModel)) {
        nextLedger.byModel = { ...patch.costLedger.byModel }
      }
      if (Object.prototype.hasOwnProperty.call(patch.costLedger, 'byModule') && isPlainObject(patch.costLedger.byModule)) {
        nextLedger.byModule = { ...patch.costLedger.byModule }
      }
      if (Array.isArray(patch.costLedger.entries)) {
        nextLedger.entries = [...patch.costLedger.entries]
      }
      this.state.costLedger = nextLedger
    }
    if (patch?.automation && Object.prototype.hasOwnProperty.call(patch.automation, 'sparkTasks')) {
      this.state.automation = {
        ...(this.state.automation || {}),
        sparkTasks: normalizeSparkTasks(this.state.automation?.sparkTasks),
      }
    }
    if (Array.isArray(this.state.pendingDrafts) && this.state.pendingDrafts.length > 50) {
      this.state.pendingDrafts = this.state.pendingDrafts.slice(0, 50)
    }
    const tempPath = `${this.filePath}.tmp`
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      fs.writeFileSync(tempPath, JSON.stringify(this.state), 'utf8')
      fs.renameSync(tempPath, this.filePath)
    } catch (writeError) {
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath) } catch { /* ignore */ }
      // 主文件仍可读时保留旧状态，不让写盘失败拖垮运行中的进程
      try { JSON.parse(fs.readFileSync(this.filePath, 'utf8')); return this.get() } catch {}
      throw writeError
    }
    return this.get()
  }

  addLog(entry) {
    const settings = { ...defaults.settings, ...(this.state.settings || {}) }
    if (!settings.saveLogs) return this.get()
    const retentionDays = Math.max(0, Number(settings.logRetention) || 0)
    const cutoff = retentionDays ? Date.now() - (retentionDays * 24 * 60 * 60 * 1000) : 0
    const logs = [{ id: Date.now(), at: new Date().toISOString(), ...entry }, ...(this.state.logs || [])]
      .filter((item) => !cutoff || new Date(item.at).getTime() >= cutoff)
      .slice(0, 150)
    return this.update({ logs })
  }
}

module.exports = { JsonStorage, defaults, migrateLegacy, normalizeContact, emptyTurn, normalizeSparkTask, normalizeSparkTasks }
