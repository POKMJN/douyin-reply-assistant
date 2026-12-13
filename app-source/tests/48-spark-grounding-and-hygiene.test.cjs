// v1.3.3 质量修复综合单测（离线 $0）：续火花前提溯源与跨天防重、facts 存量清理与 mineFacts 堵漏、元数据-only 视频护栏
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
  isMetadataOnlyMediaSummary,
  hasMetadataOnlyContentFabrication,
  classifyFactPollution,
  cleanContactFacts,
  cleanContactsFacts,
  validateSparkPremiseGrounding,
  validateSparkToneAndFormat,
  isSparkNearDuplicate,
} = require('../electron/ai-service.cjs')
const { validateOpener } = require('../electron/proactive-opener.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v133-'))
}

function makeProviders() {
  return [
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1', capabilities: ['vision'] },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1', capabilities: ['vision'] },
  ]
}

test('1. 素材池空/极稀疏时续火花拦截编造前提并回退普通问候（不空烧3次，不放行编造）', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const nowMs = new Date('2026-12-12T08:02:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })

    let calls = 0
    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        calls += 1
        capturedPrompts.push(JSON.parse(bodyRaw))
        return {
          choices: [{ message: { content: '突然想起你挺喜欢看短剧的。最近有没有刷到特别上头的？' } }],
          usage: { prompt_tokens: 90, completion_tokens: 24, total_tokens: 114 },
        }
      },
    })

    // 只有无 source_quote 事实、纯问候与视频占位 -> 素材池为空
    const sparseContact = {
      name: '测试联系人A',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '[早上好]', at: '2026-12-10T00:05:00.000Z' },
          { role: 'me', text: '早呀', at: '2026-12-10T00:06:00.000Z' },
          { role: 'contact', text: '分享[视频]', isMediaCard: true, videoPageTitle: '搞笑短剧片段', at: '2026-12-11T09:00:00.000Z' },
          { role: 'me', text: '哈哈挺逗的', at: '2026-12-11T09:01:00.000Z' },
        ],
        facts: [
          { text: '居住在成都', at: '2026-12-08T08:00:00.000Z' },
        ],
        topicLog: [],
      },
    }

    const res = await ai.draftSparkTaskMessage({ contact: sparseContact, now: nowMs })
    assert.equal(calls, 1, '空素材池拦截编造后应立即回退普通问候，不额外重烧模型')
    assert.equal(res.ok, true)
    assert.equal(res.fallback, true)
    assert.equal(res.openerType, 'fallback_greeting')
    assert.deepEqual(res.anchors, [])
    assert.equal(res.text.includes('短剧'), false)
    assert.equal(validateOpener(res.text, { anchors: [] }).ok, true)
    assert.ok(capturedPrompts[0].messages[1].content.includes('当前无已核实事实或话题锚点'))

    const logs = storage.get().logs || []
    assert.ok(logs.some((l) => l.type === 'spark_task_draft_fabrication_rejected'))
    assert.ok(logs.some((l) => l.type === 'spark_task_draft_opener_fallback'))
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. 前提溯源校验拦截四大编造形态（短剧喜好/大学同学关系/那波手感/二十条数字）并计入3次上限回退', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const nowMs = new Date('2026-12-12T08:05:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })

    const contactWithGroundedAnchors = {
      name: '测试联系人',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '我在成都这边，最近在进行压测，平时玩三角洲行动', at: '2026-12-11T10:00:00Z' },
        ],
        facts: [
          { text: '居住在成都', source_quote: '我在成都这边', at: '2026-12-11T10:00:00Z' },
          { text: '在进行压测', source_quote: '最近在进行压测', at: '2026-12-11T10:00:00Z' },
          { text: '关注游戏《三角洲行动》', source_quote: '平时玩三角洲行动', at: '2026-12-11T10:00:00Z' },
        ],
        topicLog: [],
      },
    }

    const fabricatedCases = [
      { label: '喜好预设-短剧', reply: '突然想起你挺喜欢看短剧的。最近有没有刷到特别上头的？' },
      { label: '关系预设-大学同学', reply: '话说咱俩还是大学同学。平时你还常跟别的同学联系，还是基本各忙各的呀？' },
      { label: '共同经历预设-那波手感', reply: '三角洲那波手感后来还在线不😄' },
      { label: '数字细节-二十条', reply: '二十条压测收官后，后面还要接着测不？' },
    ]

    for (const tc of fabricatedCases) {
      let calls = 0
      const beforeLogs = (storage.get().logs || []).length
      const ai = new AiService(storage, {
        memoryDir: path.join(dir, 'mem'),
        transport: async () => {
          calls += 1
          return {
            choices: [{ message: { content: tc.reply } }],
            usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
          }
        },
      })
      const res = await ai.draftSparkTaskMessage({ contact: contactWithGroundedAnchors, now: nowMs })
      assert.equal(calls, 3, `${tc.label} 连续被拒应恰好尝试 3 次后回退`)
      assert.equal(res.ok, true)
      assert.equal(res.fallback, true, `${tc.label} 3 次仍拒必须回退普通问候`)
      assert.equal(res.text.includes('短剧'), false)
      assert.equal(res.text.includes('大学同学'), false)
      assert.equal(res.text.includes('手感'), false)
      assert.equal(res.text.includes('二十条'), false)

      const newLogs = (storage.get().logs || []).slice(0, (storage.get().logs || []).length - beforeLogs)
      assert.ok(
        newLogs.some((l) => l.type === 'spark_task_draft_fabrication_rejected' || l.type === 'spark_task_draft_opener_rejected'),
        `${tc.label} 必须落拦截日志`,
      )
    }

    // 语气收紧纯函数断言：长度 >36 / 首句 >24 / 两段式查户口 / 书面连接词
    assert.equal(validateSparkToneAndFormat('突然想起你挺喜欢看短剧的。最近有没有刷到特别上头的？').ok, false)
    assert.equal(validateSparkToneAndFormat('话说咱俩还是大学同学。平时你还常跟别的同学联系，还是基本各忙各的呀？').ok, false)
    assert.equal(validateSparkToneAndFormat('成都那边最近是不是降温了呀？').ok, true)

    // 前提溯源纯函数正例：真实有出处前提放行
    assert.equal(
      validateSparkPremiseGrounding('你平时喜欢在成都那边逛吗？', { groundedCorpus: '居住在成都 我在成都这边' }).ok,
      true,
    )
    assert.equal(
      validateSparkPremiseGrounding('那波手感后来还在线不😄', { groundedCorpus: '关注游戏《三角洲行动》 平时玩三角洲行动' }).ok,
      false,
    )
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. 跨天防重复：同锚点7天内不复用（持久化跨实例生效），近重复「那波手感」两句必拦截', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    // 3a. 近重复判据单测（生产真实两句）
    const dupCheck = isSparkNearDuplicate('那波游戏手感后来还稳着吗😄', ['那波手感后来还在线不😄'])
    assert.equal(dupCheck.duplicate, true, '「那波手感后来还在线不」vs「那波游戏手感后来还稳着吗」必须判近重复')

    const nonDupCheck = isSparkNearDuplicate('新买的相机拍出片没呀？', ['周末羽毛球后来打得咋样呀？'])
    assert.equal(nonDupCheck.duplicate, false)

    // 3b. 跨天持久化锚点冷却 + 重生成切换新锚点
    const day1 = new Date('2026-12-11T08:05:00+08:00').getTime()
    const day2 = new Date('2026-12-12T08:05:00+08:00').getTime()
    const day9 = new Date('2026-12-20T08:05:00+08:00').getTime()

    const contact = {
      name: '测试联系人E',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '周末约了打羽毛球，顺便试下新买的相机', at: '2026-12-10T10:00:00Z' },
        ],
        facts: [
          { id: 'f-badminton', text: '喜欢周末打羽毛球', source_quote: '周末约了打羽毛球', at: '2026-12-10T10:00:00Z' },
          { id: 'f-camera', text: '刚买了新相机', source_quote: '试下新买的相机', at: '2026-12-10T10:00:00Z' },
        ],
        topicLog: [],
      },
    }

    const storage1 = new JsonStorage(dir)
    storage1.update({ providers: makeProviders(), contacts: [contact] })
    const ai1 = new AiService(storage1, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => ({
        choices: [{ message: { content: '周末羽毛球后来打得咋样呀？' } }],
        usage: { prompt_tokens: 70, completion_tokens: 15, total_tokens: 85 },
      }),
    })
    const rDay1 = await ai1.draftSparkTaskMessage({ contact: storage1.get().contacts[0], now: day1 })
    assert.equal(rDay1.ok, true)
    assert.equal(rDay1.text, '周末羽毛球后来打得咋样呀？')

    // 重启新 JsonStorage + AiService 读取落盘状态验证持久化
    const storage2 = new JsonStorage(dir)
    const persistedLedger = storage2.get().contacts[0]?.learning?.sparkAnchorLedger || []
    assert.equal(persistedLedger.length, 1, 'sparkAnchorLedger 必须持久化写回 contacts')

    const day2Prompts = []
    let day2Calls = 0
    const ai2 = new AiService(storage2, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        day2Calls += 1
        day2Prompts.push(JSON.parse(bodyRaw))
        // 第 1 次故意复用昨天锚点「羽毛球」，第 2 次切换到未用锚点「新相机」
        const content = day2Calls === 1
          ? '羽毛球这周还去打吗呀？'
          : '新相机最近拍出好照片没呀？'
        return {
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 70, completion_tokens: 15, total_tokens: 85 },
        }
      },
    })
    const rDay2 = await ai2.draftSparkTaskMessage({ contact: storage2.get().contacts[0], now: day2 })
    assert.equal(day2Calls, 2, '次日命中7天已用锚点应被拦截并重生成')
    assert.equal(rDay2.ok, true)
    assert.equal(rDay2.text, '新相机最近拍出好照片没呀？')
    assert.equal(day2Prompts[0].messages[1].content.includes('喜欢周末打羽毛球'), false, '次日取材应剔除7天内已用锚点')

    // 3c. 从 learning.messages 我方消息回溯兜底（即使无台账也能拦近重复）
    const noLedgerContact = {
      name: '测试联系人D',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '晚上打了几把游戏', at: '2026-12-11T09:00:00Z' },
          { role: 'me', text: '那波手感后来还在线不😄', at: '2026-12-11T00:02:00Z' },
        ],
        facts: [
          { text: '喜欢玩游戏', source_quote: '晚上打了几把游戏', at: '2026-12-11T09:00:00Z' },
        ],
      },
    }
    let dupCalls = 0
    const aiDup = new AiService(storage2, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => {
        dupCalls += 1
        return {
          choices: [{ message: { content: '那波游戏手感后来还稳着吗😄' } }],
          usage: { prompt_tokens: 70, completion_tokens: 15, total_tokens: 85 },
        }
      },
    })
    const rDupFallback = await aiDup.draftSparkTaskMessage({ contact: noLedgerContact, now: day2 })
    assert.equal(dupCalls, 3)
    assert.equal(rDupFallback.fallback, true, '近重复开场连续 3 次被拒后回退普通问候')

    // 3d. 超过 7 天（第 9 天）后冷却自动过期，羽毛球锚点恢复可用
    const aiDay9 = new AiService(storage2, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => ({
        choices: [{ message: { content: '周末羽毛球最近还常打吗？' } }],
        usage: { prompt_tokens: 70, completion_tokens: 15, total_tokens: 85 },
      }),
    })
    const rDay9 = await aiDay9.draftSparkTaskMessage({ contact: storage2.get().contacts[0], now: day9 })
    assert.equal(rDay9.ok, true)
    assert.equal(rDay9.fallback, undefined)
    assert.equal(rDay9.text, '周末羽毛球最近还常打吗？')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('4. 存量 facts 清理纯函数正反例：精准删除6类污染+合并近义变体，保留真事实并标注存疑', () => {
  const inputContacts = [
    {
      name: '测试联系人C',
      learning: {
        facts: [
          // 新闻标题残片
          { text: '京雄快线全线贯通试运行' },
          { text: '义乌市社零总额超千亿元' },
          { text: '平陆运河通航' },
          { text: '公积金提取范围扩大' },
          { text: '小学减少三万所并改为养老院' },
          { text: '央行点名大企业拖账不付' },
          // 天气残片
          { text: '18到27度' },
          { text: '13到21℃' },
          { text: '阳光明媚' },
          { text: '体感有点凉' },
          { text: '阴天10到' },
          { text: '晴12' },
          { text: '出门添件薄外套' },
          { text: '记得多喝几口水' },
          // 祝福/元残片/否定
          { text: '你今天按自己的节奏来，愿你心情舒展，玩得开心！' },
          { text: '以下是提炼出的对方信息： 郑州' },
          { text: '对方未提及任何可提炼的具体事实。' },
          // 真事实与存疑项
          { text: '居住在成都' },
          { text: '近期做过体检' },
          { text: '近期入职新工作' },
          { text: '在进行压测' },
          { text: '提到郑州' },
          { text: '12306' },
        ],
      },
    },
    {
      name: '测试联系人A',
      learning: {
        facts: [
          { text: "Given the instructions, I've already established a habit" },
          { text: '兴趣、近期规划、习惯、住所城市等明确提及的事实. Is there anything new confirmed?' },
          { text: '未提及工作、家庭、健康、兴趣、规划。' },
          { text: '居住在成都' },
          { text: '喜欢看短剧', source_quote: '我平时就爱看短剧' },
          { text: '只回早上好嗨' },
        ],
      },
    },
    {
      name: '测试联系人D',
      learning: {
        facts: [
          { text: '已记住的事实：喜欢分享评论内容' },
          { text: '对方分享视频内容。' },
          { text: '`对方：还真是横竖都有女孩为我脸红[看]`' },
          // 近义变体集群
          { text: '觉得月亮带来甜蜜记忆' },
          { text: '对月亮有甜蜜的记忆' },
          { text: '提到月亮是很甜蜜的记忆' },
          { text: '觉得办信用卡很麻烦' },
          { text: '嫌办信用卡流程太麻烦' },
          { text: '喜欢跟唱' },
          { text: '爱跟着视频一起唱' },
          { text: '简历写得很出色' },
          { text: '简历内容非常厉害' },
        ],
      },
    },
  ]

  const snapshotBefore = JSON.stringify(inputContacts)
  const res = cleanContactsFacts(inputContacts)
  assert.equal(JSON.stringify(inputContacts), snapshotBefore, '纯函数绝不可原地修改输入 contacts')

  // 测试联系人C断言
  const yunDetail = res.details.find((d) => d.name === '测试联系人C')
  const yunKept = res.contacts[0].learning.facts.map((f) => f.text)
  assert.ok(yunKept.includes('居住在成都'))
  assert.ok(yunKept.includes('近期做过体检'))
  assert.ok(yunKept.includes('近期入职新工作'))
  assert.ok(yunKept.includes('提到郑州'))
  assert.ok(yunKept.includes('12306'))
  assert.ok(yunKept.includes('在进行压测'))
  assert.equal(yunKept.some((t) => /京雄快线|义乌|平陆运河|公积金|养老院|央行|18到27|13到21|阳光明媚|体感|薄外套|多喝几口水|心情舒展|以下是提炼|未提及/.test(t)), false)
  assert.ok(yunDetail.deleted.some((d) => d.category === 'news_headline_fragment'))
  assert.ok(yunDetail.deleted.some((d) => d.category === 'weather_fragment'))
  assert.ok(yunDetail.deleted.some((d) => d.category === 'blessing_greeting_fragment'))
  assert.ok(yunDetail.deleted.some((d) => d.category === 'meta_fragment'))
  assert.ok(yunDetail.suspects.some((s) => s.text === '在进行压测'))
  assert.ok(yunDetail.suspects.some((s) => s.text === '12306'))

  // 测试联系人A断言
  const pilotKept = res.contacts[1].learning.facts.map((f) => f.text)
  assert.deepEqual(pilotKept, ['居住在成都', '喜欢看短剧', '只回早上好嗨'])

  // 测试联系人D断言：3 条元残片全删，4 组近义变体各保留 1 条
  const qingKept = res.contacts[2].learning.facts.map((f) => f.text)
  assert.equal(qingKept.length, 4, `近义合并后应剩 4 条代表事实，实际: ${JSON.stringify(qingKept)}`)
  assert.equal(qingKept.filter((t) => t.includes('月亮')).length, 1)
  assert.equal(qingKept.filter((t) => t.includes('信用卡')).length, 1)
  assert.equal(qingKept.filter((t) => t.includes('唱')).length, 1)
  assert.equal(qingKept.filter((t) => t.includes('简历')).length, 1)

  // 正例：合法事实分类判定为干净
  assert.equal(classifyFactPollution('喜欢看短剧').polluted, false)
  assert.equal(classifyFactPollution('居住在成都').polluted, false)
  assert.equal(cleanContactFacts([{ text: '喜欢看短剧', source_quote: '我爱看短剧' }]).afterCount, 1)

  // 微修轮补充断言：生产快照漏网残片逐条必删 + 豁免/防过合并/近义合并加强
  const missedPollutedSamples = [
    // 1. weather_fragment 扩围
    ['阴天，10到', 'weather_fragment'],
    ['晴，12', 'weather_fragment'],
    ['周日当地小雨降到20度出头', 'weather_fragment'],
    ['成都今天天气变化多样', 'weather_fragment'],
    ['秋天到了，早晚凉快', 'weather_fragment'],
    ['空气比较干燥', 'weather_fragment'],
    ['注意补水保湿', 'weather_fragment'],
    ['关注温度变化', 'weather_fragment'],
    ['对方对温度变化有关注', 'weather_fragment'],
    ['对广州的天气有关注', 'weather_fragment'],
    // 2. news_headline_fragment 扩围
    ['中秋节假期出入境的人数不少', 'news_headline_fragment'],
    ['听说不少人开始返程了', 'news_headline_fragment'],
    // 3. blessing_greeting_fragment 扩围
    ['对方周一开工顺利', 'blessing_greeting_fragment'],
    ['对方周二工作顺手', 'blessing_greeting_fragment'],
    ['对方周三事事顺心', 'blessing_greeting_fragment'],
    ['对方周四工作生活都顺心', 'blessing_greeting_fragment'],
    ['对方周五心情美美', 'blessing_greeting_fragment'],
    ['对方周六顺心如意', 'blessing_greeting_fragment'],
    ['对方周日心情美美', 'blessing_greeting_fragment'],
    // 4. meta / 异文种乱码 / 截断否定
    ['这些大部分已在已记住。需要输出合并去', 'meta_fragment'],
    ['成都ાન્ય', 'meta_fragment'],
    ['测试联系人E的住所城市没', 'negative_pseudo_fact'],
  ]
  for (const [text, expectedCat] of missedPollutedSamples) {
    const cls = classifyFactPollution(text)
    assert.equal(cls.polluted, true, `漏网样本应被判污染删除: ${text}`)
    assert.equal(cls.category, expectedCat, `漏网样本分类应为 ${expectedCat}: ${text}`)
  }

  // 天气个人喜好豁免 + emoji/书名号不被异文种乱码误伤
  for (const exemptText of ['喜欢在阴天出门', '居住在成都', '关注游戏《三角洲行动》', '熟悉《西游记》与《三体》', '喜欢养猫🐱', '测试联系人A']) {
    assert.equal(classifyFactPollution(exemptText).polluted, false, `豁免/正常文本不可误删: ${exemptText}`)
  }

  // 5. near_duplicate 合并加强（每组只留信息量最大 1 条）
  const singRes = cleanContactFacts(['以前唱过歌', '闲时偶尔跟唱', '有跟唱习惯', '闲时习惯跟着唱一句'].map((text) => ({ text })))
  assert.deepEqual(singRes.facts.map((f) => f.text), ['闲时习惯跟着唱一句'], '跟唱组应合并为信息量最大 1 条')

  const bookRes = cleanContactFacts(['对《西游记》有了解', '对《三体》有了解', '熟悉《西游记》与《三体》'].map((text) => ({ text })))
  assert.deepEqual(bookRes.facts.map((f) => f.text), ['熟悉《西游记》与《三体》'], '书目子集应被超集覆盖保留 1 条')

  const memeRes = cleanContactFacts([
    '常分享网络梗、游戏及影视动漫内容',
    '喜欢分享网络梗、游戏、影视、评论内容',
    '常在聊天中分享网络梗、游戏及影视内容',
  ].map((text) => ({ text })))
  assert.equal(memeRes.facts.length, 1, '网络梗组应合并为 1 条')

  const sleepyRes = cleanContactFacts(['常发[困]表情并表示“困”是状态', '对方提到“困的是状态”。'].map((text) => ({ text })))
  assert.deepEqual(sleepyRes.facts.map((f) => f.text), ['常发[困]表情并表示“困”是状态'], '困组两条同义应合并为信息量最大 1 条')

  // 防过合并反例：全部保留区分，且压测/关注社会经济新闻标存疑
  const antiOverMerge = [
    '喜欢在家看书',
    '喜欢看视频',
    '喜欢喝茶',
    '对猫咪有兴趣',
    '关注游戏《三角洲行动》',
    '居住在成都',
    '近期做过体检',
    '近期入职新工作',
    '曾要求使用多闪',
    '提到郑州',
    '提到12306',
    '在进行压测',
    '关注社会经济新闻',
    '喜欢在阴天出门',
    '有过警察辅导经历',
    '有过数码发布会经历',
    '曾有医院实习经验',
    '曾有支教经验',
    '喜欢分享美食',
    '喜欢分享音乐',
  ]
  const antiRes = cleanContactFacts(antiOverMerge.map((text) => ({ text })))
  assert.deepEqual(antiRes.facts.map((f) => f.text), antiOverMerge, '防过合并反例必须全部保留互不合并')
  assert.ok(antiRes.facts.some((f) => f.text === '有过警察辅导经历'))
  assert.ok(antiRes.facts.some((f) => f.text === '有过数码发布会经历'))
  assert.ok(antiRes.suspects.some((s) => s.text === '在进行压测'))
  assert.ok(antiRes.suspects.some((s) => s.text === '关注社会经济新闻'))

  // 同核心经历仍可正常合并（不因防过合并护栏误伤同事实）
  const sameExpRes = cleanContactFacts(['有过警察辅导经历', '曾有警察辅导经验'].map((text) => ({ text })))
  assert.equal(sameExpRes.facts.length, 1, '同核心经历的不同表达仍应合并为 1 条')
})

test('5. mineFacts 写入侧堵漏：过滤模型输出泄漏/否定/新闻/天气，且清洗 existing 不再回灌', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })

    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(body.messages)
        return {
          choices: [{
            message: {
              content: [
                'Given the instructions, nothing new confirmed',
                '未提及工作、家庭、健康',
                '以下是提炼出的对方信息：测试',
                '京雄快线全线贯通试运行',
                '今天18到27度，出门添件薄外套',
                '愿你心情舒展，玩得开心！',
                '最近刚入职新公司',
                '住在成都',
              ].join('；'),
            },
          }],
          usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
        }
      },
    })

    const existing = [
      { text: 'Given the instructions, I already know' },
      { text: '对方未提及任何可提炼的具体事实。' },
      { text: '平陆运河通航' },
      { text: '阳光明媚' },
      { text: '居住在成都' },
    ]
    const messages = [
      { role: 'me', text: '成都今天18到27度，出门添件薄外套，愿你心情舒展', at: '2026-12-11T08:00:00Z' },
      { role: 'contact', text: '刚入职新公司有点忙哈哈', at: '2026-12-11T10:00:00Z' },
    ]

    const res = await ai.mineFacts({ name: '测试联系人C', messages, existing })
    assert.equal(res.ok, true)
    const texts = res.facts.map((f) => f.text)
    assert.deepEqual([...texts].sort(), ['居住在成都', '最近刚入职新公司'], `污染与重复项不得入库，实际: ${JSON.stringify(texts)}`)
    assert.ok(capturedPrompts[0][0].content.includes('严禁提炼【我：】发出的任何内容'))
    assert.equal(capturedPrompts[0][0].content.includes('平陆运河'), false, 'existing 污染不可继续喂给模型回灌')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('6. 元数据-only 视频护栏：冰岛形态精确判定并拦截凭作者名/标题编造内容，正常视频不受影响', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    // 6a. 纯函数正反例
    assert.equal(
      isMetadataOnlyMediaSummary('标题：冰岛在抖音记录美好生活20261211；文案：冰岛于20261211发布在抖音，已经收获了35个喜欢'),
      true,
    )
    assert.equal(
      isMetadataOnlyMediaSummary('视频内容与氛围：标题：冰岛在抖音记录美好生活20261211，文案：冰岛于20261211发布在抖音，已经收获了35个喜欢'),
      true,
    )
    assert.equal(
      isMetadataOnlyMediaSummary('【内容类型】搞笑日常。橘猫趴在键盘上不让主人工作。'),
      false,
    )
    assert.equal(
      isMetadataOnlyMediaSummary('标题：川西雪山自驾攻略；文案：注意高反；口播：今天我们自驾去川西'),
      false,
    )
    assert.equal(
      hasMetadataOnlyContentFabrication('这也太美了吧，看着都想去冰岛了呢', {
        title: '冰岛在抖音记录美好生活20261211',
        description: '冰岛于20261211发布在抖音，已经收获了35个喜欢',
      }).fabricated,
      true,
    )

    const storage = new JsonStorage(dir)
    const contact = {
      name: '测试联系人C',
      profile: {},
      learning: { messages: [], facts: [], topicLog: [], mediaLog: [] },
    }
    storage.update({ providers: makeProviders(), contacts: [contact] })

    // 6b. 冰岛形态端到端拦截：mock 返回「这也太美了吧，看着都想去冰岛了呢」→ 拦截跳过且不污染 mediaLog
    let replyMode = 'fabricate'
    const capturedPrompts = []
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_u, _o, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        capturedPrompts.push(body.messages)
        if (replyMode === 'fabricate') {
          return {
            choices: [{ message: { content: '这也太美了吧，看着都想去冰岛了呢' } }],
            usage: { prompt_tokens: 70, completion_tokens: 18, total_tokens: 88 },
          }
        }
        return {
          choices: [{ message: { content: '先收着了，晚点细看呀' } }],
          usage: { prompt_tokens: 70, completion_tokens: 12, total_tokens: 82 },
        }
      },
    })

    const icelandMedia = {
      mediaKind: 'video',
      detectedVideo: true,
      videoReady: false,
      frames: [],
      videoComments: [],
      videoPageTitle: '冰岛在抖音记录美好生活20261211',
      videoPageDescription: '冰岛于20261211发布在抖音，已经收获了35个喜欢',
    }

    const rBlocked = await ai.draft({
      contact: storage.get().contacts[0],
      incoming: '分享[视频]',
      videoFrames: icelandMedia,
    })
    assert.equal(rBlocked.skipped, true)
    assert.equal(rBlocked.rejected, true)
    assert.equal(rBlocked.text, '')
    assert.equal(rBlocked.metadataOnly, true)
    assert.equal(capturedPrompts[0].some((m) => JSON.stringify(m).includes('仅获取到平台作者/日期/点赞元数据')), true)
    assert.equal((storage.get().contacts[0].learning.mediaLog || []).length, 0, '纯元数据视频不得污染 mediaLog')

    // 6c. 安全无内容主张短反应放行且不追发第二条
    replyMode = 'safe'
    storage.update({ settings: { ...storage.get().settings, twoMessageChance: 1 } })
    const rSafe = await ai.draft({
      contact: storage.get().contacts[0],
      incoming: '分享[视频]',
      videoFrames: icelandMedia,
    })
    assert.equal(rSafe.ok, true)
    assert.equal(rSafe.text, '先收着了，晚点细看呀')
    assert.equal(rSafe.text2, '')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('7. 正常有锚点续火花仍可正常发出（防误杀）', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const nowMs = new Date('2026-12-12T08:10:00+08:00').getTime()
    const storage = new JsonStorage(dir)
    storage.update({ providers: makeProviders() })

    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async () => ({
        choices: [{ message: { content: '成都这阵子忙完体检没呀？' } }],
        usage: { prompt_tokens: 75, completion_tokens: 15, total_tokens: 90 },
      }),
    })

    const healthyContact = {
      name: '小周',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '这周在成都忙着体检和入职手续', at: '2026-12-10T10:00:00Z' },
          { role: 'me', text: '忙完赶紧歇歇呀', at: '2026-12-10T10:05:00Z' },
        ],
        facts: [
          { text: '居住在成都且近期做过体检', source_quote: '这周在成都忙着体检和入职手续', at: '2026-12-10T10:00:00Z' },
        ],
        topicLog: [],
      },
    }

    const res = await ai.draftSparkTaskMessage({ contact: healthyContact, now: nowMs })
    assert.equal(res.ok, true)
    assert.equal(res.fallback, undefined)
    assert.equal(res.text, '成都这阵子忙完体检没呀？')
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
