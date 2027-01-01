// v2.3.5 生产副本回归：2027-01-01 14:46 样本 recent 回复集下兜底句合格发出。
// 用法：node verify-v235.cjs（exit 0 = 全部通过）
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./tests/setup.cjs')
const { JsonStorage } = require('./electron/storage.cjs')
const {
  AiService,
  checkMediaReplyGuardrails,
  pickMediaGuardFallbackText,
  providerCooldowns,
} = require('./electron/ai-service.cjs')

const HYDROGEN = { name: '氢主写', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const SAMPLE_FRAME = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
const RECENT = ['这游戏画面有点意思啊', '这画面突然就空了，有点意思']
const prefix4 = (t) => String(t || '').replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 4)

async function main() {
  let passed = 0
  const ok = (name, cond) => { assert.ok(cond, name); passed += 1; console.log(`PASS ${name}`) }

  // A. 纯选句：样本 recent 下兜底句过护栏、前4字不同
  const picked = pickMediaGuardFallbackText({ reason: 'media_near_duplicate_prefix4', recentReplies: RECENT })
  ok('A1 fallback picked', Boolean(picked.text))
  ok('A2 fallback passes guardrails', !checkMediaReplyGuardrails(picked.text, { recentReplies: RECENT }).blocked)
  ok('A3 fallback prefix4 differs from recent', RECENT.every((r) => prefix4(r) !== prefix4(picked.text)))

  // B. 完整 draft 样本：两稿 prefix4 命中 -> 兜底发出，gen=2，analysis=1
  providerCooldowns.clear()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v235-verify-'))
  try {
    const storage = new JsonStorage(dir)
    const contact = {
      name: '测试联系人B',
      profile: {},
      learning: { messages: [], facts: [], topicLog: [], mediaReplyHistory: RECENT.map((text) => ({ text })) },
    }
    storage.update({
      providers: [HYDROGEN],
      contacts: [contact],
      settings: { defaultReplyMode: 'economy', twoMessageChance: 0, videoAnalysisFirst: true },
    })
    let gen = 0
    let analysis = 0
    const drafts = ['这游戏画面突然就出来了，有点意思啊', '这画面突然就变了，有点意思啊']
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(String(bodyRaw))
        if (String(body.messages?.[0]?.content || '').includes('先理解一条抖音私信')) {
          analysis += 1
          return { choices: [{ message: { content: '【内容类型】游戏日常。画面里角色在移动。' } }] }
        }
        gen += 1
        return { choices: [{ message: { content: drafts[Math.min(gen - 1, drafts.length - 1)] } }] }
      },
    })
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
    ok('B1 draft ok and not skipped', res.ok === true && res.skipped !== true)
    ok('B2 fallback text sent', Boolean(res.text) && res.guardFallbackUsed === true)
    ok('B3 gen calls = 2', gen === 2)
    ok('B4 analysis calls = 1 (no re-analysis)', analysis === 1)
    ok('B5 sent prefix4 differs from recent', RECENT.every((r) => prefix4(r) !== prefix4(res.text)))
    const log = (storage.get().logs || []).find((l) => l.type === 'media_guard_fallback')
    ok('B6 fallback log with fallbackText', Boolean(log) && log.detail.fallbackText === res.text)
    ok('B7 first/second hit recorded', log.detail.firstHit === '这游戏画' && log.detail.secondHit === '这画面突')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }

  console.log(`verify-v235: ${passed}/${passed} passed`)
}

main().then(() => process.exit(0)).catch((err) => { console.error('verify-v235 FAILED:', err.message); process.exit(1) })
