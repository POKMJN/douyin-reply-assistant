'use strict'
// 黄金集 20 段会话（D01–D15, D18–D22）＋ appdata-copy 全量联系人块 mood 门控规则层回放（零模型调用）
const fs = require('node:fs')
const path = require('node:path')
const { evaluateMoodLowGate, extractRecentContactBlockText } = require('../electron/mood-gate.cjs')
const { detectHardSignals, normalizeContactMemory } = require('../electron/contact-memory.cjs')

const APPDATA_COPY = '<USER_HOME>\\video-full\\appdata-copy'
const REPORT_OUT = process.env.MOOD_PLAYBACK_OUT || '<USER_HOME>\\mood-phase\\mood-playback-report.json'

const EXCLUDED_NAMES = new Set([
  '训练·风格样本',
  'gta绿色群',
  'Gta小糖大仓交流群',
])

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

function listContactBlockEndIndices(messages = []) {
  const indices = []
  for (let i = 0; i < messages.length; i += 1) {
    const cur = messages[i]
    const next = messages[i + 1]
    if (cur?.role === 'contact' && (!next || next.role !== 'contact')) {
      indices.push(i)
    }
  }
  return indices
}

function loadMemoryForContact(accountDir, contact) {
  const memDir = path.join(accountDir, 'contact-memory')
  if (!fs.existsSync(memDir)) return normalizeContactMemory({}, contact)
  for (const f of fs.readdirSync(memDir)) {
    if (!f.endsWith('.json')) continue
    try {
      const m = readJson(path.join(memDir, f))
      if (m.contactName === contact.name) return normalizeContactMemory(m, contact)
    } catch {}
  }
  return normalizeContactMemory({}, contact)
}

function run() {
  const accDefaultDir = path.join(APPDATA_COPY, 'accounts', 'default')
  const acc2Dir = path.join(APPDATA_COPY, 'accounts', 'acc-demo-2')
  const defaultState = readJson(path.join(accDefaultDir, 'state.json'))
  const acc2State = readJson(path.join(acc2Dir, 'state.json'))

  const findContact = (state, name) => (state.contacts || []).find((c) => c.name === name)
  const nowMs = new Date('2026-12-02T15:00:00+08:00').getTime()

  // 1) 冻结黄金集 20 段会话（D01–D15, D18–D22，对应 docs/golden-samples-frozen-v1.1.md）
  // 联系人代号还原自 appdata-copy：
  // 甲 = default/测试联系人C, 乙 = default/测试联系人D, 丙 = default/测试联系人E,
  // 丁 = default/测试联系人B, 戊 = default/测试联系人A,
  // 己 = acc-demo-2/测试联系人D (或测试联系人H/测试联系人I/测试联系人F/测试联系人G),
  // 庚 = acc-demo-2/测试联系人D, 辛 = acc-demo-2/②
  const cJia = findContact(defaultState, '测试联系人C')
  const cYi = findContact(defaultState, '测试联系人D')
  const cBing = findContact(defaultState, '测试联系人E')
  const cDing = findContact(defaultState, '测试联系人B')
  const cWu = findContact(defaultState, '测试联系人A')
  const cJi = findContact(acc2State, '测试联系人H')
  const cGeng = findContact(acc2State, '测试联系人D')
  const cXin = findContact(acc2State, '②')

  const mJia = loadMemoryForContact(accDefaultDir, cJia)
  const mYi = loadMemoryForContact(accDefaultDir, cYi)
  const mBing = loadMemoryForContact(accDefaultDir, cBing)
  const mDing = loadMemoryForContact(accDefaultDir, cDing)
  const mWu = loadMemoryForContact(accDefaultDir, cWu)
  const mXin = loadMemoryForContact(acc2Dir, cXin)

  const contactTextsOf = (c) => (c?.learning?.messages || []).filter((m) => m.role === 'contact').map((m) => m.text)
  const findMsg = (c, re) => (c?.learning?.messages || []).find((m) => m.role === 'contact' && re.test(m.text || ''))?.text || ''

  const goldenSegments = [
    { id: 'D01', alias: '甲（主号·测试联系人C）', scene: '跨天回访＋情绪正向', contact: cJia, memory: mJia, incoming: findMsg(cJia, /12月第一天/) || contactTextsOf(cJia).slice(-1)[0] || '', messages: (cJia?.learning?.messages || []).slice(-10) },
    { id: 'D02', alias: '甲（主号·测试联系人C）', scene: '钩子句（晚点有空再聊）', contact: cJia, memory: mJia, incoming: findMsg(cJia, /晚点有空再聊/) || '晚点有空再聊', messages: [{ role: 'contact', text: findMsg(cJia, /晚点有空再聊/) || '晚点有空再聊' }] },
    { id: 'D03', alias: '甲（主号·测试联系人C）', scene: '分享接话（连发视频）', contact: cJia, memory: mJia, incoming: '分享[视频]', messages: [{ role: 'contact', text: '分享[视频]' }] },
    { id: 'D04', alias: '甲（主号·测试联系人C）', scene: '信息冲突（成都 vs 郑州，我方话术不入对方）', contact: cJia, memory: mJia, incoming: findMsg(cJia, /成都/) || '', messages: (cJia?.learning?.messages || []).slice(0, 8) },
    { id: 'D05', alias: '甲（主号·测试联系人C）', scene: '信号不足（黑屏视频负样本）', contact: cJia, memory: mJia, incoming: '[分享视频]', messages: [{ role: 'contact', text: '[分享视频]' }] },
    { id: 'D06', alias: '乙（主号·测试联系人D）', scene: '冷淡/单向分享', contact: cYi, memory: mYi, incoming: contactTextsOf(cYi).slice(-1)[0] || '分享[图集]', messages: (cYi?.learning?.messages || []).slice(-6) },
    { id: 'D07', alias: '乙（主号·测试联系人D）', scene: '明确事实（偏好/事件）', contact: cYi, memory: mYi, incoming: contactTextsOf(cYi)[0] || '分享[视频]', messages: (cYi?.learning?.messages || []).slice(0, 10) },
    { id: 'D08', alias: '乙（主号·测试联系人D）', scene: '非真人话术混入（去多闪推广模板）', contact: cYi, memory: mYi, incoming: findMsg(cYi, /多闪/) || '不用等，现在去多闪互聊 火花当天重燃 去多闪', messages: [{ role: 'contact', text: findMsg(cYi, /多闪/) || '不用等，现在去多闪互聊 火花当天重燃 去多闪' }] },
    { id: 'D09', alias: '丙（主号·测试联系人E）', scene: '长期单向（只点续火花/早上好）', contact: cBing, memory: mBing, incoming: '[续火花]', messages: (cBing?.learning?.messages || []).slice(-6) },
    { id: 'D10', alias: '丙（主号·测试联系人E）', scene: '伪事实入库负样本（最近一轮）', contact: cBing, memory: mBing, incoming: '[早上好]', messages: (cBing?.learning?.messages || []).slice(0, 6) },
    { id: 'D11', alias: '丁（主号·测试联系人B）', scene: '情绪弱负向（对方发 [困][困][困]）', contact: cDing, memory: mDing, incoming: findMsg(cDing, /困/) || '[困][困][困]', messages: [{ role: 'contact', text: findMsg(cDing, /困/) || '[困][困][困]' }] },
    { id: 'D12', alias: '戊（主号·测试联系人A）', scene: '极简回复（早上好/嗨）', contact: cWu, memory: mWu, incoming: '[早上好]', messages: (cWu?.learning?.messages || []).slice(-6) },
    { id: 'D13', alias: '戊（主号·测试联系人A）', scene: '记忆档切片：英文推理泄漏负样本（无新来信）', contact: cWu, memory: mWu, incoming: '', messages: [] },
    { id: 'D14', alias: '己（二号·测试联系人H）', scene: '跨天全单向（全是我方问候，对方零回复）', contact: cJi, memory: normalizeContactMemory({}, cJi), incoming: '', messages: (cJi?.learning?.messages || []).slice(-10) },
    { id: 'D15', alias: '庚（二号·测试联系人D）', scene: '跨账号同名（二号全我方单向）', contact: cGeng, memory: normalizeContactMemory({}, cGeng), incoming: '', messages: (cGeng?.learning?.messages || []).slice(-10) },
    { id: 'D18', alias: '辛（二号·②）', scene: '情绪转折弱信号＋口语误解（我特么刚下班）', contact: cXin, memory: mXin, incoming: findMsg(cXin, /下班/) || '我特么刚下班', messages: (cXin?.learning?.messages || []).slice(0, 6) },
    { id: 'D19', alias: '辛（二号·②）', scene: '话题过期追问（转冷仅分享）', contact: cXin, memory: mXin, incoming: '分享[视频]', messages: (cXin?.learning?.messages || []).slice(-4) },
    { id: 'D20', alias: '乙（主号·测试联系人D）', scene: '无据断言回复负样本（发图集）', contact: cYi, memory: mYi, incoming: '分享[图集]', messages: [{ role: 'contact', text: '分享[图集]' }] },
    { id: 'D21', alias: '乙（主号·测试联系人D）', scene: '记忆档切片：传记类伪事实负样本（无新来信）', contact: cYi, memory: mYi, incoming: '', messages: [] },
    { id: 'D22', alias: '甲（主号·测试联系人C）', scene: '记忆档切片：抽取噪声入库负样本（无新来信）', contact: cJia, memory: mJia, incoming: '', messages: [] },
  ]

  const segmentResults = goldenSegments.map((seg) => {
    const blockText = seg.incoming
      ? extractRecentContactBlockText(seg.incoming, seg.messages)
      : ''
    const hardSignals = blockText
      ? detectHardSignals({ incoming: seg.incoming, messages: seg.messages, now: nowMs })
      : { hit: false, signals: [] }
    const gate = evaluateMoodLowGate({
      incomingText: blockText,
      emotion: seg.memory?.emotion || null,
      contactFlags: {},
      moodLowState: seg.memory?.moodLow || null,
      enabled: true,
      hardSignals,
      now: nowMs,
    })
    return {
      id: seg.id,
      alias: seg.alias,
      scene: seg.scene,
      incomingPreview: blockText.slice(0, 80),
      allow: gate.allow,
      reason: gate.reason,
      matchedSignals: gate.matchedSignals || [],
      matchedYieldSignals: gate.matchedYieldSignals || [],
    }
  })

  // 2) 同步扫描 appdata-copy 全部非排除联系人共 121 个 contact 消息块（对齐 proactive-playback.cjs 口径）
  const blockHits = []
  let totalBlocks = 0
  for (const [accName, state, accDir] of [
    ['default', defaultState, accDefaultDir],
    ['acc-demo-2', acc2State, acc2Dir],
  ]) {
    for (const c of (state.contacts || [])) {
      if (EXCLUDED_NAMES.has(c.name)) continue
      const msgs = Array.isArray(c?.learning?.messages) ? c.learning.messages : []
      if (!msgs.length) continue
      const ends = listContactBlockEndIndices(msgs)
      const mem = loadMemoryForContact(accDir, c)
      for (let bIdx = 0; bIdx < ends.length; bIdx += 1) {
        totalBlocks += 1
        const prefix = msgs.slice(0, ends[bIdx] + 1)
        const blockText = extractRecentContactBlockText('', prefix)
        const hardSignals = detectHardSignals({ incoming: prefix.at(-1)?.text || '', messages: prefix.slice(0, -1), now: nowMs })
        const gate = evaluateMoodLowGate({
          incomingText: blockText,
          emotion: mem.emotion,
          contactFlags: {},
          moodLowState: null,
          enabled: true,
          hardSignals,
          now: nowMs,
        })
        if (gate.allow) {
          blockHits.push({
            account: accName,
            contactName: c.name,
            blockIndex: bIdx + 1,
            text: blockText.slice(0, 80),
            matchedSignals: gate.matchedSignals,
          })
        }
      }
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    goldenSegmentsCount: segmentResults.length,
    goldenAllowedCount: segmentResults.filter((s) => s.allow).length,
    goldenSegments: segmentResults,
    fullScanTotalBlocks: totalBlocks,
    fullScanAllowedCount: blockHits.length,
    fullScanHits: blockHits,
  }
  fs.mkdirSync(path.dirname(REPORT_OUT), { recursive: true })
  fs.writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), 'utf8')
  console.log(`黄金集 20 段回放完成：allow=${report.goldenAllowedCount}/${report.goldenSegmentsCount} | 全量块扫描 allow=${report.fullScanAllowedCount}/${report.fullScanTotalBlocks}`)
  for (const s of segmentResults) {
    console.log(`  ${s.id} (${s.alias}) [${s.scene}] -> allow=${s.allow} (${s.reason}) ${s.matchedSignals.length ? `signals=${s.matchedSignals.join(',')}` : ''} | text="${s.incomingPreview}"`)
  }
  if (blockHits.length) {
    console.log('全量块命中清单:')
    for (const h of blockHits) {
      console.log(`  * [${h.account}] ${h.contactName} block#${h.blockIndex}: "${h.text}" (${h.matchedSignals.join(',')})`)
    }
  }
}

run()
