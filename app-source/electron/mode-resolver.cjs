// 双模式（经济 / 全面）与模式胶囊状态推导器。
// 渲染层与 ai-service 共用同一份纯函数逻辑，零外部依赖，可独立单测。
//
// 优先级（定死）：
//   1. 预算强制（budgetLevel >= 100 降格 M4；>= 80 强制经济）
//   2. 联系人 override（contactOverride 为 'economy' 或 'full'）
//   3. 按档位默认（regular / vip_customer -> 'full'；stranger / acquaintance -> 'economy'）
//   4. 全局默认（globalDefault，缺省 'economy'）

const MODE_TIERS = ['economy', 'full']

const MODE_PRESETS = {
  economy: {
    mode: 'economy',
    imageCap: 4,
    headImages: 2,
    midImages: 0,
    tailImages: 2,
    contextScale: 0.5,
    anchorLimit: 1,
    twoMessageEnabled: false,
    proactiveEnabled: false,
    allowM2Sampled: false,
    allowEscalation: false,
    allowCommentRefresh: false,
  },
  full: {
    mode: 'full',
    imageCap: 9,
    headImages: 3,
    midImages: 3,
    tailImages: 3,
    contextScale: 1,
    anchorLimit: 2,
    twoMessageEnabled: true,
    proactiveEnabled: true,
    allowM2Sampled: true,
    allowEscalation: true,
    allowCommentRefresh: true,
  },
}

const SAFETY_FLOOR = Object.freeze({
  antiFabrication: true,
  emotionBreaker: true,
  blockedNoSend: true,
  ttlPrune: true,
})

function normalizeMode(value, fallback = 'economy') {
  return value === 'full' ? 'full' : value === 'economy' ? 'economy' : fallback
}

function tierDefaultMode(contactTier) {
  if (contactTier === 'regular' || contactTier === 'vip_customer') return 'full'
  if (contactTier === 'stranger' || contactTier === 'acquaintance') return 'economy'
  return ''
}

function resolveEffectiveMode({
  budgetLevel = 0,
  contactOverride = '',
  contactTier = '',
  globalDefault = 'economy',
  exempt80 = false,
} = {}) {
  const rawLevel = Math.max(0, Number(budgetLevel) || 0)
  const level = (rawLevel >= 80 && rawLevel < 100 && exempt80) ? 0 : rawLevel

  if (level >= 100) {
    return {
      ...MODE_PRESETS.economy,
      source: 'budget',
      resolvedBy: 'budget',
      budgetLevel: 100,
      tierCap: 'M4',
      cacheOnly: true,
      safetyFloor: SAFETY_FLOOR,
    }
  }

  if (level >= 80) {
    return {
      ...MODE_PRESETS.economy,
      source: 'budget',
      resolvedBy: 'budget',
      budgetLevel: 80,
      tierCap: null,
      cacheOnly: false,
      safetyFloor: SAFETY_FLOOR,
    }
  }

  if (contactOverride === 'economy' || contactOverride === 'full') {
    return {
      ...MODE_PRESETS[contactOverride],
      source: 'contact',
      resolvedBy: 'contact',
      budgetLevel: rawLevel,
      exempt80: Boolean(exempt80 && rawLevel >= 80 && rawLevel < 100),
      tierCap: null,
      cacheOnly: false,
      safetyFloor: SAFETY_FLOOR,
    }
  }

  const byTier = tierDefaultMode(contactTier)
  if (byTier) {
    return {
      ...MODE_PRESETS[byTier],
      source: 'global',
      resolvedBy: 'tier',
      budgetLevel: rawLevel,
      exempt80: Boolean(exempt80 && rawLevel >= 80 && rawLevel < 100),
      tierCap: null,
      cacheOnly: false,
      safetyFloor: SAFETY_FLOOR,
    }
  }

  const fallbackMode = normalizeMode(globalDefault, 'economy')
  return {
    ...MODE_PRESETS[fallbackMode],
    source: 'global',
    resolvedBy: 'global',
    budgetLevel: rawLevel,
    exempt80: Boolean(exempt80 && rawLevel >= 80 && rawLevel < 100),
    tierCap: null,
    cacheOnly: false,
    safetyFloor: SAFETY_FLOOR,
  }
}

function deriveModeCapsule(input = {}) {
  const resolved = (input && input.source && input.mode) ? input : resolveEffectiveMode(input)
  if (resolved.source === 'budget') {
    if (resolved.budgetLevel >= 100 || resolved.tierCap === 'M4') {
      return {
        mode: 'economy',
        source: 'budget',
        resolvedBy: 'budget',
        tierCap: 'M4',
        text: '经济 · 降格M4',
        toneClass: 'is-budget-halt',
      }
    }
    return {
      mode: 'economy',
      source: 'budget',
      resolvedBy: 'budget',
      tierCap: null,
      text: '经济 · 预算强制',
      toneClass: 'is-budget-warn',
    }
  }
  if (resolved.source === 'contact') {
    return {
      mode: resolved.mode,
      source: 'contact',
      resolvedBy: 'contact',
      tierCap: null,
      text: resolved.mode === 'full' ? '全面 · 联系人' : '经济 · 联系人',
      toneClass: resolved.mode === 'full' ? 'is-mode-full' : 'is-mode-economy',
    }
  }
  const suffix = resolved.resolvedBy === 'tier' ? '按档位' : '全局默认'
  return {
    mode: resolved.mode,
    source: 'global',
    resolvedBy: resolved.resolvedBy || 'global',
    tierCap: null,
    text: resolved.mode === 'full' ? `全面 · ${suffix}` : `经济 · ${suffix}`,
    toneClass: resolved.mode === 'full' ? 'is-mode-full' : 'is-mode-economy',
  }
}

function capMediaFrames(frames = [], modeConfig = MODE_PRESETS.economy) {
  const list = Array.isArray(frames) ? frames : []
  const cap = Math.max(1, Number(modeConfig?.imageCap) || 4)
  if (list.length <= cap) return [...list]
  const head = Math.max(0, Number(modeConfig?.headImages) || 0)
  const mid = Math.max(0, Number(modeConfig?.midImages) || 0)
  const tail = Math.max(0, Number(modeConfig?.tailImages) || 0)
  if (head > 0 && mid > 0 && tail > 0 && head + mid + tail <= cap) {
    const midStart = Math.max(head, Math.floor((list.length - mid) / 2))
    return [
      ...list.slice(0, head),
      ...list.slice(midStart, midStart + mid),
      ...list.slice(-tail),
    ]
  }
  if (head > 0 && tail > 0 && head + tail <= cap) {
    return [...list.slice(0, head), ...list.slice(-tail)]
  }
  return list.slice(0, cap)
}

module.exports = {
  MODE_TIERS,
  MODE_PRESETS,
  SAFETY_FLOOR,
  normalizeMode,
  tierDefaultMode,
  resolveEffectiveMode,
  deriveModeCapsule,
  capMediaFrames,
}
