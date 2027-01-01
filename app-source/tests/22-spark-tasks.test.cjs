// 定时续火花任务单测（全离线 stub，绝不触发真实网络或发送）
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage, defaults, migrateLegacy } = require('../electron/storage.cjs')
const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const { DouyinService, shouldSleepChatWindow } = require('../electron/automation.cjs')
const {
  localDateKey,
  isSparkTaskDue,
  isContactBlockedForSpark,
  createSparkTaskEngine,
} = require('../electron/spark-task-engine.cjs')

function makeMemStorage(initial = {}) {
  let state = {
    ...structuredClone(defaults),
    ...initial,
    automation: {
      ...structuredClone(defaults.automation),
      ...(initial.automation || {}),
    },
    settings: {
      ...structuredClone(defaults.settings),
      ...(initial.settings || {}),
    },
  }
  const logs = [...(state.logs || [])]
  return {
    get: () => structuredClone({ ...state, logs }),
    update: (patch = {}) => {
      state = {
        ...state,
        ...patch,
        automation: patch.automation ? { ...state.automation, ...patch.automation } : state.automation,
        settings: patch.settings ? { ...state.settings, ...patch.settings } : state.settings,
      }
      return structuredClone({ ...state, logs })
    },
    addLog: (entry) => {
      logs.unshift({ id: logs.length + 1, at: new Date().toISOString(), ...entry })
      return structuredClone({ ...state, logs })
    },
    getLogs: () => [...logs],
  }
}

test('1. storage 默认字段、迁移与仅保留 6 个白名单字段', () => {
  assert.deepEqual(defaults.automation.sparkTasks, [])
  const migrated = migrateLegacy({
    automation: {
      sparkTasks: [
        { id: 't1', name: '林夕', time: '9:05', freq: 'everyOtherDay', enabled: true, lastSentDate: '2026-12-01', extraField: 'drop-me', kind: 'aiSpark' },
        { id: 't2', name: '', time: '09:00', freq: 'daily', enabled: true },
      ],
    },
  })
  assert.equal(migrated.automation.sparkTasks.length, 1)
  assert.deepEqual(migrated.automation.sparkTasks[0], {
    id: 't1',
    name: '林夕',
    time: '09:05',
    freq: 'everyOtherDay',
    enabled: true,
    lastSentDate: '2026-12-01',
  })

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-spark-store-'))
  try {
    const st = new JsonStorage(dir)
    st.update({
      automation: {
        ...st.get().automation,
        sparkTasks: [{ id: 't3', name: '阿明', time: '10:30', freq: 'daily', enabled: false, lastSentDate: '', hack: 123 }],
      },
    })
    assert.deepEqual(st.get().automation.sparkTasks[0], {
      id: 't3',
      name: '阿明',
      time: '10:30',
      freq: 'daily',
      enabled: false,
      lastSentDate: '',
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. 到期判定：时间已到/未到、启用开关、daily 与 everyOtherDay 频率', () => {
  const nowMorning = new Date('2026-12-02T09:00:00')
  const nowBefore = new Date('2026-12-02T08:59:00')

  assert.equal(isSparkTaskDue({ id: '1', name: '小周', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '' }, nowMorning), true)
  assert.equal(isSparkTaskDue({ id: '1', name: '小周', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '' }, nowBefore), false)
  assert.equal(isSparkTaskDue({ id: '1', name: '小周', time: '09:00', freq: 'daily', enabled: false, lastSentDate: '' }, nowMorning), false)
  assert.equal(isSparkTaskDue({ id: '1', name: '小周', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '2026-12-01' }, nowMorning), true)
  assert.equal(isSparkTaskDue({ id: '1', name: '小周', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '2026-12-02' }, nowMorning), false)

  // everyOtherDay：从未发过到期、昨天发过跳过、前天发过到期
  assert.equal(isSparkTaskDue({ id: '2', name: '林夕', time: '09:00', freq: 'everyOtherDay', enabled: true, lastSentDate: '' }, nowMorning), true)
  assert.equal(isSparkTaskDue({ id: '2', name: '林夕', time: '09:00', freq: 'everyOtherDay', enabled: true, lastSentDate: '2026-12-01' }, nowMorning), false)
  assert.equal(isSparkTaskDue({ id: '2', name: '林夕', time: '09:00', freq: 'everyOtherDay', enabled: true, lastSentDate: '2026-11-30' }, nowMorning), true)
})

test('3. 全局 paused/急停 与 联系人护栏（aiDisabled/熔断/blocked/handoff）与当天往来跳过', async () => {
  const nowMs = new Date('2026-12-02T10:00:00').getTime()

  // paused 整体跳过
  const pausedStorage = makeMemStorage({
    automation: {
      paused: true,
      sparkTasks: [{ id: 't1', name: '林夕', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '' }],
    },
  })
  let aiCalls = 0
  let sendCalls = 0
  const pausedEngine = createSparkTaskEngine({
    storage: pausedStorage,
    ai: { draftSparkTaskMessage: async () => { aiCalls += 1; return { ok: true, text: '测试', anchors: ['测试'] } } },
    sendMessage: async () => { sendCalls += 1 },
    hasActivityToday: () => false,
  })
  const pausedRes = await pausedEngine.tick(nowMs)
  assert.equal(pausedRes.skipped, true)
  assert.equal(pausedRes.reason, 'paused')
  assert.equal(aiCalls, 0)
  assert.equal(sendCalls, 0)

  // 联系人护栏 + 当天往来护栏
  const contacts = [
    { name: '禁AI君', profile: {}, learning: {} },
    { name: '熔断君', profile: { emotionBreaker: { active: true } }, learning: {} },
    { name: '内存熔断君', profile: {}, memory: { emotionBreaker: { active: true } }, learning: {} },
    { name: '拉黑档位君', profile: { relationshipTier: 'blocked' }, learning: {} },
    { name: '转人工君', profile: { handoff: true }, learning: {} },
    { name: '已聊过君', profile: {}, learning: {} },
  ]
  const guardStorage = makeMemStorage({
    contacts,
    automation: {
      paused: false,
      aiDisabledContacts: ['禁AI君'],
      sparkTasks: contacts.map((c, i) => ({
        id: `g-${i}`,
        name: c.name,
        time: '08:00',
        freq: 'daily',
        enabled: true,
        lastSentDate: '',
      })),
    },
  })

  assert.equal(isContactBlockedForSpark(contacts[1], guardStorage.get()).blocked, true)
  assert.equal(isContactBlockedForSpark(contacts[2], guardStorage.get()).blocked, true)
  assert.equal(isContactBlockedForSpark(contacts[3], guardStorage.get()).blocked, true)
  assert.equal(isContactBlockedForSpark(contacts[4], guardStorage.get()).blocked, true)

  const logs = []
  const guardEngine = createSparkTaskEngine({
    storage: guardStorage,
    ai: { draftSparkTaskMessage: async () => { aiCalls += 1; return { ok: true, text: '这事后来咋样了？', anchors: ['这事'] } } },
    sendMessage: async () => { sendCalls += 1 },
    hasActivityToday: (name) => name === '已聊过君',
    getContact: (name) => contacts.find((c) => c.name === name),
    log: (type, message, detail) => logs.push({ type, message, detail }),
  })
  const guardRes = await guardEngine.tick(nowMs)
  assert.equal(guardRes.skipped, false)
  assert.equal(aiCalls, 0)
  assert.equal(sendCalls, 0)
  assert.equal(guardRes.results.length, contacts.length)
  assert.ok(guardRes.results.every((r) => r.status === 'skipped'))
  assert.ok(logs.some((l) => l.type === 'spark_task_skipped' && l.detail.reason === 'activity_today'))
  assert.ok(logs.some((l) => l.type === 'spark_task_skipped' && l.detail.reason === 'ai_disabled'))
  assert.ok(logs.some((l) => l.type === 'spark_task_skipped' && l.detail.reason === 'emotion_breaker'))
  assert.ok(logs.some((l) => l.type === 'spark_task_skipped' && l.detail.reason === 'relationship_blocked'))
  assert.ok(logs.some((l) => l.type === 'spark_task_skipped' && l.detail.reason === 'handoff'))
})

test('4. validateOpener 门控、合法发送写回 lastSentDate、同日不重发、发送失败不重试', async () => {
  const nowMs = new Date('2026-12-02T11:30:00').getTime()
  const today = localDateKey(nowMs)
  const storage = makeMemStorage({
    contacts: [{ name: '林夕', profile: {}, learning: {} }],
    automation: {
      paused: false,
      sparkTasks: [{ id: 'st-1', name: '林夕', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '' }],
    },
  })
  const logs = []
  const sentRecords = []

  // 4a. 非法文本（无锚点 / 群发感）被 validateOpener 拦截，不调用 send
  let mode = 'invalid'
  const engine = createSparkTaskEngine({
    storage,
    ai: {
      draftSparkTaskMessage: async () => {
        if (mode === 'invalid') {
          return { ok: true, text: '在吗', anchors: ['周末露营天幕'] }
        }
        if (mode === 'null') {
          return null
        }
        return { ok: true, text: '周末露营天幕搭得咋样了，好用吗？', anchors: ['周末露营天幕'] }
      },
    },
    sendMessage: async (name, text, meta) => {
      if (mode === 'failSend') throw new Error('MOCK_SEND_FAIL')
      sentRecords.push({ name, text, meta })
    },
    hasActivityToday: () => false,
    log: (type, message, detail) => logs.push({ type, message, detail }),
  })

  const r1 = await engine.tick(nowMs)
  assert.equal(r1.results[0].status, 'rejected')
  assert.ok(r1.results[0].violations.length > 0)
  assert.equal(sentRecords.length, 0)
  assert.equal(storage.get().automation.sparkTasks[0].lastSentDate, '')
  assert.ok(logs.some((l) => l.type === 'spark_task_rejected' && Array.isArray(l.detail.violations)))

  // 4b. null 草稿不发送
  mode = 'null'
  const rNull = await engine.tick(nowMs)
  assert.equal(rNull.results[0].status, 'skipped')
  assert.equal(sentRecords.length, 0)

  // 4c. sendMessage 失败记 log 不重试、不写 lastSentDate
  mode = 'failSend'
  const rFail = await engine.tick(nowMs)
  assert.equal(rFail.results[0].status, 'failed')
  assert.equal(storage.get().automation.sparkTasks[0].lastSentDate, '')
  assert.ok(logs.some((l) => l.type === 'spark_task_failed'))

  // 4d. 合法文本通过校验 → 调用 sendMessage → 回写 lastSentDate=today → 同日再次 tick 跳过
  mode = 'valid'
  const rOk = await engine.tick(nowMs)
  assert.equal(rOk.results[0].status, 'sent')
  assert.equal(sentRecords.length, 1)
  assert.deepEqual(sentRecords[0].meta, { source: 'spark-task', taskId: 'st-1' })
  assert.equal(storage.get().automation.sparkTasks[0].lastSentDate, today)
  assert.ok(logs.some((l) => l.type === 'spark_task_sent'))

  const rRepeat = await engine.tick(nowMs + 60 * 1000)
  assert.equal(rRepeat.results[0].status, 'not_due')
  assert.equal(sentRecords.length, 1, '同一任务同一天不得重复发送')
})

test('5. DouyinService 旧入口仍封死、hasActivityToday 与 shouldSleepChatWindow 判定正确', async () => {
  const now = new Date('2026-12-02T07:55:00')
  const today = localDateKey(now)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-spark-auto-'))
  try {
    const storage = new JsonStorage(dir)
    const svc = new DouyinService({ storage, ai: {} })
    await assert.rejects(() => svc.sendTask('测试', {}), /已永久下线/)
    await assert.rejects(() => svc.sendAiSparkTask('测试', {}), /已永久下线/)

    // hasActivityToday 判据校验：只认真实收发（sendHistory / 对方入站记录）
    assert.equal(svc.hasActivityToday('张三', now), false)
    storage.update({ sendHistory: [{ at: '2026-12-02T01:00:00', name: '张三', kind: 'text' }] })
    assert.equal(svc.hasActivityToday('张三', now), true)
    assert.equal(svc.hasActivityToday('李四', now), false)
    // 2026-12-03 修复：lastSentPairs / lastSeenPairs 的 at 是整表批量盖戳（非逐条真实时间），
    // 不再算「当天往来」——以下两条原断言断言的正是被废除的误判行为，故同步改为 false。
    storage.update({ lastSentPairs: [{ at: now.getTime(), name: '李四', text: 'hi' }] })
    assert.equal(svc.hasActivityToday('李四', now), false, 'lastSentPairs 批量戳不算往来')
    storage.update({ lastSeenPairs: [{ at: now.getTime(), name: '王五', preview: 'hello' }] })
    assert.equal(svc.hasActivityToday('王五', now), false, 'lastSeenPairs 轮询戳不算往来')

    // shouldSleepChatWindow: 新 sparkTasks 距触发 <=10 分钟唤醒，昨天发过的 everyOtherDay 仍休眠，今日已发仍休眠
    assert.equal(
      shouldSleepChatWindow({
        config: { autoReply: false, sparks: [], sparkTasks: [{ id: '1', name: 'A', time: '08:00', freq: 'daily', enabled: true, lastSentDate: '' }] },
        settings: {},
        now,
      }),
      false,
    )
    assert.equal(
      shouldSleepChatWindow({
        config: { autoReply: false, sparks: [], sparkTasks: [{ id: '1', name: 'A', time: '08:00', freq: 'daily', enabled: true, lastSentDate: today }] },
        settings: {},
        now,
      }),
      true,
    )
    assert.equal(
      shouldSleepChatWindow({
        config: { autoReply: false, sparks: [], sparkTasks: [{ id: '1', name: 'A', time: '08:00', freq: 'everyOtherDay', enabled: true, lastSentDate: '2026-12-01' }] },
        settings: {},
        now,
      }),
      true,
    )
    assert.equal(
      shouldSleepChatWindow({
        config: { autoReply: false, sparks: [], sparkTasks: [{ id: '1', name: 'A', time: '08:00', freq: 'everyOtherDay', enabled: true, lastSentDate: '2026-11-30' }] },
        settings: {},
        now,
      }),
      false,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('6. AiService.draftSparkTaskMessage：仅取带出处材料、replyPrimary 主 / flash 兜底、防编造与护栏', async () => {
  providerCooldowns.clear()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-spark-ai-'))
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      providers: [
        { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://example.com/v1' },
        { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1' },
      ],
    })
    const calls = []
    let replyText = '你新买的露营天幕后来搭起来试了吗？'
    let failPrimaryEmpty = false
    const ai = new AiService(storage, {
      memoryDir: path.join(dir, 'mem'),
      transport: async (_url, _opts, bodyRaw) => {
        const body = JSON.parse(bodyRaw)
        calls.push(body)
        if (failPrimaryEmpty && body.model === 'gemini-4-hydrogen') {
          return { choices: [{ message: { content: '' } }] }
        }
        return {
          choices: [{ message: { content: replyText } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }
      },
    })

    const contact = {
      name: '林夕',
      profile: {},
      learning: {
        messages: [
          { role: 'contact', text: '周末想找草坪试试天幕', at: '2026-12-01T10:00:00Z' },
        ],
        facts: [
          { text: '新买了露营天幕', source_quote: '新买了露营天幕还没开封' },
          { text: '没有出处的猜测事实', source_quote: '' },
        ],
        topicLog: [{ text: '露营装备挑选', at: '2026-12-01T10:05:00Z' }],
      },
    }

    // 6a. 正常走 hydrogen + max_tokens >= 8192 + 返回 anchors（不含无出处事实）
    const res = await ai.draftSparkTaskMessage({ contact, now: new Date('2026-12-02T10:00:00').getTime() })
    assert.equal(res.ok, true)
    assert.equal(res.model, 'gemini-4-hydrogen')
    assert.ok(calls[0].max_tokens >= 8192)
    assert.ok(res.anchors.includes('新买了露营天幕'))
    assert.ok(!res.anchors.includes('没有出处的猜测事实'))
    assert.ok(!calls[0].messages[0].content.includes('永不自动发送'))

    // 6b. hydrogen 空回时自动 failover 到 flash
    failPrimaryEmpty = true
    const resFallback = await ai.draftSparkTaskMessage({ contact, now: new Date('2026-12-02T10:00:00').getTime() })
    assert.equal(resFallback.ok, true)
    assert.equal(resFallback.model, 'gemini-3.8-flash')
    failPrimaryEmpty = false
    providerCooldowns.clear()

    // 6c. 编造未出现实体（如杭州）被防编造拦截；v1.3.8 起再生封顶后回退轮换兜底问候，
    // 不再 return null 让引擎每 tick 整轮重烧
    replyText = '你新买的露营天幕带去杭州草坪试了吗？'
    const resFab = await ai.draftSparkTaskMessage({ contact, now: new Date('2026-12-02T10:00:00').getTime() })
    assert.equal(resFab.ok, true)
    assert.equal(resFab.fallback, true)
    assert.ok(resFab.text && !resFab.text.includes('杭州'), `兜底问候不得带编造实体：${resFab.text}`)

    // 6d. handoff / 熔断联系人返回 null
    const resHandoff = await ai.draftSparkTaskMessage({
      contact: { ...contact, profile: { handoff: true } },
      now: new Date('2026-12-02T10:00:00').getTime(),
    })
    assert.equal(resHandoff, null)
  } finally {
    providerCooldowns.clear()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('7. 天气/热点/旧入口零引用静态断言', () => {
  const root = path.resolve(__dirname, '..')
  const engineSrc = fs.readFileSync(path.join(root, 'electron', 'spark-task-engine.cjs'), 'utf8')
  const tasksJsSrc = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'tasks.js'), 'utf8')
  const aiSrc = fs.readFileSync(path.join(root, 'electron', 'ai-service.cjs'), 'utf8')
  const methodIdx = aiSrc.indexOf('async draftSparkTaskMessage(')
  const exportsIdx = aiSrc.indexOf('\nmodule.exports =', methodIdx)
  assert.ok(methodIdx > 0 && exportsIdx > methodIdx, 'ai-service.cjs 应包含 draftSparkTaskMessage')
  const draftSparkTaskSrc = aiSrc.slice(methodIdx, exportsIdx)

  const forbidden = ['weatherCity', 'fetchWeatherContext', 'draftSparkMessage', 'hotTopic', '热点']
  for (const [label, code] of [
    ['spark-task-engine.cjs', engineSrc],
    ['tasks.js', tasksJsSrc],
    ['draftSparkTaskMessage', draftSparkTaskSrc],
  ]) {
    for (const token of forbidden) {
      assert.equal(code.includes(token), false, `${label} 不得引用 ${token}`)
    }
  }
})

test('8. 跳过日志去重：同任务同日同原因多次跳过只落 1 条日志且计数正确', async () => {
  const day1 = new Date('2026-12-02T10:00:00').getTime()
  const storage = makeMemStorage({
    contacts: [{ name: '林夕', profile: {}, learning: {} }],
    automation: {
      paused: false,
      sparkTasks: [{ id: 'st-dedup', name: '林夕', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '' }],
    },
  })
  const logs = []
  const engine = createSparkTaskEngine({
    storage,
    ai: { draftSparkTaskMessage: async () => ({ ok: true, text: '在吗', anchors: ['x'] }) },
    sendMessage: async () => {},
    hasActivityToday: () => true,
    log: (type, message, detail) => logs.push({ type, message, detail }),
  })

  for (let i = 0; i < 5; i += 1) {
    const r = await engine.tick(day1 + i * 60000)
    assert.equal(r.results[0].status, 'skipped')
    assert.equal(r.results[0].skipCount, i + 1)
    assert.equal(r.results[0].logEmitted, i === 0)
  }

  const skipLogs = logs.filter((l) => l.type === 'spark_task_skipped')
  assert.equal(skipLogs.length, 1, '同任务同日同原因 5 次跳过只写 1 条日志')
  assert.equal(skipLogs[0].detail.reason, 'activity_today')
  const stats = engine.getSkipStats()
  assert.equal(stats.entries[`st-dedup|${localDateKey(day1)}|activity_today`].count, 5)
})

test('9. 跳过日志去重：不同原因分开记、sent/failed/rejected 照常逐条记', async () => {
  const day1 = new Date('2026-12-02T10:00:00').getTime()
  const storage = makeMemStorage({
    contacts: [{ name: '林夕', profile: {}, learning: {} }],
    automation: {
      paused: false,
      aiDisabledContacts: [],
      sparkTasks: [{ id: 'st-multi', name: '林夕', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '' }],
    },
  })
  const logs = []
  let active = true
  let draftMode = 'empty'
  const engine = createSparkTaskEngine({
    storage,
    ai: {
      draftSparkTaskMessage: async () => {
        if (draftMode === 'empty') return null
        if (draftMode === 'invalid') return { ok: true, text: '在吗', anchors: ['天幕'] }
        return { ok: true, text: '周末露营天幕搭起来试了吗？', anchors: ['露营天幕'] }
      },
    },
    sendMessage: async () => { throw new Error('MOCK_NET_ERR') },
    hasActivityToday: () => active,
    log: (type, message, detail) => logs.push({ type, message, detail }),
  })

  // 原因1：activity_today（跑两次只落 1 条）
  await engine.tick(day1)
  await engine.tick(day1 + 1000)
  assert.equal(logs.filter((l) => l.type === 'spark_task_skipped' && l.detail.reason === 'activity_today').length, 1)

  // 原因2：ai_disabled（跑两次只落 1 条）
  active = false
  storage.update({ automation: { ...storage.get().automation, aiDisabledContacts: ['林夕'] } })
  await engine.tick(day1 + 2000)
  await engine.tick(day1 + 3000)
  assert.equal(logs.filter((l) => l.type === 'spark_task_skipped' && l.detail.reason === 'ai_disabled').length, 1)

  // 原因3：empty_draft（跑两次只落 1 条）
  storage.update({ automation: { ...storage.get().automation, aiDisabledContacts: [] } })
  await engine.tick(day1 + 4000)
  await engine.tick(day1 + 5000)
  assert.equal(logs.filter((l) => l.type === 'spark_task_draft_skipped' && l.detail.reason === 'empty_draft').length, 1)

  // rejected 与 failed 照常逐条记
  draftMode = 'invalid'
  await engine.tick(day1 + 6000)
  await engine.tick(day1 + 7000)
  assert.equal(logs.filter((l) => l.type === 'spark_task_rejected').length, 2)

  draftMode = 'valid'
  await engine.tick(day1 + 8000)
  await engine.tick(day1 + 9000)
  assert.equal(logs.filter((l) => l.type === 'spark_task_failed').length, 2)
})

test('10. 跳过日志去重：跨日重新记且昨日计数清零', async () => {
  const day1 = new Date('2026-12-02T10:00:00').getTime()
  const day2 = new Date('2026-12-03T10:00:00').getTime()
  const day1Key = localDateKey(day1)
  const day2Key = localDateKey(day2)
  const storage = makeMemStorage({
    contacts: [{ name: '林夕', profile: {}, learning: {} }],
    automation: {
      paused: false,
      sparkTasks: [{ id: 'st-day', name: '林夕', time: '09:00', freq: 'daily', enabled: true, lastSentDate: '' }],
    },
  })
  const logs = []
  const engine = createSparkTaskEngine({
    storage,
    ai: { draftSparkTaskMessage: async () => null },
    sendMessage: async () => {},
    hasActivityToday: () => true,
    log: (type, message, detail) => logs.push({ type, message, detail }),
  })

  // Day 1: 跳过 3 次 → 1 条日志，计数 3
  await engine.tick(day1)
  await engine.tick(day1 + 1000)
  await engine.tick(day1 + 2000)
  assert.equal(logs.filter((l) => l.type === 'spark_task_skipped').length, 1)
  assert.equal(engine.getSkipStats().entries[`st-day|${day1Key}|activity_today`].count, 3)

  // Day 2: 跨日清空旧计数并重新记 1 条新日志，计数从 1 开始
  await engine.tick(day2)
  await engine.tick(day2 + 1000)
  const skipLogs = logs.filter((l) => l.type === 'spark_task_skipped')
  assert.equal(skipLogs.length, 2)
  assert.equal(skipLogs[1].detail.date, day2Key)
  const statsDay2 = engine.getSkipStats()
  assert.equal(statsDay2.date, day2Key)
  assert.equal(statsDay2.entries[`st-day|${day1Key}|activity_today`], undefined, '跨日后前一日运行态计数应清零')
  assert.equal(statsDay2.entries[`st-day|${day2Key}|activity_today`].count, 2)
})
