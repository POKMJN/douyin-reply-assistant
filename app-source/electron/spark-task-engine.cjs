// 定时续火花任务引擎（纯调度与护栏模块，零 Electron/网络/DOM 依赖）。
// 每任务每 tick 最多发一条；同一任务同日最多发一条由 lastSentDate 保证。

const { validateOpener } = require('./proactive-opener.cjs')

const DAY_MS = 24 * 60 * 60 * 1000

function toLocalDate(nowInput) {
  if (nowInput instanceof Date) return Number.isFinite(nowInput.getTime()) ? nowInput : new Date()
  if (typeof nowInput === 'number') return Number.isFinite(nowInput) ? new Date(nowInput) : new Date()
  if (typeof nowInput === 'string' && nowInput.trim()) {
    const parsed = new Date(nowInput)
    if (Number.isFinite(parsed.getTime())) return parsed
  }
  return new Date()
}

function localDateKey(nowInput = Date.now()) {
  const d = toLocalDate(nowInput)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function parseHHMM(str) {
  const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
  return hh * 60 + mm
}

function parseDateKeyUtcMs(dateKey) {
  const m = String(dateKey || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

function daysBetweenDateKeys(fromKey, toKey) {
  const a = parseDateKeyUtcMs(fromKey)
  const b = parseDateKeyUtcMs(toKey)
  if (a === null || b === null) return null
  return Math.round((b - a) / DAY_MS)
}

/**
 * 纯判定函数：判断续火花任务在 nowInput 时刻是否到期可执行。
 * - daily: enabled && 当前时间 >= task.time && lastSentDate !== today
 * - everyOtherDay: 额外要求距上次发送 >= 2 天（即非今天且非昨天）或从未发送
 */
function isSparkTaskDue(task, nowInput = Date.now()) {
  if (!task || typeof task !== 'object' || !task.enabled) return false
  if (!String(task.name || '').trim()) return false
  const taskMinutes = parseHHMM(task.time)
  if (taskMinutes === null) return false

  const d = toLocalDate(nowInput)
  const curMinutes = d.getHours() * 60 + d.getMinutes()
  if (curMinutes < taskMinutes) return false

  const today = localDateKey(d)
  const lastSent = String(task.lastSentDate || '').trim()
  if (lastSent === today) return false

  if (task.freq === 'everyOtherDay') {
    if (!lastSent) return true
    const diffDays = daysBetweenDateKeys(lastSent, today)
    if (diffDays !== null) return diffDays >= 2
    const yesterdayDate = new Date(d.getTime())
    yesterdayDate.setDate(yesterdayDate.getDate() - 1)
    return lastSent !== localDateKey(yesterdayDate)
  }

  return true
}

/**
 * 纯判定函数：检查联系人是否命中护栏（aiDisabledContacts / 黑名单 / 情绪熔断 / blocked / handoff）。
 */
function isContactBlockedForSpark(contact = {}, state = {}, nameOverride = '') {
  const name = String(nameOverride || contact?.name || '').trim()
  if (!name) return { blocked: true, reason: 'missing_name' }
  const auto = state?.automation || {}
  if (Array.isArray(auto.aiDisabledContacts) && auto.aiDisabledContacts.includes(name)) {
    return { blocked: true, reason: 'ai_disabled' }
  }
  if (Array.isArray(auto.blacklist) && auto.blacklist.includes(name)) {
    return { blocked: true, reason: 'blacklisted' }
  }
  if (contact?.profile?.handoff === true) {
    return { blocked: true, reason: 'handoff' }
  }
  if (
    contact?.profile?.emotionBreaker?.active === true
    || contact?.emotionBreaker?.active === true
    || contact?.memory?.emotionBreaker?.active === true
  ) {
    return { blocked: true, reason: 'emotion_breaker' }
  }
  if (
    contact?.profile?.relationshipTier === 'blocked'
    || contact?.memory?.relationship_tier === 'blocked'
  ) {
    return { blocked: true, reason: 'relationship_blocked' }
  }
  return { blocked: false, reason: '' }
}

function createSparkTaskEngine({
  storage,
  ai,
  sendMessage,
  hasActivityToday,
  getContact,
  log,
  now,
  isEmergencyStopped,
} = {}) {
  const resolveNowMs = (override) => {
    const raw = override !== undefined ? override : (typeof now === 'function' ? now() : (now ?? Date.now()))
    return toLocalDate(raw).getTime()
  }

  const skipRuntime = {
    date: '',
    counts: new Map(),
  }

  const emitLog = (type, message, detail = {}) => {
    if (typeof log === 'function') {
      log(type, message, detail)
    } else if (storage?.addLog) {
      storage.addLog({ type, message, detail })
    }
  }

  const emitSkipLog = (type, message, { name, taskId, reason, date }) => {
    const normReason = String(reason || 'unknown').trim() || 'unknown'
    const key = `${taskId}\u0000${date}\u0000${normReason}`
    const count = (skipRuntime.counts.get(key) || 0) + 1
    skipRuntime.counts.set(key, count)
    if (count === 1) {
      emitLog(type, message, { name, taskId, reason: normReason, date })
      return { logged: true, count }
    }
    return { logged: false, count }
  }

  const getSkipStats = () => {
    const entries = {}
    for (const [k, count] of skipRuntime.counts.entries()) {
      const [taskId, date, reason] = k.split('\u0000')
      entries[`${taskId}|${date}|${reason}`] = { taskId, date, reason, count }
    }
    return { date: skipRuntime.date, entries }
  }

  async function tick(nowOverride) {
    const nowMs = resolveNowMs(nowOverride)
    const today = localDateKey(nowMs)
    if (skipRuntime.date && skipRuntime.date !== today) {
      skipRuntime.counts.clear()
    }
    skipRuntime.date = today
    const state = storage?.get ? storage.get() : {}
    const auto = state?.automation || {}

    const stopped = Boolean(
      auto.paused
      || auto.globalSafetyBreaker
      || (typeof isEmergencyStopped === 'function' && isEmergencyStopped(state)),
    )
    if (stopped) {
      return {
        ok: true,
        skipped: true,
        reason: auto.paused ? 'paused' : 'emergency_stopped',
        date: today,
        results: [],
      }
    }

    const tasks = Array.isArray(auto.sparkTasks) ? auto.sparkTasks : []
    const results = []
    const seenTaskIds = new Set()

    for (const task of tasks) {
      if (!task || typeof task !== 'object') continue
      const taskId = String(task.id || '').trim()
      const name = String(task.name || '').trim()
      if (!taskId || !name) continue
      if (seenTaskIds.has(taskId)) continue
      seenTaskIds.add(taskId)

      if (!isSparkTaskDue(task, nowMs)) {
        results.push({ taskId, name, status: 'not_due' })
        continue
      }

      const contact = (typeof getContact === 'function' ? await getContact(name) : null)
        || (Array.isArray(state.contacts) ? state.contacts.find((c) => String(c?.name || '').trim() === name) : null)
        || { name }

      const guard = isContactBlockedForSpark(contact, state, name)
      if (guard.blocked) {
        const skipInfo = emitSkipLog('spark_task_skipped', `续火花任务跳过 ${name}（${guard.reason}）`, { name, taskId, reason: guard.reason, date: today })
        results.push({ taskId, name, status: 'skipped', reason: guard.reason, skipCount: skipInfo.count, logEmitted: skipInfo.logged })
        continue
      }

      const activeToday = typeof hasActivityToday === 'function'
        ? Boolean(await hasActivityToday(name, nowMs, { task, state }))
        : false
      if (activeToday) {
        const skipInfo = emitSkipLog('spark_task_skipped', `续火花任务跳过 ${name}（当天已有往来）`, { name, taskId, reason: 'activity_today', date: today })
        results.push({ taskId, name, status: 'skipped', reason: 'activity_today', skipCount: skipInfo.count, logEmitted: skipInfo.logged })
        continue
      }

      const draft = ai?.draftSparkTaskMessage
        ? await ai.draftSparkTaskMessage({ contact, now: nowMs })
        : null
      const text = String(draft?.text || '').trim()
      if (!draft || draft.ok === false || !text) {
        const draftReason = draft?.reason || 'empty_draft'
        const skipInfo = emitSkipLog('spark_task_draft_skipped', `续火花任务未发送 ${name}（未生成有效文案）`, {
          name,
          taskId,
          reason: draftReason,
          date: today,
        })
        results.push({ taskId, name, status: 'skipped', reason: draftReason, skipCount: skipInfo.count, logEmitted: skipInfo.logged })
        continue
      }

      const anchors = Array.isArray(draft.anchors) ? draft.anchors : []
      const openerCheck = validateOpener(text, { anchors })
      if (!openerCheck.ok) {
        emitLog('spark_task_rejected', `续火花文案未通过开场策略校验 ${name}（${openerCheck.violations.join(',')}）`, {
          name,
          taskId,
          violations: openerCheck.violations,
          text,
        })
        results.push({ taskId, name, status: 'rejected', violations: openerCheck.violations })
        continue
      }

      if (typeof sendMessage !== 'function') {
        emitLog('spark_task_failed', `续火花发送失败 ${name}：缺少 sendMessage 注入`, { name, taskId, error: 'missing_sendMessage' })
        results.push({ taskId, name, status: 'failed', error: 'missing_sendMessage' })
        continue
      }

      try {
        await sendMessage(name, text, { source: 'spark-task', taskId })
        const latestState = storage?.get ? storage.get() : state
        const latestAuto = latestState?.automation || {}
        const latestTasks = Array.isArray(latestAuto.sparkTasks) ? latestAuto.sparkTasks : []
        const updatedTasks = latestTasks.map((item) => (
          item && item.id === taskId ? { ...item, lastSentDate: today } : item
        ))
        storage?.update?.({ automation: { ...latestAuto, sparkTasks: updatedTasks } })
        emitLog('spark_task_sent', `已向 ${name} 发送续火花短消息`, {
          name,
          taskId,
          text,
          date: today,
          model: draft.model || '',
        })
        results.push({ taskId, name, status: 'sent', text, date: today })
      } catch (err) {
        const msg = err?.message || String(err)
        emitLog('spark_task_failed', `续火花发送失败 ${name}：${msg}`, {
          name,
          taskId,
          error: msg,
        })
        results.push({ taskId, name, status: 'failed', error: msg })
      }
    }

    return { ok: true, skipped: false, date: today, results }
  }

  return { tick, getSkipStats }
}

module.exports = {
  localDateKey,
  parseHHMM,
  daysBetweenDateKeys,
  isSparkTaskDue,
  isContactBlockedForSpark,
  createSparkTaskEngine,
}
