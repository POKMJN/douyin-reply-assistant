// UI 底座 4a 与双模式骨架单元测试
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const {
  resolveEffectiveMode,
  deriveModeCapsule,
  capMediaFrames,
} = require('../electron/mode-resolver.cjs')
const {
  DAY_MS,
  DISMISS_MAX_ITEMS,
  computeHookKey,
  isHookDismissed,
  isContactInProactiveCooldown,
  sweepExpiredDismissedHooks,
  recordDismissedHook,
  markHookUsed,
} = require('../electron/hook-suppression.cjs')
const {
  captureInputState,
  resolveRestoredInputValue,
  restoreFocusIntoDom,
  summarizeDraftBadge,
  formatStaticTtlLabel,
} = require('../electron/ui-state-helpers.cjs')

const HYDROGEN = { name: '主模型', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const FLASH = { name: '备用模型', model: 'gemini-3.8-flash', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-ui4a-'))
}

// ---------------- 1. resolver 三级优先级 + 两套输出 + 纯文本/M0 路径 ----------------

test('resolver 三级优先级：预算 80/100 > 联系人 override > 档位默认 > 全局默认', () => {
  // 预算 80% 压过联系人 full override 与 regular 档位
  const b80 = resolveEffectiveMode({
    budgetLevel: 80,
    contactOverride: 'full',
    contactTier: 'regular',
    globalDefault: 'full',
  })
  assert.equal(b80.mode, 'economy')
  assert.equal(b80.source, 'budget')
  assert.equal(b80.tierCap, null)

  // 预算 100% 压过 override 且强制降格 M4 + 仅缓存
  const b100 = resolveEffectiveMode({
    budgetLevel: 100,
    contactOverride: 'full',
    contactTier: 'vip_customer',
    globalDefault: 'full',
  })
  assert.equal(b100.mode, 'economy')
  assert.equal(b100.source, 'budget')
  assert.equal(b100.tierCap, 'M4')
  assert.equal(b100.cacheOnly, true)

  // 联系人 override 压过档位默认
  const ovEco = resolveEffectiveMode({
    budgetLevel: 0,
    contactOverride: 'economy',
    contactTier: 'regular',
    globalDefault: 'full',
  })
  assert.equal(ovEco.mode, 'economy')
  assert.equal(ovEco.source, 'contact')

  const ovFull = resolveEffectiveMode({
    budgetLevel: 0,
    contactOverride: 'full',
    contactTier: 'stranger',
    globalDefault: 'economy',
  })
  assert.equal(ovFull.mode, 'full')
  assert.equal(ovFull.source, 'contact')

  // 档位默认压过全局默认（regular/vip_customer -> full；stranger/acquaintance -> economy）
  const tierRegular = resolveEffectiveMode({
    budgetLevel: 0,
    contactOverride: '',
    contactTier: 'regular',
    globalDefault: 'economy',
  })
  assert.equal(tierRegular.mode, 'full')
  assert.equal(tierRegular.source, 'global')
  assert.equal(tierRegular.resolvedBy, 'tier')

  const tierStranger = resolveEffectiveMode({
    budgetLevel: 0,
    contactOverride: '',
    contactTier: 'stranger',
    globalDefault: 'full',
  })
  assert.equal(tierStranger.mode, 'economy')
  assert.equal(tierStranger.source, 'global')
  assert.equal(tierStranger.resolvedBy, 'tier')

  // 无联系人档位时落回全局默认
  const fallbackFull = resolveEffectiveMode({
    budgetLevel: 0,
    contactOverride: '',
    contactTier: '',
    globalDefault: 'full',
  })
  assert.equal(fallbackFull.mode, 'full')
  assert.equal(fallbackFull.source, 'global')
  assert.equal(fallbackFull.resolvedBy, 'global')
})

test('resolver 经济与全面两套输出参数（imageCap / contextScale / proactiveEnabled）及头2尾2抽帧', () => {
  const eco = resolveEffectiveMode({ budgetLevel: 0, contactTier: 'stranger' })
  assert.equal(eco.imageCap, 4)
  assert.equal(eco.contextScale, 0.5)
  assert.equal(eco.anchorLimit, 1)
  assert.equal(eco.twoMessageEnabled, false)
  assert.equal(eco.proactiveEnabled, false)

  const full = resolveEffectiveMode({ budgetLevel: 0, contactTier: 'regular' })
  assert.equal(full.imageCap, 9)
  assert.equal(full.contextScale, 1)
  assert.equal(full.anchorLimit, 2)
  assert.equal(full.twoMessageEnabled, true)
  assert.equal(full.proactiveEnabled, true)

  const frames7 = ['1', '2', '3', '4', '5', '6', '7'].map((n) => `data:image/jpeg;base64,${n}`)
  assert.deepEqual(
    capMediaFrames(frames7, eco).map((u) => u.split(',')[1]),
    ['1', '2', '6', '7'],
    '经济模式 >4 张应取头 2 + 尾 2',
  )
  assert.equal(capMediaFrames(frames7, full).length, 7, '全面模式上限 9 张应保留全部 7 张')
})

test('纯文本与 M0 图文路径真实经过 resolver（日志留痕 + 抽帧 + 安全底线一致）', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const frames7 = ['1', '2', '3', '4', '5', '6', '7'].map((n) => `data:image/png;base64,AA==${n}`)
    const contactEco = { id: 'c1', name: '路人甲', profile: {}, learning: { messages: [] } }
    const contactFull = { id: 'c2', name: '熟客乙', profile: { modeOverride: 'full' }, learning: { messages: [] } }
    const storage = createMemoryStorage({
      providers: [HYDROGEN, FLASH],
      contacts: [contactEco, contactFull],
      settings: { defaultReplyMode: 'economy', twoMessageChance: 1, videoAnalysisFirst: false },
    })
    storage.filePath = path.join(dir, 'state.json')

    let seenFrameCounts = []
    const ai = new AiService(storage, {
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        const last = parsed.messages.at(-1)
        const imgCount = Array.isArray(last?.content) ? last.content.filter((p) => p.type === 'image_url').length : 0
        seenFrameCounts.push(imgCount)
        return { choices: [{ message: { content: seenFrameCounts.length === 1 ? '刚看到你发的啦' : '挺有意思的呀' } }] }
      },
    })

    // 纯文本经济模式：记录 effectiveMode=economy & 不追发第二条
    seenFrameCounts = []
    const textRes = await ai.draft({ contact: contactEco, incoming: '今天风真大' })
    assert.equal(textRes.effectiveMode, 'economy')
    assert.equal(textRes.text2, '')
    assert.equal(seenFrameCounts.length, 1, '经济模式应关闭双消息尾巴')
    const draftLog = storage.get().logs.find((l) => l.type === 'ai_draft')
    assert.equal(draftLog.detail.effectiveMode, 'economy')
    assert.equal(draftLog.detail.modeSource, 'global')

    // M0 图文：经济模式 7 图裁剪为 4 图，全面模式保留 7 图并允许双消息
    seenFrameCounts = []
    const m0Eco = await ai.draft({ contact: contactEco, incoming: '[图文]', videoFrames: { frames: frames7, mediaKind: 'image', captureSource: 'aweme_images_data' } })
    assert.equal(m0Eco.effectiveMode, 'economy')
    assert.equal(seenFrameCounts[0], 4)
    assert.equal(seenFrameCounts.length, 1)

    seenFrameCounts = []
    const m0Full = await ai.draft({ contact: contactFull, incoming: '[图文]', videoFrames: { frames: frames7, mediaKind: 'image', captureSource: 'aweme_images_data' } })
    assert.equal(m0Full.effectiveMode, 'full')
    assert.equal(m0Full.modeSource, 'contact')
    assert.equal(seenFrameCounts[0], 7)
    assert.equal(seenFrameCounts.length, 2, '全面模式应允许双消息尾巴')

    // 预算 100% 降格 M4 压过联系人 full override
    const m0Halt = await ai.draft({ contact: contactFull, incoming: '再聊聊', budgetLevel: 100 })
    assert.equal(m0Halt.effectiveMode, 'economy')
    assert.equal(m0Halt.modeSource, 'budget')
    assert.equal(m0Halt.tierCap, 'M4')

    // 安全底线两模式一致：即使 full override，熔断联系人仍硬拦截禁发
    ai.memory.write(contactFull, { emotionBreaker: { active: true, reason: 'manual_test', frozen: true } })
    const blocked = await ai.draft({ contact: contactFull, incoming: '在吗' })
    assert.equal(blocked.skipped, true)
    assert.equal(blocked.blockedReason, 'contact_emotion_breaker')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

// ---------------- 2. 抑制表写入与命中 ----------------

test('抑制表写入与命中：落盘结构、30天命中、换措辞同锚点命中、过期清理、7天冷却正交与连3次降频', () => {
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    const now = new Date('2026-12-01T10:00:00.000Z').getTime()

    // 忽略钩子 1：写入 state.json dismissedHooks
    const res1 = recordDismissedHook(storage.get(), {
      draftId: 'd1',
      contactName: '小张',
      hookCategory: 'pet',
      hookAnchor: '布偶猫！',
      hookText: '我家布偶猫昨天又把杯子打翻了',
    }, now)
    storage.update(res1.patch)

    const reloaded = new JsonStorage(dir).get()
    assert.equal(reloaded.dismissedHooks.length, 1)
    const entry = reloaded.dismissedHooks[0]
    assert.equal(entry.contactName, '小张')
    assert.equal(typeof entry.hookKey, 'string')
    assert.equal(entry.hookKey.length, 64)
    assert.equal(new Date(entry.expiresAt).getTime() - new Date(entry.dismissedAt).getTime(), 30 * DAY_MS)

    // 同 hookKey 30 天内命中 + 换措辞同锚点（去标点小写）命中
    assert.equal(isHookDismissed(reloaded.dismissedHooks, { hookKey: entry.hookKey }, now + 5 * DAY_MS).hit, true)
    assert.equal(
      isHookDismissed(reloaded.dismissedHooks, {
        contactName: '小张',
        hookCategory: 'PET',
        hookAnchor: '布偶猫',
        hookText: '换个说法问问他那只布偶猫最近还调皮吗',
      }, now + 10 * DAY_MS).hit,
      true,
      '换措辞同锚点应命中同一 hookKey',
    )

    // 过期（>=30 天）不命中且 sweep 清理
    assert.equal(isHookDismissed(reloaded.dismissedHooks, { hookKey: entry.hookKey }, now + 30 * DAY_MS + 1).hit, false)
    assert.equal(sweepExpiredDismissedHooks(reloaded.dismissedHooks, now + 30 * DAY_MS + 1).length, 0)

    // 7 天冷却与抑制正交：前 2 次忽略不触发全联系人冷却
    assert.equal(isContactInProactiveCooldown(reloaded.proactiveCooldowns, '小张', now).active, false)

    // 点「我已发出」：不写 dismissedHooks，触发同联系人 7 天冷却
    const usedRes = markHookUsed(storage.get(), { contactName: '老王', draftId: 'd2', now })
    storage.update(usedRes.patch)
    const afterUsed = storage.get()
    assert.equal(afterUsed.dismissedHooks.length, 1, '已发出不得写入 dismissedHooks')
    assert.equal(isContactInProactiveCooldown(afterUsed.proactiveCooldowns, '老王', now + DAY_MS).active, true)
    assert.equal(isContactInProactiveCooldown(afterUsed.proactiveCooldowns, '老王', now + 7 * DAY_MS + 1).active, false)

    // 连续忽略满 3 次自动附加 7 天降频冷却
    const res2 = recordDismissedHook(storage.get(), { contactName: '小张', hookCategory: 'food', hookAnchor: '火锅', hookText: '周末吃火锅' }, now + 1000)
    storage.update(res2.patch)
    assert.equal(res2.cooldownTriggered, false)
    const res3 = recordDismissedHook(storage.get(), { contactName: '小张', hookCategory: 'travel', hookAnchor: '云南', hookText: '下月去云南' }, now + 2000)
    storage.update(res3.patch)
    assert.equal(res3.cooldownTriggered, true)
    assert.equal(isContactInProactiveCooldown(storage.get().proactiveCooldowns, '小张', now + 3000).active, true)

    // FIFO 上限 500
    const many = Array.from({ length: 505 }, (_, i) => ({
      id: `id-${i}`,
      contactName: 'u',
      hookKey: computeHookKey({ contactName: 'u', hookCategory: 'c', hookAnchor: `a${i}` }),
      dismissedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 30 * DAY_MS).toISOString(),
    }))
    const capped = sweepExpiredDismissedHooks(many, now)
    assert.equal(capped.length, DISMISS_MAX_ITEMS)
    assert.equal(capped[0].id, 'id-5', '超过 500 条应 FIFO 淘汰最早条目')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------- 3. 模式胶囊状态推导 ----------------

test('模式胶囊状态推导：三种来源各一例 + 100% 降格文案', () => {
  const cGlobal = deriveModeCapsule({ budgetLevel: 0, globalDefault: 'economy' })
  assert.equal(cGlobal.source, 'global')
  assert.equal(cGlobal.text, '经济 · 全局默认')

  const cContact = deriveModeCapsule({ budgetLevel: 0, contactOverride: 'full', contactTier: 'stranger', globalDefault: 'economy' })
  assert.equal(cContact.source, 'contact')
  assert.equal(cContact.text, '全面 · 联系人')
  assert.equal(cContact.toneClass, 'is-mode-full')

  const cBudget80 = deriveModeCapsule({ budgetLevel: 80, contactOverride: 'full', globalDefault: 'full' })
  assert.equal(cBudget80.source, 'budget')
  assert.equal(cBudget80.text, '经济 · 预算强制')
  assert.equal(cBudget80.toneClass, 'is-budget-warn')

  const cBudget100 = deriveModeCapsule({ budgetLevel: 100, contactOverride: 'full', globalDefault: 'full' })
  assert.equal(cBudget100.source, 'budget')
  assert.equal(cBudget100.tierCap, 'M4')
  assert.equal(cBudget100.text, '经济 · 降格M4')
  assert.equal(cBudget100.toneClass, 'is-budget-halt')
})

// ---------------- 4. 输入草稿重绘恢复 + 静态 TTL / 角标 ----------------

test('输入草稿重绘恢复：手动输入与草稿编辑在结构重绘后保持文本、焦点目标与光标位置', () => {
  // 场景 A：某联系人手动输入框输入未发送文本后触发重绘
  const cap1 = captureInputState({
    activeKey: '#manual-text',
    selectionStart: 3,
    selectionEnd: 5,
    manualContact: '阿明',
    manualText: '晚上一起吃个饭吗',
    manualDrafts: {},
    draftEdits: {},
  })
  assert.equal(cap1.manualDrafts['阿明'], '晚上一起吃个饭吗')
  assert.deepEqual(cap1.focus, { key: '#manual-text', selectionStart: 3, selectionEnd: 5 })

  const restoredManualText = resolveRestoredInputValue({
    kind: 'manual',
    id: '阿明',
    persistedText: '',
    manualDrafts: cap1.manualDrafts,
  })
  assert.equal(restoredManualText, '晚上一起吃个饭吗')

  let focused = false
  let selRange = null
  const fakeManualDom = {
    value: restoredManualText,
    focus() { focused = true },
    setSelectionRange(s, e) { selRange = [s, e] },
  }
  const ok1 = restoreFocusIntoDom(cap1.focus, (sel) => (sel === '#manual-text' ? fakeManualDom : null))
  assert.equal(ok1, true)
  assert.equal(focused, true)
  assert.deepEqual(selRange, [3, 5])

  // 场景 B：草稿页编辑草稿文本后触发重绘
  const cap2 = captureInputState({
    activeKey: '[data-draft-text="9001"]',
    selectionStart: 2,
    selectionEnd: 2,
    draftInputs: { '9001': '改写后的搭话草稿文案' },
    draftEdits: {},
  })
  const restoredDraftText = resolveRestoredInputValue({
    kind: 'draft',
    id: '9001',
    persistedText: '旧草稿文案',
    draftEdits: cap2.draftEdits,
  })
  assert.equal(restoredDraftText, '改写后的搭话草稿文案')

  let draftFocused = false
  let draftSel = null
  const fakeDraftDom = {
    value: restoredDraftText,
    focus() { draftFocused = true },
    setSelectionRange(s, e) { draftSel = [s, e] },
  }
  assert.equal(restoreFocusIntoDom(cap2.focus, (sel) => (sel === '[data-draft-text="9001"]' ? fakeDraftDom : null)), true)
  assert.equal(draftFocused, true)
  assert.deepEqual(draftSel, [2, 2])

  // 静态 TTL 与导航角标辅助断言
  const now = new Date('2026-12-01T12:00:00.000Z').getTime()
  assert.equal(formatStaticTtlLabel({ category: 'identity', expires_at: null }, now).text, '长期保留')
  assert.equal(formatStaticTtlLabel({ category: 'need_or_intent', expires_at: new Date(now + 5 * 86400000).toISOString() }, now).text, '剩 5 天')
  assert.equal(formatStaticTtlLabel({ category: 'need_or_intent', expires_at: new Date(now + 12 * 3600000).toISOString() }, now).text, '剩 12 小时')
  assert.equal(formatStaticTtlLabel({ category: 'need_or_intent', expires_at: new Date(now + 1800000).toISOString() }, now).text, '即将到期')

  const badgeProactiveOnly = summarizeDraftBadge([{ id: 1, kind: 'proactive', hookText: 'x' }])
  assert.equal(badgeProactiveOnly.tone, 'warn')
  assert.equal(badgeProactiveOnly.title, '待发回复 0 条 · 待复制搭话 1 条')

  const badgeWithReply = summarizeDraftBadge([{ id: 1, kind: 'proactive', hookText: 'x' }, { id: 2, text: 'hi' }])
  assert.equal(badgeWithReply.tone, 'err')
  assert.equal(badgeWithReply.total, 2)
})
