// UI 4b 隔离试运行：真实账本写入 + CDP 全新面交互审计 + 响应式断点 + 真机清单 a-f 留证
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { ContactMemoryStore, DAY_MS } = require('../electron/contact-memory.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const { SharedProvidersStore } = require('../electron/providers-store.cjs')
const { emptyCostLedger } = require('../electron/cost-gate.cjs')
const { localIsoDateKey } = require('../electron/ui-state-helpers.cjs')
const { resolveEffectiveMode } = require('../electron/mode-resolver.cjs')
const { createProactiveEngine } = require('../electron/proactive-engine.cjs')

const root = path.resolve(__dirname, '..')
const userData = path.join(root, 'trial-userdata-ui4b')
const shots = path.join(root, 'screenshots-ui4b')
const outDir = 'C:\\Users\\Administrator\\ui-4b\\out'
const exe = 'C:\\Users\\Administrator\\video-full\\electron-clean\\electron.exe'

function seedTrialData() {
  fs.rmSync(userData, { recursive: true, force: true })
  const accId = 'default'
  const accDir = path.join(userData, 'accounts', accId)
  fs.mkdirSync(accDir, { recursive: true })
  fs.mkdirSync(shots, { recursive: true })
  fs.mkdirSync(outDir, { recursive: true })

  fs.writeFileSync(path.join(userData, 'accounts.json'), JSON.stringify({
    active: accId,
    list: [
      { id: accId, name: '试运行主号' },
      { id: 'acc-backup', name: '备用测试号' },
    ],
  }, null, 2), 'utf8')
  fs.mkdirSync(path.join(userData, 'accounts', 'acc-backup'), { recursive: true })
  new JsonStorage(path.join(userData, 'accounts', 'acc-backup'))

  const provStore = new SharedProvidersStore(userData)
  provStore.save([
    { name: '主模型·Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', capabilities: ['vision'] },
    { name: '备模型·Flash', model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', capabilities: ['vision'] },
  ])

  const now = Date.now()
  const todayIso = localIsoDateKey(now)
  const isoAgo = (ms) => new Date(now - ms).toISOString()

  const storage = new JsonStorage(accDir)
  const memStore = new ContactMemoryStore({ storage, memoryDir: path.join(accDir, 'contact-memory') })

  const contacts = [
    {
      id: 'c-linxi',
      name: '林夕（熟客）',
      unread: true,
      preview: '周末要不要去露营呀',
      profile: {
        relationship: '摄影老友',
        call: '夕姐',
        personality: '爱户外、爱猫',
        tone: '轻松幽默',
        frequency: 'instant',
        modeOverride: 'full',
        examples: ['行呀，周末天气不错正好出门晒晒'],
      },
      learning: {
        messages: [
          { role: 'contact', text: '最近新买了个天幕还没开封', at: isoAgo(3 * 3600000) },
          { role: 'me', text: '可以呀，挑个晴天去草坪试试', at: isoAgo(2 * 3600000), model: 'gemini-4-hydrogen', effectiveMode: 'full', modeSource: 'contact', mediaTier: 'M0' },
          { role: 'contact', text: '周末要不要去露营呀', at: isoAgo(1800000) },
        ],
        facts: [],
        topicLog: [{ at: isoAgo(2 * 3600000), text: '讨论周末露营和天幕装备' }],
        mediaLog: [{ at: isoAgo(24 * 3600000), kind: 'video', summary: '分享了户外草坪露营搭建天幕视频' }],
        ownerStyle: { summary: '短句随口、带呀/呢' },
      },
    },
    {
      id: 'c-chenmo',
      name: '陈默（熔断）',
      unread: false,
      preview: '别发了，找真人客服处理',
      profile: {
        relationship: '合作客户',
        call: '陈总',
        handoff: true,
        handoffReason: 'boundary_risk',
      },
      learning: {
        messages: [
          { role: 'contact', text: '我在杭州做电商运营，平时不吃香菜', at: isoAgo(48 * 3600000) },
          { role: 'me', text: '记下了陈总，有需要随时跟我说', at: isoAgo(47 * 3600000), model: 'gemini-3.8-flash', effectiveMode: 'economy', modeSource: 'global', mediaTier: 'M4' },
          { role: 'contact', text: '别发了，找真人客服处理', at: isoAgo(1200000) },
        ],
        facts: [],
        topicLog: [{ at: isoAgo(47 * 3600000), text: '沟通合作细节与饮食偏好' }],
        mediaLog: [],
      },
    },
    {
      id: 'c-xiaozhou',
      name: '路人小周',
      unread: true,
      preview: '这个视频里的小猫好可爱',
      profile: {
        relationship: '新认识网友',
        frequency: '30s',
      },
      learning: {
        messages: [
          { role: 'contact', text: '这个视频里的小猫好可爱', at: isoAgo(900000) },
          { role: 'me', text: '哈哈那只小猫确实太呆萌了', at: isoAgo(600000), model: 'gemini-4-hydrogen', effectiveMode: 'economy', modeSource: 'global', mediaTier: 'M0' },
        ],
        facts: [],
        topicLog: [],
        mediaLog: [{ at: isoAgo(900000), kind: 'video', summary: '对方分享了小猫打翻水杯搞笑视频' }],
      },
    },
  ]

  const pendingDrafts = [
    {
      id: 1001,
      kind: 'reply',
      at: isoAgo(600000),
      name: '路人小周',
      incoming: '这个视频里的小猫好可爱',
      text: '对呀那只小猫太呆萌了，看得心都要化了',
      model: 'gemini-4-hydrogen',
      effectiveMode: 'economy',
      modeSource: 'global',
      mediaTier: 'M0',
      status: 'pending',
    },
    {
      id: 1002,
      kind: 'reply',
      at: isoAgo(1100000),
      name: '陈默（熔断）',
      incoming: '别发了，找真人客服处理',
      text: '好的陈总，我马上让专人联系您核对',
      model: 'gemini-3.8-flash',
      effectiveMode: 'economy',
      modeSource: 'global',
      mediaTier: 'M4',
      status: 'frozen',
      frozenReason: 'contact_emotion_breaker',
    },
    {
      id: 2001,
      kind: 'proactive',
      at: isoAgo(300000),
      name: '林夕（熟客）',
      hookCategory: 'plan_then',
      hookAnchor: '露营天幕',
      hookText: '最近新买了个天幕还没开封',
      text: '这周末天气不错呀，你那个新天幕准备找机会开封了吗',
      model: 'gemini-4-hydrogen',
      status: 'pending',
    },
  ]

  const logs = [
    { id: 1, at: isoAgo(120000), type: 'ai_draft', message: '已为 路人小周 生成 AI 草稿 [经济/global]', detail: { effectiveMode: 'economy', modeSource: 'global', mediaTier: 'M0', model: 'gemini-4-hydrogen' } },
    { id: 2, at: isoAgo(300000), type: 'contact_emotion_breaker_triggered', message: '已触发联系人级熔断并转人工：陈默（熔断）', detail: { name: '陈默（熔断）', reason: 'boundary_risk' } },
    { id: 3, at: isoAgo(900000), type: 'message_sent', message: 'Sent a message to 林夕（熟客）', detail: { name: '林夕（熟客）', effectiveMode: 'full', mediaTier: 'M0', model: 'gemini-4-hydrogen' } },
    { id: 4, at: isoAgo(3600000), type: 'app_boot', message: '抖音回复助手 试运行环境已初始化', detail: {} },
  ]

  const ledger = {
    ...emptyCostLedger(now),
    todayUsd: 0.042,
    monthUsd: 0.362,
    byModel: {
      'gemini-4-hydrogen': { usd: 0.028, calls: 3, promptTokens: 20000, completionTokens: 5000 },
      'gemini-3.8-flash': { usd: 0.014, calls: 4, promptTokens: 30000, completionTokens: 3000 },
    },
    byModule: {
      reply: { usd: 0.02, calls: 3 },
      analysis: { usd: 0.012, calls: 2 },
      proactive_draft: { usd: 0.008, calls: 1 },
      mine_facts: { usd: 0.002, calls: 1 },
    },
  }

  storage.update({
    contacts,
    pendingDrafts,
    sendHistory: [
      { at: isoAgo(900000), name: '林夕（熟客）', kind: 'text' },
      { at: isoAgo(2700000), name: '路人小周', kind: 'text' },
    ],
    costLedger: ledger,
    dailyQuotaMeta: { date: todayIso, lastResetAt: isoAgo(3600000) },
    yesterdaySummary: {
      date: localIsoDateKey(now - DAY_MS),
      todayUsd: 0.09,
      dailyBudgetUsd: 0.2,
      replyCount: 8,
      dailyLimit: 30,
      proactiveCount: 1,
      hitCap: false,
    },
    proactiveEngine: {
      triggeredHooks: {},
      detectedHooks: [],
      pending: [],
      daily: { date: todayIso, count: 1 },
      consecutiveFailures: 2,
      locked: true,
      lockReason: 'consecutive_failures',
      recentOutcomes: [],
      lastScanAt: now - 600000,
    },
    logs,
    automation: {
      autoReply: false,
      paused: false,
      sparks: [],
      dailyLimit: 30,
      maxPerContactDaily: 25,
      blacklist: [],
      aiDisabledContacts: ['陈默（熔断）'],
    },
    appearance: { theme: 'light', defaultTone: '' },
    settings: {
      defaultReplyMode: 'economy',
      costGateMode: 'enforced',
      dailyBudgetUsd: 0.2,
      monthlyBudgetUsd: 5,
      longTermMemory: true,
      desktopNotifications: true,
      proactiveLocked: true,
      proactiveLockReason: 'consecutive_failures',
      proactive: {
        enabled: false,
        dailyCap: 3,
        quietStart: '22:30',
        quietEnd: '08:30',
        delayMinMinutes: 15,
        delayMaxMinutes: 45,
        cooldownDays: 7,
        minRounds: 3,
        windowMinHours: 12,
        windowMaxDays: 7,
      },
    },
  })

  memStore.write('林夕（熟客）', {
    contactName: '林夕（熟客）',
    relationship_tier: 'regular',
    tier_locked: false,
    emotion: { state: 'positive', intensity: 2, updated_at: isoAgo(1800000), consecutiveUpset3: 0 },
    tierSignals: { effectiveBidirectionalTurns: 18, activeDays: 6, lastBidirectionalAt: isoAgo(1800000), relationAnchors: [{ text: '摄影老友', source_quote: '老朋友一起去露营', verified: true }] },
    tierSuggestion: { suggestedTier: 'vip_customer', reason: '近期高频双向互动且含老友关系锚点，建议确认是否升级为贵宾' },
    facts: [
      { text: '最近想找人周末一起去露营', category: 'need_or_intent', at: isoAgo(3600000), expires_at: new Date(now + 20 * DAY_MS).toISOString(), source_quote: '周末要不要去露营呀' },
      { text: '称呼：夕姐', category: 'identity', at: isoAgo(30 * DAY_MS), expires_at: null, source_quote: '叫我夕姐就行' },
    ],
  }, { now })

  memStore.write('陈默（熔断）', {
    contactName: '陈默（熔断）',
    relationship_tier: 'acquaintance',
    tier_locked: false,
    emotion: { state: 'boundary_risk', intensity: 3, updated_at: isoAgo(1200000), consecutiveUpset3: 2 },
    emotionBreaker: {
      active: true,
      triggeredAt: isoAgo(1200000),
      reason: 'boundary_risk',
      detail: '检测到红线词「找真人客服」',
      frozen: true,
      frozenDraftIds: [1002],
      addedToAiDisabled: true,
    },
    facts: [
      { text: '我在杭州做电商运营', category: 'identity', at: isoAgo(2 * DAY_MS), expires_at: null, source_quote: '我在杭州做电商运营' },
      { text: '忌口不吃香菜', category: 'taboo', at: isoAgo(2 * DAY_MS), expires_at: null, source_quote: '平时不吃香菜' },
    ],
  }, { now })

  memStore.write('路人小周', {
    contactName: '路人小周',
    relationship_tier: 'stranger',
    tier_locked: false,
    emotion: { state: 'curious', intensity: 1, updated_at: isoAgo(900000), consecutiveUpset3: 0 },
    facts: [
      { text: '喜欢呆萌宠物小猫视频', category: 'preference', at: isoAgo(900000), expires_at: new Date(now + 36 * 3600000).toISOString(), source_quote: '这个视频里的小猫好可爱' },
    ],
  }, { now })
}

async function runCdpSession() {
  const child = spawn(exe, [root, '--remote-debugging-port=9346', '--trial', `--user-data-dir=${userData}`], {
    env: { ...process.env, DRA_TRIAL_MODE: '1', DRA_USER_DATA: userData },
    stdio: 'ignore',
  })
  const runtimeErrors = []
  const buttonAudit = []
  const checklistEvidence = {}

  try {
    let target = null
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 400))
      try {
        const list = await (await fetch('http://127.0.0.1:9346/json/list')).json()
        target = list.find((t) => t.type === 'page' && t.url.startsWith('file:'))
        if (target) break
      } catch {}
    }
    if (!target) throw new Error('CDP page not found')

    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
    let id = 0
    const pend = new Map()
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data)
      if (m.method === 'Runtime.exceptionThrown') {
        runtimeErrors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text)
      }
      if (m.id && pend.has(m.id)) {
        pend.get(m.id)(m)
        pend.delete(m.id)
      }
    }
    const call = (method, params = {}) => new Promise((res) => {
      const mid = ++id
      pend.set(mid, res)
      ws.send(JSON.stringify({ id: mid, method, params }))
    })
    const ev = async (expr) => {
      const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
      if (r.result?.exceptionDetails) {
        throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text)
      }
      return r.result?.result?.value
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const snap = async (filename) => {
      await sleep(350)
      const shot = await call('Page.captureScreenshot', { format: 'png' })
      const p = path.join(shots, filename)
      fs.writeFileSync(p, Buffer.from(shot.result.data, 'base64'))
      const overflow = await ev(`(() => {
        const root = document.documentElement;
        const bad = [];
        document.querySelectorAll('.seg-btn, .pill, .rail-item').forEach(el => {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && el.scrollWidth > el.clientWidth + 2) bad.push(el.innerText.trim());
        });
        return { hOverflow: root.scrollWidth > root.clientWidth, clipped: bad.slice(0, 5), winW: window.innerWidth };
      })()`)
      console.log(`SHOT ${filename}: bytes=${fs.statSync(p).size} winW=${overflow.winW} hOverflow=${overflow.hOverflow} clipped=${JSON.stringify(overflow.clipped)}`)
      return { filename, bytes: fs.statSync(p).size, ...overflow }
    }
    const recordBtn = (name, ok, detail) => {
      buttonAudit.push({ name, ok, detail })
      console.log(`AUDIT ${ok ? 'PASS' : 'FAIL'} [${name}]: ${detail}`)
    }

    await call('Page.enable')
    await call('Runtime.enable')
    await sleep(1200)

    const resizeWindow = async (width, height = 820) => {
      await ev(`window.desktopApp.trial.setWindowSize(${width}, ${height})`)
      await sleep(400)
    }

    const setTheme = async (theme) => {
      await ev(`window.desktopApp.automation.update({ appearance: { theme: '${theme}' } }).then(() => { S.data.appearance.theme = '${theme}'; render(); })`)
      await sleep(250)
    }
    const navTo = async (section, extraArgs = {}) => {
      await ev(`ACTIONS.nav(${JSON.stringify({ section, ...extraArgs })})`)
      await sleep(300)
    }

    // 1. 总览真实水位（浅/深）
    await setTheme('light')
    await navTo('overview')
    const ovMeta = await ev(`({
      topbarBudget: document.getElementById('topbar-budget')?.innerText,
      ovBudget: document.getElementById('ov-budget-card')?.innerText,
      railOvBadge: document.getElementById('rail-badge-overview')?.innerText,
      railLockDot: document.getElementById('rail-lock-dot')?.className
    })`)
    recordBtn('总览真实计量与分模块拆解渲染', ovMeta.topbarBudget.includes('$0.04/$0.20') && ovMeta.ovBudget.includes('被动回复') && ovMeta.ovBudget.includes('视频理解'), JSON.stringify(ovMeta))
    await snap('01-overview-real-budget-light.png')
    await setTheme('dark')
    await snap('02-overview-real-budget-dark.png')

    // 2. 设置页主动搭话分组（浅/深）+ 开关同步 + 锁定解除
    await setTheme('light')
    await navTo('settings')
    await snap('03-settings-proactive-light.png')
    await setTheme('dark')
    await snap('04-settings-proactive-dark.png')
    await setTheme('light')

    const proCfgBefore = await ev(`window.desktopApp.proactive.getConfig()`)
    await ev(`document.getElementById('settings-proactive-switch')?.click()`)
    await sleep(300)
    const proAfterOn = await ev(`window.desktopApp.proactive.getConfig()`)
    await navTo('drafts', { tab: 'proactive' })
    const draftsSwitchOn = await ev(`document.querySelector('#drafts-proactive-shell .switch')?.classList.contains('on')`)
    await ev(`document.querySelector('#drafts-proactive-shell .switch')?.click()`)
    await sleep(300)
    await navTo('settings')
    const proAfterOff = await ev(`window.desktopApp.proactive.getConfig()`)
    recordBtn('设置页主动开关与草稿页双向同步', proCfgBefore.config.enabled === false && proAfterOn.config.enabled === true && draftsSwitchOn === true && proAfterOff.config.enabled === false, `before=${proCfgBefore.config.enabled} on=${proAfterOn.config.enabled} drafts=${draftsSwitchOn} off=${proAfterOff.config.enabled}`)

    const unlockBtnBefore = await ev(`document.getElementById('settings-proactive-unlock-btn')?.disabled`)
    await ev(`document.getElementById('settings-proactive-unlock-btn')?.click()`)
    await sleep(350)
    const proAfterUnlock = await ev(`window.desktopApp.proactive.getConfig()`)
    const unlockBtnAfter = await ev(`document.getElementById('settings-proactive-unlock-btn')?.disabled`)
    recordBtn('设置页主动锁定解除（proactive:unlock）', unlockBtnBefore === false && proAfterUnlock.proactiveLocked === false && unlockBtnAfter === true, `btnDisabled:${unlockBtnBefore}->${unlockBtnAfter}, locked=${proAfterUnlock.proactiveLocked}`)

    // 3. 解除情绪熔断（跨顶条/侧栏/总览/对话同批撤红）
    await ev(`ACTIONS['jump-contact']({ name: '陈默（熔断）' })`)
    await sleep(300)
    await ev(`document.querySelector('[data-act="release-breaker"]')?.click()`)
    await sleep(350)
    const afterRelease = await ev(`({
      statusText: document.getElementById('topbar-status')?.innerText,
      bannerText: document.getElementById('global-banner')?.innerText,
      trippedCount: getTrippedContacts(S.data).length
    })`)
    recordBtn('情绪熔断手动解除同批撤红', afterRelease.trippedCount === 0 && !afterRelease.statusText.includes('熔断'), JSON.stringify(afterRelease))

    // 4. 7d/7e 联系人 override 与气泡/草稿模式+档位标注留痕
    await ev(`ACTIONS['select-contact']({ name: '林夕（熟客）' })`)
    await sleep(250)
    const linxiBubbles = await ev(`document.querySelector('.chat-stream')?.innerText || ''`)
    await ev(`ACTIONS['select-contact']({ name: '路人小周' })`)
    await sleep(250)
    const zhouBubbles = await ev(`document.querySelector('.chat-stream')?.innerText || ''`)
    await snap('13-chat-bubble-trace-light.png')
    await ev(`document.querySelector('[data-act="set-contact-mode"][data-args*="full"]')?.click()`)
    await sleep(300)
    const zhouModeCap = await ev(`document.getElementById('topbar-mode')?.innerText`)
    await ev(`ACTIONS['select-contact']({ name: '林夕（熟客）' })`)
    await sleep(200)
    const linxiModeCap = await ev(`document.getElementById('topbar-mode')?.innerText`)
    recordBtn('7d 联系人 override 仅作用于目标联系人', zhouModeCap.includes('全面 · 联系人') && linxiModeCap.includes('全面 · 联系人'), `zhou=${zhouModeCap}, linxi=${linxiModeCap}`)
    recordBtn('7e 气泡标注模式+档位留痕', linxiBubbles.includes('全面 · M0') && zhouBubbles.includes('经济 · M0'), `linxi=${linxiBubbles.slice(-60)} | zhou=${zhouBubbles.slice(-60)}`)
    checklistEvidence['7d'] = { zhouModeCap, linxiModeCap, passed: zhouModeCap.includes('全面 · 联系人') }
    checklistEvidence['7e'] = { linxiHasTrace: linxiBubbles.includes('全面 · M0'), zhouHasTrace: zhouBubbles.includes('经济 · M0') }

    // 恢复小周为跟随档位，测试 80%/100% 强制
    await ev(`ACTIONS['select-contact']({ name: '路人小周' })`)
    await sleep(200)
    await ev(`document.querySelector('[data-act="set-contact-mode"][data-args*="follow"]')?.click()`)
    await sleep(250)

    // 5. 响应式抽屉浮层 + 跨断点保活（1080px / 980px）
    await ev(`(() => {
      const ta = document.getElementById('manual-text');
      ta.focus();
      ta.value = '跨断点测试输入';
      ta.setSelectionRange(2, 5);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await resizeWindow(1080, 780)
    const medState = await ev(`(() => {
      const ta = document.getElementById('manual-text');
      const drawer = document.getElementById('memory-drawer');
      return {
        bp: getResponsiveBreakpoint().tier,
        drawerOverlay: drawer?.classList.contains('is-overlay'),
        drawerOpen: drawer?.classList.contains('is-overlay-open'),
        val: ta?.value,
        focused: document.activeElement === ta,
        s: ta?.selectionStart,
        e: ta?.selectionEnd,
      };
    })()`)
    await ev(`document.querySelector('[data-act="toggle-drawer"]')?.click()`)
    await sleep(300)
    const medOpened = await ev(`document.getElementById('memory-drawer')?.classList.contains('is-overlay-open')`)
    await snap('05-narrow-overlay-drawer-open-light.png')
    await setTheme('dark')
    await snap('06-narrow-overlay-drawer-open-dark.png')
    await setTheme('light')
    await ev(`document.getElementById('memory-drawer-backdrop')?.click()`)
    await sleep(300)
    const medClosed = await ev(`!document.getElementById('memory-drawer')?.classList.contains('is-overlay-open')`)

    await resizeWindow(980, 780)
    const narrowMetrics = await ev(`({
      bp: getResponsiveBreakpoint().tier,
      railW: document.querySelector('.rail')?.getBoundingClientRect().width,
      contactW: document.querySelector('.contact-list')?.getBoundingClientRect().width,
      hOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
    })`)
    await snap('07-narrow-980-rail64-light.png')
    await resizeWindow(1280, 820)
    recordBtn('响应式断点（1080浮层展开/遮罩关闭 + 980左栏64px + 跨断点不丢输入态）', medState.bp === 'medium' && medState.drawerOverlay && !medState.drawerOpen && medOpened && medClosed && medState.val === '跨断点测试输入' && medState.focused && medState.s === 2 && medState.e === 5 && narrowMetrics.bp === 'narrow' && narrowMetrics.railW <= 65 && narrowMetrics.contactW <= 182 && !narrowMetrics.hOverflow, JSON.stringify({ medState, medOpened, medClosed, narrowMetrics }))

    // 6. 后台事件局部 patch 保活（不丢 #manual-text 焦点/光标）
    await ev(`(() => {
      const ta = document.getElementById('manual-text');
      ta.focus();
      ta.value = '后台推送保活';
      ta.setSelectionRange(1, 4);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await ev(`window.desktopApp.trial.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: { prompt: 30000, completion: 5000 } })`)
    await sleep(500)
    const afterBgEvent = await ev(`(() => {
      const ta = document.getElementById('manual-text');
      return {
        val: ta?.value,
        focused: document.activeElement === ta,
        s: ta?.selectionStart,
        e: ta?.selectionEnd,
        budgetText: document.getElementById('topbar-budget')?.innerText,
      };
    })()`)
    recordBtn('后台计量推送 300ms 防抖局部 patch 零影响输入焦点光标', afterBgEvent.val === '后台推送保活' && afterBgEvent.focused && afterBgEvent.s === 1 && afterBgEvent.e === 4, JSON.stringify(afterBgEvent))

    // 7. 7a 预算强制 80%（真实账本推至 >= $0.16/$0.20）
    await navTo('overview')
    await ev(`ACTIONS['set-global-mode']({ mode: 'full' })`)
    await sleep(250)
    await ev(`window.desktopApp.trial.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: { prompt: 150000, completion: 5000 } })`)
    await sleep(450)
    const state80 = await ev(`({
      topbarMode: document.getElementById('topbar-mode')?.innerText,
      topbarStatus: document.getElementById('topbar-status')?.innerText,
      ovBudgetPill: document.querySelector('#ov-budget-card .pill')?.innerText,
      ovFullDisabled: document.querySelector('#ov-health-card [data-act="set-global-mode"][data-args*="full"]')?.disabled,
      budgetLevel: computeBudgetSnapshot(S.data).budgetLevel,
    })`)
    await navTo('settings')
    const settings80 = await ev(`({
      banner: document.getElementById('settings-lock-banner')?.innerText,
      fullDisabled: document.querySelector('#settings-mode-controls [data-act="set-global-mode"][data-args*="full"]')?.disabled,
    })`)
    await navTo('overview')
    await snap('08-budget-80-warn-light.png')
    const ok7a = state80.budgetLevel >= 80 && state80.budgetLevel < 100 && state80.topbarMode.includes('经济 · 预算强制') && state80.ovFullDisabled === true && settings80.fullDisabled === true
    recordBtn('7a 真实账本 80% 强制经济四处一致', ok7a, JSON.stringify({ state80, settings80 }))
    checklistEvidence['7a'] = { ...state80, ...settings80, passed: ok7a }

    // 8. 7b 预算强制 100%（真实账本推至 >= $0.20/$0.20）
    await ev(`window.desktopApp.trial.recordUsage({ model: 'gemini-4-hydrogen', module: 'analysis', usage: { prompt: 80000, completion: 4000 } })`)
    await sleep(450)
    const state100 = await ev(`({
      topbarMode: document.getElementById('topbar-mode')?.innerText,
      topbarStatus: document.getElementById('topbar-status')?.innerText,
      banner: document.getElementById('global-banner')?.innerText,
      budgetLevel: computeBudgetSnapshot(S.data).budgetLevel,
    })`)
    await snap('09-budget-100-halt-light.png')
    await setTheme('dark')
    await snap('10-budget-100-halt-dark.png')
    await setTheme('light')
    await navTo('drafts', { tab: 'reply' })
    const draftSendDisabledAt100 = await ev(`document.querySelector('[data-act="draft-send"]')?.disabled`)
    const ok7b = state100.budgetLevel >= 100 && state100.topbarMode.includes('经济 · 降格M4') && state100.banner.includes('100%') && draftSendDisabledAt100 === true
    const m4Resolved = resolveEffectiveMode({ budgetLevel: 100, contactOverride: 'full', contactTier: 'vip_customer', globalDefault: 'full' })
    const ok7bFull = ok7b && m4Resolved.tierCap === 'M4' && m4Resolved.cacheOnly === true && m4Resolved.proactiveEnabled === false
    recordBtn('7b 真实账本 100% 降格M4+红横幅+发送置灰', ok7bFull, JSON.stringify({ state100, draftSendDisabledAt100, tierCap: m4Resolved.tierCap, cacheOnly: m4Resolved.cacheOnly }))
    checklistEvidence['7b'] = { ...state100, draftSendDisabledAt100, tierCap: m4Resolved.tierCap, cacheOnly: m4Resolved.cacheOnly, passed: ok7bFull }

    // 9. 7c 跨日恢复（模拟跨日触发 budget_daily_reset）
    await navTo('overview')
    await ev(`window.desktopApp.trial.simulateDailyReset({ shiftSendHistory: true })`)
    await sleep(500)
    const stateReset = await ev(`({
      topbarStatus: document.getElementById('topbar-status')?.innerText,
      topbarBudget: document.getElementById('topbar-budget')?.innerText,
      topbarMode: document.getElementById('topbar-mode')?.innerText,
      yesterdayLine: document.getElementById('ov-yesterday-line')?.innerText,
      ovBudgetText: document.getElementById('ov-budget-card')?.innerText,
      monthUsd: computeBudgetSnapshot(S.data).monthUsd,
      hasResetLog: (S.data.logs || []).some(l => l.type === 'budget_daily_reset'),
    })`)
    await snap('11-daily-reset-recovered-light.png')
    await setTheme('dark')
    await snap('12-daily-reset-recovered-dark.png')
    await setTheme('light')
    const ok7c = stateReset.topbarStatus.includes('正常') && stateReset.topbarBudget.includes('$0.00/$0.20') && stateReset.topbarBudget.includes('0/30') && stateReset.topbarMode.includes('全面 · 全局默认') && stateReset.yesterdayLine.includes('回复 2/30（曾触顶）') && stateReset.monthUsd > 0 && stateReset.hasResetLog
    recordBtn('7c 跨日重置回绿+恢复全面+昨日触顶小字+月计量保留', ok7c, JSON.stringify(stateReset))
    checklistEvidence['7c'] = { ...stateReset, passed: ok7c }

    // 10. 7f 搭话开关随模式（结合真实 engine + mode-resolver 验证）
    const ecoMode = resolveEffectiveMode({ budgetLevel: 0, contactTier: 'stranger', globalDefault: 'economy' })
    const fullMode = resolveEffectiveMode({ budgetLevel: 0, contactTier: 'regular', globalDefault: 'economy' })
    checklistEvidence['7f'] = {
      economyProactiveEnabled: ecoMode.proactiveEnabled,
      fullProactiveEnabled: fullMode.proactiveEnabled,
      passed: ecoMode.proactiveEnabled === false && fullMode.proactiveEnabled === true,
    }
    recordBtn('7f 搭话随模式开关（经济只记录不生成/全面正常生成）', checklistEvidence['7f'].passed, JSON.stringify(checklistEvidence['7f']))

    console.log('RUNTIME_ERRORS=' + JSON.stringify(runtimeErrors))
    const auditPayload = {
      generatedAt: new Date().toISOString(),
      runtimeErrors,
      buttonAudit,
      checklistEvidence,
    }
    fs.writeFileSync(path.join(shots, 'button-audit-ui4b.json'), JSON.stringify(auditPayload, null, 2), 'utf8')
    fs.writeFileSync(path.join(outDir, 'button-audit-ui4b.json'), JSON.stringify(auditPayload, null, 2), 'utf8')
    ws.close()
  } finally {
    try { child.kill() } catch {}
    await new Promise((r) => setTimeout(r, 800))
  }
}

async function main() {
  seedTrialData()
  await runCdpSession()
}

main().catch((err) => { console.error(err); process.exit(1) })
