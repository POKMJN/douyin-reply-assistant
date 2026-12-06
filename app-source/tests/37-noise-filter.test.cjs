'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const {
  filterIncomingMessageNoise,
  isUnseenMediaJudgmentReply,
  isNearDuplicateText,
  DraftDedupStore,
} = require('../electron/message-noise-filter.cjs')
const { DouyinService } = require('../electron/automation.cjs')
const { AiService } = require('../electron/ai-service.cjs')

function makeService({ transport, settings = {} } = {}) {
  const storage = createMemoryStorage({
    providers: [{ name: '主力', model: 'gemini-3.8-flash', baseUrl: 'https://mock.local/v1', capabilities: ['vision'] }],
    contacts: [],
    pendingDrafts: [],
    settings: {
      aiReplyDraftOnly: true,
      showAiModelLabel: false,
      twoMessageChance: 0,
      longTermMemory: false,
      ...settings,
    },
  })
  const ai = new AiService(storage, {
    transport: transport || (async () => ({ choices: [{ message: { content: '哈哈真的假的呀' } }] })),
  })
  const ds = new DouyinService({ storage, ai, partition: 'persist:test-noise', emit: () => {} })
  ds.selectConversation = async () => null
  ds.captureVisibleMessages = async () => []
  ds.captureLatestIncomingMessageIdentity = async () => null
  ds.captureLatestIncomingMedia = async () => ({ frames: [] })
  ds.captureLatestIncomingVideo = async () => ({ frames: [] })
  ds.isLastMessageFromMe = async () => false
  ds.sendMessage = async () => { throw new Error('草稿模式不应调用 sendMessage') }
  return { ds, storage, ai }
}

const makeCtx = (contacts) => ({
  contacts,
  canSend: () => true,
  settings: { showAiModelLabel: false, aiReplyDraftOnly: true, longTermMemory: false },
  today: '2026-12-06',
  factCandidates: [],
  topicCandidates: [],
  autoReplyOn: true,
  blacklist: new Set(),
  aiDisabledContacts: new Set(),
})

test('37.1 纯函数过滤 — 丢弃类：群聊入群通知、输入中提示、贴纸/表情占位、群聊碎片、未见视频', () => {
  // ① 群聊系统通知
  assert.deepEqual(filterIncomingMessageNoise({ text: '小明加入了群聊', isGroup: true }), { drop: true, reason: 'group_system_notice' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '张三邀请李四加入了群聊', isGroup: true }), { drop: true, reason: 'group_system_notice' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '群通知：请修改群名片', isGroup: true }), { drop: true, reason: 'group_system_notice' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '系统提示', role: 'system' }), { drop: true, reason: 'system_notice' })

  // ② 输入中提示
  assert.deepEqual(filterIncomingMessageNoise({ text: '正在' }), { drop: true, reason: 'typing_indicator' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '正在输入…' }), { drop: true, reason: 'typing_indicator' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '对方正在输入...' }), { drop: true, reason: 'typing_indicator' })

  // ③ 仅贴纸/表情/图片占位
  assert.deepEqual(filterIncomingMessageNoise({ text: '[早点睡]' }), { drop: true, reason: 'sticker_or_emoji_only' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '[表情]' }), { drop: true, reason: 'sticker_or_emoji_only' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '[动画表情][赞]' }), { drop: true, reason: 'sticker_or_emoji_only' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '😂😂👍' }), { drop: false, reason: '' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '😂😂👍', isGroup: true }), { drop: true, reason: 'sticker_or_emoji_only' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '[图片]' }), { drop: true, reason: 'sticker_or_emoji_only' })

  // ④ 群聊内无实义碎片（仅在群聊/噪声标记场景生效）
  assert.deepEqual(filterIncomingMessageNoise({ text: '快速', isGroup: true }), { drop: true, reason: 'group_fragment_noise' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '已读', contactName: '开黑群(6)' }), { drop: true, reason: 'group_fragment_noise' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '...', isGroup: true }), { drop: true, reason: 'group_fragment_noise' })

  // ⑤ 未见视频（media_text_fallback 无可用正文）
  assert.deepEqual(filterIncomingMessageNoise({ text: '[视频]', mediaTextFallback: true }), { drop: true, reason: 'unseen_media_fallback' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '分享[视频]', mediaCaptured: false }), { drop: true, reason: 'unseen_media_fallback' })
  assert.equal(isUnseenMediaJudgmentReply('这视频讲啥呀'), true)
  assert.equal(isUnseenMediaJudgmentReply('视频里这只猫好搞笑'), true)
  assert.equal(isUnseenMediaJudgmentReply('收到啦'), false)
})

test('37.2 纯函数过滤 — 放行类与边界：1:1 短招呼、正常群聊人话、正常视频分享有文本', () => {
  // 1:1 短招呼必须全部放行
  for (const text of ['在吗', '嗯', '嗨', '早', '好呀']) {
    assert.deepEqual(filterIncomingMessageNoise({ text, isGroup: false }), { drop: false, reason: '' }, `1:1 短招呼 "${text}" 不得误杀`)
  }
  // 1:1 非群聊下普通词不被群聊碎片规则误杀
  assert.deepEqual(filterIncomingMessageNoise({ text: '快速', isGroup: false }), { drop: false, reason: '' })
  // "正在吃饭" 不是输入中提示
  assert.deepEqual(filterIncomingMessageNoise({ text: '正在吃饭呢', isGroup: false }), { drop: false, reason: '' })

  // 正常群聊人话必须放行
  assert.deepEqual(filterIncomingMessageNoise({ text: '我也上不了，你们先排吧', isGroup: true }), { drop: false, reason: '' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '今晚八点一起开黑吗', contactName: '开黑群(6)' }), { drop: false, reason: '' })

  // 正常视频分享有文本必须放行
  assert.deepEqual(filterIncomingMessageNoise({ text: '[视频] 快看这个猫太逗了', mediaTextFallback: true }), { drop: false, reason: '' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '[视频]', allowMediaCardCapture: true }), { drop: false, reason: '' })
})

test('37.3 集成过滤：噪声不进模型、未见视频不猜内容、captureVisibleMessages 过滤系统/噪声行', async () => {
  let aiCalls = 0
  const { ds, storage } = makeService({
    transport: async () => {
      aiCalls += 1
      return { choices: [{ message: { content: '好的呀我马上来' } }] }
    },
  })

  // 验证 captureVisibleMessages 过滤入群通知与输入提示
  delete ds.captureVisibleMessages
  ds.driver = {
    kind: 'mock-noise',
    readMessages: async () => [
      { role: 'contact', text: '小明加入了群聊' },
      { role: 'contact', text: '正在输入...' },
      { role: 'contact', text: '[早点睡]' },
      { role: 'contact', text: '今晚八点打排位吗' },
    ],
  }
  const cleanMsgs = await ds.captureVisibleMessages({}, { name: '开黑群', isGroup: true })
  assert.deepEqual(cleanMsgs, [{ role: 'contact', text: '今晚八点打排位吗' }])

  // collectIncoming 对群聊系统通知、正在、贴纸、碎片直接丢弃
  const noiseContacts = [
    { id: 'c1', name: '开黑群(5)', preview: '小明加入了群聊', isGroup: true, fromMe: false, unread: true },
    { id: 'c2', name: '小李', preview: '正在', fromMe: false, unread: true },
    { id: 'c3', name: '小王', preview: '[早点睡]', fromMe: false, unread: true },
    { id: 'c4', name: '摸鱼群', preview: '快速', isGroup: true, fromMe: false, unread: true },
  ]
  for (const c of noiseContacts) ds.lastSeen.set(c.name, '基线旧消息')
  await ds.collectIncoming(noiseContacts, makeCtx(noiseContacts))
  assert.equal(ds.incomingQueueMap().size, 0, '噪声消息不得进入待处理队列')
  assert.equal(aiCalls, 0, '噪声消息不得触发 AI 调用')

  // 未捕获帧的纯 [视频]（media_text_fallback）跳过回复，绝不输出猜测视频内容的话
  const vidContact = { id: 'v1', name: '视频好友', preview: '[视频]', fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  ds.lastSeen.set('视频好友', '昨天聊了')
  await ds.collectIncoming([vidContact], makeCtx([vidContact]))
  assert.equal(ds.incomingQueueMap().size, 1, '视频消息先入队尝试媒体捕获')
  await ds.drainIncomingQueue(makeCtx([vidContact]))
  assert.equal(aiCalls, 0, '未捕获到画面且无文本的视频不得调用 AI 猜内容')
  assert.equal(storage.get().pendingDrafts.length, 0, '未见视频不得产出猜测草稿')
  assert.equal(ds.incomingQueueMap().size, 0, '未见视频跳过后应出队消费')

  // 正常视频分享有文本（如 "[视频] 下班一起吃烤肉"）应正常进入模型并产出草稿
  const vidTextContact = { id: 'v2', name: '烤肉好友', preview: '[视频] 下班一起吃烤肉', fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  ds.lastSeen.set('烤肉好友', '昨天聊了')
  await ds.collectIncoming([vidTextContact], makeCtx([vidTextContact]))
  assert.equal(ds.incomingQueueMap().size, 1, '带文本的视频分享应正常入队')
  await ds.drainIncomingQueue(makeCtx([vidTextContact]))
  assert.equal(aiCalls, 1, '带文本的视频分享应正常调用 AI')
  assert.equal(storage.get().pendingDrafts.length, 1, '带文本的视频分享应产出草稿')
})

test('37.4 跨轮询去重与 5 分钟内近重复抑制（同 key 只生成一次草稿，近重复跳过，超 5 分钟放行）', async () => {
  // 纯函数近重复验证
  assert.equal(isNearDuplicateText('扛米', '扛米！'), true)
  assert.equal(isNearDuplicateText('嗨', '嗨~'), true)
  assert.equal(isNearDuplicateText('在吗', '吃了吗'), false)

  const dedup = new DraftDedupStore({ windowMs: 5 * 60 * 1000 })
  const t0 = 1_700_000_000_000
  dedup.record({ contact: '张三', key: 'k1', incomingText: '扛米', draftText: '这是啥梗呀', now: t0 })
  assert.equal(dedup.hasKey('张三', 'k1', t0 + 10_000), true)
  assert.equal(dedup.isNearDuplicateIncoming('张三', '扛米！', t0 + 60_000).duplicate, true)
  assert.equal(dedup.isNearDuplicateIncoming('张三', '扛米！', t0 + 6 * 60_000).duplicate, false, '超过 5 分钟应解除近重复抑制')

  // DouyinService 跨轮询端到端去重验证
  let aiCalls = 0
  const { ds, storage } = makeService({
    transport: async () => {
      aiCalls += 1
      return { choices: [{ message: { content: '扛米是啥新梗呀哈哈' } }] }
    },
  })

  const c1 = { id: '张三', name: '张三', preview: '扛米', messageKey: 'key-kangmi-1', fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  ds.lastSeen.set('张三', '旧消息')
  await ds.collectIncoming([c1], makeCtx([c1]))
  await ds.drainIncomingQueue(makeCtx([c1]))
  assert.equal(aiCalls, 1)
  assert.equal(storage.get().pendingDrafts.length, 1)

  // 同一 contact+messageKey 再次进队（例如重启或 lastSeen 被重置的跨轮询场景）→ 只生成一次草稿
  ds.lastSeen.delete('张三')
  ds.enqueueIncoming({ name: '张三', key: ds.draftDedup.exportRecords()[0].key, preview: '扛米', enqueuedAt: Date.now() })
  await ds.drainIncomingQueue(makeCtx([c1]))
  assert.equal(aiCalls, 1, '同一 contact+messageKey 两次进队只能生成一次草稿')
  assert.equal(storage.get().pendingDrafts.length, 1)

  // 1 分钟内同联系人发近重复（不同 key，内容为 "扛米！"）→ 近重复抑制
  const c1Near = { id: '张三', name: '张三', preview: '扛米！', messageKey: 'key-kangmi-2', fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  await ds.collectIncoming([c1Near], makeCtx([c1Near]))
  await ds.drainIncomingQueue(makeCtx([c1Near]))
  assert.equal(aiCalls, 1, '5 分钟内近重复来信必须被抑制')
  assert.equal(storage.get().pendingDrafts.length, 1)
})

test('37.5 1:1 纯 emoji 放行、群聊纯 emoji 丢弃、括号贴纸 1:1 仍丢弃（单元 + 集成）', async () => {
  // 单元：1:1 纯 emoji 放行（isGroup:false、无标志、普通 contactName 三种写法）
  assert.deepEqual(filterIncomingMessageNoise({ text: '😂', isGroup: false }), { drop: false, reason: '' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '😂😂👍' }), { drop: false, reason: '' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '👍👍', contactName: '小美' }), { drop: false, reason: '' })

  // 单元：群聊纯 emoji 仍丢弃（isGroup:true、contactName:'开黑群(6)'）
  assert.deepEqual(filterIncomingMessageNoise({ text: '😂😂👍', isGroup: true }), { drop: true, reason: 'sticker_or_emoji_only' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '👍👍', contactName: '开黑群(6)' }), { drop: true, reason: 'sticker_or_emoji_only' })

  // 单元：括号贴纸 1:1 仍丢弃，锁定不扩大范围
  assert.deepEqual(filterIncomingMessageNoise({ text: '[早点睡]', isGroup: false }), { drop: true, reason: 'sticker_or_emoji_only' })
  assert.deepEqual(filterIncomingMessageNoise({ text: '[表情]', isGroup: false, contactName: '小美' }), { drop: true, reason: 'sticker_or_emoji_only' })

  // 集成：群聊联系人 preview '😂😂👍' 经 collectIncoming 后队列为空、AI 调用 0 次
  let aiCalls = 0
  const { ds, storage } = makeService({
    transport: async () => {
      aiCalls += 1
      return { choices: [{ message: { content: '哈哈怎么笑这么开心' } }] }
    },
  })

  const grpContact = { id: 'grp-emoji', name: '摸鱼群', preview: '😂😂👍', isGroup: true, fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  ds.lastSeen.set('摸鱼群', '旧消息')
  await ds.collectIncoming([grpContact], makeCtx([grpContact]))
  assert.equal(ds.incomingQueueMap().size, 0, '群聊纯 emoji 不得入队')
  assert.equal(aiCalls, 0, '群聊纯 emoji 不得触发 AI 调用')

  // 集成：1:1 联系人 preview '😂😂👍' 经 collectIncoming 入队、drain 后 AI 调用 1 次、产出草稿 1 条
  const dmContact = { id: 'dm-emoji', name: '小美', preview: '😂😂👍', isGroup: false, fromMe: false, unread: true, learning: { messages: [] }, turn: {} }
  ds.lastSeen.set('小美', '旧消息')
  await ds.collectIncoming([dmContact], makeCtx([dmContact]))
  assert.equal(ds.incomingQueueMap().size, 1, '1:1 纯 emoji 必须正常入队')
  await ds.drainIncomingQueue(makeCtx([dmContact]))
  assert.equal(aiCalls, 1, '1:1 纯 emoji 必须触发 1 次 AI 调用')
  assert.equal(storage.get().pendingDrafts.length, 1, '1:1 纯 emoji 必须产出 1 条草稿')
})
