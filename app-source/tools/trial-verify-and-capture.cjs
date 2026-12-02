// 试运行种子注入 + 真实 Electron CDP 截图与全按钮点验脚本
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { ContactMemoryStore, DAY_MS } = require('../electron/contact-memory.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const { SharedProvidersStore } = require('../electron/providers-store.cjs')

const root = path.resolve(__dirname, '..')
const userData = path.join(root, 'trial-userdata')
const shots = path.join(root, 'screenshots-ui4a')
const exe = 'C:\\Users\\Administrator\\video-full\\electron-clean\\electron.exe'

function seedTrialData() {
  fs.rmSync(userData, { recursive: true, force: true })
  const accId = 'default'
  const accDir = path.join(userData, 'accounts', accId)
  fs.mkdirSync(accDir, { recursive: true })
  fs.mkdirSync(shots, { recursive: true })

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
          { role: 'me', text: '可以呀，挑个晴天去草坪试试', at: isoAgo(2 * 3600000), model: 'gemini-4-hydrogen', effectiveMode: 'full' },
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
          { role: 'me', text: '记下了陈总，有需要随时跟我说', at: isoAgo(47 * 3600000), model: 'gemini-3.8-flash', effectiveMode: 'economy' },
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
      status: 'frozen',
      frozenReason: 'contact_emotion_breaker',
    },
    {
      id: 2001,
      kind: 'proactive',
      at: isoAgo(300000),
      name: '林夕（熟客）',
      hookCategory: 'outdoor',
      hookAnchor: '露营天幕',
      hookText: '最近新买了个天幕还没开封',
      text: '这周末天气不错呀，你那个新天幕准备找机会开封了吗',
      model: 'gemini-4-hydrogen',
      status: 'pending',
    },
    {
      id: 2002,
      kind: 'proactive',
      at: isoAgo(200000),
      name: '路人小周',
      hookCategory: 'pet',
      hookAnchor: '布偶猫',
      hookText: '这个视频里的小猫好可爱',
      text: '刚刷到你上次发的猫猫，你自己家里也有养吗',
      model: 'gemini-3.8-flash',
      status: 'pending',
    },
  ]

  const sparks = [
    { __id: 'sp-1', name: '林夕（熟客）', kind: 'aiSpark', time: '09:00', message: '早呀，今天也要元气满满', enabled: true },
  ]

  const logs = [
    { id: 1, at: isoAgo(120000), type: 'ai_draft', message: '已为 路人小周 生成 AI 草稿 [经济/global]', detail: { effectiveMode: 'economy', modeSource: 'global', model: 'gemini-4-hydrogen' } },
    { id: 2, at: isoAgo(300000), type: 'contact_emotion_breaker_triggered', message: '已触发联系人级熔断并转人工：陈默（熔断）', detail: { name: '陈默（熔断）', reason: 'boundary_risk' } },
    { id: 3, at: isoAgo(900000), type: 'message_sent', message: '已发送给 林夕（熟客）', detail: { name: '林夕（熟客）', text: '可以呀，挑个晴天去草坪试试' } },
    { id: 4, at: isoAgo(1800000), type: 'proactive_hook_used', message: '已发出给 林夕（熟客） 的搭话文案（触发 7 天同联系人冷却）', detail: { name: '林夕（熟客）' } },
    { id: 5, at: isoAgo(3600000), type: 'app_boot', message: '抖音回复助手 试运行环境已初始化', detail: {} },
  ]

  storage.update({
    contacts,
    pendingDrafts,
    sendHistory: [
      { at: isoAgo(900000), name: '林夕（熟客）', text: '可以呀，挑个晴天去草坪试试' },
      { at: isoAgo(2700000), name: '路人小周', text: '哈哈确实挺逗的' },
    ],
    proactiveState: { date: `${new Date().getFullYear()}-${new Date().getMonth() + 1}-${new Date().getDate()}`, sentToday: 1, lastSentAt: now - 1800000, sentContacts: ['林夕（熟客）'] },
    logs,
    automation: {
      autoReply: false,
      paused: false,
      sparks,
      dailyLimit: 30,
      maxPerContactDaily: 25,
      blacklist: [],
      aiDisabledContacts: ['陈默（熔断）'],
    },
    appearance: { theme: 'light', defaultTone: '' },
    settings: {
      defaultReplyMode: 'economy',
      simulatedBudgetLevel: 0,
      dailyBudgetUsd: 0.2,
      monthlyBudgetUsd: 5,
      longTermMemory: true,
      proactiveChat: { enabled: true, maxPerDay: 3, windowStart: '10:00', windowEnd: '22:00', minIntervalMinutes: 180, sendToDraft: true },
    },
  })

  // 写入联系人的独立 JSON 记忆
  memStore.write('林夕（熟客）', {
    contactName: '林夕（熟客）',
    relationship_tier: 'regular',
    tier_locked: false,
    emotion: { state: 'positive', intensity: 2, updated_at: isoAgo(1800000), consecutiveUpset3: 0 },
    tierSignals: { effectiveBidirectionalTurns: 18, activeDays: 6, lastBidirectionalAt: isoAgo(1800000), relationAnchors: [{ text: '摄影老友', source_quote: '老朋友一起去露营', verified: true }] },
    tierSuggestion: { suggestedTier: 'vip_customer', reason: '近期高频双向互动且含老友关系锚点，建议确认是否升级为贵宾' },
    facts: [
      { text: '最近想找人周末一起去露营', category: 'need_or_intent', at: isoAgo(3600000), expires_at: new Date(now + 20 * DAY_MS).toISOString(), source_quote: '周末要不要去露营呀' },
      { text: '喜欢户外露营和摄影', category: 'preference', at: isoAgo(5 * DAY_MS), expires_at: new Date(now + 120 * DAY_MS).toISOString(), source_quote: '最近新买了个天幕还没开封' },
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
      { text: '周内需要对接合作报价', category: 'need_or_intent', at: isoAgo(3600000), expires_at: new Date(now + 14 * DAY_MS).toISOString(), source_quote: '周内再把合作报价发我看看' },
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
  const child = spawn(exe, [root, '--remote-debugging-port=9345', '--trial', `--user-data-dir=${userData}`], {
    env: { ...process.env, DRA_TRIAL_MODE: '1', DRA_USER_DATA: userData },
    stdio: 'ignore',
  })
  const runtimeErrors = []
  const buttonAudit = []

  try {
    let target = null
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 400))
      try {
        const list = await (await fetch('http://127.0.0.1:9345/json/list')).json()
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
      await sleep(300)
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
        return { hOverflow: root.scrollWidth > root.clientWidth, clipped: bad.slice(0, 5) };
      })()`)
      console.log(`SHOT ${filename}: bytes=${fs.statSync(p).size} hOverflow=${overflow.hOverflow} clipped=${JSON.stringify(overflow.clipped)}`)
    }

    await call('Page.enable')
    await call('Runtime.enable')
    await sleep(1200)

    const setTheme = async (theme) => {
      await ev(`window.desktopApp.automation.update({ appearance: { theme: '${theme}' } }).then(() => { S.data.appearance.theme = '${theme}'; render(); })`)
      await sleep(250)
    }
    const navTo = async (section, extraArgs = {}) => {
      await ev(`ACTIONS.nav(${JSON.stringify({ section, ...extraArgs })})`)
      await sleep(300)
    }

    // ---- 7 页浅色 + 深色（14 张）----
    const pages = [
      ['overview', '01-overview-light.png', '02-overview-dark.png'],
      ['chat', '03-chat-light.png', '04-chat-dark.png'],
      ['drafts', '05-drafts-light.png', '06-drafts-dark.png'],
      ['tasks', '07-tasks-light.png', '08-tasks-dark.png'],
      ['train', '09-train-light.png', '10-train-dark.png'],
      ['logs', '11-logs-light.png', '12-logs-dark.png'],
      ['settings', '13-settings-light.png', '14-settings-dark.png'],
    ]

    for (const [sec, lightFile, darkFile] of pages) {
      await setTheme('light')
      await navTo(sec, sec === 'drafts' ? { tab: 'all' } : {})
      if (sec === 'train') {
        await ev(`(() => { const sel = document.getElementById('train-contact'); if (sel) { sel.value = '林夕（熟客）'; sel.dispatchEvent(new Event('change', { bubbles: true })); } })()`)
        await sleep(250)
      }
      await snap(lightFile)

      await setTheme('dark')
      await navTo(sec, sec === 'drafts' ? { tab: 'all' } : {})
      await snap(darkFile)
    }

    // ---- 记忆抽屉展开态（含熔断联系人 + 展开原话出处，浅/深各一）----
    await setTheme('light')
    await ev(`ACTIONS['jump-contact']({ name: '陈默（熔断）' })`)
    await sleep(350)
    await ev(`document.querySelector('[data-act="toggle-quote"]')?.click()`)
    await sleep(200)
    await snap('15-chat-drawer-tripped-light.png')

    await setTheme('dark')
    await snap('16-chat-drawer-tripped-dark.png')

    // ---- 草稿页搭话分段态（浅/深各一）----
    await setTheme('light')
    await navTo('drafts', { tab: 'proactive' })
    await snap('17-drafts-proactive-light.png')

    await setTheme('dark')
    await navTo('drafts', { tab: 'proactive' })
    await snap('18-drafts-proactive-dark.png')

    // ---- 顶条真实账本水位 80% 与 100%（浅色）----
    await setTheme('light')
    await navTo('overview')
    await ev(`window.desktopApp.trial.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: { prompt: 160000, completion: 22000 } })`)
    await sleep(450)
    await snap('19-topbar-budget-80-light.png')

    await ev(`window.desktopApp.trial.recordUsage({ model: 'gemini-4-hydrogen', module: 'analysis', usage: { prompt: 100000, completion: 5000 } })`)
    await sleep(450)
    await snap('20-topbar-budget-100-light.png')

    // 模拟跨日恢复为 0%
    await ev(`window.desktopApp.trial.simulateDailyReset({ shiftSendHistory: true })`)
    await sleep(450)

    // ---- 真实逐个按钮点击验真 ----
    const recordBtn = (name, ok, detail) => {
      buttonAudit.push({ name, ok, detail })
      console.log(`BTN ${ok ? 'PASS' : 'FAIL'} [${name}]: ${detail}`)
    }

    // 1. 顶条总停开关 + 总览恢复
    await navTo('overview')
    await ev(`document.querySelector('#topbar-pause-btn button')?.click()`)
    await sleep(250)
    const pausedTxt = await ev(`document.querySelector('#topbar-pause-btn')?.innerText`)
    const bannerTxt = await ev(`document.querySelector('#global-banner')?.innerText`)
    recordBtn('顶条总停开关', pausedTxt.includes('已总停') && bannerTxt.includes('已总停'), `${pausedTxt} / banner=${bannerTxt.slice(0, 30)}`)
    await ev(`document.querySelector('#topbar-pause-btn button')?.click()`)
    await sleep(250)

    // 2. 总览默认模式与设置双向同步
    await ev(`document.querySelector('#ov-health-card [data-act="set-global-mode"][data-args*="full"]')?.click()`)
    await sleep(250)
    await navTo('settings')
    const settingsFullActive = await ev(`document.querySelector('[data-act="set-global-mode"][data-args*="full"]')?.classList.contains('active')`)
    recordBtn('总览模式分段↔设置双向同步', settingsFullActive === true, `settingsFullActive=${settingsFullActive}`)
    await ev(`document.querySelector('[data-act="set-global-mode"][data-args*="economy"]')?.click()`)
    await sleep(200)

    // 3. 总览惰性按钮（打开抖音窗口 / 同步联系人）
    await navTo('overview')
    await ev(`document.querySelector('#ov-health-card [data-act="sync-contacts"]')?.click()`)
    await sleep(250)
    const syncNotice = await ev(`document.querySelector('#topbar-notice')?.innerText`)
    recordBtn('总览同步联系人（试运行惰性拦截）', syncNotice.includes('试运行隔离模式'), syncNotice)

    // 4. 对话页手动输入保活 + 惰性发送
    await navTo('chat')
    await ev(`(() => {
      const ta = document.getElementById('manual-text');
      ta.focus();
      ta.value = '等下发给你看';
      ta.setSelectionRange(2, 4);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      render();
    })()`)
    await sleep(150)
    const kept = await ev(`(() => { const ta = document.getElementById('manual-text'); return { val: ta.value, focused: document.activeElement === ta, s: ta.selectionStart, e: ta.selectionEnd }; })()`)
    recordBtn('对话页手动输入重绘保活', kept.val === '等下发给你看' && kept.focused && kept.s === 2 && kept.e === 4, JSON.stringify(kept))

    await ev(`document.querySelector('[data-act="manual-send"]')?.click()`)
    await sleep(250)
    const sendNotice = await ev(`document.querySelector('#topbar-notice')?.innerText`)
    recordBtn('对话页手动发送（试运行惰性拦截）', sendNotice.includes('试运行隔离模式'), sendNotice)

    // 5. 记忆抽屉三接口（setRelationshipTier / lockRelationshipTier / releaseEmotionBreaker）
    await ev(`ACTIONS['jump-contact']({ name: '陈默（熔断）' })`)
    await sleep(300)
    await ev(`document.querySelector('[data-act="set-contact-tier"][data-args*="regular"]')?.click()`)
    await sleep(250)
    const tierAfter = await ev(`S.memoryByName['陈默（熔断）']?.relationship_tier`)
    recordBtn('记忆抽屉人工设档 setRelationshipTier', tierAfter === 'regular', `tier=${tierAfter}`)

    await ev(`document.querySelector('[data-act="toggle-tier-lock"]')?.click()`)
    await sleep(250)
    const lockAfter = await ev(`S.memoryByName['陈默（熔断）']?.tier_locked`)
    recordBtn('记忆抽屉锁定开关 lockRelationshipTier', lockAfter === true, `tier_locked=${lockAfter}`)

    await ev(`document.querySelector('[data-act="release-breaker"]')?.click()`)
    await sleep(300)
    const breakerAfter = await ev(`S.memoryByName['陈默（熔断）']?.emotionBreaker?.active`)
    recordBtn('记忆抽屉解除熔断 releaseEmotionBreaker', breakerAfter === false, `breaker.active=${breakerAfter}`)

    // 6. 草稿页两类卡片操作（回复惰性发送、搭话复制不删卡、我已发出触发冷却、忽略写抑制表）
    await navTo('drafts', { tab: 'all' })
    await ev(`document.querySelector('[data-act="draft-send"]')?.click()`)
    await sleep(250)
    const draftSendNotice = await ev(`document.querySelector('#topbar-notice')?.innerText`)
    recordBtn('回复草稿发送（试运行惰性失败且不删卡）', draftSendNotice.includes('试运行隔离模式'), draftSendNotice)

    await navTo('drafts', { tab: 'proactive' })
    const beforeCopyCount = await ev(`document.querySelectorAll('[data-draft-id]').length`)
    await ev(`document.querySelector('[data-act="hook-copy"]')?.click()`)
    await sleep(250)
    const afterCopyCount = await ev(`document.querySelectorAll('[data-draft-id]').length`)
    const copiedBadge = await ev(`document.body.innerText.includes('已复制·待发出')`)
    recordBtn('搭话复制文案（不删卡+挂已复制·待发出）', beforeCopyCount === afterCopyCount && copiedBadge, `count=${beforeCopyCount}->${afterCopyCount}`)

    await ev(`document.querySelector('[data-act="hook-mark-used"]')?.click()`)
    await sleep(250)
    const afterUsedCount = await ev(`document.querySelectorAll('[data-draft-id]').length`)
    const hasCd = await ev(`Boolean(S.data.proactiveCooldowns?.['林夕（熟客）']?.until)`)
    recordBtn('搭话我已发出（删卡+7天冷却）', afterUsedCount === beforeCopyCount - 1 && hasCd, `count=${afterUsedCount}, cooldown=${hasCd}`)

    await ev(`document.querySelector('[data-act="hook-dismiss"]')?.click()`)
    await sleep(250)
    const dismissedLen = await ev(`(S.data.dismissedHooks || []).length`)
    recordBtn('搭话忽略钩子（删卡+写 dismissedHooks）', dismissedLen >= 1, `dismissedHooks.length=${dismissedLen}`)

    console.log('RUNTIME_ERRORS=' + JSON.stringify(runtimeErrors))
    fs.writeFileSync(path.join(shots, 'button-audit.json'), JSON.stringify({ runtimeErrors, buttonAudit }, null, 2), 'utf8')
    ws.close()
  } finally {
    try { child.kill() } catch {}
    await new Promise((r) => setTimeout(r, 800))
  }
}

async function main() {
  seedTrialData()
  await runCdpSession()
  try {
    seedTrialData()
  } catch (e) {
    // 若 Windows 文件句柄延迟释放，稍等重试一次
    await new Promise((r) => setTimeout(r, 1200))
    seedTrialData()
  }
}

main().catch((err) => { console.error(err); process.exit(1) })
