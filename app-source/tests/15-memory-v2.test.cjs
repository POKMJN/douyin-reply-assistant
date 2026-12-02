// 记忆升级 v2（四刀）逐刀全覆盖测试
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const {
  AiService,
  buildChatPrompt,
  providerCooldowns,
} = require('../electron/ai-service.cjs')
const {
  DAY_MS,
  FACT_TTL_MS,
  HARD_SIGNAL_CONFIG,
  RELATIONSHIP_TIER_THRESHOLDS,
  SLIDING_WINDOW_CONFIG,
  ContactMemoryStore,
  computeExpiresAt,
  isFactExpired,
  filterActiveFacts,
  formatMemoryPromptBlock,
  detectHardSignals,
  buildMemorySlidingWindow,
  validateAndFilterDeltaFacts,
  parsePiggybackResponse,
  detectFormatLeak,
  checkMemoryRecallGuard,
} = require('../electron/contact-memory.cjs')

const HYDROGEN = { name: '主模型', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const FLASH = { name: '备用模型', model: 'gemini-3.8-flash', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-memory-v2-'))
}

// ---------------- 第一刀：记忆生命周期与分类过期（TTL + 迁移） ----------------

test('第一刀：TTL 计算与到期切除（过期事实零 token 不进 prompt，identity/taboo 永不过期）', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-01T12:00:00.000Z').getTime()
    assert.equal(FACT_TTL_MS.need_or_intent, 30 * DAY_MS)
    assert.equal(FACT_TTL_MS.preference, 180 * DAY_MS)
    assert.equal(FACT_TTL_MS.history_event, 180 * DAY_MS)
    assert.equal(FACT_TTL_MS.identity, null)
    assert.equal(FACT_TTL_MS.taboo, null)
    assert.equal(computeExpiresAt('identity', now), null)
    assert.equal(computeExpiresAt('taboo', now), null)

    const contact = { id: 'ttl1', name: '阿明', profile: {}, learning: {
      messages: [],
      facts: [
        { text: '想去云南旅游', category: 'need_or_intent', at: new Date(now - 31 * DAY_MS).toISOString() },
        { text: '在杭州做前端开发', category: 'identity', at: new Date(now - 400 * DAY_MS).toISOString() },
      ],
    } }
    const storage = createMemoryStorage({ providers: [HYDROGEN], contacts: [contact] })
    storage.filePath = path.join(dir, 'state.json')

    let capturedSystem = ''
    const ai = new AiService(storage, {
      transport: async (_url, _opts, body) => {
        capturedSystem = String(JSON.parse(String(body)).messages?.[0]?.content || '')
        return { choices: [{ message: { content: '杭州最近冷了不少吧' } }] }
      },
    })

    ai.memory.write(contact, {
      facts: [
        { text: '最近想换机械键盘', category: 'need_or_intent', at: new Date(now - 35 * DAY_MS).toISOString() },
        { text: '喜欢吃辣火锅', category: 'preference', at: new Date(now - 185 * DAY_MS).toISOString() },
        { text: '去年去过成都出差', category: 'history_event', at: new Date(now - 190 * DAY_MS).toISOString() },
        { text: '最近迷上露营装备', category: 'need_or_intent', at: new Date(now - 10 * DAY_MS).toISOString() },
        { text: '称呼：明哥', category: 'identity', at: new Date(now - 400 * DAY_MS).toISOString() },
        { text: '对花生严重过敏', category: 'taboo', at: new Date(now - 400 * DAY_MS).toISOString() },
      ],
    }, { now })

    const mem = ai.getContactMemory(contact, { now })
    const block = formatMemoryPromptBlock(mem, { now })
    assert.ok(!block.includes('机械键盘'), '过期 need_or_intent（35天）不得进记忆块')
    assert.ok(!block.includes('辣火锅'), '过期 preference（185天）不得进记忆块')
    assert.ok(!block.includes('成都出差'), '过期 history_event（190天）不得进记忆块')
    assert.ok(block.includes('露营装备'), '未过期 need_or_intent（10天）应保留')
    assert.ok(block.includes('明哥'), 'identity 永不过期')
    assert.ok(block.includes('花生严重过敏'), 'taboo 永不过期')

    await ai.draft({ contact, incoming: '今天风好大', now })
    assert.ok(!capturedSystem.includes('机械键盘'), '过期记忆绝对不能进入 prompt')
    assert.ok(!capturedSystem.includes('辣火锅'), '过期偏好绝对不能进入 prompt')
    assert.ok(!capturedSystem.includes('云南旅游'), 'learning.facts 中过期条目同样切除')
    assert.ok(capturedSystem.includes('花生严重过敏'), 'taboo 应进入 prompt')
    assert.ok(capturedSystem.includes('杭州做前端开发'), 'identity 应进入 prompt')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('第一刀：存量缺 category 或时间戳事实的迁移口径覆盖', () => {
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-01T12:00:00.000Z').getTime()
    const store = new ContactMemoryStore({ memoryDir: dir })
    const filePath = store.filePathFor('老友')
    fs.mkdirSync(dir, { recursive: true })
    // 写入缺少 category / expires_at / at 的存量旧格式 JSON
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      contactName: '老友',
      updatedAt: new Date(now - 10 * DAY_MS).toISOString(),
      mentionedEvents: [
        { text: '半年前去过西安旅游', at: new Date(now - 200 * DAY_MS).toISOString() },
        { text: '没有时间戳的老事件' },
      ],
      preferences: [
        { text: '忌口不吃香菜' },
        { text: '喜欢喝乌龙茶' },
      ],
    }), 'utf8')

    const read = store.read('老友', { now })
    // 200天前的存量事件按 history_event(180天) 迁移后已到期被切除
    assert.ok(!read.mentionedEvents.some((e) => e.text.includes('西安')), '超180天缺category的旧事件迁移后应判定过期切除')
    const noTsEvent = read.mentionedEvents.find((e) => e.text.includes('没有时间戳'))
    assert.ok(noTsEvent, '缺时间戳存量事实按 updatedAt 回退，不误删')
    assert.equal(noTsEvent.category, 'history_event')
    assert.equal(noTsEvent.expires_at, computeExpiresAt('history_event', noTsEvent.at))

    const tabooPref = read.preferences.find((p) => p.text.includes('香菜'))
    assert.equal(tabooPref.category, 'taboo')
    assert.equal(tabooPref.expires_at, null, '忌口类迁移为 taboo 永不过期')

    const teaPref = read.preferences.find((p) => p.text.includes('乌龙茶'))
    assert.equal(teaPref.category, 'preference')
    assert.ok(teaPref.expires_at, '偏好类迁移为 preference 并计算出 180 天 expires_at')

    // 纯无特征通用事实绝不误标为永不过期的 identity
    const active = filterActiveFacts([{ text: '对方以前买过相机' }], now)
    assert.equal(active[0].category, 'history_event')
    assert.equal(isFactExpired({ text: 'x', category: 'need_or_intent', at: new Date(now - 31 * DAY_MS).toISOString() }, now), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------- 第二刀：硬信号、情绪状态、熔断与人工解除 ----------------

test('第二刀：三类代码硬信号（连发追问 / 长度骤降 / 负向词）命中即强制关玩笑、零表情', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-01T12:00:00.000Z').getTime()
    assert.equal(HARD_SIGNAL_CONFIG.rapidFollowupMinCount, 3)
    assert.equal(HARD_SIGNAL_CONFIG.lengthDropMaxCurrentChars, 4)

    // 用例 1：短时间连发追问（3 分钟内 3 条）
    const contactBurst = {
      id: 'hs1',
      name: '连发君',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '在吗', at: new Date(now - 90 * 1000).toISOString() },
          { role: 'contact', text: '怎么不说话了', at: new Date(now - 30 * 1000).toISOString() },
        ],
      },
    }
    const burstSignal = detectHardSignals({ incoming: '到底回不回呀？', learning: contactBurst.learning, now })
    assert.equal(burstSignal.rapidFollowup, true)
    assert.equal(burstSignal.hit, true)

    // 用例 2：单条消息长度骤降（历史平均 >=15 字，突然回 "哦"）
    const contactDrop = {
      id: 'hs2',
      name: '骤降君',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '今天公司项目一直改需求真的把我整个人都搞崩溃了' },
          { role: 'me', text: '辛苦了，晚上早点歇' },
          { role: 'contact', text: '周末本来约了朋友去看展结果又要临时上线加班' },
          { role: 'me', text: '这确实挺折腾的' },
          { role: 'contact', text: '昨晚弄到两点多才睡着，早上七点又被电话叫醒了' },
        ],
      },
    }
    const dropSignal = detectHardSignals({ incoming: '哦', learning: contactDrop.learning, now })
    assert.equal(dropSignal.lengthDrop, true)
    assert.equal(dropSignal.hit, true)

    // 用例 3：负向词命中
    const negSignal = detectHardSignals({ incoming: '别烦我，真无语', now })
    assert.equal(negSignal.negativeWord, true)
    assert.equal(negSignal.hit, true)

    // 端到端验证：命中硬信号时 prompt 注入禁玩笑禁表情、关双消息、出站剥除表情且拦截玩笑
    const storage = createMemoryStorage({ providers: [HYDROGEN], contacts: [contactBurst, contactDrop] })
    storage.filePath = path.join(dir, 'state.json')
    storage.update({ settings: { ...storage.get().settings, twoMessageChance: 1 } })

    const capturedPrompts = []
    let callCount = 0
    const ai = new AiService(storage, {
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        capturedPrompts.push(String(parsed.messages?.[0]?.content || ''))
        callCount += 1
        // 即使模型尝试附带表情，生成路径也会强制剔除 emoji
        return { choices: [{ message: { content: '抱歉刚刚在忙，现在处理好啦😊' } }] }
      },
    })

    const res1 = await ai.draft({ contact: contactBurst, incoming: '到底回不回呀？', now })
    assert.equal(res1.ok, true)
    assert.equal(res1.text2, '', '命中硬信号不追发双消息')
    assert.ok(!/\p{Extended_Pictographic}/u.test(res1.text), '出站不得包含任何 emoji')
    assert.ok(capturedPrompts[0].includes('严禁开玩笑'), 'prompt 必须注入关玩笑硬护栏')
    assert.ok(capturedPrompts[0].includes('不要使用任何 emoji'), 'prompt 必须注入零表情指令')

    // 验证直接调用 buildChatPrompt 也能生效
    const directPrompt = buildChatPrompt(contactDrop, '哦', [], { now })
    assert.ok(directPrompt.includes('严禁开玩笑'))
    assert.ok(directPrompt.includes('不要使用任何 emoji'))

    // 负向词端到端命中测试（回复若仍带笑声会触发改写或剥离）
    const resNeg = await ai.draft({ contact: { id: 'hs3', name: '负向君', profile: {}, learning: { messages: [] } }, incoming: '别烦我，真无语', now })
    assert.equal(resNeg.ok, true)
    assert.ok(!/\p{Extended_Pictographic}/u.test(resNeg.text))
    assert.ok(!/(?:哈哈哈|笑死|嘻嘻)/.test(resNeg.text))
    assert.equal(callCount >= 3, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('第二刀：熔断触发（两次 upset@3 / 单次 boundary_risk>=2 / 红线词）与 24h 不自动解＋人工解除', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const t0 = new Date('2026-12-01T10:00:00.000Z').getTime()

    // 1) 连续两次 upset@3 触发熔断
    const c1 = { id: 'eb1', name: '暴躁甲', profile: {}, learning: { messages: [] } }
    const storage1 = createMemoryStorage({
      providers: [HYDROGEN],
      contacts: [c1],
      pendingDrafts: [{ id: 101, at: new Date(t0).toISOString(), name: '暴躁甲', text: '旧草稿', status: 'pending' }],
    })
    storage1.filePath = path.join(dir, 's1.json')
    let turn1 = 0
    const ai1 = new AiService(storage1, {
      transport: async () => {
        turn1 += 1
        // 故意在 delta 中夹带伪造 updated_at，验证只能由代码写
        return {
          choices: [{
            message: {
              content: `先别急，我看看怎么回事\n<memory_delta>{"emotion":{"state":"upset","intensity":3,"updated_at":"1999-01-01T00:00:00.000Z"}}</memory_delta>`,
            },
          }],
        }
      },
    })

    const r1 = await ai1.draft({ contact: c1, incoming: '你们这办事效率真慢', now: t0 })
    assert.equal(r1.ok, true)
    assert.equal(r1.text, '先别急，我看看怎么回事')
    let m1 = ai1.getContactMemory(c1, { now: t0 })
    assert.equal(m1.emotion.state, 'upset')
    assert.equal(m1.emotion.intensity, 3)
    assert.equal(m1.emotion.updated_at, new Date(t0).toISOString(), 'updated_at 只能由代码写入')
    assert.equal(m1.emotionBreaker.active, false, '第一次 upset@3 尚未触发熔断')

    // 第二次 upset@3
    const t1 = t0 + 10 * 60 * 1000
    const r2 = await ai1.draft({ contact: c1, incoming: '说了半天还是没弄好', now: t1 })
    assert.equal(r2.rejected, true)
    assert.equal(r2.blockedReason, 'contact_emotion_breaker', '第二次 upset@3 立即触发熔断并禁发')
    m1 = ai1.getContactMemory(c1, { now: t1 })
    assert.equal(m1.emotionBreaker.active, true)
    assert.ok(storage1.get().automation.aiDisabledContacts.includes('暴躁甲'), '停该联系人自动发送')
    assert.equal(storage1.get().contacts[0].profile.handoff, true, '转人工标记已写')
    assert.equal(storage1.get().pendingDrafts[0].status, 'frozen', '已有草稿已被冻结')

    // 推进时钟超过 24 小时：情绪自动回落 neutral，但熔断锁绝不自动解除！
    const t25h = t1 + 25 * 3600 * 1000
    const after25h = ai1.getContactMemory(c1, { now: t25h })
    assert.equal(after25h.emotion.state, 'neutral', '24h 无更新情绪自动回落 neutral')
    assert.equal(after25h.emotion.intensity, 1)
    assert.equal(after25h.emotionBreaker.active, true, '情绪回落 neutral 后熔断锁必须仍在')
    assert.equal(storage1.get().pendingDrafts[0].status, 'frozen', '24h 后草稿依然冻结')

    const blockedAfter25h = await ai1.draft({ contact: c1, incoming: '在吗', now: t25h })
    assert.equal(blockedAfter25h.rejected, true)
    assert.equal(blockedAfter25h.blockedReason, 'contact_emotion_breaker')

    // 人工解除后恢复
    const released = ai1.releaseEmotionBreaker(c1, { operator: 'owner_manual', now: t25h + 60000 })
    assert.equal(released.emotionBreaker.active, false)
    assert.equal(released.emotionBreaker.releasedBy, 'owner_manual')
    assert.ok(!storage1.get().automation.aiDisabledContacts.includes('暴躁甲'), '人工解除后移出停用列表')
    assert.equal(storage1.get().pendingDrafts[0].status, 'pending', '人工解除后草稿恢复 pending')
    assert.equal(Boolean(storage1.get().contacts[0].profile.handoff), false)

    const rAfterRelease = await ai1.draft({ contact: c1, incoming: '刚才不好意思', now: t25h + 120000 })
    assert.equal(rAfterRelease.ok, true)
    assert.equal(rAfterRelease.rejected, undefined)
    assert.equal(turn1 >= 3, true)

    // 2) 单次 boundary_risk (intensity >= 2) 触发熔断
    const c2 = { id: 'eb2', name: '越界乙', profile: {}, learning: { messages: [] } }
    const storage2 = createMemoryStorage({ providers: [HYDROGEN], contacts: [c2] })
    storage2.filePath = path.join(dir, 's2.json')
    const ai2 = new AiService(storage2, {
      transport: async () => ({
        choices: [{ message: { content: '好的我注意\n<memory_delta>{"emotion":{"state":"boundary_risk","intensity":2}}</memory_delta>' } }],
      }),
    })
    const brRes = await ai2.draft({ contact: c2, incoming: '再发我就举报了', now: t0 })
    assert.equal(brRes.rejected, true)
    assert.equal(brRes.blockedReason, 'contact_emotion_breaker')
    assert.equal(ai2.getContactMemory(c2, { now: t0 }).emotionBreaker.active, true)

    // 3) 命中硬红线词直接触发熔断（无需调模型）
    const c3 = { id: 'eb3', name: '红线丙', profile: {}, learning: { messages: [] } }
    const storage3 = createMemoryStorage({ providers: [HYDROGEN], contacts: [c3] })
    storage3.filePath = path.join(dir, 's3.json')
    let modelCalled = false
    const ai3 = new AiService(storage3, {
      transport: async () => { modelCalled = true; return { choices: [{ message: { content: '好的' } }] } },
    })
    const rlRes = await ai3.draft({ contact: c3, incoming: '我要投诉报警维权，找真人客服！', now: t0 })
    assert.equal(rlRes.rejected, true)
    assert.equal(rlRes.blockedReason, 'contact_emotion_breaker')
    assert.equal(modelCalled, false, '命中硬红线词应在调用模型前直接熔断拦下')
    assert.equal(ai3.getContactMemory(c3, { now: t0 }).emotionBreaker.active, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

// ---------------- 第三刀：关系档位升级、vip 不自动升、30 天降档与锁定 ----------------

test('第三刀：观测信号升档、vip_customer 不自动升、30 天无互动降档、tier_locked 冻结升降', () => {
  const dir = makeTempDir()
  try {
    const store = new ContactMemoryStore({ memoryDir: dir })
    const day0 = new Date('2026-10-01T10:00:00.000Z').getTime()

    // 1) 信号达标自动升档：stranger -> acquaintance (3轮+2天) -> regular (10轮+5天)
    assert.equal(store.read('阿强', { now: day0 }).relationship_tier, 'stranger')
    for (let i = 0; i < 3; i += 1) {
      const ts = day0 + (i < 2 ? 0 : DAY_MS) + i * 60000
      store.recordTurn({ contact: '阿强', incoming: `今天天气不错${i}`, replyText: `是呀挺好的${i}`, now: ts })
    }
    assert.equal(store.read('阿强', { now: day0 + DAY_MS + 300000 }).relationship_tier, 'acquaintance', '3轮+2天应升为 acquaintance')

    for (let d = 2; d <= 5; d += 1) {
      for (let k = 0; k < 2; k += 1) {
        store.recordTurn({
          contact: '阿强',
          incoming: `第${d}天聊聊近况${k}`,
          replyText: `嗯嗯挺顺利的${k}`,
          now: day0 + d * DAY_MS + k * 60000,
        })
      }
    }
    const memRegular = store.read('阿强', { now: day0 + 5 * DAY_MS + 300000 })
    assert.equal(memRegular.relationship_tier, 'regular', '累计>=10轮且>=5天应升为 regular')

    // 2) vip_customer 永不靠聊天量自动升（无已确认 VIP 关系锚点，即使 65 轮 + 35 天也不自动升）
    for (let d = 6; d <= 36; d += 1) {
      store.recordTurn({
        contact: '阿强',
        incoming: `日常闲聊第${d}天`,
        replyText: `哈哈是的呀${d}`,
        now: day0 + d * DAY_MS,
      })
      store.recordTurn({
        contact: '阿强',
        incoming: `再聊一句${d}`,
        replyText: `好嘞没问题${d}`,
        now: day0 + d * DAY_MS + 30000,
      })
    }
    const memStillRegular = store.read('阿强', { now: day0 + 36 * DAY_MS + 60000 })
    assert.ok(memStillRegular.tierSignals.effectiveBidirectionalTurns >= RELATIONSHIP_TIER_THRESHOLDS.vip_customer.minTurns)
    assert.ok(memStillRegular.tierSignals.activeDays >= RELATIONSHIP_TIER_THRESHOLDS.vip_customer.minActiveDays)
    assert.equal(memStillRegular.relationship_tier, 'regular', '无已确认关系锚点时绝不自动升 vip_customer')

    // 极高门槛(>=60轮 & >=30天) + 已确认关系事实锚点双条件同时满足 -> 才可升 vip_customer
    store.recordTurn({
      contact: '阿强',
      incoming: '我是你们三年老客户了，一直长期合作',
      replyText: '感谢一直以来的支持呀',
      now: day0 + 36 * DAY_MS + 90000,
      delta: {
        relation_anchor: { text: '三年老客户长期合作', source_quote: '我是你们三年老客户了，一直长期合作' },
      },
    })
    assert.equal(store.read('阿强', { now: day0 + 36 * DAY_MS + 90000 }).relationship_tier, 'vip_customer', '双条件同时满足时升为 vip_customer')
    store.setRelationshipTier('阿强', 'regular', { now: day0 + 36 * DAY_MS + 100000 })

    // 人工标注可以升到 vip_customer
    store.setRelationshipTier('阿强', 'vip_customer', { now: day0 + 36 * DAY_MS + 120000 })
    assert.equal(store.read('阿强', { now: day0 + 36 * DAY_MS + 120000 }).relationship_tier, 'vip_customer')

    // 3) 30 天无双向互动自动降一档（不跌破 stranger；blocked 不自动变）
    const after31d = day0 + 67 * DAY_MS
    assert.equal(store.read('阿强', { now: after31d }).relationship_tier, 'regular', '30天无互动从 vip_customer 降一档到 regular')

    store.setRelationshipTier('新客', 'acquaintance', { now: day0 })
    store.update('新客', { tierSignals: { lastBidirectionalAt: new Date(day0).toISOString() } }, day0)
    assert.equal(store.read('新客', { now: day0 + 31 * DAY_MS }).relationship_tier, 'stranger')
    assert.equal(store.read('新客', { now: day0 + 90 * DAY_MS }).relationship_tier, 'stranger', '最低不跌破 stranger')

    store.setRelationshipTier('拉黑户', 'blocked', { now: day0 })
    store.update('拉黑户', { tierSignals: { lastBidirectionalAt: new Date(day0).toISOString() } }, day0)
    assert.equal(store.read('拉黑户', { now: day0 + 60 * DAY_MS }).relationship_tier, 'blocked', 'blocked 永不自动升降')

    // 4) tier_locked：锁定后自动升、自动降全部失效，解锁后恢复
    store.setRelationshipTier('锁定君', 'acquaintance', { lock: true, now: day0 })
    for (let d = 0; d < 6; d += 1) {
      for (let k = 0; k < 3; k += 1) {
        store.recordTurn({ contact: '锁定君', incoming: `消息${d}-${k}`, replyText: `回复${d}-${k}`, now: day0 + d * DAY_MS + k * 1000 })
      }
    }
    assert.equal(store.read('锁定君', { now: day0 + 6 * DAY_MS }).relationship_tier, 'acquaintance', 'tier_locked 时信号达标也不自动升档')
    assert.equal(store.read('锁定君', { now: day0 + 40 * DAY_MS }).relationship_tier, 'acquaintance', 'tier_locked 时超30天也不自动降档')
    store.lockRelationshipTier('锁定君', false, { now: day0 + 40 * DAY_MS })
    assert.equal(store.read('锁定君', { now: day0 + 40 * DAY_MS }).relationship_tier, 'stranger', '解锁后 30 天无互动规则恢复生效')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------- 第四刀：滑窗切批、Piggyback、溯源校验、推断拒绝与四道出站拦截 ----------------

test('第四刀：输入滑窗（K=10/2500字）与切批防攒错三条（静默10m / 新作品卡 / 12条上限 / 收尾+新开场）', () => {
  const base = new Date('2026-12-01T10:00:00.000Z').getTime()
  assert.equal(SLIDING_WINDOW_CONFIG.maxMessages, 10)
  assert.equal(SLIDING_WINDOW_CONFIG.maxChars, 2500)
  assert.equal(SLIDING_WINDOW_CONFIG.silenceSplitMs, 10 * 60 * 1000)
  assert.equal(SLIDING_WINDOW_CONFIG.batchMaxMessages, 12)

  // 1) 静默 >=10 分钟切批
  const silenceWin = buildMemorySlidingWindow([
    { role: 'contact', text: '旧消息1', at: new Date(base).toISOString() },
    { role: 'contact', text: '新消息2', at: new Date(base + 11 * 60 * 1000).toISOString() },
  ])
  assert.equal(silenceWin.batches.length, 2)
  assert.ok(silenceWin.splitReasons.includes('silence_10m'))
  assert.equal(silenceWin.windowMessages.length, 1)
  assert.equal(silenceWin.windowMessages[0].text, '新消息2')

  // 2) 新作品卡进来立即切批
  const cardWin = buildMemorySlidingWindow([
    { role: 'contact', text: '我平时爱吃辣' },
    { role: 'me', text: '我也爱吃' },
    { role: 'contact', text: '分享[视频]', isMediaCard: true },
  ])
  assert.equal(cardWin.batches.length, 2)
  assert.ok(cardWin.splitReasons.includes('new_media_card'))
  assert.equal(cardWin.windowMessages.length, 1)

  // 3) 单批 12 条封顶切批
  const msgs14 = Array.from({ length: 14 }, (_, i) => ({ role: 'contact', text: `第${i}句` }))
  const maxBatchWin = buildMemorySlidingWindow(msgs14)
  assert.equal(maxBatchWin.batches.length, 2)
  assert.equal(maxBatchWin.batches[0].length, 12)
  assert.ok(maxBatchWin.splitReasons.includes('batch_max_12'))
  assert.equal(maxBatchWin.windowMessages.length, 2)

  // 4) 收尾词 + 新开场词出现即切批
  const closeOpenWin = buildMemorySlidingWindow([
    { role: 'contact', text: '好啦不说了晚安' },
    { role: 'me', text: '晚安' },
    { role: 'contact', text: '早呀，今天周末有啥安排' },
  ])
  assert.equal(closeOpenWin.batches.length, 2)
  assert.ok(closeOpenWin.splitReasons.includes('closing_then_opening'))
  assert.equal(closeOpenWin.windowMessages.length, 1)

  // 5) 滑窗 2500 字上限封顶
  const longMsgs = Array.from({ length: 8 }, (_, i) => ({ role: 'contact', text: `第${i}条_${'字'.repeat(490)}` }))
  const capWin = buildMemorySlidingWindow(longMsgs)
  assert.ok(capWin.totalChars <= 2500)
  assert.ok(capWin.windowMessages.length <= 5)
})

test('第四刀：source_quote 逐字校验与推断事实拒绝（含“改 bug 好累”拒绝职业事实）', () => {
  const now = new Date('2026-12-01T12:00:00.000Z').getTime()
  const windowMessages = [
    { role: 'contact', text: '今天改 bug 好累啊，眼睛都酸了' },
    { role: 'contact', text: '我平时超喜欢喝冰美式，晚饭千万别放香菜' },
    { role: 'contact', text: '我是程序员，在杭州上班' },
  ]

  const { accepted, rejected } = validateAndFilterDeltaFacts([
    // 1. source_quote 在滑窗里找不到 -> 丢弃
    { category: 'preference', text: '喜欢打篮球', source_quote: '我每周都去打篮球' },
    // 2. 推断职业事实（原话只有“改 bug 好累”）-> 拒绝
    { category: 'identity', text: '职业：程序员', source_quote: '今天改 bug 好累啊' },
    { category: 'identity', text: '从事软件开发工作', source_quote: '改 bug 好累' },
    // 3. 含推测词 -> 拒绝
    { category: 'preference', text: '可能喜欢加班', source_quote: '今天改 bug 好累啊' },
    // 4. 逐字对得上且明确直说 -> 放行
    { category: 'preference', text: '喜欢喝冰美式', source_quote: '超喜欢喝冰美式' },
    { category: 'taboo', text: '不吃香菜', source_quote: '晚饭千万别放香菜' },
    { category: 'identity', text: '职业：程序员', source_quote: '我是程序员，在杭州上班' },
  ], windowMessages, now)

  assert.equal(accepted.length, 3)
  assert.ok(accepted.some((f) => f.text.includes('冰美式') && f.category === 'preference'))
  assert.ok(accepted.some((f) => f.text.includes('香菜') && f.category === 'taboo' && f.expires_at === null))
  assert.ok(accepted.some((f) => f.text.includes('程序员') && f.source_quote === '我是程序员，在杭州上班'))
  assert.ok(rejected.some((r) => r.reason === 'source_quote_mismatch'))
  assert.ok(rejected.some((r) => r.reason === 'inferred_fact_rejected'))

  // 独立测试只有「改 bug 好累」的滑窗：绝不允许任何职业事实入库
  const onlyBugWin = [{ role: 'contact', text: '改 bug 好累' }]
  const bugCheck = validateAndFilterDeltaFacts([
    { category: 'identity', text: '职业：程序员', source_quote: '改 bug 好累' },
    { category: 'identity', text: '工作：改 bug', source_quote: '改 bug 好累' },
  ], onlyBugWin, now)
  assert.equal(bugCheck.accepted.length, 0, '“改 bug 好累”不得生成任何职业/工作事实')
})

test('第四刀：Piggyback 零额外调用 + 解析失败只丢增量（坏 JSON 不阻塞主回复）', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-01T12:00:00.000Z').getTime()
    const contact = { id: 'pb1', name: '小张', profile: {}, learning: { messages: [] } }
    const storage = createMemoryStorage({ providers: [HYDROGEN], contacts: [contact] })
    storage.filePath = path.join(dir, 'state.json')

    let calls = 0
    let mode = 'good'
    const ai = new AiService(storage, {
      transport: async () => {
        calls += 1
        if (mode === 'good') {
          return {
            choices: [{
              message: {
                content: '赶紧歇会去买杯冰美式呀\n<memory_delta>{"facts":[{"category":"preference","text":"喜欢喝冰美式","source_quote":"我最喜欢喝冰美式了"},{"category":"identity","text":"职业：程序员","source_quote":"改 bug 好累"}],"emotion":{"state":"positive","intensity":2}}</memory_delta>',
              },
            }],
          }
        }
        return {
          choices: [{
            message: {
              content: '早点休息别熬夜呀\n<memory_delta>{"facts": [BROKEN JSON!!!',
            },
          }],
        }
      },
    })

    // 1) Piggyback 成功：只调用 1 次模型，同时产出回复并保存经校验的事实
    const res1 = await ai.draft({ contact, incoming: '改 bug 好累，我最喜欢喝冰美式了', now })
    assert.equal(calls, 1, 'Piggyback 必须零额外模型调用')
    assert.equal(res1.ok, true)
    assert.equal(res1.text, '赶紧歇会去买杯冰美式呀')
    const mem1 = ai.getContactMemory(contact, { now })
    assert.ok(mem1.facts.some((f) => f.text.includes('冰美式')), '逐字匹配事实应入库')
    assert.ok(!mem1.facts.some((f) => f.text.includes('程序员')), '推断职业事实应被拒绝')
    assert.equal(mem1.emotion.state, 'positive')

    // 2) 坏 JSON 增量：只丢本次 delta，主回复照常发出、记忆不写坏
    mode = 'bad_delta'
    const res2 = await ai.draft({ contact, incoming: '今天好困呀', now: now + 60000 })
    assert.equal(calls, 2)
    assert.equal(res2.ok, true)
    assert.equal(res2.text, '早点休息别熬夜呀', '坏 delta 绝不能阻塞主回复')
    const mem2 = ai.getContactMemory(contact, { now: now + 60000 })
    assert.ok(mem2.facts.some((f) => f.text.includes('冰美式')), '原有记忆完好无损')
    assert.ok(storage.get().logs.some((l) => l.type === 'ai_memory_delta_dropped'), '应记录 delta 丢弃日志')

    // 验证截断 JSON envelope 形态也能救回主回复
    const salvaged = parsePiggybackResponse('{"reply": "先吃点东西呀", "memory_delta": {"facts": [')
    assert.equal(salvaged.replyText, '先吃点东西呀')
    assert.equal(salvaged.delta, null)
    assert.ok(salvaged.deltaError)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('第四刀：发送前召回拦截 + 格式泄露拦截 + 高风险状态（熔断 / blocked）禁发', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const now = new Date('2026-12-01T12:00:00.000Z').getTime()
    const contact = { id: 'og1', name: '小琳', profile: {}, learning: { messages: [] } }
    const storage = createMemoryStorage({ providers: [HYDROGEN], contacts: [contact] })
    storage.filePath = path.join(dir, 'state.json')

    let nextOutput = ''
    let callCount = 0
    const ai = new AiService(storage, {
      transport: async () => {
        callCount += 1
        return { choices: [{ message: { content: nextOutput } }] }
      },
    })

    ai.memory.write(contact, {
      preferences: [{ text: '喜欢喝乌龙茶', category: 'preference', at: new Date(now - 2 * DAY_MS).toISOString() }],
    }, { now })

    // 1) 召回拦截：命中触发词 + 记忆库查无对应记录 -> 拦截
    nextOutput = '上次你说想去三亚潜水呢'
    const recallBlocked = await ai.draft({ contact, incoming: '周末干嘛去', now })
    assert.equal(recallBlocked.rejected, true)
    assert.equal(recallBlocked.rejectedReason, 'ungrounded_memory_recall')
    assert.equal(recallBlocked.text, '')
    assert.ok(storage.get().logs.some((l) => l.type === 'ai_reply_rejected' && l.detail?.reason === 'ungrounded_memory_recall'))

    // 2) 召回放行：命中触发词 + 记忆库查有对应有效记录 -> 放行
    nextOutput = '之前说过喜欢喝乌龙茶对吧'
    const recallAllowed = await ai.draft({ contact, incoming: '今天喝啥好', now: now + 60000 })
    assert.equal(recallAllowed.ok, true)
    assert.equal(recallAllowed.rejected, undefined)
    assert.equal(recallAllowed.text, '之前说过喜欢喝乌龙茶对吧')

    // 3) 格式泄露拦截：出现内部键名 / 残缺 JSON -> 拦截
    nextOutput = '没问题呀，你的 relationship_tier 已经更新了'
    const leak1 = await ai.draft({ contact, incoming: '好嘞', now: now + 120000 })
    assert.equal(leak1.rejected, true)
    assert.equal(leak1.rejectedReason, 'format_leak')
    assert.equal(leak1.text, '')

    nextOutput = '好的呢 {"source_quote": "在吗"}'
    const leak2 = await ai.draft({ contact, incoming: '在吗', now: now + 180000 })
    assert.equal(leak2.rejected, true)
    assert.equal(leak2.rejectedReason, 'format_leak')

    assert.equal(detectFormatLeak('你好 <memory_delta> 残片').leaked, true)
    assert.equal(checkMemoryRecallGuard('咱俩之前聊过火星吗', null, {}, now).blocked, true)

    // 4) 高风险状态禁发：blocked 档位禁发（不调模型）
    const callsBeforeBlocked = callCount
    ai.setRelationshipTier(contact, 'blocked', { now: now + 240000 })
    nextOutput = '你好呀'
    const blockedTierRes = await ai.draft({ contact, incoming: '在吗', now: now + 240000 })
    assert.equal(blockedTierRes.rejected, true)
    assert.equal(blockedTierRes.blockedReason, 'blocked_tier')
    assert.equal(callCount, callsBeforeBlocked, 'blocked 状态禁发不应调用模型')
    await assert.rejects(() => ai.draftSparkMessage({ contact, now: now + 240000 }), /高风险状态/)
    await assert.rejects(() => ai.draftCompanionMessage({ contact, now: now + 240000 }), /高风险状态/)

    // 5) 高风险状态禁发：熔断态禁发
    ai.setRelationshipTier(contact, 'regular', { now: now + 300000 })
    ai.memory.update(contact, { emotionBreaker: { active: true, reason: 'manual_test', frozen: true } }, now + 300000)
    const breakerRes = await ai.draft({ contact, incoming: '在吗', now: now + 300000 })
    assert.equal(breakerRes.rejected, true)
    assert.equal(breakerRes.blockedReason, 'contact_emotion_breaker')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})
