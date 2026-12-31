// v1.3.6 智谱兜底质量缺陷修复综合单测（全离线 mock，$0）
// 覆盖：退役素材+锚点复读统一守卫（自动回复/续火花/播报/伴聊/主动草稿/第二账号）、
//       思考标签残留清洗与空内容兜底、正常尖括号不误伤、关思考注入全路径（含 4.6v 与 excludeGlm）。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const {
  AiService,
  providerCooldowns,
  cleanGeneratedText,
  stripThinkingTags,
  hasThinkingTagLeak,
  buildRetiredAnchorIndex,
  isMaterialOrAnchorRetired,
  checkRetiredAndAnchorGuard,
} = require('../electron/ai-service.cjs')

const PILOT_NAME = '测试联系人A'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v136-'))
}

function makeZhipuProviders() {
  return [
    { name: 'zhipu-glm-4.7-flash', model: 'glm-4.7-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
    // v1.3.7 语义对齐：4.6v 是视觉模型须带 vision 能力标记，否则 analyzeMediaFrames 永不调用它，
    // 关思考注入的媒体路径覆盖名存实亡（此前靠续火花重试凑够调用数，智谱期记忆不落盘后不再重试）
    { name: 'zhipu-glm-4.6v-flash', model: 'glm-4.6v-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', capabilities: ['vision'] },
    { name: 'gemini-4-hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
    { name: 'gemini-3.8-flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
  ]
}

function makeRetiredHealthContact(name = PILOT_NAME) {
  return {
    name,
    profile: { relationship: '大学同学', personality: '喜欢看短剧' },
    topicWarmth: {
      pilotStartDate: '2026-12-08',
      dailySwitchDate: '2026-12-23',
      dailySwitchCount: 1,
      materialLedger: [
        {
          id: 'memory_fact:月4日去体检了',
          text: '月4日去体检了',
          sourceType: 'memory_fact',
          category: 'history_event',
          channel: 'reply',
          deliveredAt: '2026-12-17T03:07:10.568Z',
          caught: true,
          settledAt: '2026-12-17T03:11:06.401Z',
          settleReason: '',
        },
      ],
      resolvedMaterials: ['memory_fact:月4日去体检了'],
      resolvedEventSlots: ['health_checkup'],
      emojiOnlyTimestamps: [],
    },
    learning: {
      facts: [
        { at: '2026-12-04T09:00:00.000Z', text: '月4日去体检了', source_quote: '今天去体检了', category: 'history_event' },
        { at: '2026-12-22T16:33:34.342Z', text: '近期做过体检且结果正常', source_quote: '当然正常了' },
        { at: '2026-12-20T09:00:00.000Z', text: '平时爱看短剧', source_quote: '我平时爱看短剧' },
      ],
      topicLog: [
        { at: '2026-12-20T09:00:00.000Z', text: '月4日去体检了' },
        { at: '2026-12-21T09:00:00.000Z', text: '平时爱看短剧' },
      ],
      messages: [
        { role: 'contact', text: '今天去体检了', at: '2026-12-04T09:00:00.000Z' },
        { role: 'contact', text: '我平时爱看短剧', at: '2026-12-20T09:00:00.000Z' },
        { role: 'me', text: '早呀，对了你体检结果出来没呀', at: '2026-12-17T03:07:22.501Z' },
        { role: 'contact', text: '早都出来了呀', at: '2026-12-17T03:11:37.027Z' },
        { role: 'contact', text: '当然正常了', at: '2026-12-17T03:12:10.372Z' },
      ],
      sparkAnchorLedger: [],
    },
  }
}

test('1. 思考标签清洗：剥离 </think> 尾巴、<think> 整段、属性/大小写/reasoning/thought 变体，且不误伤正常尖括号', () => {
  // 样本 B 尾巴剥离
  const sampleB = '这装扮滑板也太离谱了吧。</think>'
  assert.equal(hasThinkingTagLeak(sampleB), true)
  const strippedB = stripThinkingTags(sampleB)
  assert.equal(strippedB.stripped, true)
  assert.equal(cleanGeneratedText(sampleB), '这装扮滑板也太离谱了吧。')
  assert.equal(hasThinkingTagLeak(cleanGeneratedText(sampleB)), false)

  // 整段与变体
  assert.equal(cleanGeneratedText('<think>内部推理过程</think>挺好看的'), '挺好看的')
  assert.equal(cleanGeneratedText('<THINK type="auto">思考一下</THINK>真不错'), '真不错')
  assert.equal(cleanGeneratedText('<thinking lang="zh">分析中</thinking>可以呀'), '可以呀')
  assert.equal(cleanGeneratedText('<reasoning>step 1\nstep 2</reasoning>没问题'), '没问题')
  assert.equal(cleanGeneratedText('<thought id="x">hmm</thought>好嘞'), '好嘞')
  assert.equal(cleanGeneratedText('<|begin_of_thought|>草稿<|end_of_thought|>晚点聊'), '晚点聊')
  assert.equal(cleanGeneratedText('真离谱</THINK >'), '真离谱')
  assert.equal(cleanGeneratedText('真离谱</reasoning>'), '真离谱')
  assert.equal(cleanGeneratedText('真离谱</think'), '真离谱')
  assert.equal(cleanGeneratedText('你好呀<think>没闭合的思考'), '你好呀')
  assert.equal(cleanGeneratedText('<think>纯思考无正文</think>'), '')
  assert.equal(cleanGeneratedText('</think>'), '')
  assert.equal(cleanGeneratedText('<think>只有思考没有结尾'), '')

  // 正常尖括号内容零误伤
  const benignSamples = [
    'a < b 且 c > d',
    '温度<37度，正常>就行',
    '送你个<3表情',
    '看《三体》挺上头',
    '表情 >_< 有点可爱',
    '<thinker>不是思考标签</thinker>',
    '预算<500元就能搞定',
  ]
  for (const s of benignSamples) {
    assert.equal(hasThinkingTagLeak(s), false, `不应误判正常尖括号为思考标签: ${s}`)
    assert.equal(cleanGeneratedText(s), s, `不应误伤正常尖括号文本: ${s}`)
  }
})

test('2. 退役索引与无 id 锚点文本检查：anchorIds 为空也必须被退役检查拦下', () => {
  const now = Date.parse('2026-12-28T00:02:13.652Z')
  const contact = makeRetiredHealthContact()
  const idx = buildRetiredAnchorIndex(contact.topicWarmth, {
    messages: contact.learning.messages,
    facts: contact.learning.facts,
    now,
  })
  assert.equal(idx.resolvedSlots.has('health_checkup'), true)
  assert.equal(idx.resolvedIds.has('memory_fact:月4日去体检了'), true)

  // 无 id 纯文本锚点同样必须命中退役
  const emptyIdCheck = isMaterialOrAnchorRetired({ id: '', text: '月4日去体检了' }, idx)
  assert.equal(emptyIdCheck.retired, true)
  assert.equal(emptyIdCheck.hit, '体检')

  const emptyIdVariant = isMaterialOrAnchorRetired({ id: '', text: '今天去体检了' }, idx)
  assert.equal(emptyIdVariant.retired, true)
  assert.equal(emptyIdVariant.slot, 'health_checkup')

  // 非退役锚点放行
  assert.equal(isMaterialOrAnchorRetired({ id: '', text: '平时爱看短剧' }, idx).retired, false)

  // 仅 1 次递出且非问句的陈述句提及已退役事件：同样必须拦下
  const guardNonQ = checkRetiredAndAnchorGuard('上次体检完好好歇着', {
    topicWarmthState: {
      resolvedMaterials: ['memory_fact:月4日去体检了'],
      resolvedEventSlots: ['health_checkup'],
      materialLedger: [],
    },
    messages: [],
    now,
  })
  assert.equal(guardNonQ.blocked, true)
  assert.equal(guardNonQ.reason, 'retired_event_guard')
  assert.equal(guardNonQ.hit, '体检')

  // 非槽位型退役素材同样被拦下
  const guardNonSlot = checkRetiredAndAnchorGuard('你最近还追短剧吗', {
    topicWarmthState: {
      resolvedMaterials: ['profile_background:喜欢看短剧'],
      resolvedEventSlots: [],
      materialLedger: [],
    },
    messages: [],
    now,
  })
  assert.equal(guardNonSlot.blocked, true)
  assert.equal(guardNonSlot.reason, 'retired_material_guard')
  assert.equal(guardNonSlot.hit, '短剧')
})

test('3. 续火花路径：锚点池排除 resolvedMaterials、拦截退役锚点、共用<=1次再生预算、仍命中走问候兜底且不写退役锚点进台账', async () => {
  providerCooldowns.clear()
  const now = Date.parse('2026-12-28T00:02:13.652Z')

  // 3a. 首次命中退役锚点「体检」，重生成 1 次改为有效非退役锚点「短剧」→ 放行且台账不含退役锚点
  const dir1 = makeTempDir()
  try {
    const st = new JsonStorage(dir1)
    const contact = makeRetiredHealthContact()
    st.update({ providers: makeZhipuProviders(), contacts: [contact] })
    const sentPrompts = []
    let calls = 0
    const ai = new AiService(st, {
      memoryDir: path.join(dir1, 'mem'),
      transport: async (_url, _opts, body) => {
        calls += 1
        sentPrompts.push(String(body))
        return calls === 1
          ? { choices: [{ message: { content: '体检结果出来了吗？' } }], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } }
          : { choices: [{ message: { content: '最近看短剧看到第几集了？' } }], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } }
      },
    })
    const res = await ai.draftSparkTaskMessage({ contact, now })
    assert.equal(res.ok, true)
    assert.equal(calls, 2)
    assert.equal(res.guardRegenerated, true)
    assert.equal(res.guardFallbackUsed, false)
    assert.ok(!res.text.includes('体检'))
    assert.ok(!res.anchors.some((a) => a.includes('体检')), '锚点池必须排除 resolvedMaterials 对应体检素材')
    const firstPayload = JSON.parse(sentPrompts[0])
    assert.ok(!firstPayload.messages[1].content.includes('月4日去体检了'), 'prompt 事实/话题池必须排除已退役体检素材')
    assert.ok((st.get().logs || []).some((l) => l.type === 'spark_retired_anchor_filtered'))
    assert.ok((st.get().logs || []).some((l) => l.type === 'media_guard_regen_triggered' && l.detail.channel === 'spark'))
    const ledger = st.get().contacts[0].learning.sparkAnchorLedger || []
    assert.equal(ledger.length, 1)
    assert.ok(!ledger[0].anchorTexts.some((t) => t.includes('体检')), 'sparkAnchorLedger 严禁写入退役锚点')
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true })
  }

  // 3b. 重生成 1 次后仍命中退役锚点 → 直接走普通问候兜底（calls === 2，绝不发第 3 次，绝不写台账）
  const dir2 = makeTempDir()
  try {
    const st = new JsonStorage(dir2)
    const contact = makeRetiredHealthContact()
    st.update({ providers: makeZhipuProviders(), contacts: [contact] })
    let calls = 0
    const ai = new AiService(st, {
      memoryDir: path.join(dir2, 'mem'),
      transport: async () => {
        calls += 1
        return { choices: [{ message: { content: '体检结果出来了吗？' } }], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } }
      },
    })
    const res = await ai.draftSparkTaskMessage({ contact, now })
    assert.equal(res.ok, true)
    assert.equal(res.fallback, true)
    assert.equal(res.guardRegenerated, true)
    assert.equal(res.guardFallbackUsed, true)
    assert.equal(calls, 2, '续火花守卫再生预算 <=1 次，仍命中立即兜底')
    assert.ok(!res.text.includes('体检'))
    assert.ok((st.get().logs || []).some((l) => l.type === 'anchor_guard_fallback' && l.detail.channel === 'spark'))
    assert.equal((st.get().contacts[0].learning.sparkAnchorLedger || []).length, 0, '兜底与被拒锚点不得写入 sparkAnchorLedger')
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true })
  }

  // 3c. 不叠加再生预算：第 1 次思考标签剥离后为空，第 2 次命中退役锚点 → 直接兜底（calls === 2）
  const dir3 = makeTempDir()
  try {
    const st = new JsonStorage(dir3)
    const contact = makeRetiredHealthContact()
    st.update({ providers: makeZhipuProviders(), contacts: [contact] })
    let calls = 0
    const ai = new AiService(st, {
      memoryDir: path.join(dir3, 'mem'),
      transport: async () => {
        calls += 1
        return calls === 1
          ? { choices: [{ message: { content: '<think>只想了没写正文</think>' } }], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }
          : { choices: [{ message: { content: '体检结果出来了吗？' } }], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }
      },
    })
    const res = await ai.draftSparkTaskMessage({ contact, now })
    assert.equal(res.ok, true)
    assert.equal(res.fallback, true)
    assert.equal(res.guardRegenerated, true)
    assert.equal(res.guardFallbackUsed, true)
    assert.equal(res.thinkTagStripped, true)
    assert.equal(calls, 2, '思考标签空兜底与退役锚点守卫共用单次再生预算，绝不叠加')
    assert.ok(!res.text.includes('体检'))
    assert.equal(hasThinkingTagLeak(res.text), false)
  } finally {
    fs.rmSync(dir3, { recursive: true, force: true })
  }
})

test('4. 自动回复路径：退役锚点拦截+再生兜底、</think> 尾巴剥离、剥离后为空走简短收住兜底', async () => {
  providerCooldowns.clear()
  const now = Date.parse('2026-12-28T00:02:13.652Z')

  // 4a. 自动回复命中退役锚点（非问句且仅 1 次递出）→ 再生仍命中走简短收住兜底
  const dir1 = makeTempDir()
  try {
    const st = new JsonStorage(dir1)
    st.update({ providers: makeZhipuProviders(), settings: { ...st.get().settings, twoMessageChance: 0 } })
    const contact = makeRetiredHealthContact('普通联系人A')
    let calls = 0
    const ai = new AiService(st, {
      memoryDir: path.join(dir1, 'mem'),
      transport: async () => {
        calls += 1
        return { choices: [{ message: { content: '上次体检完好好歇着' } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }
      },
    })
    const res = await ai.draft({ contact, incoming: '准备睡了', now })
    assert.equal(res.ok, true)
    assert.equal(calls, 2)
    assert.equal(res.guardRegenerated, true)
    assert.equal(res.guardFallbackUsed, true)
    assert.ok(!res.text.includes('体检'))
    assert.ok((st.get().logs || []).some((l) => l.type === 'anchor_guard_fallback' && l.detail.secondReason === 'retired_event_guard'))
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true })
  }

  // 4b. 自动回复输出样本 B（</think> 尾巴）→ 剥净且无任何思考标签残留，记录 think_tag_guard_stripped
  const dir2 = makeTempDir()
  try {
    const st = new JsonStorage(dir2)
    st.update({ providers: [makeZhipuProviders()[1]], settings: { ...st.get().settings, twoMessageChance: 0 } })
    const ai = new AiService(st, {
      memoryDir: path.join(dir2, 'mem'),
      transport: async () => ({
        choices: [{ message: { content: '这装扮滑板也太离谱了吧。</think>' } }],
        usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
      }),
    })
    const res = await ai.draft({ contact: { name: '测试联系人D', profile: {}, learning: { messages: [] } }, incoming: '看这个视频', now })
    assert.equal(res.ok, true)
    assert.equal(res.thinkTagStripped, true)
    assert.equal(hasThinkingTagLeak(res.text), false)
    assert.ok(res.text.includes('这装扮滑板也太离谱了吧'))
    assert.ok((st.get().logs || []).some((l) => l.type === 'think_tag_guard_stripped'))
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true })
  }

  // 4c. 自动回复剥离思考标签后为空 → 再生仍为空 → 简短收住兜底，绝不带标签发出
  const dir3 = makeTempDir()
  try {
    const st = new JsonStorage(dir3)
    st.update({ providers: [makeZhipuProviders()[1]], settings: { ...st.get().settings, twoMessageChance: 0 } })
    let calls = 0
    const ai = new AiService(st, {
      memoryDir: path.join(dir3, 'mem'),
      transport: async () => {
        calls += 1
        return {
          choices: [{ message: { content: '<think>只是思考</think>' } }],
          usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 },
        }
      },
    })
    const res = await ai.draft({ contact: { name: '测试联系人D', profile: {}, learning: { messages: [] } }, incoming: '准备睡了', now })
    assert.equal(res.ok, true)
    assert.equal(calls, 2)
    assert.equal(res.guardRegenerated, true)
    assert.equal(res.guardFallbackUsed, true)
    assert.equal(res.thinkTagStripped, true)
    assert.equal(hasThinkingTagLeak(res.text), false)
    assert.ok(res.text.length >= 2)
  } finally {
    fs.rmSync(dir3, { recursive: true, force: true })
  }
})

test('5. 第二账号（acc-demo-2）等价路径与关思考注入全覆盖（glm-4.7-flash + glm-4.6v-flash + excludeGlm）', async () => {
  providerCooldowns.clear()
  const now = Date.parse('2026-12-28T01:05:00.000Z')
  const sharedProviders = makeZhipuProviders()
  const dir = makeTempDir()
  try {
    const acc2Base = new JsonStorage(path.join(dir, 'acc-demo-2'))
    // 复刻 main.cjs makeSharedProvidersView 包装语义
    const acc2Storage = {
      get: () => ({ ...acc2Base.get(), providers: sharedProviders }),
      update: (patch) => acc2Base.update(patch),
      addLog: (entry) => acc2Base.addLog(entry),
    }
    const capturedBodies = []
    const aiAcc2 = new AiService(acc2Storage, {
      memoryDir: path.join(dir, 'acc-demo-2', 'mem'),
      transport: async (_url, _opts, body) => {
        const parsed = typeof body === 'string' ? JSON.parse(body) : body
        capturedBodies.push(parsed)
        // 按不同模型/路径返回带思考标签的内容，检验剥离
        return {
          choices: [{ message: { content: '今天挺舒服的呀</think>' } }],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }
      },
    })

    // 1) 自动回复（glm-4.7-flash）
    const rDraft = await aiAcc2.draft({ contact: { name: '测试联系人H', profile: {}, learning: { messages: [] } }, incoming: '嗨呀', now })
    assert.equal(rDraft.ok, true)
    assert.equal(hasThinkingTagLeak(rDraft.text), false)

    // 2) 强制仅 glm-4.6v-flash：自动回复 / 续火花 / 媒体分析 / 评论总结
    acc2Storage.get = () => ({ ...acc2Base.get(), providers: [sharedProviders[1]] })
    const rDraft46v = await aiAcc2.draft({
      contact: makeRetiredHealthContact('测试联系人H'),
      incoming: '最近咋样',
      now,
    })
    assert.equal(rDraft46v.ok, true)
    assert.equal(hasThinkingTagLeak(rDraft46v.text), false)

    const rSpark46v = await aiAcc2.draftSparkTaskMessage({
      contact: { name: '测试联系人H', profile: {}, learning: { messages: [] } },
      now,
    })
    assert.equal(rSpark46v.ok, true)
    assert.equal(hasThinkingTagLeak(rSpark46v.text), false)

    await aiAcc2.analyzeMediaFrames({
      contact: { name: '测试联系人H' },
      incoming: '[视频]',
      media: { frames: ['data:image/jpeg;base64,AAAA'], mediaKind: 'video' },
      providers: [sharedProviders[1]],
    })

    await aiAcc2.inquiryCompletion([{ role: 'user', content: '总结一下' }], { module: 'comment_summary' })

    // 断言所有发给 glm-4.7-flash 与 glm-4.6v-flash 的请求体全部注入 thinking.type=disabled 且 max_tokens >= 1000
    const glmBodies = capturedBodies.filter((b) => /^glm-4\.(7|6v)-flash$/i.test(String(b?.model || '')))
    assert.ok(glmBodies.length >= 5, `应捕获至少 5 次 GLM 请求，实际 ${glmBodies.length}`)
    assert.ok(glmBodies.some((b) => b.model === 'glm-4.7-flash'))
    assert.ok(glmBodies.some((b) => b.model === 'glm-4.6v-flash'))
    for (const b of glmBodies) {
      assert.deepEqual(b.thinking, { type: 'disabled' }, `模型 ${b.model} 必须注入 thinking disabled`)
      assert.ok(Number(b.max_tokens) >= 1000, `模型 ${b.model} 的 max_tokens 必须 >= 1000，实际 ${b.max_tokens}`)
    }

    // 3) excludeGlm 挖掘隔离保留验证（glm 在前，V-API 在后）
    acc2Storage.get = () => ({ ...acc2Base.get(), providers: sharedProviders })
    const beforeCount = capturedBodies.length
    await aiAcc2.inquiryCompletion([{ role: 'user', content: '提炼事实' }], { excludeGlm: true })
    const excludedCall = capturedBodies[beforeCount]
    assert.ok(!/^glm-/i.test(String(excludedCall?.model || '')), 'excludeGlm=true 时必须跳过智谱条目')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
