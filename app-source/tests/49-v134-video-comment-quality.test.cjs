// v1.3.4「视频理解＋评论区理解」质量修复综合单测（全离线 $0）
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const {
  TIERS,
  selectMediaTier,
  hasSufficientTextSignals,
} = require('../electron/video-pipeline.cjs')
const {
  evaluateCommentConsensus,
  arbitrateVisualAndConsensus,
  gradeCommentSignals,
  isWaterCommentForGrade,
} = require('../electron/comment-consensus.cjs')
const {
  AiService,
  buildChatMessages,
  buildChatPrompt,
  checkMediaReplyGuardrails,
  isMetadataOnlyMediaSummary,
  pickHonestNoSignalFallback,
  providerCooldowns,
} = require('../electron/ai-service.cjs')
const {
  DouyinService,
  normalizeCommentContext,
  normalizeStructuredComments,
} = require('../electron/automation.cjs')

const HYDROGEN = { name: '氢主写', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const FLASH = { name: '闪分析', model: 'gemini-3.8-flash', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const SAMPLE_FRAME = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
const PILOT_NAME = '测试联系人A'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v134-'))
}

test('1. selectMediaTier 与 hasSufficientTextSignals：经济长视频有帧走 M2-Half，标题-only 不算充分信号', () => {
  const eco = { mode: 'economy', budgetLevel: 0 }
  const b100 = { mode: 'economy', budgetLevel: 100, tierCap: 'M4' }

  // 经济长视频 >30s 有解码帧，不降 M4，走 M2-Half (frameLimit <= 4)
  const ecoLongWithFrames = selectMediaTier({
    mediaKind: 'video',
    modeConfig: eco,
    durationSec: 95,
    frames: [SAMPLE_FRAME, SAMPLE_FRAME],
    asr: { effectiveChars: 0 },
  })
  assert.equal(ecoLongWithFrames.tier, TIERS.M2_HALF)
  assert.ok(ecoLongWithFrames.frameLimit >= 1 && ecoLongWithFrames.frameLimit <= 4)

  // 标题/文案单独不再算充分文本信号
  assert.equal(hasSufficientTextSignals({ title: '冰岛在抖音记录美好生活20261211', description: '冰岛于20261211发布在抖音' }), false)
  assert.equal(hasSufficientTextSignals({ asrText: '今天我们去市场买菜' }), true)
  assert.equal(hasSufficientTextSignals({ rawComments: ['画面拍得挺稳', '这个转场厉害'] }), true)

  // 无帧无口播、仅有标题 -> M_ABORT-Insufficient
  const titleOnlyEco = selectMediaTier({
    mediaKind: 'video',
    modeConfig: eco,
    durationSec: 90,
    frames: [],
    asr: { effectiveChars: 0 },
    title: '超长精彩视频实拍',
  })
  assert.equal(titleOnlyEco.tier, TIERS.M_ABORT_INSUFFICIENT)

  // 预算 100% 规则不变：有口播/评论走 M4，纯标题无信号走 M_ABORT
  assert.equal(selectMediaTier({ mediaKind: 'video', modeConfig: b100, durationSec: 45, rawComments: ['确实很好看啊', '我也这么觉得'] }).tier, TIERS.M4_TEXT_ONLY)
  assert.equal(selectMediaTier({ mediaKind: 'video', modeConfig: b100, durationSec: 45, title: '只有标题' }).tier, TIERS.M_ABORT_INSUFFICIENT)

  // 图文 M0 不误伤
  assert.equal(selectMediaTier({ mediaKind: 'album', modeConfig: eco, images: [SAMPLE_FRAME] }).tier, TIERS.M0_IMAGE_TEXT)
})

test('2. 评论三级判据正反例：水评清洗 / 有赞强 / 无赞置顶强 / 聚焦强 / 弱级 / 分裂与否决无', () => {
  // 水评清洗（纯表情 / @好友 / <4字无实义）
  assert.equal(isWaterCommentForGrade('😂😂😂'), true)
  assert.equal(isWaterCommentForGrade('@小王 快看'), true)
  assert.equal(isWaterCommentForGrade('好笑'), true)
  assert.equal(isWaterCommentForGrade('太好笑了'), false)

  // 有赞数强：有效 >= 3 且点赞加权同向 >= 60%
  const strongDigg = gradeCommentSignals([
    { text: '万一他在给小猫搜魂呢', diggCount: 500, stance: 'pro' },
    { text: '确实像修仙现场太搞了', diggCount: 180, stance: 'pro' },
    { text: '这小猫被摸得一脸懵', diggCount: 40 },
    { text: '😂' },
  ])
  assert.equal(strongDigg.grade, 'strong')
  assert.ok(strongDigg.dominantRatio >= 0.6)

  // 无赞数强①：作者置顶 + >=2 同向
  const strongPinned = gradeCommentSignals([
    { text: '这是我家老洗衣机脱水声音', isAuthor: true, isPinned: true },
    { text: '难怪听着像火箭要起飞了', stance: 'pro' },
    { text: '原来是老洗衣机确实离谱' },
  ])
  assert.equal(strongPinned.grade, 'strong')
  assert.equal(strongPinned.reason, 'no_metrics_author_pinned_aligned')

  // 无赞数强②：有效 >= 4 且 >= 75% 聚焦同一笑点
  const strongFocused = gradeCommentSignals([
    '橘猫趴在键盘上压根不让干活',
    '这橘猫占着键盘太会拿捏了',
    '我家橘猫也天天趴键盘捣乱',
    '键盘被猫霸占主人只能干瞪眼',
  ])
  assert.equal(strongFocused.grade, 'strong')
  assert.equal(strongFocused.reason, 'no_metrics_focused_cluster')

  // 弱①：1-2 条有效不冲突
  const weakFew = gradeCommentSignals(['这猫动作也太灵活了', '哈哈哈哈'])
  assert.equal(weakFew.grade, 'weak')
  assert.equal(weakFew.validCount, 1)

  // 弱②：无赞数主题分散
  const weakDispersed = gradeCommentSignals([
    '这背景音乐叫啥名啊',
    '博主的衣服链接发一下',
    '我家楼下也有一家同款店',
    '这个滤镜调得有点暗',
  ])
  assert.equal(weakDispersed.grade, 'weak')
  assert.equal(weakDispersed.reason, 'no_metrics_dispersed')

  // 弱③：有赞同向 45-59%
  const weakModerate = gradeCommentSignals([
    { text: '这球确实传得很漂亮', diggCount: 52, stance: 'pro' },
    { text: '根本不是这样算错了', diggCount: 28, stance: 'con' },
    { text: '路过看看热闹而已吧', diggCount: 20, stance: 'neutral' },
  ])
  assert.equal(weakModerate.grade, 'weak')
  assert.ok(weakModerate.dominantRatio >= 0.45 && weakModerate.dominantRatio < 0.6)

  // 无①：全部水评 -> valid = 0
  assert.equal(gradeCommentSignals(['666', '😂', '@张三', '牛']).grade, 'none')

  // 无②：分裂双阵营各 >= 35%
  const splitNone = gradeCommentSignals([
    { text: '绝对是真的支持作者', diggCount: 100, stance: 'pro' },
    { text: '明显摆拍剧本假的', diggCount: 90, stance: 'con' },
    { text: '一般般吧路过看看', diggCount: 10, stance: 'neutral' },
  ])
  assert.equal(splitNone.grade, 'none')
  assert.equal(splitNone.split, true)

  // 无③：视觉/音频否决
  const vetoedNone = gradeCommentSignals(
    [
      { text: '这是触电冒烟了吧', diggCount: 500, stance: 'pro' },
      { text: '真的像触电现场一样', diggCount: 200, stance: 'pro' },
      { text: '太吓人了快跑', diggCount: 80, stance: 'pro' },
    ],
    { physicalConflict: true },
  )
  assert.equal(vetoedNone.grade, 'none')
  assert.equal(vetoedNone.vetoed, true)
})

test('3. buildChatMessages 与 buildChatPrompt：不含标题/作者名、弱级仅情绪、强级共识、黑名单与动态避重', () => {
  const contact = {
    name: '好友甲',
    profile: {},
    learning: {
      messages: [],
      mediaReplyHistory: [
        { text: '这猫爪子按得太准了' },
        { text: '老板估计当场傻眼了' },
        { text: '这波操作属实挺秀的' },
      ],
    },
  }
  const weakMsgs = buildChatMessages(
    contact,
    '分享[视频]',
    {
      videoPageTitle: '秘密标题不应该出现',
      videoPageAuthor: '测试作者名不该出现',
      videoPageDescription: '文案描述也不应该出现',
      videoComments: ['看着有点解压啊'],
      commentGrade: 'weak',
    },
    '',
    [],
    { hasMedia: true, commentGrade: 'weak' },
  )
  const weakStr = JSON.stringify(weakMsgs)
  assert.equal(weakStr.includes('秘密标题不应该出现'), false)
  assert.equal(weakStr.includes('测试作者名不该出现'), false)
  assert.equal(weakStr.includes('文案描述也不应该出现'), false)
  assert.equal(weakStr.includes('视频公开页信息'), false)
  assert.ok(weakStr.includes('绝对禁止具体接梗或展开单条评论里的具体名词'))
  assert.ok(weakStr.includes('套话黑名单'))
  assert.ok(weakStr.includes('这猫爪子按得'))
  assert.equal(weakStr.includes('直接看愣了'), false)

  const strongMsgs = buildChatMessages(
    contact,
    '分享[视频]',
    {
      videoPageTitle: '还是秘密标题',
      videoComments: ['万一他在给小猫搜魂呢', '真的好像修仙搜魂', '太有画面感了'],
      arbitration: {
        useConsensus: true,
        consensusSummary: '万一他在给小猫搜魂呢；真的好像修仙搜魂',
      },
    },
    '画面显示人手抚摸橘猫头顶',
    [],
    { hasMedia: true, commentGrade: 'strong', commentSummary: '万一他在给小猫搜魂呢' },
  )
  const strongStr = JSON.stringify(strongMsgs)
  assert.equal(strongStr.includes('还是秘密标题'), false)
  assert.ok(strongStr.includes('高共识评论方向（强信号'))
  assert.ok(strongStr.includes('万一他在给小猫搜魂呢'))

  const promptOnly = buildChatPrompt(contact, '分享[视频]', [], { media: { frames: [SAMPLE_FRAME] } })
  assert.ok(promptOnly.includes('只认正片关键帧'))
  assert.ok(promptOnly.includes('严禁旧话题污染与反向喝彩'))
})

test('4. summarizeComments / analyzeWork M4 / draft 评论理解补位与 ai_draft 日志字段', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: [FLASH, HYDROGEN],
      settings: { defaultReplyMode: 'economy', costGateMode: 'shadow', twoMessageChance: 0 },
    })

    const calls = []
    const ai = new AiService(storage, {
      workCacheFile: path.join(dir, 'wc.json'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(String(bodyRaw))
        calls.push(body)
        if (String(body.messages?.[0]?.content || '').includes('只根据观众反馈')) {
          return { choices: [{ message: { content: '大家都在吐槽这操作太离谱但挺有趣' } }], usage: { prompt_tokens: 40, completion_tokens: 15 } }
        }
        return { choices: [{ message: { content: '这操作看着也太离谱了吧' } }], usage: { prompt_tokens: 80, completion_tokens: 12 } }
      },
    })

    // summarizeComments 无评论返回空，不拼标题
    const emptySum = await ai.summarizeComments([], { title: '绝密标题', description: '绝密文案' })
    assert.equal(emptySum.text, '')

    // analyzeWork M4 analysisText 不含标题/文案
    const workM4 = await ai.analyzeWork({
      contact: { name: '小李', profile: {} },
      workKey: 'm4-no-title',
      mediaKind: 'video',
      durationSec: 90,
      frames: [],
      title: '不应出现的标题',
      description: '不应出现的文案',
      comments: [
        { text: '这波失误太有节目效果了', diggCount: 120, userId: 'u1' },
        { text: '确实太下饭了哈哈哈', diggCount: 60, userId: 'u2' },
        { text: '全场最佳喜剧人操作', diggCount: 30, userId: 'u3' },
      ],
    })
    assert.equal(workM4.tier, TIERS.M4_TEXT_ONLY)
    assert.equal(workM4.analysisText.includes('不应出现的标题'), false)
    assert.equal(workM4.analysisText.includes('不应出现的文案'), false)

    // draft()：M4 无画面理解但有 3 条强评论 -> 执行 summarizeComments，写入 ai_draft 新字段
    const draftRes = await ai.draft({
      contact: { name: '小李', profile: {}, learning: { messages: [], facts: [], topicLog: [], mediaLog: [] } },
      incoming: '分享[视频]',
      videoFrames: {
        mediaKind: 'video',
        durationSec: 90,
        awemeId: '770111222333',
        shareUrl: 'https://www.douyin.com/video/770111222333',
        videoPageTitle: '标题禁止进入',
        frames: [],
        structuredComments: [
          { text: '这波操作真是太下饭了', diggCount: 200, userId: 'a1', stance: 'pro' },
          { text: '全场最秀的喜剧人操作', diggCount: 80, userId: 'a2', stance: 'pro' },
          { text: '哈哈真的看傻了这走位', diggCount: 40, userId: 'a3', stance: 'pro' },
        ],
      },
    })
    assert.equal(draftRes.ok, true)
    assert.equal(draftRes.commentGrade, 'strong')
    assert.equal(draftRes.mediaSignal, 'comment')
    assert.equal(draftRes.guardRegenerated, false)

    const aiDraftLog = (storage.get().logs || []).filter((l) => l.type === 'ai_draft').at(-1)
    assert.ok(aiDraftLog)
    assert.equal(aiDraftLog.detail.commentGrade, 'strong')
    assert.equal(aiDraftLog.detail.mediaSignal, 'comment')
    assert.equal(aiDraftLog.detail.guardRegenerated, false)
    assert.equal(aiDraftLog.detail.consensusEnabled, true)
    assert.equal(aiDraftLog.detail.videoFrames, 0)
    assert.ok(aiDraftLog.detail.mediaAnalysis.includes('大家都在吐槽'))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('5. 无信号静默跳过、连续 2 轮诚实兜底、冷却期跳过、成功媒体回复与文字转场清零', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const contact = { name: '阿强', profile: {}, learning: { messages: [], facts: [], topicLog: [], mediaLog: [] } }
    storage.update({ providers: [HYDROGEN], contacts: [contact], settings: { twoMessageChance: 0 } })

    let modelCalls = 0
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => {
        modelCalls += 1
        return { choices: [{ message: { content: '小猫扑空那一下也太滑稽了' } }] }
      },
    })

    const noSigMedia = { mediaKind: 'video', frames: [], videoComments: [], videoPageTitle: '标题不看' }
    const t0 = new Date('2026-12-13T10:00:00+08:00').getTime()

    // 第 1 轮无信号：静默跳过 + 日志 media_no_signal_skipped
    const r1 = await ai.draft({ contact: storage.get().contacts[0], incoming: '分享[视频]', videoFrames: noSigMedia, now: t0 })
    assert.equal(r1.skipped, true)
    assert.equal(r1.noSignalSkipped, true)
    assert.equal(modelCalls, 0)
    assert.ok((storage.get().logs || []).some((l) => l.type === 'media_no_signal_skipped'))

    // 中间插入一轮对方纯文字消息 -> 应清零连续无信号计数
    await ai.draft({ contact: storage.get().contacts[0], incoming: '刚吃完饭出来散步', now: t0 + 60_000 })
    assert.equal(storage.get().contacts[0].learning.mediaNoSignalLedger.consecutiveNoSignal, 0)

    // 清零后的第 1 轮无信号：仍静默跳过（重新从 1 计数）
    const rAfterText = await ai.draft({ contact: storage.get().contacts[0], incoming: '分享[视频]', videoFrames: noSigMedia, now: t0 + 120_000 })
    assert.equal(rAfterText.skipped, true)
    assert.equal(rAfterText.noSignalSkipped, true)

    // 连续第 2 轮无信号：触发 1 次诚实短回兜底（<=18字）
    const r2 = await ai.draft({ contact: storage.get().contacts[0], incoming: '分享[视频]', videoFrames: noSigMedia, now: t0 + 180_000 })
    assert.equal(r2.ok, true)
    assert.equal(r2.honestNoSignalFallback, true)
    assert.ok([...r2.text].length <= 18)
    assert.equal(r2.text.includes('先收着'), false)

    // 冷却期内（第 1..5 轮媒体分享 / 24h 内）再无信号：一律静默跳过
    for (let i = 1; i <= 5; i += 1) {
      const rCool = await ai.draft({
        contact: storage.get().contacts[0],
        incoming: '分享[视频]',
        videoFrames: noSigMedia,
        now: t0 + 180_000 + i * 60_000,
      })
      assert.equal(rCool.skipped, true)
      assert.equal(rCool.noSignalSkipped, true)
      assert.equal(rCool.reason, 'no_signal_cooldown')
    }

    // 24h 内即使已过 5 轮，因「5轮或24h内」仍处于 24h 冷却
    const rWithin24h = await ai.draft({
      contact: storage.get().contacts[0],
      incoming: '分享[视频]',
      videoFrames: noSigMedia,
      now: t0 + 180_000 + 2 * 3600_000,
    })
    assert.equal(rWithin24h.reason, 'no_signal_cooldown')

    // 超过 24h 且 5 轮已耗尽：先来一次成功媒体回复，清零计数并验证下一轮无信号从第 1 轮重新算
    const tAfter25h = t0 + 26 * 3600_000
    const rOkMedia = await ai.draft({
      contact: storage.get().contacts[0],
      incoming: '分享[视频]',
      videoFrames: { mediaKind: 'video', frames: [SAMPLE_FRAME], videoComments: ['小猫太皮了'] },
      now: tAfter25h,
    })
    assert.equal(rOkMedia.ok, true)
    assert.equal(rOkMedia.skipped, undefined)
    assert.equal(storage.get().contacts[0].learning.mediaNoSignalLedger.consecutiveNoSignal, 0)

    // 验证轮换函数对不同时间/联系人可产出不同诚实句式
    const p1 = pickHonestNoSignalFallback('甲', t0, 0)
    const p2 = pickHonestNoSignalFallback('甲', t0, 1)
    assert.notEqual(p1, p2)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('6. E1 护栏与 E3：我也刷到了 / 标题复述（QQ登录/地铁跑酷/猎鹰）/ 假承诺 / 黑名单 / 前4字 / Jaccard 近重复', () => {
  // 自我编造与假承诺
  assert.equal(checkMediaReplyGuardrails('我也刷到了，挺有意思的').reason, 'media_self_fabrication')
  assert.equal(checkMediaReplyGuardrails('先收着了，明天再看').reason, 'media_self_fabrication')
  assert.equal(checkMediaReplyGuardrails('先收着回头细看').reason, 'media_self_fabrication')
  assert.equal(checkMediaReplyGuardrails('晚点再看吧').reason, 'media_self_fabrication')

  // 标题复述：QQ登录 / 地铁跑酷 / 猎鹰（无帧无口播 >=4 字，有帧 >=6 字）
  const m1 = { videoPageTitle: '玩地铁跑酷总是弹出QQ登录怎么办 #游戏日常' }
  assert.equal(checkMediaReplyGuardrails('这局地铁跑酷直接卡住了', { media: m1, hasVideoUnderstanding: false }).reason, 'media_title_parroting_no_visual')
  assert.equal(checkMediaReplyGuardrails('老是弹出QQ登录确实很烦人', { media: m1, hasVideoUnderstanding: false }).reason, 'media_title_parroting_no_visual')
  assert.equal(checkMediaReplyGuardrails('地铁跑酷总是弹出那个界面好烦', { media: m1, hasVideoUnderstanding: true }).reason, 'media_title_parroting')

  const m2 = { videoPageTitle: 'SpaceX猎鹰九号一级火箭着陆瞬间' }
  assert.equal(checkMediaReplyGuardrails('猎鹰九号这稳稳落地太猛了', { media: m2, hasVideoUnderstanding: false }).reason, 'media_title_parroting_no_visual')
  assert.equal(checkMediaReplyGuardrails('猎鹰九号一级火箭看着真稳呀', { media: m2, hasVideoUnderstanding: true }).reason, 'media_title_parroting')

  // 套话黑名单
  for (const bad of ['看乐了真的', '直接看愣了呀', '这谁顶得住啊', '确实笑死我了', '这操作绝了呀']) {
    assert.equal(checkMediaReplyGuardrails(bad).blocked, true, `黑名单词必须拦截：${bad}`)
  }

  // 最近 8 条前 4 字相同 & 2-gram Jaccard >= 0.55
  const recent = ['这只橘猫脾气好大呀', '橘猫躲在沙发底下不出来呀']
  assert.equal(checkMediaReplyGuardrails('这只橘猫跑得可真快呀', { recentReplies: recent }).reason, 'media_near_duplicate_prefix4')
  assert.equal(checkMediaReplyGuardrails('其实橘猫躲在沙发底下不出来呀', { recentReplies: recent }).reason, 'media_near_duplicate_jaccard')
  assert.equal(checkMediaReplyGuardrails('小猫踩在纸箱上打滑了', { recentReplies: recent }).blocked, false)

  // E3：commentGrade=none 时不豁免（标题-only 判无内容）
  assert.equal(isMetadataOnlyMediaSummary('标题：地铁跑酷老弹QQ登录', { commentGrade: 'none' }), true)
  assert.equal(isMetadataOnlyMediaSummary({ title: '冰岛在抖音记录美好生活20261211', comments: ['666', '😂'] }), true)
})

test('7. E2 合并预算再生一次：timeline_guard 与 E1 触发再生一次成功，再生仍拦则回退兜底发出且调用 <= 2', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const nowDec05 = new Date('2026-12-05T19:27:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({
      providers: [HYDROGEN],
      settings: { defaultReplyMode: 'economy', twoMessageChance: 1, videoAnalysisFirst: false, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } },
    })

    // 场景 A：第 1 次被 timeline_guard（removed_answered_question）拦截 -> 第 2 次带纠偏成功发出
    let callsA = 0
    const promptsA = []
    const aiA = new AiService(storage, {
      memoryDir: path.join(dir, 'mem-a'),
      transport: async (_u, _o, bodyRaw) => {
        callsA += 1
        const body = JSON.parse(String(bodyRaw))
        promptsA.push(body.messages)
        if (callsA === 1) {
          return { choices: [{ message: { content: '你体检啥时候去呀？' } }] }
        }
        return { choices: [{ message: { content: '小猫一爪子拍下去真灵呀' } }] }
      },
    })
    const pilotContact = {
      name: PILOT_NAME,
      profile: {},
      learning: {
        messages: [
          { role: 'me', text: '你体检哪天去呀？', at: '2026-12-04T20:00:00+08:00' },
          { role: 'contact', text: '今天去体检了，明天不用去了', at: '2026-12-04T21:16:00+08:00' },
        ],
      },
    }
    const resA = await aiA.draft({
      contact: pilotContact,
      incoming: '分享[视频]',
      videoFrames: { frames: [SAMPLE_FRAME], mediaKind: 'video', videoComments: ['小猫拍掌太可爱了'] },
      now: nowDec05,
    })
    assert.equal(resA.ok, true)
    assert.equal(resA.text, '小猫一爪子拍下去真灵呀')
    assert.equal(resA.guardRegenerated, true)
    assert.ok(callsA <= 2)
    assert.ok(JSON.stringify(promptsA[1]).includes('护栏纠偏再生'))

    // 场景 B（v2.3.5）：两次均命中 E1 拦截 -> 不再静默跳过，回退安全兜底句发出并落
    // media_guard_fallback（含 fallbackText），且不重跑视觉分析（总生成调用 <= 2）
    let genCallsB = 0
    let analysisCallsB = 0
    const aiB = new AiService(storage, {
      memoryDir: path.join(dir, 'mem-b'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(String(bodyRaw))
        if (String(body.messages?.[0]?.content || '').includes('先理解一条抖音私信')) {
          analysisCallsB += 1
          return { choices: [{ message: { content: '【内容类型】搞笑日常。橘猫钻进了纸箱里。' } }] }
        }
        genCallsB += 1
        return { choices: [{ message: { content: genCallsB === 1 ? '我也刷到了这只猫' : '看愣了这反应好快' } }] }
      },
    })
    storage.update({ settings: { ...storage.get().settings, videoAnalysisFirst: true } })
    const resB = await aiB.draft({
      contact: { name: '小王', profile: {}, learning: { messages: [] } },
      incoming: '分享[视频]',
      videoFrames: { frames: [SAMPLE_FRAME], mediaKind: 'video', videoPageTitle: '橘猫钻纸箱' },
      now: nowDec05,
    })
    assert.equal(resB.ok, true)
    assert.notEqual(resB.skipped, true, '护栏耗尽不得静默丢弃 owed 回复')
    assert.ok(resB.text, '兜底句必须发出')
    assert.equal(resB.guardRegenerated, true)
    assert.equal(resB.guardFallbackUsed, true)
    assert.equal(analysisCallsB, 1, '再生不得重跑视觉分析')
    assert.equal(genCallsB, 2, '生成调用最多 2 次')
    assert.equal((storage.get().logs || []).some((l) => l.type === 'media_guard_regen_exhausted'), false, '兜底发出时不得落 exhausted')
    const exhaustedLog = (storage.get().logs || []).find((l) => l.type === 'media_guard_fallback')
    assert.ok(exhaustedLog)
    assert.equal(exhaustedLog.detail.firstRejectedText, '我也刷到了这只猫')
    assert.equal(exhaustedLog.detail.secondRejectedText, '看愣了这反应好快')
    assert.equal(exhaustedLog.detail.fallbackText, resB.text)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('8. automation.cjs：album 兜底采用、captureDiscoveryMediaFrames 轮询/重试/诊断日志与 structuredComments 指标保留', async () => {
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const logs = []
    const svc = new DouyinService({
      storage,
      emit: (evt) => { if (evt?.type === 'log' && evt.payload) logs.push(evt.payload) },
    })

    // 8a. structuredComments 赞数/置顶/作者标记不丢失
    const normStruct = normalizeStructuredComments([
      { text: '作者置顶解释一下原因', digg_count: 15, sec_uid: 'sec_a', stick_label: '置顶', is_author: 1, is_author_digged: 1 },
      { text: '原来如此懂了懂了', likeCount: 42, userId: 'u_2', isPinned: false, isAuthor: false, isAuthorLiked: true },
    ], 10)
    assert.equal(normStruct.length, 2)
    assert.equal(normStruct[0].diggCount, 15)
    assert.equal(normStruct[0].authorId, 'sec_a')
    assert.equal(normStruct[0].isTop, true)
    assert.equal(normStruct[0].isAuthor, true)
    assert.equal(normStruct[0].isAuthorDigged, true)
    assert.equal(normStruct[1].diggCount, 42)
    assert.equal(normStruct[1].isAuthorDigged, true)

    const ctx = normalizeCommentContext({ structuredComments: normStruct }, 10)
    assert.equal(ctx.videoComments.length, 2)
    assert.equal(ctx.structuredComments.length, 2)

    // 8b. captureLatestIncomingMedia 当 isVideo=true 但 frames 空、albumDataUrls 有图时兜底采用且标注来源
    const fakeWin = { isDestroyed: () => false, webContents: { executeJavaScript: async () => ({}) } }
    svc.selectConversation = async () => fakeWin
    svc.waitForEditor = async () => true
    svc.injectMessageCaptureHook = async () => true
    fakeWin.webContents.executeJavaScript = async () => ({
      found: true,
      role: 'contact',
      isVideo: true,
      shareUrl: 'https://www.douyin.com/video/770999888777',
      shareText: '分享[视频]',
      videoUrl: '',
      posterUrl: '',
      rect: { x: 10, y: 10, width: 200, height: 150 },
    })
    svc.readVideoCommentContext = async () => ({
      videoComments: ['图集第二张才是重点'],
      discoveryMedia: {
        frames: [],
        decoded: 0,
        albumDataUrls: [SAMPLE_FRAME, SAMPLE_FRAME],
        albumLabels: ['图集原图1（封面/起始，来源:aweme_images_data）', '图集原图2（共2张，来源:aweme_images_data）'],
        albumCount: 2,
        albumImageUrls: ['https://img.test/1.jpg', 'https://img.test/2.jpg'],
      },
    })
    const captured = await svc.captureLatestIncomingMedia('测试联系人', { mode: 'smart', maxFrames: 2, audio: false })
    assert.equal(captured.frames.length, 2, 'isVideo 分支不得再丢弃 albumDataUrls')
    assert.equal(captured.captureSource, 'aweme_images_data')
    assert.ok(captured.frameLabels[0].includes('aweme_images_data'))
    assert.equal(captured.mediaKind, 'album')

    // 8c. captureDiscoveryMediaFrames 轮询就绪 + seek 失败重试 + 失败也落 video_discovery_diag
    let playerPollCount = 0
    let seekCallCount = 0
    const mockDiscoveryWin = {
      isDestroyed: () => false,
      loadURL: async () => {},
      webContents: {
        getURL: () => 'https://www.douyin.com/video/770123456789',
        executeJavaScript: async (code) => {
          if (code.includes('discoveryPlayerInfo')) {
            playerPollCount += 1
            return playerPollCount === 1
              ? { hasVideo: false, playerFound: true, rectArea: 0, readyState: 0, duration: 0 }
              : { hasVideo: true, playerFound: true, rectArea: 12000, readyState: 4, duration: 15, rect: { x: 0, y: 0, width: 120, height: 100 } }
          }
          if (code.includes('discoverySeekTo')) {
            seekCallCount += 1
            return seekCallCount >= 2 // 第 1 次 seek 失败，重试后成功
          }
          if (code.includes('discoveryAlbumImages')) return { ok: false, urls: [] }
          if (code.includes('location.href')) return { title: '', description: '', author: '', apiComments: [], apiStructuredComments: [], comments: [], source: 'https://www.douyin.com/video/770123456789' }
          return ''
        },
        capturePage: async () => ({
          isEmpty: () => false,
          getSize: () => ({ width: 120, height: 100 }),
          resize: function () { return this },
          toJPEG: () => Buffer.from('jpegdata'),
        }),
      },
    }
    const diagRes = await svc.captureDiscoveryMediaFrames(mockDiscoveryWin, '770123456789', 1)
    assert.equal(diagRes.decoded, 1)
    assert.equal(diagRes.diag.attempts, 2)
    assert.equal(diagRes.diag.seekAttempts, 2)
    assert.equal(diagRes.diag.seekFailed, 1)
    assert.equal(diagRes.diag.seekSucceeded, 1)

    // 失败场景也必须写 video_discovery_diag
    delete svc.readVideoCommentContext
    svc.ensureDiscoveryWindow = () => ({
      isDestroyed: () => false,
      loadURL: async () => {},
      webContents: {
        getURL: () => 'https://www.douyin.com/video/770999000111',
        executeJavaScript: async (code) => {
          if (code.includes('discoveryPlayerInfo')) return { hasVideo: false, playerFound: false, rectArea: 0, readyState: 0, duration: 0 }
          if (code.includes('discoveryAlbumImages')) return { ok: false, urls: [] }
          if (code.includes('apiComments')) return { title: '', description: '', author: '', apiComments: [], apiStructuredComments: [], comments: [], source: 'https://www.douyin.com/video/770999000111' }
          return ''
        },
      },
    })
    svc.captureDiscoveryMediaFrames = async () => ({
      frames: [], labels: [], decoded: 0, albumDataUrls: [], albumLabels: [], albumCount: 0,
      diag: { playerFound: false, duration: 0, rectArea: 0, seekAttempts: 0, seekSucceeded: 0, seekFailed: 0, albumCount: 0, attempts: 3, reason: 'no_player_no_album' },
    })
    await svc.readVideoCommentContext({ shareUrl: 'https://www.douyin.com/video/770999000111' }, '无画面测试', { maxFrames: 2, commentLimit: 10, commentWaitMs: 10, commentScrolls: 1 })
    const allLogs = [...logs, ...(storage.get().logs || [])]
    const diagLog = allLogs.find((l) => l.type === 'video_discovery_diag' && l.detail?.name === '无画面测试')
    assert.ok(diagLog, '捕获失败时也必须落 video_discovery_diag 诊断日志')
    assert.equal(diagLog.detail.ok, false)
    assert.equal(diagLog.detail.retried, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
