// 话题素材清洗四项（去重/泄漏剔除/否定剔除/矛盾取舍）、逐字溯源校验、优先级排序与非破坏性视图单测
const { test } = require('node:test')
const assert = require('node:assert/strict')
require('./setup.cjs')

const {
  DAY_MS,
  cleanTopicMaterials,
} = require('../electron/topic-warmth.cjs')

const PILOT_NAME = '有鼻子有眼👀'

test('1. 素材清洗四项（近义去重 / 英文泄漏剔除 / 否定伪事实剔除 / 矛盾时间戳取舍）且不改写原记忆对象', () => {
  const now = new Date('2026-12-08T15:00:00+08:00').getTime()
  const originalFacts = [
    // 英文推理泄漏
    { text: 'Given the instructions, I\'ve already established a "habit"', at: '2026-12-01T01:12:24.877Z' },
    { text: '兴趣、近期规划、习惯、住所城市等明确提及的事实. Is there anything new confirmed?', at: '2026-12-01T01:12:24.877Z' },
    // 否定句伪事实
    { text: '未提及工作、家庭、健康、兴趣、规划。', at: '2026-12-01T01:12:24.877Z' },
    { text: '对方未提及工作、家庭、健康、兴趣、规划、城市等具体信息', at: '2026-12-01T01:12:24.877Z' },
    // 近义重复事实
    { text: '喜欢看短剧', source_quote: '我平时就喜欢看短剧', at: '2026-12-05T10:00:00+08:00' },
    { text: '爱看短剧。', source_quote: '我平时就喜欢看短剧', at: '2026-12-04T10:00:00+08:00' },
    // 矛盾事实：不带时间戳的旧否定 vs 带明确时间戳的肯定事实
    { text: '不喜欢吃火锅', source_quote: '我不喜欢吃火锅' },
    { text: '喜欢吃火锅', source_quote: '最近又好喜欢吃火锅了', at: '2026-12-07T18:00:00+08:00' },
  ]
  const snapshotBefore = JSON.stringify(originalFacts)
  const messages = [
    { role: 'contact', text: '以前我不喜欢吃火锅' },
    { role: 'contact', text: '我平时就喜欢看短剧，家里猫也陪着看', at: '2026-12-05T10:00:00+08:00' },
    { role: 'contact', text: '最近又好喜欢吃火锅了', at: '2026-12-07T18:00:00+08:00' },
  ]

  const result = cleanTopicMaterials({
    contact: { name: PILOT_NAME, profile: {}, learning: { messages, facts: originalFacts } },
    messages,
    now,
  })

  // 非破坏性：原对象丝毫未变
  assert.equal(JSON.stringify(originalFacts), snapshotBefore)

  const texts = result.available.map((x) => x.text)
  assert.ok(!texts.some((t) => /Given the instructions|Is there anything/i.test(t)), '英文推理泄漏应剔除')
  assert.ok(!texts.some((t) => /未提及/.test(t)), '否定伪事实应剔除')
  assert.equal(texts.filter((t) => /短剧/.test(t)).length, 1, '近义重复只保留一条')
  assert.ok(texts.includes('喜欢吃火锅'), '带明确时间戳的肯定事实应胜出')
  assert.ok(!texts.includes('不喜欢吃火锅'), '被覆盖的矛盾否定事实应剔除')
  assert.ok(result.rejected.some((r) => r.reason === 'english_reasoning_leak'))
  assert.ok(result.rejected.some((r) => r.reason === 'negative_or_noise_pseudo_fact'))
  assert.ok(result.rejected.some((r) => r.reason === 'near_duplicate'))
  assert.ok(result.rejected.some((r) => r.reason === 'contradiction_superseded'))
})

test('2. <memory_delta> 逐字溯源校验拦截无出处事实，优先级 ①新事实 > ②长期背景 > ③作品卡标题，且尊重 14 天冷却', () => {
  const now = new Date('2026-12-08T15:00:00+08:00').getTime()
  const messages = [
    { role: 'contact', text: '昨天刚把银川那边的房租交了，顺便买了个新烤盘', at: '2026-12-07T12:00:00+08:00' },
    { role: 'contact', text: '分享[视频]', videoPageTitle: '冬日热红酒家庭做法', isMediaCard: true, at: '2026-12-08T10:00:00+08:00' },
  ]
  const facts = [
    // 伪造/无溯源依据条目 -> 必须拦截
    { text: '去上海出差了', source_quote: '我昨天飞上海出差了', at: '2026-12-07T15:00:00+08:00' },
    { text: '养了两只金毛犬', at: '2026-12-07T15:00:00+08:00' },
    // 真实带逐字溯源近期新事实 -> 优先级 ①
    { text: '刚交了银川房租还买了新烤盘', source_quote: '把银川那边的房租交了，顺便买了个新烤盘', at: '2026-12-07T12:00:00+08:00' },
  ]
  const contactMemory = {
    facts: [
      { text: '住在银川', source_quote: '我在银川这边住着', verified: true, at: '2026-11-10T08:00:00+08:00' },
    ],
  }

  const res = cleanTopicMaterials({
    contact: {
      name: PILOT_NAME,
      profile: { personality: '喜欢看短剧', relationship: '大学同学' },
      learning: { messages, facts },
    },
    contactMemory,
    messages,
    now,
  })

  const texts = res.available.map((m) => m.text)
  assert.ok(!texts.includes('去上海出差了'), 'source_quote 无法逐字对应她原话时必须拦截')
  assert.ok(!texts.includes('养了两只金毛犬'), '无出处的事实必须拦截')
  assert.equal(res.available[0].text, '刚交了银川房租还买了新烤盘', '优先级 ① 最近新事实排第一')
  assert.ok(texts.includes('喜欢看短剧') && texts.includes('关系：大学同学') && texts.includes('住在银川'), '优先级 ② 长期兴趣与背景应保留')
  assert.ok(texts.includes('冬日热红酒家庭做法'), '优先级 ③ 本次会话她发过的作品卡标题应保留')

  // 14 天冷却生效，第 15 天恢复
  const cooledItem = res.available[0]
  const duringCooldown = cleanTopicMaterials({
    contact: {
      name: PILOT_NAME,
      profile: { personality: '喜欢看短剧', relationship: '大学同学' },
      learning: { messages, facts },
    },
    contactMemory,
    messages,
    topicWarmthState: {
      materialLedger: [
        { id: cooledItem.id, text: cooledItem.text, deliveredAt: new Date(now - 10 * DAY_MS).toISOString(), caught: false },
      ],
    },
    now,
  })
  assert.ok(!duringCooldown.available.some((m) => m.text === cooledItem.text), '已递出素材 14 天内不可再用')
  assert.ok(duringCooldown.cooledDown.some((m) => m.text === cooledItem.text))

  const afterCooldown = cleanTopicMaterials({
    contact: {
      name: PILOT_NAME,
      profile: { personality: '喜欢看短剧', relationship: '大学同学' },
      learning: { messages, facts },
    },
    contactMemory,
    messages,
    topicWarmthState: {
      materialLedger: [
        { id: cooledItem.id, text: cooledItem.text, deliveredAt: new Date(now - 15 * DAY_MS).toISOString(), caught: false },
      ],
    },
    now,
  })
  assert.ok(afterCooldown.available.some((m) => m.text === cooledItem.text), '超过 14 天后素材重新可用')
})
