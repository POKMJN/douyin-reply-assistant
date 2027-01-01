// 修复③：Emoji 场景触发指令、emojiSceneHint 分档、draft/spark 注入与绝对令清理单测（离线 $0）
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const {
  AiService,
  emojiGuidance,
  emojiSceneHint,
  buildSparkPrompt,
  buildCompanionPrompt,
  providerCooldowns,
} = require('../electron/ai-service.cjs')

const ROOT = path.resolve(__dirname, '..')
const PILOT_NAME = '测试联系人A'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-emoji-scene-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
  ]
}

test('1. emojiSceneHint 分档：mirror / light / isSpark / none', () => {
  assert.equal(emojiSceneHint({ incomingText: '今天的云好好看☁️' }), 'mirror')
  assert.equal(emojiSceneHint({ incomingText: '😂' }), 'mirror')
  assert.equal(emojiSceneHint({ incomingText: '分享[贴纸]' }), 'mirror')
  assert.equal(emojiSceneHint({ incomingText: '[贴纸]' }), 'mirror')
  assert.equal(emojiSceneHint({ incomingText: '早安呀' }), 'light')
  assert.equal(emojiSceneHint({ incomingText: '晚上好呀' }), 'light')
  assert.equal(emojiSceneHint({ incomingText: 'hi 在忙啥' }), 'light')
  assert.equal(emojiSceneHint({ incomingText: '哈哈哈你这个说法笑死我了' }), 'light')
  assert.equal(emojiSceneHint({ incomingText: '', isSpark: true }), 'light')
  assert.equal(emojiSceneHint({ incomingText: '分享[贴纸]', isSpark: true }), 'mirror')
  assert.equal(emojiSceneHint({ incomingText: '明天几点集合' }), 'none')
  assert.equal(emojiSceneHint({ incomingText: '那个文件我发你邮箱了' }), 'none')
})

test('2. emojiGuidance：true 分支为场景触发式且去掉劝阻，false 分支保持原样', () => {
  const allowText = emojiGuidance({ _allowEmoji: true })
  assert.ok(allowText.includes('应自然带上'), '允许分支须包含明确触发语义')
  assert.ok(allowText.includes('轻问候') && allowText.includes('中性场景不用硬加'))
  assert.equal(allowText.includes('不要为了凑表情'), false, '允许分支不得再包含劝阻语')

  const forbidText = emojiGuidance({ _allowEmoji: false })
  assert.equal(forbidText, '本次回复不要使用任何 emoji 或表情符号，保持纯文字自然聊天。')
  assert.equal(emojiGuidance(null), '本次回复不要使用任何 emoji 或表情符号，保持纯文字自然聊天。')
})

test('3. 源码与 prompt 组装：清除「纯文字聊天」，draft 在允许/镜像与严肃禁用场景正确注入或跳过 <emoji_scene_guidance>', async () => {
  const aiSource = fs.readFileSync(path.join(ROOT, 'electron', 'ai-service.cjs'), 'utf8')
  assert.equal(aiSource.includes('纯文字聊天'), false, 'ai-service.cjs 不得再包含绝对令「纯文字聊天」')
  assert.ok(aiSource.includes('绝对不输出方括号表情（如[捂脸]、[玫瑰]），不许成串堆 emoji。'))

  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-10T10:00:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({
      providers: makeProviders(),
      settings: { ...storage.get().settings, twoMessageChance: 0, topicWarmth: { enabled: true, pilotContacts: [PILOT_NAME] } },
    })

    const captured = { drafts: [], sparks: [] }
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        const sys = body.messages[0].content
        if (sys.includes('定时续火花')) {
          captured.sparks.push(sys)
          return {
            choices: [{ message: { content: '周末去公园拍照还顺便晒晒太阳呀😊' } }],
            usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
          }
        }
        captured.drafts.push(sys)
        const content = sys.includes('硬信号') ? '好，我不问了' : '今天这朵云确实好看呀☁️'
        return {
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
        }
      },
    })

    const pilotContact = {
      name: PILOT_NAME,
      profile: { personality: '喜欢拍照' },
      learning: {
        messages: [
          { role: 'me', text: '早上忙啥呢', at: new Date(now - 600000).toISOString() },
          { role: 'contact', text: '在外面溜达', at: new Date(now - 300000).toISOString() },
        ],
        facts: [
          { text: '喜欢周末去公园拍照', source_quote: '我周末常去公园拍照', at: new Date(now - 7200000).toISOString() },
        ],
      },
    }

    // mirror 场景（_allowEmoji=true）
    const rMirror = await ai.draft({ contact: pilotContact, incoming: '今天的云好好看☁️', now })
    assert.equal(rMirror.ok, true)
    assert.equal(captured.drafts.length, 1)
    const mirrorPrompt = captured.drafts[0]
    assert.ok(mirrorPrompt.includes('<emoji_scene_guidance>'), '允许 Emoji 时须注入 <emoji_scene_guidance>')
    assert.ok(mirrorPrompt.includes('对方本条带了表情/贴纸：本条回复句尾自然带 1 个 emoji 回应氛围（只带 1 个，不成串）。'))

    // 续火花路径（正常情绪）：保留试点 emojiBlock 并在其后追加 <emoji_scene_guidance>
    const rSpark = await ai.draftSparkTaskMessage({
      contact: {
        ...pilotContact,
        learning: {
          ...pilotContact.learning,
          messages: [
            { role: 'me', text: '周末拍照去了吗', at: new Date(now - 86400000).toISOString() },
            { role: 'contact', text: '刚从公园回来呀', at: new Date(now - 82800000).toISOString() },
          ],
        },
      },
      now: now + 60000,
    })
    assert.equal(rSpark.ok, true)
    assert.equal(captured.sparks.length, 1)
    const sparkPrompt = captured.sparks[0]
    assert.ok(sparkPrompt.includes('<pilot_emoji_rules>'))
    assert.ok(sparkPrompt.includes('<emoji_scene_guidance>'))
    assert.ok(sparkPrompt.indexOf('<pilot_emoji_rules>') < sparkPrompt.indexOf('<emoji_scene_guidance>'))

    // 严肃/硬信号场景（_allowEmoji=false）
    await ai.draft({ contact: pilotContact, incoming: '别问了，烦死了', now: now + 120000 })
    assert.equal(captured.drafts.length, 2)
    const seriousPrompt = captured.drafts[1]
    assert.equal(seriousPrompt.includes('<emoji_scene_guidance>'), false, '严肃/硬信号禁用 Emoji 时绝不注入 <emoji_scene_guidance>')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('4. buildSparkPrompt 与 buildCompanionPrompt 使用新口径且移除旧禁止句', () => {
  const newLine = '不要方括号表情，不要成串堆 emoji；轻松场景下句尾可自然带 1 个 emoji 点缀。'
  const sparkPrompt = buildSparkPrompt({ contact: { name: '小明', profile: {} }, contactMsgs: ['早安'], ownerMsgs: [] })
  assert.ok(sparkPrompt.includes(newLine))
  assert.equal(sparkPrompt.includes('不要成串 emoji。'), false)

  const companionPrompt = buildCompanionPrompt({ contact: { name: '小明', profile: {} }, contactMsgs: ['早安'], ownerMsgs: [] })
  assert.ok(companionPrompt.includes(newLine))
  assert.equal(companionPrompt.includes('不要堆砌 emoji。'), false)
})
