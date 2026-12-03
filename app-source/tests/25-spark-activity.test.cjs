// 续火花「当天已有往来」判据修复单测（2026-12-03，全离线 stub）
// 病根：hasActivityToday 曾把 lastSeenPairs（每轮轮询全表盖戳）与 lastSentPairs（每次发送
// 全表盖戳）也算往来，软件一开人人「今天见过」，5 个 08:00 任务全被 activity_today 跳过。
// 修复后判据只认真实收发：① sendHistory（逐条真实时间）② 对方入站记录
// （contacts[].learning.messages 中 role=contact 且带真实 at 的条目）。
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage, defaults } = require('../electron/storage.cjs')
const { DouyinService } = require('../electron/automation.cjs')
const { createSparkTaskEngine, localDateKey } = require('../electron/spark-task-engine.cjs')

const NOW = new Date(2026, 11, 3, 8, 5, 0) // 本地时间 2026-12-03 08:05
const TODAY_AM = new Date(2026, 11, 3, 7, 30, 0).toISOString()
const YESTERDAY_PM = new Date(2026, 11, 2, 21, 30, 0).toISOString()

function makeSvc() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-sfix-'))
  const storage = new JsonStorage(dir)
  const svc = new DouyinService({ storage, ai: {} })
  return { dir, storage, svc }
}

test('1. 只有 lastSeenPairs / lastSentPairs 今天（批量戳）→ 不算往来', () => {
  const { dir, storage, svc } = makeSvc()
  try {
    storage.update({
      lastSeenPairs: [{ name: '甲', preview: '在吗', at: NOW.getTime() }],
      lastSentPairs: [{ name: '甲', text: 'hi', at: NOW.getTime() }],
    })
    assert.equal(svc.hasActivityToday('甲', NOW), false, 'pairs 批量戳不得算往来（误拦回归）')
    storage.update({ lastSeenPairs: [{ name: '乙', preview: 'hello', at: NOW.getTime() }] })
    assert.equal(svc.hasActivityToday('乙', NOW), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. sendHistory 今天有该联系人 → 算往来；他人不算', () => {
  const { dir, storage, svc } = makeSvc()
  try {
    storage.update({ sendHistory: [{ at: TODAY_AM, name: '甲', kind: 'text' }] })
    assert.equal(svc.hasActivityToday('甲', NOW), true)
    assert.equal(svc.hasActivityToday('乙', NOW), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. 全部记录都是昨天 → 不算往来', () => {
  const { dir, storage, svc } = makeSvc()
  try {
    storage.update({
      sendHistory: [{ at: YESTERDAY_PM, name: '甲', kind: 'text' }],
      lastSeenPairs: [{ name: '甲', preview: '在吗', at: new Date(YESTERDAY_PM).getTime() }],
      lastSentPairs: [{ name: '甲', text: 'hi', at: new Date(YESTERDAY_PM).getTime() }],
      contacts: [{
        name: '甲',
        learning: { messages: [{ role: 'contact', text: '在吗', at: YESTERDAY_PM }] },
      }],
    })
    assert.equal(svc.hasActivityToday('甲', NOW), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('4. 对方今天发来且被收集到（learning.messages 带 at）→ 算往来', () => {
  const { dir, storage, svc } = makeSvc()
  try {
    storage.update({
      contacts: [
        { name: '甲', learning: { messages: [{ role: 'contact', text: '在吗', at: TODAY_AM }] } },
        { name: '乙', learning: { messages: [{ role: 'me', text: '我发的', at: TODAY_AM }] } },
        { name: '丙', learning: { messages: [{ role: 'contact', text: '无时间旧消息' }] } },
      ],
    })
    assert.equal(svc.hasActivityToday('甲', NOW), true, '对方入站今天应算往来')
    assert.equal(svc.hasActivityToday('乙', NOW), false, '只有 role=me 的记录不算对方往来')
    assert.equal(svc.hasActivityToday('丙', NOW), false, '无 at 的旧历史不算往来')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('5. 源码锁：hasActivityToday 不再引用 pairs 判据', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'electron', 'automation.cjs'), 'utf8')
  const start = src.indexOf('hasActivityToday(name')
  assert.ok(start > 0, '应找到 hasActivityToday')
  const body = src.slice(start, src.indexOf('\n  }', start))
  assert.ok(!body.includes('state.lastSeenPairs'), '函数体不得再读取 state.lastSeenPairs')
  assert.ok(!body.includes('state.lastSentPairs'), '函数体不得再读取 state.lastSentPairs')
  assert.ok(body.includes('sendHistory'), '应保留 sendHistory 判据')
  assert.ok(body.includes("role === 'contact'"), '应含对方入站判据')
})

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

test('6. 引擎联动（真实 hasActivityToday）：pairs-only 应发、sendHistory 今天应跳过', async () => {
  const today = localDateKey(NOW)
  const storage = makeMemStorage({
    automation: {
      sparkTasks: [
        { id: 'st-a', name: '甲', time: '08:00', freq: 'daily', enabled: true, lastSentDate: '' },
        { id: 'st-b', name: '乙', time: '08:00', freq: 'daily', enabled: true, lastSentDate: '' },
      ],
    },
    sendHistory: [{ at: TODAY_AM, name: '乙', kind: 'text' }],
    lastSeenPairs: [
      { name: '甲', preview: '在吗', at: NOW.getTime() },
      { name: '乙', preview: '在吗', at: NOW.getTime() },
    ],
    lastSentPairs: [
      { name: '甲', text: 'hi', at: NOW.getTime() },
      { name: '乙', text: 'hi', at: NOW.getTime() },
    ],
    contacts: [
      { name: '甲', learning: { messages: [] } },
      { name: '乙', learning: { messages: [] } },
    ],
  })
  const svc = new DouyinService({ storage, ai: {} })
  const sent = []
  const engine = createSparkTaskEngine({
    storage,
    ai: {
      draftSparkTaskMessage: async () => ({
        ok: true,
        text: '周末露营天幕搭得咋样了，好用吗？',
        anchors: ['周末露营天幕'],
        model: 'stub',
      }),
    },
    sendMessage: async (name, text, meta) => { sent.push({ name, text, meta }) },
    hasActivityToday: (name, ms) => svc.hasActivityToday(name, ms),
    getContact: (name) => ({ name }),
    log: () => {},
  })
  const res = await engine.tick(NOW.getTime())
  const byName = Object.fromEntries(res.results.map((r) => [r.name, r]))
  assert.equal(byName['甲'].status, 'sent', '甲只有 pairs 戳，应正常发出')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].name, '甲')
  assert.equal(byName['乙'].status, 'skipped', '乙今天已有真实发送，应跳过')
  assert.equal(byName['乙'].reason, 'activity_today')
  const tasks = storage.get().automation.sparkTasks
  assert.equal(tasks.find((t) => t.id === 'st-a').lastSentDate, today)
  assert.equal(tasks.find((t) => t.id === 'st-b').lastSentDate, '')
})
