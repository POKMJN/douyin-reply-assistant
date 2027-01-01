// v2.3.5 护栏耗尽兜底：再生 1 次仍被拦截时回退安全兜底句发出，绝不静默丢弃 owed 回复。
// 起因样本：2027-01-01 14:46 某联系人分享视频（信号充足），两稿先后命中
// media_near_duplicate_prefix4 后被 media_guard_regen_exhausted 静默跳过、没发。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const {
  AiService,
  checkMediaReplyGuardrails,
  MEDIA_GUARD_FALLBACKS,
  MEDIA_GUARD_PLAIN_FALLBACKS,
  pickMediaGuardFallbackText,
  providerCooldowns,
} = require('../electron/ai-service.cjs')

const HYDROGEN = { name: '氢主写', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const SAMPLE_FRAME = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v235-'))
}
function prefix4(text) {
  return String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 4)
}

// 通用 draft 夹具：transport 按序返回 drafts，统计生成/视觉分析调用数
function makeAi(dir, storage, drafts) {
  const counters = { gen: 0, analysis: 0 }
  const ai = new AiService(storage, {
    memoryDir: path.join(dir, 'mem'),
    transport: async (_u, _o, bodyRaw) => {
      const body = JSON.parse(String(bodyRaw))
      if (String(body.messages?.[0]?.content || '').includes('先理解一条抖音私信')) {
        counters.analysis += 1
        return { choices: [{ message: { content: '【内容类型】游戏日常。画面里角色在移动。' } }] }
      }
      counters.gen += 1
      const text = drafts[Math.min(counters.gen - 1, drafts.length - 1)]
      return { choices: [{ message: { content: text } }] }
    },
  })
  return { ai, counters }
}

test('1. 样本复现：两次 prefix4 命中 -> 兜底发出，生成调用=2，日志含 fallbackText', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const recent = ['这游戏画面有点意思啊', '这画面突然就空了，有点意思']
    const contact = {
      name: '测试联系人B',
      profile: {},
      learning: {
        messages: [],
        facts: [],
        topicLog: [],
        mediaReplyHistory: recent.map((text) => ({ text })),
      },
    }
    storage.update({
      providers: [HYDROGEN],
      contacts: [contact],
      settings: { defaultReplyMode: 'economy', twoMessageChance: 0, videoAnalysisFirst: true },
    })
    const { ai, counters } = makeAi(dir, storage, [
      '这游戏画面突然就出来了，有点意思啊',
      '这画面突然就变了，有点意思啊',
    ])
    const res = await ai.draft({
      contact: storage.get().contacts[0],
      incoming: '分享[视频]',
      videoFrames: {
        frames: [SAMPLE_FRAME, SAMPLE_FRAME],
        mediaKind: 'video',
        durationSec: 70.6,
        awemeId: '7708701845610409359',
        structuredComments: [
          { text: '这波操作确实有点东西啊', diggCount: 88, userId: 'u1' },
          { text: '画面突然切过去吓我一跳', diggCount: 42, userId: 'u2' },
          { text: '最后那一下太关键了呀', diggCount: 21, userId: 'u3' },
          { text: '这局打得是真稳啊', diggCount: 12, userId: 'u4' },
          { text: '看得我都紧张起来了', diggCount: 6, userId: 'u5' },
        ],
      },
      now: new Date('2027-01-01T14:46:21+08:00').getTime(),
    })
    assert.equal(res.ok, true)
    assert.notEqual(res.skipped, true, 'owed 回复不得被护栏耗尽静默丢弃')
    assert.ok(res.text, '兜底句必须发出')
    assert.equal(res.guardRegenerated, true)
    assert.equal(res.guardFallbackUsed, true)
    assert.equal(counters.gen, 2, '生成调用必须恰好 2 次（首稿+再生1次）')
    assert.equal(counters.analysis, 1, '再生不得重跑视觉分析')
    for (const prev of recent) {
      assert.notEqual(prefix4(res.text), prefix4(prev), `兜底句前4字不得与 recent「${prev}」相同`)
    }
    assert.equal(checkMediaReplyGuardrails(res.text, { recentReplies: recent }).blocked, false)
    const log = (storage.get().logs || []).find((l) => l.type === 'media_guard_fallback')
    assert.ok(log, '必须落 media_guard_fallback 审计日志')
    assert.equal((storage.get().logs || []).some((l) => l.type === 'media_guard_regen_exhausted'), false, '兜底发出时不得落 exhausted')
    assert.equal(log.detail.firstReason, 'media_near_duplicate_prefix4')
    assert.equal(log.detail.firstHit, '这游戏画')
    assert.equal(log.detail.secondReason, 'media_near_duplicate_prefix4')
    assert.equal(log.detail.secondHit, '这画面突')
    assert.equal(log.detail.fallbackText, res.text)
    assert.ok(MEDIA_GUARD_FALLBACKS.includes(res.text))
    assert.ok(Array.isArray(log.detail.candidateRejections))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. cliche 黑名单与 self-fabrication 耗尽同样兜底发出，不静默跳过', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const cases = [
      { name: '好友甲', drafts: ['看愣了这反应好快呀', '这操作笑死我了呀'], reason: 'media_cliche_blacklist' },
      { name: '好友乙', drafts: ['我也刷到了这只猫呀', '我刷到过这个视频呀'], reason: 'media_self_fabrication' },
    ]
    for (const c of cases) {
      const storage = new JsonStorage(path.join(dir, c.name))
      const contact = { name: c.name, profile: {}, learning: { messages: [], facts: [], topicLog: [], mediaReplyHistory: [] } }
      storage.update({
        providers: [HYDROGEN],
        contacts: [contact],
        settings: { defaultReplyMode: 'economy', twoMessageChance: 0, videoAnalysisFirst: true },
      })
      const { ai, counters } = makeAi(dir, storage, c.drafts)
      const res = await ai.draft({
        contact: storage.get().contacts[0],
        incoming: '分享[视频]',
        videoFrames: { frames: [SAMPLE_FRAME], mediaKind: 'video', videoComments: ['这猫动作也太灵活了'] },
        now: new Date('2027-01-01T15:00:00+08:00').getTime(),
      })
      assert.equal(res.ok, true, c.name)
      assert.notEqual(res.skipped, true, c.name)
      assert.ok(res.text, c.name)
      assert.equal(counters.gen, 2, c.name)
      const log = (storage.get().logs || []).find((l) => l.type === 'media_guard_fallback')
      assert.ok(log, c.name)
      assert.equal(log.detail.secondReason, c.reason, c.name)
      assert.equal(log.detail.fallbackText, res.text, c.name)
      // 兜底句本身不得含黑名单套话、不得声称刷到过
      assert.equal(checkMediaReplyGuardrails(res.text).blocked, false, c.name)
    }
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. 兜底池轮换不重复：台账持久化，连续选句互不相同', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: [HYDROGEN], contacts: [], settings: { twoMessageChance: 0 } })
    const ai = new AiService(storage, { memoryDir: path.join(dir, 'mem'), transport: async () => ({ choices: [{ message: { content: '嗯' } }] }) })
    const picks = []
    for (let i = 0; i < 6; i += 1) {
      const picked = ai.pickMediaGuardFallback('轮换好友', {
        reason: 'media_near_duplicate_prefix4',
        recentReplies: ['这游戏画面有点意思啊'],
        nowMs: new Date('2027-01-01T16:00:00+08:00').getTime() + i * 1000,
      })
      picks.push(picked.text)
    }
    assert.equal(new Set(picks).size, picks.length, `连续兜底不得重句：${picks.join(' / ')}`)
    const ledger = storage.get().mediaGuardFallbackLedger || []
    assert.equal(ledger.length, 6, '轮换台账必须落盘')
    assert.deepEqual(ledger.map((e) => e.text), picks)
    // 另一联系人独立轮换，不受本人台账影响
    const other = ai.pickMediaGuardFallback('另一好友', { reason: 'media_cliche_blacklist', recentReplies: [] })
    assert.ok(other.text)
    assert.equal((storage.get().mediaGuardFallbackLedger || []).length, 7)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('4. 池子全部被拦：返回 exhausted 无句可发，candidateRejections 可审计', () => {
  const picked = pickMediaGuardFallbackText({
    reason: 'media_near_duplicate_prefix4',
    recentReplies: MEDIA_GUARD_FALLBACKS.slice(0, 8),
    excludeTexts: [...MEDIA_GUARD_FALLBACKS],
    rotationSeed: 0,
    validateCandidate: () => ({ blocked: true, reason: 'test_block_all', hit: '' }),
  })
  assert.equal(picked.text, '')
  assert.equal(picked.exhausted, true)
  assert.ok(picked.candidateRejections.length >= MEDIA_GUARD_FALLBACKS.length)
})

test('5. metadata 类用中性收据池（不用没加载假话），timeline 用简短收住，素子池为子集', () => {
  const meta = pickMediaGuardFallbackText({
    reason: 'metadata_only_content_assertion',
    media: { videoPageTitle: '冰岛在抖音记录美好生活20261211', videoPageDescription: '' },
    recentReplies: [],
    rotationSeed: 0,
  })
  assert.equal(meta.poolKind, 'media_receipt')
  assert.ok(MEDIA_GUARD_FALLBACKS.includes(meta.text), `metadata 兜底应为收据句，实际：${meta.text}`)
  assert.equal(meta.text.includes('没加载'), false)

  const plain = pickMediaGuardFallbackText({ reason: 'media_cliche_blacklist', plain: true, recentReplies: [] })
  assert.equal(plain.poolKind, 'media_receipt_plain')
  assert.ok(MEDIA_GUARD_PLAIN_FALLBACKS.includes(plain.text))
  for (const text of MEDIA_GUARD_PLAIN_FALLBACKS) assert.ok(MEDIA_GUARD_FALLBACKS.includes(text))

  const tl = pickMediaGuardFallbackText({
    reason: 'timeline_guard_discarded',
    incoming: '分享[视频]',
    recentReplies: [],
    rotationSeed: 0,
  })
  assert.equal(tl.poolKind, 'timeline_closing')
  assert.ok(tl.text.length <= 10, `timeline 兜底应简短收住，实际：${tl.text}`)

  // 收据池每句前4字互不相同、本身过护栏、不含泛评价/时间词
  const prefixes = MEDIA_GUARD_FALLBACKS.map(prefix4)
  assert.equal(new Set(prefixes).size, prefixes.length)
  for (const text of MEDIA_GUARD_FALLBACKS) {
    assert.equal(checkMediaReplyGuardrails(text).blocked, false, `兜底句本身不得触发护栏：${text}`)
    assert.equal(/没加载|看过|刷到|视频|今天|明天|早上|晚上/.test(text), false, `收据句不得含假话/时间词：${text}`)
  }
})
