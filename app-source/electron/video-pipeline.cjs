// 多模态分档路由与视频/图文理解管线（Steps 1–4）：
// 唯一准许档位 ID：
//   M0-ImageText | M1-ShortFull | M2-Half | M2-Sampled | M3-SpeechLite | M4-TextOnly | M_ABORT-Insufficient
// 严禁混用 M2-Half（短视频 80-99% 降级，6 帧）与 M2-Sampled（中长视频常态，12 帧）。
const fs = require('node:fs')
const { capMediaFrames, resolveEffectiveMode } = require('./mode-resolver.cjs')
const {
  countEffectiveAsrChars,
  buildLongVideoWindows,
  probeMedia,
  detectSceneChanges,
  extractVideoFrames,
  resizeImageToMaxEdge,
  transcribeLocalAudio,
} = require('./asr-engine.cjs')
const { evaluateCommentConsensus, arbitrateVisualAndConsensus } = require('./comment-consensus.cjs')
const { resolveWorkKey } = require('./work-cache.cjs')

const TIERS = Object.freeze({
  M0_IMAGE_TEXT: 'M0-ImageText',
  M1_SHORT_FULL: 'M1-ShortFull',
  M2_HALF: 'M2-Half',
  M2_SAMPLED: 'M2-Sampled',
  M3_SPEECH_LITE: 'M3-SpeechLite',
  M4_TEXT_ONLY: 'M4-TextOnly',
  M_ABORT_INSUFFICIENT: 'M_ABORT-Insufficient',
})

const SHORT_VIDEO_D_MAX_SEC = 30
const LONG_VIDEO_CLIP_THRESHOLD_SEC = 300
const ECONOMY_VIDEO_FRAME_CAP = 6
const FULL_SHORT_VIDEO_FRAME_CAP = 30
const FULL_SAMPLED_FRAME_CAP = 12

function isLowVariationSpeech({ asr = {}, scene = {}, durationSec = 0 } = {}) {
  const chars = Number(asr.effectiveChars ?? countEffectiveAsrChars(asr.text || '')) || 0
  const dur = Math.max(1, Number(durationSec || asr.analyzedDurationSec || asr.durationSec || 1))
  const rate = Number(asr.speechRate ?? (chars / dur)) || 0
  if (chars < 30 || rate < 1.2) return false
  const scenes = Math.max(0, Number(scene.sceneCount || 0))
  if (dur <= SHORT_VIDEO_D_MAX_SEC) {
    return scenes <= 2
  }
  const densityPer15s = Number(scene.densityPer15s ?? ((scenes / dur) * 15))
  return densityPer15s <= 1 && scenes <= 6
}

function buildFrameTimestampsForTier(tier, durationSec, { pathVariant = 'A', frameLimit = null, modeConfig = null } = {}) {
  const dur = Math.max(0.5, Number(durationSec) || 10)
  const isEconomy = modeConfig?.mode === 'economy' || Number(modeConfig?.budgetLevel || 0) >= 80
  const rawLimit = Number(frameLimit) > 0 ? Math.floor(Number(frameLimit)) : 0
  const effectiveCap = rawLimit > 0
    ? (isEconomy ? Math.min(rawLimit, ECONOMY_VIDEO_FRAME_CAP) : rawLimit)
    : (isEconomy ? ECONOMY_VIDEO_FRAME_CAP : 0)

  const clampTimestamps = (list) => {
    if (!effectiveCap || list.length <= effectiveCap) return list
    if (effectiveCap === 1) return [list[0]]
    const out = []
    for (let i = 0; i < effectiveCap; i += 1) {
      const idx = Math.min(list.length - 1, Math.round((i * (list.length - 1)) / (effectiveCap - 1)))
      out.push(list[idx])
    }
    return out
  }

  if (tier === TIERS.M1_SHORT_FULL) {
    const maxFrames = effectiveCap || FULL_SHORT_VIDEO_FRAME_CAP
    const secCount = Math.floor(dur)
    if (secCount > maxFrames) {
      const ts = []
      for (let i = 0; i < maxFrames; i += 1) {
        ts.push(Number(Math.min(dur - 0.1, (dur * (i + 0.5)) / maxFrames).toFixed(2)))
      }
      return ts
    }
    const count = Math.max(1, Math.min(maxFrames, secCount))
    const ts = []
    for (let i = 0; i < count; i += 1) {
      ts.push(Number(Math.min(dur - 0.1, i + 0.5).toFixed(2)))
    }
    return ts
  }
  if (tier === TIERS.M2_HALF) {
    return clampTimestamps([0.08, 0.25, 0.42, 0.58, 0.75, 0.92].map((r) => Number((dur * r).toFixed(2))))
  }
  if (tier === TIERS.M2_SAMPLED) {
    if (dur > LONG_VIDEO_CLIP_THRESHOLD_SEC) {
      const windows = buildLongVideoWindows(dur)
      const [head, mid, tail] = windows
      const headTs = [0.1, 0.45, 0.85].map((r) => Number((head.start + head.duration * r).toFixed(2)))
      const midTs = [0.1, 0.26, 0.42, 0.58, 0.74, 0.9].map((r) => Number((mid.start + mid.duration * r).toFixed(2)))
      const tailTs = [0.15, 0.5, 0.85].map((r) => Number((tail.start + tail.duration * r).toFixed(2)))
      return clampTimestamps([...headTs, ...midTs, ...tailTs])
    }
    // K = 12：头 3（0-20%）+ 中 6（25-75%）+ 尾 3（80-97%）
    const ratios = [0.03, 0.1, 0.17, 0.26, 0.36, 0.46, 0.56, 0.66, 0.76, 0.84, 0.91, 0.97]
    return clampTimestamps(ratios.map((r) => Number((dur * r).toFixed(2))))
  }
  if (tier === TIERS.M3_SPEECH_LITE) {
    if (pathVariant === 'B') {
      return clampTimestamps([0.1, 0.5, 0.9].map((r) => Number((dur * r).toFixed(2))))
    }
    return clampTimestamps([0.1, 0.9].map((r) => Number((dur * r).toFixed(2))))
  }
  return []
}

function hasSufficientTextSignals({ asrText = '', title = '', description = '', consensusResult = null, rawComments = [] } = {}) {
  const asrChars = countEffectiveAsrChars(asrText)
  if (asrChars >= 5) return true
  if (consensusResult?.enabled) return true
  if (Array.isArray(rawComments) && rawComments.filter((c) => countEffectiveAsrChars(typeof c === 'string' ? c : c?.text) >= 4).length >= 2) {
    return true
  }
  return false
}

// 决定路由档位（纯逻辑，可独立单测）
function selectMediaTier({
  mediaKind = 'video',
  modeConfig = {},
  durationSec = 0,
  images = [],
  frames = [],
  asr = {},
  scene = {},
  visualFailed = false,
  title = '',
  description = '',
  consensusResult = null,
  rawComments = [],
  isFirstTouchStranger = false,
  isCacheHitCore = false,
} = {}) {
  const budgetLevel = Number(modeConfig?.budgetLevel || 0)
  const isEconomy = modeConfig?.mode === 'economy'
  const isBudget80 = budgetLevel >= 80 && budgetLevel < 100 && !modeConfig?.exempt80
  const isBudget100 = budgetLevel >= 100 || modeConfig?.tierCap === 'M4'

  const textOk = hasSufficientTextSignals({
    asrText: asr?.text || '',
    title,
    description,
    consensusResult,
    rawComments,
  })

  // 预算 100% 触顶（非缓存命中）：停新图文/视频视觉调用，降 M4 或 M_ABORT
  if (isBudget100 && !isCacheHitCore) {
    if (!textOk) {
      return { tier: TIERS.M_ABORT_INSUFFICIENT, reason: 'budget_100_insufficient_text', pathVariant: null, frameLimit: 0 }
    }
    return { tier: TIERS.M4_TEXT_ONLY, reason: 'budget_100_downgrade', pathVariant: null, frameLimit: 0 }
  }

  // 图文帖独立直吃档 M0-ImageText
  const isImagePost = mediaKind === 'image' || mediaKind === 'album' || mediaKind === 'note'
  if (isImagePost) {
    const validImages = Array.isArray(images) ? images.filter(Boolean) : []
    if (!validImages.length && visualFailed) {
      if (!textOk) return { tier: TIERS.M_ABORT_INSUFFICIENT, reason: 'image_visual_failed_insufficient_text', pathVariant: null, frameLimit: 0 }
      return { tier: TIERS.M4_TEXT_ONLY, reason: 'image_visual_failed_text_fallback', pathVariant: null, frameLimit: 0 }
    }
    if (!validImages.length && !frames.length) {
      if (!textOk) return { tier: TIERS.M_ABORT_INSUFFICIENT, reason: 'no_images_no_text', pathVariant: null, frameLimit: 0 }
      return { tier: TIERS.M4_TEXT_ONLY, reason: 'no_images_text_only', pathVariant: null, frameLimit: 0 }
    }
    const imageCap = (isEconomy || isBudget80) ? Math.min(4, ECONOMY_VIDEO_FRAME_CAP) : 9
    return {
      tier: TIERS.M0_IMAGE_TEXT,
      reason: isBudget80 ? 'budget_80_image_cap_4' : (isEconomy ? 'economy_image_cap_4' : 'full_image_cap_9'),
      pathVariant: null,
      frameLimit: imageCap,
    }
  }

  // 经济模式更严跳过策略：首触陌生人＋纯媒体无文字无信号 → M_ABORT
  if (isEconomy && isFirstTouchStranger && !frames.length && !textOk && !(durationSec > 0)) {
    return { tier: TIERS.M_ABORT_INSUFFICIENT, reason: 'economy_first_touch_stranger_no_text', pathVariant: null, frameLimit: 0 }
  }

  // 视觉彻底失败（0 帧）时的兜底判断
  if (visualFailed) {
    const asrChars = Number(asr?.effectiveChars ?? countEffectiveAsrChars(asr?.text || '')) || 0
    if (asrChars < 5 && !textOk) {
      return { tier: TIERS.M_ABORT_INSUFFICIENT, reason: 'visual_failed_and_asr_lt_5', pathVariant: null, frameLimit: 0 }
    }
    return { tier: TIERS.M4_TEXT_ONLY, reason: 'visual_failed_text_fallback', pathVariant: null, frameLimit: 0 }
  }

  const dur = Number(durationSec) || 0
  if (dur <= 0) {
    // 无时长（例如 automation 现有链路未传 duration 且无 videoPath）：按已有帧与文本决定
    if (!frames.length) {
      if (!textOk) return { tier: TIERS.M_ABORT_INSUFFICIENT, reason: 'no_duration_no_frames_no_text', pathVariant: null, frameLimit: 0 }
      return { tier: TIERS.M4_TEXT_ONLY, reason: 'no_frames_text_only', pathVariant: null, frameLimit: 0 }
    }
    const asrChars = Number(asr?.effectiveChars ?? countEffectiveAsrChars(asr?.text || '')) || 0
    if (isLowVariationSpeech({ asr, scene, durationSec: 15 })) {
      return { tier: TIERS.M3_SPEECH_LITE, reason: 'low_variation_speech_path_a', pathVariant: 'A', frameLimit: 2 }
    }
    if (isBudget80) {
      return { tier: TIERS.M2_HALF, reason: 'budget_80_downgrade_6frames', pathVariant: null, frameLimit: ECONOMY_VIDEO_FRAME_CAP }
    }
    return {
      tier: isEconomy ? TIERS.M2_HALF : TIERS.M2_SAMPLED,
      reason: isEconomy ? 'economy_no_duration_capped' : 'legacy_frames_sampled',
      pathVariant: null,
      frameLimit: isEconomy ? Math.min(4, ECONOMY_VIDEO_FRAME_CAP) : FULL_SAMPLED_FRAME_CAP,
    }
  }

  // 路径 A：低变口播直入 M3-SpeechLite（两模式均先检；前提：ASR >= 30 字、语速 >= 1.2、场景低变）
  if (isLowVariationSpeech({ asr, scene, durationSec: dur })) {
    return { tier: TIERS.M3_SPEECH_LITE, reason: 'low_variation_speech_path_a', pathVariant: 'A', frameLimit: 2 }
  }

  // 短视频（<= 30s）：档位名保持 M1-ShortFull，经济模式帧上限统一收紧为 ECONOMY_VIDEO_FRAME_CAP (6)，全面模式保持 30
  if (dur <= SHORT_VIDEO_D_MAX_SEC) {
    if (isBudget80) {
      return { tier: TIERS.M2_HALF, reason: 'short_video_budget_80_m2_half', pathVariant: null, frameLimit: ECONOMY_VIDEO_FRAME_CAP }
    }
    return {
      tier: TIERS.M1_SHORT_FULL,
      reason: isEconomy ? 'short_video_economy_capped' : 'short_video_normal',
      pathVariant: null,
      frameLimit: isEconomy ? ECONOMY_VIDEO_FRAME_CAP : FULL_SHORT_VIDEO_FRAME_CAP,
    }
  }

  // 长视频（> 30s）
  // 经济模式：禁用 M2-Sampled 12 帧！有口播走 M3（2 帧+全量 ASR）；已有解码帧走 M2-Half（<=4 帧）；无帧无口播才降 M4/M_ABORT
  if (isEconomy && !isBudget80) {
    const asrChars = Number(asr?.effectiveChars ?? countEffectiveAsrChars(asr?.text || '')) || 0
    if (asrChars >= 15) {
      return { tier: TIERS.M3_SPEECH_LITE, reason: 'economy_long_video_m3_only', pathVariant: 'A', frameLimit: 2 }
    }
    const validFramesCount = Array.isArray(frames) ? frames.filter(Boolean).length : 0
    if (validFramesCount > 0) {
      return { tier: TIERS.M2_HALF, reason: 'economy_long_video_with_frames_m2_half', pathVariant: null, frameLimit: Math.min(4, ECONOMY_VIDEO_FRAME_CAP) }
    }
    if (!textOk) {
      return { tier: TIERS.M_ABORT_INSUFFICIENT, reason: 'economy_long_video_no_speech_no_text', pathVariant: null, frameLimit: 0 }
    }
    return { tier: TIERS.M4_TEXT_ONLY, reason: 'economy_long_video_no_speech_m4', pathVariant: null, frameLimit: 0 }
  }

  // 预算 80%-99%（由 M2-Sampled 降档 -> M3 路径 B 三帧版 10/50/90）
  if (isBudget80) {
    return { tier: TIERS.M3_SPEECH_LITE, reason: 'budget_80_m2_sampled_to_m3_path_b', pathVariant: 'B', frameLimit: 3 }
  }

  // 全面模式正常预算：M2-Sampled（K=12 帧：头3 中6 尾3 + 全量 ASR；>300s 截头60+中60+尾30）
  return {
    tier: TIERS.M2_SAMPLED,
    reason: dur > LONG_VIDEO_CLIP_THRESHOLD_SEC ? 'long_video_gt_300s_clipped_m2_sampled' : 'long_video_m2_sampled',
    pathVariant: null,
    frameLimit: FULL_SAMPLED_FRAME_CAP,
  }
}

function detectAnalysisConfidenceAndMetaphor(analysisText = '', hintStrongMetaphor = false) {
  const text = String(analysisText || '').trim()
  const lowConf = !text
    || text.length < 20
    || /(?:不确定|看不清|模糊|信息不足|疑似|无法确认|可能只是|很难判断|难以判断|没听清|只能确认封面)/.test(text)
  const metaphorCue = Boolean(hintStrongMetaphor)
    || /(?:隐喻|暗讽|反讽|反转|二创|玩梗|借代|修辞|象征|双关|谐音|讽刺|内涵)/.test(text)
  return {
    confidence: lowConf ? 'low' : 'high',
    isStrongMetaphorOrReversal: metaphorCue,
    needsEscalation: Boolean(lowConf),
  }
}

module.exports = {
  TIERS,
  SHORT_VIDEO_D_MAX_SEC,
  LONG_VIDEO_CLIP_THRESHOLD_SEC,
  ECONOMY_VIDEO_FRAME_CAP,
  FULL_SHORT_VIDEO_FRAME_CAP,
  FULL_SAMPLED_FRAME_CAP,
  isLowVariationSpeech,
  buildFrameTimestampsForTier,
  hasSufficientTextSignals,
  selectMediaTier,
  detectAnalysisConfidenceAndMetaphor,
  capMediaFrames,
  resolveEffectiveMode,
  probeMedia,
  detectSceneChanges,
  extractVideoFrames,
  resizeImageToMaxEdge,
  transcribeLocalAudio,
  evaluateCommentConsensus,
  arbitrateVisualAndConsensus,
  resolveWorkKey,
}
