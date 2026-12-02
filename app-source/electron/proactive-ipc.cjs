const { DEFAULT_PROACTIVE_SETTINGS, normalizeProactiveEngineState } = require('./proactive-engine.cjs')
const { localIsoDateKey } = require('./ui-state-helpers.cjs')

function buildProactiveConfigPayload(state = {}, now = Date.now()) {
  const settings = state?.settings || {}
  const pro = { ...DEFAULT_PROACTIVE_SETTINGS, ...(settings.proactive || {}) }
  const dailyCap = Math.min(3, Math.max(1, Number(pro.dailyCap) || 3))
  const engine = normalizeProactiveEngineState(state?.proactiveEngine)
  const today = localIsoDateKey(now)
  const usedToday = engine.daily?.date === today ? Math.max(0, Number(engine.daily.count) || 0) : 0
  const proactiveLocked = Boolean(settings.proactiveLocked || engine.locked)
  const lockReason = String(settings.proactiveLockReason || engine.lockReason || '')
  return {
    config: {
      ...pro,
      enabled: Boolean(pro.enabled),
      dailyCap,
    },
    proactiveLocked,
    lockReason,
    consecutiveFailures: Number(engine.consecutiveFailures || 0),
    usedToday,
    dailyCap,
  }
}

function createProactiveHandlers({ getEntry, emitStateSync = null, nowFn = Date.now } = {}) {
  const requireEntry = () => {
    const entry = typeof getEntry === 'function' ? getEntry() : null
    if (!entry?.storage) throw new Error('本机配置尚未加载')
    return entry
  }

  return {
    getConfig() {
      const entry = requireEntry()
      const state = entry.storage.get()
      return { ok: true, ...buildProactiveConfigPayload(state, nowFn()) }
    },
    setEnabled(payload = {}) {
      const entry = requireEntry()
      const enabled = typeof payload === 'boolean' ? payload : Boolean(payload?.enabled)
      const cur = entry.storage.get()
      const prevPro = cur.settings?.proactive || {}
      const nextPro = { ...DEFAULT_PROACTIVE_SETTINGS, ...prevPro, enabled }
      const nextState = entry.storage.update({
        settings: { proactive: nextPro },
      })
      entry.storage.addLog?.({
        type: 'proactive_config_changed',
        message: `${enabled ? '已开启' : '已关闭'}主动搭话（第一期只提醒、永不自动发）`,
        detail: { enabled },
      })
      const finalState = entry.storage.get()
      emitStateSync?.('proactive_config', { enabled, state: finalState })
      return { ok: true, ...buildProactiveConfigPayload(finalState, nowFn()), state: finalState }
    },
    unlock() {
      const entry = requireEntry()
      const cur = entry.storage.get()
      const engine = normalizeProactiveEngineState(cur.proactiveEngine)
      const nextEngine = {
        ...engine,
        locked: false,
        lockReason: '',
        consecutiveFailures: 0,
        recentOutcomes: [],
      }
      entry.storage.update({
        settings: {
          proactiveLocked: false,
          proactiveLockReason: '',
        },
        proactiveEngine: nextEngine,
      })
      entry.storage.addLog?.({
        type: 'proactive_unlocked',
        message: '已手动确认并解除主动搭话锁死状态（连续失败计数已清零）',
        detail: { operator: 'manual' },
      })
      const finalState = entry.storage.get()
      emitStateSync?.('proactive_unlocked', { state: finalState })
      return { ok: true, ...buildProactiveConfigPayload(finalState, nowFn()), state: finalState }
    },
  }
}

module.exports = {
  buildProactiveConfigPayload,
  createProactiveHandlers,
}
