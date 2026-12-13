// 第 2 件多模态视频与图文理解管线单元测试（覆盖第 1–5 步全部核心不变量）
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const { AiService, providerCooldowns, isRetiredVisionModel } = require('../electron/ai-service.cjs')
const { CostGate, computeCallCostUsd, computeDailyWorkingLimit } = require('../electron/cost-gate.cjs')
const { WorkCacheStore, CORE_CACHE_TTL_MS, CONSENSUS_CACHE_TTL_MS, DEGRADED_CACHE_TTL_MS } = require('../electron/work-cache.cjs')
const { evaluateCommentConsensus, arbitrateVisualAndConsensus } = require('../electron/comment-consensus.cjs')
const {
  TIERS,
  ECONOMY_VIDEO_FRAME_CAP,
  selectMediaTier,
  buildFrameTimestampsForTier,
  isLowVariationSpeech,
  capMediaFrames,
  resolveEffectiveMode,
} = require('../electron/video-pipeline.cjs')
const { findFfmpegPath, findSherpaConfig, detectSceneChanges, extractVideoFrames, transcribeLocalAudio } = require('../electron/asr-engine.cjs')
const { checkModels } = require('../tools/check-models.cjs')

const HYDROGEN = { name: '氢主写', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const FLASH = { name: '闪分析', model: 'gemini-3.8-flash', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const RETIRED_LLAMA = { name: '英伟达', model: 'meta/llama-3.2-11b-vision-instruct', baseUrl: 'https://integrate.api.nvidia.com/v1', capabilities: ['vision'] }
const SAMPLE_FRAME = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-video-'))
}

test('档位选择：M0–M4 与 M_ABORT 全分支、经济模式封顶与 >300s 截段', () => {
  const eco = resolveEffectiveMode({ budgetLevel: 0, globalDefault: 'economy' })
  const full = resolveEffectiveMode({ budgetLevel: 0, globalDefault: 'full' })
  const b80 = resolveEffectiveMode({ budgetLevel: 80, globalDefault: 'full' })
  const b100 = resolveEffectiveMode({ budgetLevel: 100, globalDefault: 'full' })

  // 1) M0-ImageText：全面 9 图（头3+中3+尾3），经济/80% 4 图（头2+尾2）
  const imgs12 = Array.from({ length: 12 }, (_, i) => `img-${i + 1}`)
  assert.deepEqual(
    capMediaFrames(imgs12, full),
    ['img-1', 'img-2', 'img-3', 'img-5', 'img-6', 'img-7', 'img-10', 'img-11', 'img-12'],
    '全面模式 >9 图必须取头3+中3+尾3',
  )
  assert.deepEqual(
    capMediaFrames(imgs12, eco),
    ['img-1', 'img-2', 'img-11', 'img-12'],
    '经济模式图文必须取头2+尾2',
  )
  assert.equal(selectMediaTier({ mediaKind: 'image', modeConfig: full, images: imgs12 }).tier, TIERS.M0_IMAGE_TEXT)
  assert.equal(selectMediaTier({ mediaKind: 'image', modeConfig: b80, images: imgs12 }).frameLimit, 4)

  // 2) M1-ShortFull vs M2-Half（严禁混淆 M2-Half 与 M2-Sampled）
  const rM1 = selectMediaTier({ mediaKind: 'video', modeConfig: full, durationSec: 20, asr: { effectiveChars: 5 }, scene: { sceneCount: 5 } })
  assert.equal(rM1.tier, TIERS.M1_SHORT_FULL)
  assert.equal(buildFrameTimestampsForTier(TIERS.M1_SHORT_FULL, 20).length, 20)
  assert.equal(buildFrameTimestampsForTier(TIERS.M1_SHORT_FULL, 30).length, 30)

  const rM2Half = selectMediaTier({ mediaKind: 'video', modeConfig: b80, durationSec: 20, asr: { effectiveChars: 5 }, scene: { sceneCount: 5 } })
  assert.equal(rM2Half.tier, TIERS.M2_HALF)
  assert.equal(buildFrameTimestampsForTier(TIERS.M2_HALF, 20).length, 6)

  // 3) M2-Sampled（>30s 全面正常水位，K=12；>300s 截头60+中60+尾30）
  const rM2Sampled = selectMediaTier({ mediaKind: 'video', modeConfig: full, durationSec: 120, asr: { effectiveChars: 10 }, scene: { sceneCount: 15 } })
  assert.equal(rM2Sampled.tier, TIERS.M2_SAMPLED)
  assert.equal(buildFrameTimestampsForTier(TIERS.M2_SAMPLED, 120).length, 12)

  const rLong600 = selectMediaTier({ mediaKind: 'video', modeConfig: full, durationSec: 600, asr: { effectiveChars: 10 }, scene: { sceneCount: 20 } })
  assert.equal(rLong600.tier, TIERS.M2_SAMPLED)
  const ts600 = buildFrameTimestampsForTier(TIERS.M2_SAMPLED, 600)
  assert.equal(ts600.length, 12)
  assert.ok(ts600[0] < 60 && ts600[2] < 60, '前3帧应落在头60s')
  assert.ok(ts600[3] >= 270 && ts600[8] <= 330, '中6帧应落在中60s窗口(270..330s)')
  assert.ok(ts600[9] >= 570 && ts600[11] <= 600, '尾3帧应落在尾30s窗口(570..600s)')

  // 4) 经济模式长视频 >30s 禁用 M2-Sampled：有口播走 M3，无口播有帧走 M2-Half，无帧无口播有评论走 M4，仅标题算信号不足
  const rEcoLongSpeech = selectMediaTier({ mediaKind: 'video', modeConfig: eco, durationSec: 90, asr: { effectiveChars: 20, speechRate: 0.5 }, scene: { sceneCount: 12 } })
  assert.equal(rEcoLongSpeech.tier, TIERS.M3_SPEECH_LITE)
  const rEcoLongComments = selectMediaTier({ mediaKind: 'video', modeConfig: eco, durationSec: 90, asr: { effectiveChars: 0 }, scene: { sceneCount: 12 }, rawComments: ['街头构图很有味道', '这视角拍得不错'] })
  assert.equal(rEcoLongComments.tier, TIERS.M4_TEXT_ONLY)
  const rEcoLongTitleOnly = selectMediaTier({ mediaKind: 'video', modeConfig: eco, durationSec: 90, asr: { effectiveChars: 0 }, scene: { sceneCount: 12 }, title: '街头摄影实拍' })
  assert.equal(rEcoLongTitleOnly.tier, TIERS.M_ABORT_INSUFFICIENT)

  // 5) M3-SpeechLite 路径 A（低变口播直入）vs 路径 B（80-99% 从 M2-Sampled 降档，3 帧）
  assert.equal(isLowVariationSpeech({ asr: { effectiveChars: 45, speechRate: 1.8 }, scene: { sceneCount: 2, densityPer15s: 0.8 }, durationSec: 35 }), true)
  const rM3A = selectMediaTier({ mediaKind: 'video', modeConfig: full, durationSec: 45, asr: { effectiveChars: 80, speechRate: 1.77 }, scene: { sceneCount: 3, densityPer15s: 1.0 } })
  assert.equal(rM3A.tier, TIERS.M3_SPEECH_LITE)
  assert.equal(rM3A.pathVariant, 'A')
  assert.deepEqual(buildFrameTimestampsForTier(TIERS.M3_SPEECH_LITE, 45, { pathVariant: 'A' }), [4.5, 40.5])

  const rM3B = selectMediaTier({ mediaKind: 'video', modeConfig: b80, durationSec: 90, asr: { effectiveChars: 5 }, scene: { sceneCount: 12 } })
  assert.equal(rM3B.tier, TIERS.M3_SPEECH_LITE)
  assert.equal(rM3B.pathVariant, 'B')
  assert.deepEqual(buildFrameTimestampsForTier(TIERS.M3_SPEECH_LITE, 90, { pathVariant: 'B' }), [9, 45, 81])

  // 6) 100% 触顶有口播/评论降 M4，仅有标题或信号不足则 M_ABORT 拒答
  const r100Text = selectMediaTier({ mediaKind: 'video', modeConfig: b100, durationSec: 45, rawComments: ['菜市场烟火气十足', '早上逛最热闹了'] })
  assert.equal(r100Text.tier, TIERS.M4_TEXT_ONLY)
  const r100TitleOnly = selectMediaTier({ mediaKind: 'video', modeConfig: b100, durationSec: 45, title: '今天路过菜市场买菜' })
  assert.equal(r100TitleOnly.tier, TIERS.M_ABORT_INSUFFICIENT)
  const rAbort = selectMediaTier({ mediaKind: 'video', modeConfig: full, visualFailed: true, asr: { effectiveChars: 2 }, title: '', description: '' })
  assert.equal(rAbort.tier, TIERS.M_ABORT_INSUFFICIENT)
  const rEcoStranger = selectMediaTier({ mediaKind: 'video', modeConfig: eco, isFirstTouchStranger: true, frames: [] })
  assert.equal(rEcoStranger.tier, TIERS.M_ABORT_INSUFFICIENT)
})

test('评论共识门槛开/关两态、独立账号去重、作者例外、分裂清零与物理事实一票否决', () => {
  // 1) max_digg < 5 -> 共识关（null）
  const offLowDigg = evaluateCommentConsensus([
    { text: '哈哈真搞笑啊', diggCount: 4, userId: 'u1' },
    { text: '确实挺离谱的', diggCount: 3, userId: 'u2' },
    { text: '我也觉得是这样', diggCount: 2, userId: 'u3' },
  ])
  assert.equal(offLowDigg.enabled, false)
  assert.equal(offLowDigg.consensus, null)

  // 2) valid < 3 -> 共识关；但作者置顶/有效解释 = 2 票可单独成立
  const offFew = evaluateCommentConsensus([
    { text: '哈哈太逗了兄弟', diggCount: 50, userId: 'u1' },
    { text: '我也看到这个了', diggCount: 20, userId: 'u2' },
  ])
  assert.equal(offFew.enabled, false)

  const authorException = evaluateCommentConsensus([
    { text: '这是我家老洗衣机脱水声音像起飞', diggCount: 1, userId: 'author1', isAuthor: true, isPinned: true },
    { text: '哈哈好吵', diggCount: 2, userId: 'u2' },
  ])
  assert.equal(authorException.enabled, true)
  assert.equal(authorException.reason, 'author_explanation_exception')

  // 3) max_digg >= 20：入围线 >=10 且 >=15%，同一账号刷两条不算 >=2 独立账号
  const sameUserSpam = evaluateCommentConsensus([
    { text: '这明显是个假铀矿石啊', diggCount: 100, userId: 'spam1' },
    { text: '化学性质对不上确实假的', diggCount: 25, userId: 'spam1' },
    { text: '路过看看热闹而已', diggCount: 5, userId: 'u3' },
  ])
  assert.equal(sameUserSpam.enabled, false)
  assert.equal(sameUserSpam.reason, 'insufficient_independent_accounts')

  const multiUserPass = evaluateCommentConsensus([
    { text: '万一他在给小猫搜魂呢笑死', diggCount: 3770, userId: 'u1', stance: 'pro' },
    { text: '真的好像修仙搜魂现场太绝了', diggCount: 650, userId: 'u2', stance: 'pro' },
    { text: '这猫一脸享受哈哈', diggCount: 120, userId: 'u3' },
  ])
  assert.equal(multiUserPass.enabled, true)
  assert.equal(multiUserPass.consensus.mode, 'standard_consensus')

  // 4) 作者点赞认同升 2 票 + 5-19 赞放宽线（>=3 且 >=30%）
  const relaxed = evaluateCommentConsensus([
    { text: '这个二创梗太典了笑死', diggCount: 10, userId: 'u1' },
    { text: '灭霸唱京剧确实绷不住', diggCount: 4, userId: 'u2' },
    { text: '前排围观大佬剪辑', diggCount: 2, userId: 'u3' },
  ])
  assert.equal(relaxed.enabled, true)
  assert.equal(relaxed.consensus.mode, 'relaxed_consensus')

  // 5) 评论区正反分裂 -> 权重清零
  const polarized = evaluateCommentConsensus([
    { text: '左拳明显快了一帧绝对赢了', diggCount: 120, userId: 'u1', stance: 'pro' },
    { text: '太厉害了支持左边这波操作', diggCount: 80, userId: 'u2', stance: 'pro' },
    { text: '明明是右边先手根本不是左边', diggCount: 110, userId: 'u3', stance: 'con' },
    { text: '胡说八道完全反了算错了', diggCount: 70, userId: 'u4', stance: 'con' },
  ])
  assert.equal(polarized.enabled, false)
  assert.equal(polarized.split, true)
  assert.equal(polarized.weight, 0)

  // 6) 裁决权：物理事实冲突 -> 画面一票否决 + 禁复述私事
  const arbVeto = arbitrateVisualAndConsensus({
    visualFacts: '画面显示男生在厨房炒菜',
    consensusResult: multiUserPass,
    physicalConflict: true,
  })
  assert.equal(arbVeto.vetoedByVisualAudio, true)
  assert.equal(arbVeto.useConsensus, false)
  assert.equal(arbVeto.forbidPrivateLifeRumors, true)
})

test('成本闸：影子记账 + $15 硬顶告警、转正 80%/100% 动作、VIP/15分豁免、跨日清零与条数闸分离', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const nowDay1 = new Date('2026-12-01T14:00:00+08:00').getTime()
    const gate = new CostGate(storage)

    // 验证单价严格按 pricing.json：flash ($0.30/M in, $1.50/M out)
    const flashCost = computeCallCostUsd('gemini-3.8-flash', { prompt: 1_000_000, completion: 1_000_000 })
    assert.equal(flashCost, 1.8)
    const hydroCost = computeCallCostUsd('gemini-4-hydrogen', { prompt: 1_000_000, completion: 1_000_000 })
    assert.equal(hydroCost, 3.6)

    // 影子期：$15 硬顶触发告警但不改路由
    storage.update({ settings: { costGateMode: 'shadow', dailyBudgetUsd: 0.2, monthlyBudgetUsd: 5 } })
    gate.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: { prompt: 10_000_000, completion: 3_000_000 }, now: nowDay1 }) // $6 + $9 = $15
    const shadowSnap = gate.getSnapshot({ now: nowDay1 })
    assert.equal(shadowSnap.shadowHardCapHit, true)
    assert.equal(shadowSnap.budgetLevel, 0, '影子期只告警留痕，不改路由水位')
    assert.ok(storage.get().logs.some((l) => l.type === 'cost_shadow_hard_cap_alert'))

    // 跨日 00:00 清零 + 动态工作线公式（次高日耗 * 1.15 vs 5/30 * 1.2）
    const nowDay2 = new Date('2026-12-02T00:05:00+08:00').getTime()
    const rolled = gate.rolloverIfNeeded(nowDay2)
    assert.equal(rolled.dayRolled, true)
    assert.equal(storage.get().costLedger.todayUsd, 0)
    assert.equal(computeDailyWorkingLimit({ ledger: { history: { '2026-11-29': 0.10, '2026-11-30': 0.18 } } }), 0.115)
    assert.equal(computeDailyWorkingLimit({ ledger: { history: { '2026-11-29': 0.25, '2026-11-30': 0.30 } } }), 0.2)

    // 转正：真实计量驱动 80% 降档（0.16 / 0.20 = 80%），VIP & 15分钟活跃会话豁免；100% 阻断不可豁免
    storage.update({
      settings: { costGateMode: 'enforced', dailyBudgetUsd: 0.2, monthlyBudgetUsd: 5, simulatedBudgetLevel: 0 },
      costLedger: { date: '2026-12-02', month: '2026-12', todayUsd: 0.16, monthUsd: 0.16, history: {} },
    })
    const normalSnap = gate.getSnapshot({ now: nowDay2, contactTier: 'regular' })
    assert.equal(normalSnap.budgetLevel, 80)
    assert.equal(normalSnap.exempt80, false)

    const vipSnap = gate.getSnapshot({ now: nowDay2, contactTier: 'vip_customer' })
    assert.equal(vipSnap.exempt80, true)
    assert.equal(vipSnap.budgetLevel, 0, 'VIP 应在 80% 水位豁免')

    const active15mContact = { name: '活跃哥', learning: { messages: [{ role: 'contact', text: '刚发', at: new Date(nowDay2 - 5 * 60000).toISOString() }] } }
    const activeSnap = gate.getSnapshot({ now: nowDay2, contact: active15mContact, contactTier: 'regular' })
    assert.equal(activeSnap.exempt80, true)
    assert.equal(activeSnap.budgetLevel, 0, '15 分钟内活跃会话应在 80% 水位豁免')

    // 条数闸满（30/30）绝不参与模式切换
    storage.update({ automation: { dailyLimit: 1 }, sendHistory: [{ at: new Date(nowDay2).toISOString() }] })
    const quotaFullSnap = gate.getSnapshot({ now: new Date('2026-12-03T01:00:00+08:00').getTime(), contactTier: 'regular' })
    assert.equal(quotaFullSnap.budgetLevel, 0, '条数闸不影响钱闸与模式切换')

    // 100% 触顶：VIP 也停视觉降 M4，且当日只告警一次
    const day3 = new Date('2026-12-03T10:00:00+08:00').getTime()
    gate.recordUsage({ model: 'gemini-3.8-flash', module: 'analysis', usage: { prompt: 500_000, completion: 40_000 }, now: day3 }) // $0.15 + $0.06 = $0.21 >= $0.20
    gate.recordUsage({ model: 'gemini-3.8-flash', module: 'reply', usage: { prompt: 1000, completion: 1000 }, now: day3 + 1000 })
    const haltLogs = storage.get().logs.filter((l) => l.type === 'budget_halt')
    assert.equal(haltLogs.length, 1, '100% 触顶当日只告警一次')
    const vipAt100 = gate.getSnapshot({ now: day3 + 2000, contactTier: 'vip_customer' })
    assert.equal(vipAt100.budgetLevel, 100, '100% 触顶不豁免视觉阻断')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('缓存命中不重复计费 + 图文路径零 llama 调用 + 全面模式 hydrogen 升格复判', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: [RETIRED_LLAMA, HYDROGEN, FLASH],
      settings: { defaultReplyMode: 'full', simulatedBudgetLevel: 0, costGateMode: 'enforced' },
    })

    const apiCalls = []
    const ai = new AiService(storage, {
      workCacheFile: path.join(dir, 'work-cache.json'),
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        apiCalls.push({ model: parsed.model, max_tokens: parsed.max_tokens })
        if (parsed.model === 'gemini-3.8-flash') {
          return {
            choices: [{ message: { content: '【内容类型】强隐喻反转视频，当前画面较模糊信息不足。\n话题记录：猫仙人搜魂梗' } }],
            usage: { prompt_tokens: 1000, completion_tokens: 100 },
          }
        }
        return {
          choices: [{ message: { content: '物理事实是大手摸小猫头，评论方向点出修仙搜魂玩梗。' } }],
          usage: { prompt_tokens: 1200, completion_tokens: 200 },
        }
      },
    })

    // 1) 图文路径 M0-ImageText：尽管 RETIRED_LLAMA 排第一，绝不调用 llama，固定由 flash 直吃
    assert.equal(isRetiredVisionModel(RETIRED_LLAMA), true)
    const contactFull = { id: 'c1', name: '熟客', profile: { modeOverride: 'full' }, learning: { messages: [] } }
    const now0 = new Date('2026-12-01T12:00:00+08:00').getTime()
    const imgs = Array.from({ length: 11 }, () => SAMPLE_FRAME)
    const first = await ai.analyzeWork({
      contact: contactFull,
      awemeId: '7706793274090445425',
      mediaKind: 'image',
      images: imgs,
      isStrongMetaphor: true,
      comments: [
        { text: '万一他在搜魂呢笑死', diggCount: 3770, userId: 'u1' },
        { text: '确实像修仙搜魂太有梗了', diggCount: 600, userId: 'u2' },
        { text: '小猫眯眼好乖', diggCount: 50, userId: 'u3' },
      ],
      now: now0,
    })

    assert.equal(first.tier, TIERS.M0_IMAGE_TEXT)
    assert.equal(first.frames.length, 9, '全面模式 M0 应截为 9 图')
    assert.ok(!apiCalls.some((c) => c.model.includes('llama')), '图文路径不得出现任何 llama 调用')
    assert.equal(apiCalls[0].model, 'gemini-3.8-flash', '分析位必须走 flash')
    assert.equal(first.escalated, true, '强隐喻且 flash 置信不足应触发 hydrogen 升格复判')
    const escCall = apiCalls.find((c) => c.model === 'gemini-4-hydrogen')
    assert.ok(escCall && escCall.max_tokens >= 8192, 'hydrogen 升格必须给足输出 token 上限（>=8192）')

    const ledgerAfterFirst = storage.get().costLedger.todayUsd
    assert.ok(ledgerAfterFirst > 0, '首次调用应记账')

    // 2) 第 2 次命中 180 天 core + 14 天 consensus 缓存：零 API 调用、零新增费用
    const callsBeforeHit = apiCalls.length
    const second = await ai.analyzeWork({
      contact: contactFull,
      awemeId: '7706793274090445425',
      mediaKind: 'image',
      images: imgs,
      now: now0 + 3600_000,
    })
    assert.equal(second.cached, true)
    assert.equal(second.cacheHitCore, true)
    assert.equal(second.costUsd, 0)
    assert.equal(apiCalls.length, callsBeforeHit, '缓存命中不得发起新 API 调用')
    assert.equal(storage.get().costLedger.todayUsd, ledgerAfterFirst, '缓存命中不得重复计费')

    // 3) 15 天后仅共识过期：全面模式只增量刷新评论共识，不重跑视频/图文分析（零视觉调用）
    const day15 = now0 + 15 * 24 * 3600_000
    storage.update({ costLedger: { ...storage.get().costLedger, date: '2026-12-16', todayUsd: 0 } })
    const third = await ai.analyzeWork({
      contact: contactFull,
      awemeId: '7706793274090445425',
      mediaKind: 'image',
      images: imgs,
      comments: [
        { text: '新评论共识方向变了', diggCount: 200, userId: 'u9' },
        { text: '确实大家都看懂了', diggCount: 80, userId: 'u10' },
        { text: '前排围观', diggCount: 30, userId: 'u11' },
      ],
      now: day15,
    })
    assert.equal(third.cacheHitCore, true)
    assert.equal(third.cacheHitConsensus, false)
    assert.equal(apiCalls.length, callsBeforeHit, '仅刷新共识不重跑视觉分析')
    assert.ok(third.consensus.consensus.summary.includes('新评论共识'))

    // 4) M_ABORT-Insufficient 零配额消耗；合规检查通过
    const abortCallsBefore = apiCalls.length
    const aborted = await ai.draft({
      contact: contactFull,
      incoming: '[视频]',
      videoFrames: { workKey: 'empty-work', mediaKind: 'video', visualFailed: true, frames: [], title: '', description: '' },
      now: day15,
    })
    assert.equal(aborted.aborted, true)
    assert.equal(aborted.tier, TIERS.M_ABORT_INSUFFICIENT)
    assert.equal(apiCalls.length, abortCallsBefore, 'M_ABORT 不得消耗生成配额')
    assert.equal(checkModels().ok, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('本地前置组件集成：ffmpeg scene(0.35)+showinfo 与 sherpa-onnx ASR 端到端实测', async () => {
  const ffmpeg = findFfmpegPath()
  const sherpa = findSherpaConfig()
  assert.ok(ffmpeg, 'ffmpeg 必须就绪')
  assert.ok(sherpa.ready, 'sherpa-onnx 与 paraformer-zh-small 模型必须就绪')

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-ff-'))
  try {
    // 1) 生成含 2 次明显切景的 6s 合成视频验证 select='gt(scene,0.35)'+showinfo 与抽帧
    const mp4 = path.join(workDir, 'multi_scene.mp4')
    execFileSync(ffmpeg, [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=2',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2',
      '-f', 'lavfi', '-i', 'color=c=green:s=320x240:d=2',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0',
      '-c:v', 'libx264', '-preset', 'ultrafast', mp4,
    ])
    const scene = await detectSceneChanges(mp4, { durationSec: 6 })
    assert.equal(scene.sceneCount, 2, 'select(gt(scene,0.35)) 应准确检出 2 次切景')
    const extracted = await extractVideoFrames(mp4, [0.5, 2.5, 4.5], { maxLongEdge: 1280 })
    assert.equal(extracted.visualFailed, false)
    assert.equal(extracted.frames.length, 3)

    // 2) 用模型自带真实中文测试音轨验证 transcribeLocalAudio
    const sampleWav = path.join(__dirname, '..', 'vendor', 'asr-models', 'sherpa-onnx-paraformer-zh-small-2024-03-09', 'test_wavs', '0.wav')
    const asr = await transcribeLocalAudio(sampleWav)
    assert.equal(asr.ok, true)
    assert.ok(asr.effectiveChars >= 15, `本地 ASR 应识别出有效中文字，实际 ${asr.text}`)

    // 3) 中转站静默忽略原生 video_url 时，M1-ShortFull 自动回退 1FPS 抽帧 + 全量 ASR
    const dir = makeTempDir()
    try {
      const storage = new JsonStorage(dir)
      storage.update({ providers: [FLASH, HYDROGEN], settings: { defaultReplyMode: 'full', costGateMode: 'shadow' } })
      const seenPayloads = []
      const ai = new AiService(storage, {
        workCacheFile: path.join(dir, 'wc.json'),
        transport: async (_url, _opts, body) => {
          const parsed = JSON.parse(String(body))
          seenPayloads.push(parsed)
          const hasVideoUrl = JSON.stringify(parsed.messages).includes('video_url')
          if (hasVideoUrl) {
            return { choices: [{ message: { content: '未获取到有效画面，帧数为0，无法确认内容' } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }
          }
          return { choices: [{ message: { content: '【内容类型】测试视频，画面有红蓝绿三色切换。\n话题记录：三色测试视频' } }], usage: { prompt_tokens: 500, completion_tokens: 40 } }
        },
      })
      const m1Fallback = await ai.analyzeWork({
        contact: { name: '测试', profile: { modeOverride: 'full' } },
        workKey: 'test-m1-native-fallback',
        mediaKind: 'video',
        videoPath: mp4,
        durationSec: 6,
        asr: { text: '测试口播', effectiveChars: 4, speechRate: 0.6 },
        scene: { sceneCount: 4, densityPer15s: 10 },
      })
      assert.equal(m1Fallback.tier, TIERS.M1_SHORT_FULL)
      assert.equal(m1Fallback.usedNativeVideo, false)
      assert.equal(m1Fallback.frames.length, 6)
      assert.ok(m1Fallback.analysisText.includes('三色'))
      assert.equal(seenPayloads.length, 2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
})

test('修改一：经济模式所有抽帧路径上限统一 <= 6 帧，全面模式保持 M1=30 / M2-Sampled=12', async () => {
  providerCooldowns.clear()
  assert.equal(ECONOMY_VIDEO_FRAME_CAP, 6)
  const eco = resolveEffectiveMode({ budgetLevel: 0, globalDefault: 'economy' })
  const full = resolveEffectiveMode({ budgetLevel: 0, globalDefault: 'full' })
  const b80 = resolveEffectiveMode({ budgetLevel: 80, globalDefault: 'full' })

  // 1) 经济 + 短视频回退 frameLimit=6；全面 + 短视频回退 frameLimit=30
  const ecoShort = selectMediaTier({ mediaKind: 'video', modeConfig: eco, durationSec: 25, asr: { effectiveChars: 4 }, scene: { sceneCount: 6 } })
  assert.equal(ecoShort.tier, TIERS.M1_SHORT_FULL)
  assert.equal(ecoShort.frameLimit, 6)
  assert.equal(buildFrameTimestampsForTier(ecoShort.tier, 25, { frameLimit: ecoShort.frameLimit, modeConfig: eco }).length, 6)

  const fullShort = selectMediaTier({ mediaKind: 'video', modeConfig: full, durationSec: 25, asr: { effectiveChars: 4 }, scene: { sceneCount: 6 } })
  assert.equal(fullShort.tier, TIERS.M1_SHORT_FULL)
  assert.equal(fullShort.frameLimit, 30)
  assert.equal(buildFrameTimestampsForTier(fullShort.tier, 25, { frameLimit: fullShort.frameLimit, modeConfig: full }).length, 25)
  assert.equal(buildFrameTimestampsForTier(fullShort.tier, 30, { frameLimit: fullShort.frameLimit, modeConfig: full }).length, 30)

  // 2) 经济其他抽帧路径均 <= 6（M2-Half / 无时长 capped / M3 / M0 图文），全面 legacy=12 / M2-Sampled=12
  const ecoHalf = selectMediaTier({ mediaKind: 'video', modeConfig: b80, durationSec: 20, asr: { effectiveChars: 4 }, scene: { sceneCount: 6 } })
  assert.equal(ecoHalf.tier, TIERS.M2_HALF)
  assert.ok(ecoHalf.frameLimit <= 6)

  const fakeFrames10 = Array.from({ length: 10 }, () => SAMPLE_FRAME)
  const ecoNoDur = selectMediaTier({ mediaKind: 'video', modeConfig: eco, durationSec: 0, frames: fakeFrames10, scene: { sceneCount: 5 } })
  assert.equal(ecoNoDur.reason, 'economy_no_duration_capped')
  assert.ok(ecoNoDur.frameLimit <= 6)

  const fullLegacy = selectMediaTier({ mediaKind: 'video', modeConfig: full, durationSec: 0, frames: fakeFrames10, scene: { sceneCount: 5 } })
  assert.equal(fullLegacy.reason, 'legacy_frames_sampled')
  assert.equal(fullLegacy.frameLimit, 12)

  const ecoM3 = selectMediaTier({ mediaKind: 'video', modeConfig: eco, durationSec: 90, asr: { effectiveChars: 25 }, scene: { sceneCount: 10 } })
  assert.equal(ecoM3.tier, TIERS.M3_SPEECH_LITE)
  assert.ok(ecoM3.frameLimit <= 6)

  const b80M3 = selectMediaTier({ mediaKind: 'video', modeConfig: b80, durationSec: 90, asr: { effectiveChars: 2 }, scene: { sceneCount: 10 } })
  assert.equal(b80M3.tier, TIERS.M3_SPEECH_LITE)
  assert.ok(b80M3.frameLimit <= 6)

  const ecoImg = selectMediaTier({ mediaKind: 'image', modeConfig: eco, images: fakeFrames10 })
  assert.equal(ecoImg.tier, TIERS.M0_IMAGE_TEXT)
  assert.ok(ecoImg.frameLimit <= 6)

  // 3) 端到端 analyzeWork：10s 视频原生拒识回退抽帧，经济 6 帧 vs 全面 10 帧
  const ffmpeg = findFfmpegPath()
  assert.ok(ffmpeg, '需要内置 ffmpeg')
  const dir = makeTempDir()
  try {
    const mp4 = path.join(dir, 'clip_10s.mp4')
    execFileSync(ffmpeg, [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=5',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=5',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v', 'libx264', '-preset', 'ultrafast', mp4,
    ])
    const runFallback = async (modeName, workKey) => {
      const storage = new JsonStorage(path.join(dir, `st-${modeName}`))
      storage.update({ providers: [FLASH, HYDROGEN], settings: { defaultReplyMode: modeName, costGateMode: 'shadow' } })
      const ai = new AiService(storage, {
        workCacheFile: path.join(dir, `wc-${modeName}.json`),
        transport: async (_url, _opts, body) => {
          const parsed = JSON.parse(String(body))
          if (JSON.stringify(parsed.messages).includes('video_url')) {
            return { choices: [{ message: { content: '未获取到有效画面，帧数为0' } }], usage: { prompt_tokens: 80, completion_tokens: 20 } }
          }
          return { choices: [{ message: { content: '【内容类型】实拍红蓝切换测试视频，画面完整清晰。\n话题记录：红蓝切换' } }], usage: { prompt_tokens: 400, completion_tokens: 30 } }
        },
      })
      return ai.analyzeWork({
        contact: { profile: { relationshipTier: 'none' } },
        workKey,
        mediaKind: 'video',
        videoPath: mp4,
        durationSec: 10,
        asr: { text: '', effectiveChars: 0, speechRate: 0 },
        scene: { sceneCount: 4, densityPer15s: 6 },
      })
    }
    const ecoOut = await runFallback('economy', 'eco-10s-cap')
    assert.equal(ecoOut.tier, TIERS.M1_SHORT_FULL)
    assert.equal(ecoOut.usedNativeVideo, false)
    assert.equal(ecoOut.frames.length, 6, '经济模式 M1 回退必须收紧为 6 帧')

    const fullOut = await runFallback('full', 'full-10s-keep')
    assert.equal(fullOut.tier, TIERS.M1_SHORT_FULL)
    assert.equal(fullOut.usedNativeVideo, false)
    assert.equal(fullOut.frames.length, 10, '全面模式 M1 回退保持 1FPS 抽满 10 帧')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('修改二：砍掉 hydrogen 无条件升格，仅 flash 自报不确定时按需纠偏且 max_tokens >= 8192', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const pricing = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'pricing.json'), 'utf8'))
    const expectedEscBudget = Number(pricing.models['gemini-4-hydrogen'].escalationMaxOutputTokens)
    assert.ok(expectedEscBudget >= 8192)

    const storage = new JsonStorage(dir)
    storage.update({
      providers: [FLASH, HYDROGEN],
      settings: { defaultReplyMode: 'full', costGateMode: 'shadow' },
    })

    // 1) 强隐喻 + flash 自信 -> escalated=false 且 hydrogen 调用 0 次（即便传入历史字段 forceEscalationCheck）
    const callsConfident = []
    const aiConfident = new AiService(storage, {
      workCacheFile: path.join(dir, 'wc-conf.json'),
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        callsConfident.push({ model: parsed.model, max_tokens: parsed.max_tokens })
        return {
          choices: [{ message: { content: '【内容类型】强隐喻反讽二创短片，灭霸穿戏服与火箭浣熊演绎武家坡，末尾拉出灭建国横幅。\n话题记录：灭霸武家坡二创' } }],
          usage: { prompt_tokens: 600, completion_tokens: 50 },
        }
      },
    })
    const resConfident = await aiConfident.analyzeWork({
      contact: { profile: { modeOverride: 'full' } },
      workKey: 'strong-metaphor-confident',
      mediaKind: 'image',
      images: [SAMPLE_FRAME],
      isStrongMetaphor: true,
      forceEscalationCheck: true,
    })
    assert.equal(resConfident.escalated, false, '强隐喻但 flash 自信时不得升格 hydrogen')
    assert.equal(callsConfident.filter((c) => c.model === 'gemini-4-hydrogen').length, 0, 'hydrogen 调用次数必须为 0')

    // 2) 非强隐喻 + flash 自报不确定 -> escalated=true 且纠偏调用 max_tokens >= 8192
    const callsUncertain = []
    const aiUncertain = new AiService(storage, {
      workCacheFile: path.join(dir, 'wc-uncertain.json'),
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        callsUncertain.push({ model: parsed.model, max_tokens: parsed.max_tokens })
        if (parsed.model === 'gemini-3.8-flash') {
          return {
            choices: [{ message: { content: '【内容类型】夜间监控画面，有人半跪在车道旁，手持物疑似长枪，光线较暗难以判断。\n话题记录：夜间监控' } }],
            usage: { prompt_tokens: 500, completion_tokens: 40 },
          }
        }
        return {
          choices: [{ message: { content: '物理事实核验：该物体并非长枪，而是肩扛式火箭筒（RPG）轮廓。' } }],
          usage: { prompt_tokens: 900, completion_tokens: 120 },
        }
      },
    })
    const resUncertain = await aiUncertain.analyzeWork({
      contact: { profile: { modeOverride: 'full' } },
      workKey: 'flash-uncertain-ordinary',
      mediaKind: 'image',
      images: [SAMPLE_FRAME],
      isStrongMetaphor: false,
    })
    assert.equal(resUncertain.escalated, true, 'flash 自报不确定时必须按需升格 hydrogen 纠偏')
    const hydroCalls = callsUncertain.filter((c) => c.model === 'gemini-4-hydrogen')
    assert.equal(hydroCalls.length, 1)
    assert.ok(hydroCalls[0].max_tokens >= expectedEscBudget, `纠偏调用 max_tokens(${hydroCalls[0].max_tokens}) 必须 >= ${expectedEscBudget}`)
    assert.ok(resUncertain.analysisText.includes('RPG'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})
