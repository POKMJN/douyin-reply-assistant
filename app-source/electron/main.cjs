const fs = require('node:fs')
const zlib = require('node:zlib')
const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, Notification, nativeTheme, session, clipboard } = require('electron')
const path = require('node:path')
const { recordDismissedHook, markHookUsed, sweepExpiredDismissedHooks } = require('./hook-suppression.cjs')
const { recordOutcome, DEFAULT_PROACTIVE_SETTINGS, normalizeProactiveEngineState } = require('./proactive-engine.cjs')
const {
  localIsoDateKey,
  computeGlobalStateSnapshot,
  computeNextMidnightDelayMs,
  buildTrayMenuModel,
  isInQuietHours,
  createNotificationCoordinator,
} = require('./ui-state-helpers.cjs')
const { performDailyReset } = require('./daily-reset.cjs')
const { createProactiveHandlers } = require('./proactive-ipc.cjs')

// 试运行 / 隔离模式开关：设置独立 userData 且不修改开机自启与协议注册
const cliUserDataArg = process.argv.find((a) => typeof a === 'string' && a.startsWith('--user-data-dir='))
const customUserData = process.env.DRA_USER_DATA || (cliUserDataArg ? cliUserDataArg.slice('--user-data-dir='.length) : '')
const isTrialMode = process.env.DRA_TRIAL_MODE === '1' || process.argv.includes('--trial')
if (customUserData) {
  app.setPath('userData', path.resolve(customUserData))
}
const BOOT_LOG_MAX_BYTES = 5 * 1024 * 1024
const bootLogPath = path.join(app.getPath('userData'), isTrialMode ? 'trial-boot.log' : 'boot.log')
const mainErrorLogPath = path.join(app.getPath('userData'), 'main-error.log')
const appendBootLog = (line) => {
  try {
    if (fs.existsSync(bootLogPath) && fs.statSync(bootLogPath).size >= BOOT_LOG_MAX_BYTES) {
      const oldPath = `${bootLogPath}.old`
      try { if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath) } catch {}
      fs.renameSync(bootLogPath, oldPath)
    }
    fs.appendFileSync(bootLogPath, line)
  } catch {}
}
appendBootLog(`\n[${new Date().toISOString()}] === PROCESS START argv=${JSON.stringify(process.argv)} pid=${process.pid} trial=${isTrialMode} ===\n`)
const { JsonStorage, normalizeContact } = require('./storage.cjs')
const { SharedProvidersStore } = require('./providers-store.cjs')
const { DouyinService } = require('./automation.cjs')
const { AiService, normalizeBaseUrl } = require('./ai-service.cjs')
const { checkUpdate } = require('./update-service.cjs')

let mainWindow
let tray
let providersStore = null
let activeAccount = null
// 多账号并发服务注册表：accountId -> { storage, ai, douyin }。
// 所有账号的 worker 常驻并发；切换账号只改变界面展示目标。
const services = new Map()
let isQuitting = false
let ownsBytedanceProtocol = false
let midnightResetTimer = null
let trimStartupTimer = null
let trimIntervalTimer = null
let latestTrayMenuModel = null
let lastTraySignature = ''
let cachedTrayAlertDot = null
let cachedTrayAlertImg = null
let cachedTrayNormalImg = null
let quitCleanupDone = false
const notificationCoordinator = createNotificationCoordinator()
const knownDraftIdsByAccount = new Map()

function getActiveServices() {
  return (activeAccount && services.get(activeAccount)) || null
}
function getActiveStorage() {
  return getActiveServices()?.storage || null
}

// 未捕获异常记录到日志但不退出：桌面自动化应用要尽量活着
process.on('uncaughtException', (error) => {
  appendBootLog(`[${new Date().toISOString()}] UncaughtException: ${error?.stack || error?.message || error}\n`)
  try {
    getActiveStorage()?.addLog?.({ id: Date.now(), at: new Date().toISOString(), type: 'crash', message: '未捕获异常', detail: { error: String(error?.stack || error?.message || error) } })
  } catch {}
})
process.on('unhandledRejection', (reason) => {
  appendBootLog(`[${new Date().toISOString()}] UnhandledRejection: ${reason?.stack || reason?.message || reason}\n`)
  try {
    getActiveStorage()?.addLog?.({ id: Date.now(), at: new Date().toISOString(), type: 'crash', message: '未处理的 Promise 拒绝', detail: { error: String(reason?.stack || reason?.message || reason) } })
  } catch {}
})
process.on('exit', (code) => {
  appendBootLog(`[${new Date().toISOString()}] process.exit code=${code}\n`)
})

const BYTEDANCE_PROTOCOL = 'bytedance'
const assetPath = (name) => path.join(__dirname, '..', 'dist', name)
const hasBytedanceUrl = (argv) => argv.some((value) => typeof value === 'string' && /^bytedance:/i.test(value))
const hasSingleInstanceLock = isTrialMode ? true : app.requestSingleInstanceLock()
appendBootLog(`[${new Date().toISOString()}] hasSingleInstanceLock=${hasSingleInstanceLock}\n`)

// 抖音页面高频探测 bytedance:// 协议，每个探测拉起一个短命进程；
// 拿不到单实例锁立即 exit(0)，避免进程堆积吃满内存。
if (!hasSingleInstanceLock) {
  appendBootLog(`[${new Date().toISOString()}] Exiting due to !hasSingleInstanceLock\n`)
  app.exit(0)
}

// 隐藏聊天页自动播放对方视频会常驻吃 CPU，禁止无手势自动播放
app.commandLine.appendSwitch('autoplay-policy', 'user-gesture-required')

// 内存压缩优化：
// 1. 限制 V8 堆老生代上限为 256MB 并开启 expose-gc，促使引擎积极垃圾回收，防止堆无限制膨胀
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=256 --expose-gc')

// 2. 限制渲染子进程数，指示 Chromium 合并辅助进程，避免过多独立子进程常驻
app.commandLine.appendSwitch('renderer-process-limit', '3')

// 3. 裁剪无用后台组件与网络预加载，关闭后台投屏/诊断/翻译
app.commandLine.appendSwitch('disable-features', 'MediaRouter,CalculateNativeWinOcclusion,InterestFeedContentSuggestions,Translate')
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-component-update')
app.commandLine.appendSwitch('disable-domain-reliability')

// 4. GPU 显存与视频缓冲裁剪：后台隐藏视频不需要超大帧缓冲与额外着色器缓存
app.commandLine.appendSwitch('disable-gpu-memory-buffer-video-frames')
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')

// 周期性内存回收：使用 V8 原生垃圾回收，纯进程内执行，绝不调用外部 PowerShell 或 cmd 脚本，避免触发杀软拦截
function trimAppWorkingSet() {
  try {
    if (typeof global.gc === 'function') {
      global.gc()
    }
  } catch {}
}

function imageOrFallback(...names) {
  for (const name of names) {
    const image = nativeImage.createFromPath(assetPath(name))
    if (!image.isEmpty()) return image
  }
  return nativeImage.createEmpty()
}

function resolveWindowBgColor() {
  const theme = getActiveStorage()?.get?.()?.appearance?.theme || 'auto'
  const dark = theme === 'dark' || (theme === 'auto' && nativeTheme.shouldUseDarkColors)
  return dark ? '#121214' : '#F2F2F7'
}

function showMainWindow() {
  appendBootLog(`[${new Date().toISOString()}] showMainWindow called (hasWindow=${Boolean(mainWindow)})\n`)
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
  }
  if (!mainWindow) return
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  try { mainWindow.setBackgroundColor(resolveWindowBgColor()) } catch {}
  mainWindow.show()
  // Windows 前台锁定绕过：置顶唤醒并聚焦后解除置顶
  mainWindow.setAlwaysOnTop(true)
  mainWindow.focus()
  mainWindow.setAlwaysOnTop(false)
}

app.on('second-instance', (_event, argv) => {
  appendBootLog(`[${new Date().toISOString()}] second-instance event received argv=${JSON.stringify(argv)}\n`)
  if (hasBytedanceUrl(argv)) return // 协议探测启动，静默吞掉
  showMainWindow()
})

function createWindow() {
  const isHiddenArg = process.argv.includes('--hidden')
  // 只有系统开机启动携带 --hidden 时才静默隐藏；用户常规打开一律正常显示窗口
  const shouldStartHidden = isHiddenArg
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: resolveWindowBgColor(),
    icon: assetPath('app-icon.png'),
    title: '抖音回复助手',
    autoHideMenuBar: true,
    show: !shouldStartHidden,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!/^file:/i.test(url)) event.preventDefault()
  })
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': ["default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:;"],
      },
    })
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.once('ready-to-show', () => {
    try { mainWindow.setBackgroundColor(resolveWindowBgColor()) } catch {}
    if (!shouldStartHidden) {
      mainWindow.show()
      mainWindow.focus()
    }
  })
  mainWindow.on('closed', () => { mainWindow = null })
  mainWindow.on('close', (event) => {
    if (!isQuitting && getActiveStorage()?.get()?.settings?.minimizeToTray !== false) {
      event.preventDefault()
      mainWindow.hide()
      setTimeout(trimAppWorkingSet, 1500)
    }
  })
}

function applySystemSettings(settings = {}) {
  if (isTrialMode) return
  if (process.platform === 'win32') {
    app.setLoginItemSettings({
      openAtLogin: Boolean(settings.launchOnStartup),
      openAsHidden: Boolean(settings.startMinimized),
      path: process.execPath,
      args: Boolean(settings.startMinimized) ? ['--hidden'] : [],
    })
  }
}

// 14x14 实心圆点 PNG（用于托盘异常状态提示与菜单首行红标，零外部依赖）
function buildSolidDotPng(r, g, b, size = 14) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(8 + data.length + 4)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const raw = Buffer.alloc(size * (1 + size * 4))
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2
  const rad = size * 0.38
  for (let y = 0; y < size; y += 1) {
    const rowOff = y * (1 + size * 4)
    raw[rowOff] = 0
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - cx, y - cy)
      const off = rowOff + 1 + x * 4
      if (dist <= rad) {
        raw[off] = r; raw[off + 1] = g; raw[off + 2] = b; raw[off + 3] = 255
      }
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

function showDesktopNotification(decision) {
  if (!decision?.send || !Notification.isSupported()) return false
  try {
    const notif = new Notification({
      title: decision.title,
      body: decision.body,
      silent: Boolean(decision.silent),
      ...(decision.urgency === 'critical' ? { urgency: 'critical' } : {}),
    })
    notif.on('click', () => {
      showMainWindow()
      if (mainWindow && !mainWindow.isDestroyed() && decision.navigate) {
        mainWindow.webContents.send('app:navigate', decision.navigate)
      }
    })
    notif.show()
    return true
  } catch {
    return false
  }
}

function readMemoriesForSnapshot(entry) {
  const out = {}
  const contacts = entry?.storage?.get?.()?.contacts || []
  for (const c of contacts) {
    if (!c?.name) continue
    try {
      const mem = entry.ai?.getContactMemory?.(c)
      if (mem) out[c.name] = mem
    } catch {}
  }
  return out
}

function emitAccountEvent(accountId, type, payload) {
  const evt = { type, payload, accountId }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('douyin:event', evt)
  }
  if (accountId === activeAccount) refreshTrayMenu()
  notifyAutomationEvent(evt, accountId)
}

function getCurrentTrayModel() {
  const entry = getActiveServices()
  const state = entry?.storage?.get?.() || {}
  const memoryByName = readMemoriesForSnapshot(entry)
  const snapshot = computeGlobalStateSnapshot(state, { memoryByName })
  return buildTrayMenuModel({ snapshot, state })
}

function getTrayIcons() {
  if (!cachedTrayAlertDot) {
    cachedTrayAlertDot = nativeImage.createFromBuffer(buildSolidDotPng(220, 38, 38, 14))
  }
  if (!cachedTrayAlertImg) {
    cachedTrayAlertImg = cachedTrayAlertDot.isEmpty() ? nativeImage.createEmpty() : cachedTrayAlertDot.resize({ width: 16, height: 16 })
  }
  if (!cachedTrayNormalImg) {
    const baseTrayIcon = imageOrFallback('tray-icon.png', 'app-icon.png')
    cachedTrayNormalImg = baseTrayIcon.isEmpty() ? nativeImage.createEmpty() : baseTrayIcon.resize({ width: 16, height: 16 })
  }
  return { alertDot: cachedTrayAlertDot, alertImg: cachedTrayAlertImg, normalImg: cachedTrayNormalImg }
}

function refreshTrayMenu() {
  try {
    latestTrayMenuModel = getCurrentTrayModel()
  } catch {
    latestTrayMenuModel = buildTrayMenuModel({ state: {} })
  }
  if (isTrialMode || !tray) return latestTrayMenuModel
  try {
    const model = latestTrayMenuModel
    const signature = JSON.stringify([model.tooltip, Boolean(model.isAbnormal), model.items.map((i) => i.label)])
    if (signature === lastTraySignature) return latestTrayMenuModel
    lastTraySignature = signature
    const { alertDot, alertImg, normalImg } = getTrayIcons()
    const alertIcon = model.isAbnormal ? alertDot : null
    const trayImg = model.isAbnormal && !alertImg.isEmpty() ? alertImg : normalImg
    tray.setImage(trayImg)
    tray.setToolTip(model.tooltip)
    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: model.items[0].label,
        enabled: false,
        ...(alertIcon && !alertIcon.isEmpty() ? { icon: alertIcon } : {}),
      },
      { label: model.items[1].label, click: () => showMainWindow() },
      {
        label: model.items[2].label,
        click: () => {
          const entry = getActiveServices()
          if (!entry) return
          const cur = entry.storage.get()
          const nextPaused = !cur.automation?.paused
          const next = entry.storage.update({ automation: { ...cur.automation, paused: nextPaused } })
          entry.storage.addLog?.({
            type: nextPaused ? 'global_paused' : 'global_resumed',
            message: nextPaused ? '托盘菜单已触发全局总停' : '托盘菜单已恢复运行',
            detail: { operator: 'tray', paused: nextPaused },
          })
          emitAccountEvent(activeAccount, 'state_sync', { state: next })
        },
      },
      {
        label: model.items[3].label,
        click: () => {
          const entry = getActiveServices()
          if (!entry) return
          const cur = entry.storage.get()
          const nextAutoReply = !cur.automation?.autoReply
          const next = entry.storage.update({ automation: { ...cur.automation, autoReply: nextAutoReply } })
          if (!isTrialMode && nextAutoReply) entry.douyin?.startWorker?.()
          emitAccountEvent(activeAccount, 'state_sync', { state: next })
        },
      },
      { type: 'separator' },
      { label: model.items[5].label, click: () => { isQuitting = true; app.quit() } },
    ]))
  } catch {}
  return latestTrayMenuModel
}

// 桌面通知：按"产生事件的账号"自己的通知设置过滤，受 quietHours 与 30 分钟同类合并窗约束
function notifyAutomationEvent(event, accountId = activeAccount) {
  const svc = accountId ? services.get(accountId) : null
  const state = svc?.storage?.get() || {}
  const settings = state.settings || {}
  if (settings.desktopNotifications === false || !Notification.isSupported() || !event) return

  const now = Date.now()
  if (event.type === 'drafts') {
    const list = Array.isArray(event.payload?.drafts) ? event.payload.drafts : []
    const prevSet = knownDraftIdsByAccount.get(accountId) || new Set()
    const added = list.filter((d) => d && !prevSet.has(String(d.id)))
    knownDraftIdsByAccount.set(accountId, new Set(list.map((d) => String(d?.id))))
    if (added.length) {
      const dec = notificationCoordinator.evaluate({ kind: 'new_draft', items: added, settings, now })
      showDesktopNotification(dec)
    }
    return
  }

  if (event.type === 'budget_updated') {
    const snap = event.payload?.snapshot || {}
    if (Number(snap.budgetLevel || 0) >= 100 && snap.gateMode !== 'shadow') {
      const dec = notificationCoordinator.evaluate({ kind: 'budget_100', settings, now })
      showDesktopNotification(dec)
    }
    return
  }

  if (event.type === 'send_recorded') {
    const snap = computeGlobalStateSnapshot(state, { now })
    if (snap.stateSet?.quota_passive_capped) {
      const dec = notificationCoordinator.evaluate({ kind: 'quota_passive_100', settings, now })
      showDesktopNotification(dec)
    }
    return
  }

  if (event.type !== 'log') return
  const type = String(event.payload?.type || '')
  if (type === 'contact_emotion_breaker_triggered') {
    const contactName = String(event.payload?.detail?.name || '')
    const reason = String(event.payload?.detail?.reason || event.payload?.message || '')
    const dec = notificationCoordinator.evaluate({ kind: 'emotion_breaker', contactName, reason, settings, now })
    showDesktopNotification(dec)
    return
  }

  if (isInQuietHours(settings, now)) return

  if (type === 'verification_required' || type === 'verification_cleared') {
    showDesktopNotification({
      send: true,
      title: type === 'verification_required' ? '抖音回复助手需要人工验证' : '抖音回复助手验证已通过',
      body: event.payload?.message || (type === 'verification_required' ? '请在登录窗口完成安全验证，自动回复已暂停' : '自动回复已恢复'),
      silent: false,
      urgency: type === 'verification_required' ? 'critical' : 'normal',
      navigate: { section: 'overview' },
    })
    return
  }
  const failed = /fail|error/i.test(type)
  const succeeded = /sent|success|answered/i.test(type)
  if ((failed && settings.notifyOnFailure === false) || (succeeded && settings.notifyOnSuccess === false)) return
  if (!failed && !succeeded) return
  showDesktopNotification({
    send: true,
    title: failed ? '抖音回复助手任务失败' : '抖音回复助手任务完成',
    body: event.payload?.message || (failed ? '请打开抖音回复助手查看失败原因' : '任务已执行完成'),
    silent: !settings.soundNotifications,
    navigate: { section: 'logs' },
  })
}

function createTray() {
  latestTrayMenuModel = getCurrentTrayModel()
  if (isTrialMode) return
  try {
    const icon = imageOrFallback('tray-icon.png', 'app-icon.png')
    const resized = icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 })
    tray = new Tray(resized)
    refreshTrayMenu()
    tray.on('click', () => showMainWindow())
    tray.on('double-click', () => showMainWindow())
    appendBootLog(`[${new Date().toISOString()}] Tray created successfully (iconEmpty=${icon.isEmpty()})\n`)
  } catch (trayErr) {
    if (!isTrialMode) {
      try {
        fs.appendFileSync(mainErrorLogPath, `[${new Date().toISOString()}] createTray error: ${trayErr?.stack || trayErr}\n`)
      } catch {}
    }
  }
}

ipcMain.handle('app:info', () => ({
  name: '抖音回复助手',
  version: app.getVersion(),
  platform: process.platform,
  isTrial: isTrialMode,
}))

ipcMain.handle('app:check-update', async () => {
  try {
    return { ok: true, ...(await checkUpdate(app.getVersion())) }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

ipcMain.handle('app:open-external', (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return shell.openExternal(url)
  return false
})

ipcMain.handle('app:copy-text', (_event, text) => {
  clipboard.writeText(String(text || ''))
  return { ok: true }
})

function getDouyinService() {
  const svc = getActiveServices()
  if (!svc?.douyin) throw new Error('抖音登录服务尚未初始化，请重启抖音回复助手')
  return svc.douyin
}

// ---- 多账号管理 ----
function accountRoot() {
  return path.join(app.getPath('userData'), 'accounts')
}
function accountIndexPath() {
  return path.join(app.getPath('userData'), 'accounts.json')
}
function readAccountIndex() {
  try {
    const raw = JSON.parse(fs.readFileSync(accountIndexPath(), 'utf8'))
    const list = Array.isArray(raw.list) ? raw.list.filter((item) => item && item.id) : []
    return { active: typeof raw.active === 'string' ? raw.active : (list[0]?.id || null), list }
  } catch {
    return { active: null, list: [] }
  }
}
function writeAccountIndex(index) {
  fs.mkdirSync(app.getPath('userData'), { recursive: true })
  fs.writeFileSync(accountIndexPath(), JSON.stringify(index, null, 2), 'utf8')
}
function accountSummary(accountId) {
  try {
    const file = path.join(accountRoot(), accountId, 'state.json')
    if (!fs.existsSync(file)) return { contacts: 0 }
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { contacts: Array.isArray(state.contacts) ? state.contacts.length : 0 }
  } catch {
    return { contacts: 0 }
  }
}
function accountPartition(accountId) {
  // 默认账号沿用旧 partition，迁移后旧登录态不丢失
  return accountId === 'default' ? 'persist:douyin-account' : `persist:douyin-account-${accountId}`
}

// 每账号 storage 统一经共享模型列表视图包装：所有账号读写同一份 providers.json
function makeSharedProvidersView(baseStorage) {
  return {
    get() {
      const state = baseStorage.get()
      return { ...state, providers: providersStore ? providersStore.get() : (state.providers || []) }
    },
    update(patch) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'providers')) {
        const { providers, ...rest } = patch
        if (rest && Object.keys(rest).length) baseStorage.update(rest)
        if (providersStore) providersStore.save(providers)
        return this.get()
      }
      baseStorage.update(patch)
      return this.get()
    },
    addLog: (entry) => baseStorage.addLog(entry),
  }
}

function runDailyResetForAccount(accountId, { dateKey = '', now = Date.now() } = {}) {
  const entry = services.get(accountId)
  if (!entry) return null
  const res = performDailyReset(entry.storage, entry.ai?.costGate, {
    now,
    dateKey,
    emit: (ev) => emitAccountEvent(accountId, ev.type, ev.payload),
  })
  if (res?.reset && accountId === activeAccount) refreshTrayMenu()
  return res
}

function runDailyResetAll({ dateKey = '', now = Date.now() } = {}) {
  const results = []
  for (const accountId of services.keys()) {
    try {
      results.push(runDailyResetForAccount(accountId, { dateKey, now }))
    } catch {}
  }
  return results
}

function scheduleMidnightResetTimer() {
  if (midnightResetTimer) {
    clearTimeout(midnightResetTimer)
    midnightResetTimer = null
  }
  if (trimStartupTimer) {
    clearTimeout(trimStartupTimer)
    trimStartupTimer = null
  }
  if (trimIntervalTimer) {
    clearInterval(trimIntervalTimer)
    trimIntervalTimer = null
  }
  const delayMs = computeNextMidnightDelayMs(Date.now())
  midnightResetTimer = setTimeout(() => {
    midnightResetTimer = null
    runDailyResetAll()
    scheduleMidnightResetTimer()
  }, delayMs)
}

function startAccountServices(accountId) {
  if (services.has(accountId)) return services.get(accountId)
  const dir = path.join(accountRoot(), accountId)
  fs.mkdirSync(dir, { recursive: true })
  const wrappedStorage = makeSharedProvidersView(new JsonStorage(dir))
  const initDrafts = wrappedStorage.get()?.pendingDrafts || []
  knownDraftIdsByAccount.set(accountId, new Set(initDrafts.map((d) => String(d?.id))))
  const ai = new AiService(wrappedStorage)
  ai.costGate?.onUsageRecorded?.(({ snapshot, costLedger }) => {
    emitAccountEvent(accountId, 'budget_updated', { snapshot, costLedger })
  })
  const entry = { storage: wrappedStorage, ai, douyin: null }
  entry.douyin = new DouyinService({
    storage: entry.storage,
    ai: entry.ai,
    partition: accountPartition(accountId),
    onDailyRollover: (dateKey) => runDailyResetForAccount(accountId, { dateKey }),
    emit: (event) => {
      emitAccountEvent(accountId, event.type, event.payload)
    },
  })
  if (!isTrialMode) entry.douyin.startWorker()
  services.set(accountId, entry)
  return entry
}

async function stopAccountServices(accountId) {
  const entry = services.get(accountId)
  if (!entry) return
  services.delete(accountId)
  try { await entry.douyin?.destroy() } catch {}
}

function activateAccount(accountId) {
  if (!services.has(accountId)) startAccountServices(accountId)
  activeAccount = accountId
  const entry = getActiveServices()
  if (entry) applySystemSettings(entry.storage.get().settings)
  return entry
}

async function clearAccount(accountId, kind) {
  if (!accountId) throw new Error('账号不存在')
  const index = readAccountIndex()
  if (!index.list.some((item) => item.id === accountId)) throw new Error('账号不存在')
  if (kind === 'logout') {
    await session.fromPartition(accountPartition(accountId)).clearStorageData()
    const entry = services.get(accountId)
    if (entry?.douyin) {
      entry.douyin.lastSeen.clear()
      entry.douyin.lastSent.clear()
    }
    return { ok: true, kind: 'logout' }
  }
  if (kind === 'wipe') {
    await stopAccountServices(accountId)
    await session.fromPartition(accountPartition(accountId)).clearStorageData()
    fs.rmSync(path.join(accountRoot(), accountId), { recursive: true, force: true })
    const next = readAccountIndex()
    const list = next.list.filter((item) => item.id !== accountId)
    const active = next.active === accountId ? (list[0]?.id || null) : next.active
    writeAccountIndex({ active, list })
    if (activeAccount === accountId) {
      activeAccount = null
      if (active) activateAccount(active)
      refreshTrayMenu()
    } else if (!activeAccount && active) {
      activateAccount(active)
      refreshTrayMenu()
    }
    return { ok: true, kind: 'wipe', active, accounts: list.map((item) => ({ ...item, ...accountSummary(item.id) })) }
  }
  throw new Error('未知的清除类型')
}

function listAccounts() {
  const index = readAccountIndex()
  return {
    active: index.active,
    accounts: index.list.map((item) => ({ ...item, ...accountSummary(item.id) })),
  }
}

function trialGuardDouyin(actionLabel) {
  if (isTrialMode) {
    throw new Error(`试运行隔离模式未连接抖音账号，无法执行「${actionLabel}」`)
  }
}

// ---- IPC ----
ipcMain.handle('douyin:open-login', () => { trialGuardDouyin('打开抖音登录窗口'); return getDouyinService().openLogin() })
ipcMain.handle('douyin:status', () => (isTrialMode ? { connected: false, trial: true } : getDouyinService().getStatus()))
ipcMain.handle('douyin:logout', () => { trialGuardDouyin('退出抖音登录'); return getDouyinService().logout() })
ipcMain.handle('douyin:sync-contacts', () => { trialGuardDouyin('同步联系人'); return getDouyinService().syncContacts() })
ipcMain.handle('douyin:learn-contact', (_event, name) => { trialGuardDouyin('学习聊天记录'); return getDouyinService().learnConversation(name) })
ipcMain.handle('douyin:send-message', (_event, { name, text }) => { trialGuardDouyin('发送消息'); return getDouyinService().sendMessage(name, text) })
ipcMain.handle('douyin:send-task', () => ({ ok: false, error: '晨间播报/定时问候功能已永久下线' }))

ipcMain.handle('accounts:list', () => listAccounts())
ipcMain.handle('accounts:add', () => {
  const id = `acc-${Date.now().toString(36)}`
  const name = `账号 ${new Date().toLocaleDateString('zh-CN')} ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
  const index = readAccountIndex()
  index.list.push({ id, name })
  index.active = id
  writeAccountIndex(index)
  activateAccount(id)
  return { ok: true, active: id, accounts: listAccounts().accounts }
})
ipcMain.handle('accounts:switch', (_event, accountId) => {
  const index = readAccountIndex()
  if (!index.list.some((item) => item.id === accountId)) throw new Error('账号不存在')
  index.active = accountId
  writeAccountIndex(index)
  activateAccount(accountId)
  refreshTrayMenu()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('account:changed', { active: accountId })
  return { ok: true, active: accountId, state: getActiveStorage().get() }
})
ipcMain.handle('accounts:rename', (_event, { accountId, name }) => {
  const index = readAccountIndex()
  const item = index.list.find((entry) => entry.id === accountId)
  if (!item) throw new Error('账号不存在')
  item.name = String(name || '').trim() || item.name
  writeAccountIndex(index)
  return { ok: true, accounts: listAccounts().accounts }
})
ipcMain.handle('accounts:logout', async (_event, accountId) => clearAccount(accountId, 'logout'))
ipcMain.handle('accounts:wipe', async (_event, accountId) => clearAccount(accountId, 'wipe'))
ipcMain.handle('accounts:active-state', () => ({ active: activeAccount, state: getActiveStorage()?.get() ?? null }))

ipcMain.handle('automation:get-state', () => {
  const entry = getActiveServices()
  if (!entry) throw new Error('本机配置尚未加载，请重启抖音回复助手')
  return entry.storage.get()
})
ipcMain.handle('automation:update', (_event, config) => {
  const entry = getActiveServices()
  if (!entry) throw new Error('本机配置尚未加载，请重试')
  const next = entry.storage.update(config || {})
  if (config?.settings) {
    applySystemSettings(next.settings)
  }
  if (config?.appearance && mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.setBackgroundColor(resolveWindowBgColor()) } catch {}
  }
  if (!isTrialMode) entry.douyin?.startWorker()
  emitAccountEvent(activeAccount, 'state_sync', { state: next })
  return { ok: true, state: next }
})

// AI 服务 IPC：统一捕获异常
function registerAiHandlers() {
  const guarded = (handler, errorKey = 'error') => async (_event, payload) => {
    try {
      return await handler(payload)
    } catch (error) {
      return { ok: false, [errorKey]: error.message }
    }
  }
  ipcMain.handle('ai:save-provider', guarded((provider) => getActiveServices().ai.saveProvider(provider)))
  ipcMain.handle('ai:delete-provider', guarded((name) => getActiveServices().ai.deleteProvider(name)))
  ipcMain.handle('ai:set-primary-provider', guarded((name) => getActiveServices().ai.setPrimaryProvider(name)))
  ipcMain.handle('ai:test-provider', guarded((index) => getActiveServices().ai.test(index), 'message'))
  ipcMain.handle('ai:fetch-models', guarded((payload) => getActiveServices().ai.fetchModels(payload), 'message'))
  // 接口地址实时预览：复用主进程同一套归一化逻辑，前端不重复实现，避免规则漂移
  ipcMain.handle('ai:normalize-base-url', (_event, value) => {
    try { return { ok: true, baseUrl: normalizeBaseUrl(value) } } catch (error) { return { ok: false, message: error.message } }
  })
  ipcMain.handle('ai:draft', guarded((payload) => getActiveServices().ai.draft(payload)))
  // 训练场：用户示范自己的回复方式，AI 学习（样例 + 风格统计 + 对话历史）
  ipcMain.handle('train:learn', guarded(async (payload) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载，请重启抖音回复助手')
    const name = String(payload?.name || '').trim()
    if (!name) throw new Error('缺少训练对象名称')
    // 训练对象不存在时先创建（虚拟联系人，不影响真实联系人）
    const before = entry.storage.get()
    if (!(before.contacts || []).some((c) => c.name === name)) {
      const created = normalizeContact({ id: name, name, profile: { relationship: payload?.relationship || '训练对象' } })
      entry.storage.update({ contacts: [...(before.contacts || []), created] })
    }
    if (payload?.incoming) {
      entry.douyin.recordConversationMessage(name, 'contact', String(payload.incoming).slice(0, 300), { id: name, name }, { human: true })
    }
    let learned = false
    let examplesCount = 0
    if (payload?.userText) {
      // 用户示范：进对话历史 + 风格统计（human:true），并进入"本人说话样例"（prompt 最高优先级）
      const updated = entry.douyin.recordConversationMessage(name, 'me', String(payload.userText).slice(0, 200), { id: name, name }, { human: true })
      const after = entry.storage.get()
      const contacts = [...(after.contacts || [])]
      const idx = contacts.findIndex((c) => c.name === name)
      if (idx >= 0) {
        const profile = { ...(contacts[idx].profile || {}) }
        const examples = (profile.examples || []).filter((item) => item !== payload.userText)
        examples.push(String(payload.userText).trim())
        profile.examples = examples.slice(-12)
        contacts[idx] = { ...contacts[idx], profile }
        entry.storage.update({ contacts })
        examplesCount = profile.examples.length
      }
      learned = true
    } else if (payload?.acceptAiText) {
      // 直接采用 AI 原文：只进对话历史，不进风格统计（防止 AI 学自己）
      entry.douyin.recordConversationMessage(name, 'me', String(payload.acceptAiText).slice(0, 200), { id: name, name }, { human: false })
    }
    const after = entry.storage.get()
    const trained = (after.contacts || []).find((c) => c.name === name)
    return {
      ok: true, learned, examplesCount,
      styleSummary: trained?.learning?.ownerStyle?.summary || '样本不足',
      historyCount: trained?.learning?.messages?.length || 0,
    }
  }))
  // 晨间播报/天气播报入口已永久下线并封死
  ipcMain.handle('ai:draft-spark', guarded(async () => {
    throw new Error('晨间播报/定时问候功能已永久下线')
  }))
  ipcMain.handle('ai:get-weather', guarded(async () => {
    throw new Error('晨间播报天气功能已永久下线')
  }))
  ipcMain.handle('ai:get-skills', guarded(() => ({ ok: true, skills: getActiveStorage().get().aiSkills || [] })))
  ipcMain.handle('ai:save-skills', guarded((skills) => getActiveServices().ai.saveSkills(skills)))
  ipcMain.handle('ai:import-skills', guarded((rawText) => getActiveServices().ai.importSkills(rawText)))
  ipcMain.handle('ai:get-cost-snapshot', guarded((payload = {}) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    return { ok: true, snapshot: entry.ai.costGate.getSnapshot(payload || {}) }
  }))
  ipcMain.handle('ai:clear-learning', guarded((name) => {
    if (typeof name !== 'string' || !name) throw new Error('缺少联系人名称')
    const entry = getActiveServices()
    const state = entry.storage.get()
    const contacts = (state.contacts || []).map((contact) => {
      if (contact.name !== name || !contact.learning) return contact
      const next = { ...contact }
      delete next.learning
      return next
    })
    entry.storage.update({ contacts })
    return { ok: true, name }
  }))
}

function registerMemoryAndHookHandlers() {
  const guarded = (handler) => async (_event, payload) => {
    try {
      return await handler(payload)
    } catch (error) {
      return { ok: false, error: error.message }
    }
  }
  ipcMain.handle('memory:get', guarded((name) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const contact = (entry.storage.get().contacts || []).find((c) => c.name === name) || name
    const memory = entry.ai.getContactMemory(contact)
    return { ok: true, memory }
  }))
  ipcMain.handle('memory:release-breaker', guarded(({ name, unfreezeDrafts = true } = {}) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const contact = (entry.storage.get().contacts || []).find((c) => c.name === name) || name
    const memory = entry.ai.releaseEmotionBreaker(contact, { operator: 'manual', unfreezeDrafts })
    const nextState = entry.storage.get()
    emitAccountEvent(activeAccount, 'state_sync', { state: nextState, memoryUpdated: { name, memory } })
    return { ok: true, memory, state: nextState }
  }))
  ipcMain.handle('memory:set-tier', guarded(({ name, tier, lock } = {}) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const contact = (entry.storage.get().contacts || []).find((c) => c.name === name) || name
    const memory = entry.ai.setRelationshipTier(contact, tier, { lock })
    if (memory && memory.tierSuggestion) {
      entry.ai.memory.dismissTierSuggestion(contact)
    }
    entry.storage.addLog?.({
      type: 'relationship_tier_changed',
      message: `已手动将 ${name} 的关系档位调整为 ${tier}`,
      detail: { name, tier, lock },
    })
    const nextMemory = entry.ai.getContactMemory(contact)
    const nextState = entry.storage.get()
    emitAccountEvent(activeAccount, 'state_sync', { state: nextState, memoryUpdated: { name, memory: nextMemory } })
    return { ok: true, memory: nextMemory, state: nextState }
  }))
  ipcMain.handle('memory:lock-tier', guarded(({ name, locked } = {}) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const contact = (entry.storage.get().contacts || []).find((c) => c.name === name) || name
    const memory = entry.ai.lockRelationshipTier(contact, Boolean(locked))
    entry.storage.addLog?.({
      type: 'relationship_tier_locked',
      message: `${locked ? '已锁定' : '已解锁'} ${name} 的关系档位`,
      detail: { name, locked: Boolean(locked) },
    })
    const nextState = entry.storage.get()
    emitAccountEvent(activeAccount, 'state_sync', { state: nextState, memoryUpdated: { name, memory } })
    return { ok: true, memory, state: nextState }
  }))
  ipcMain.handle('memory:delete-fact', guarded(({ name, listName = 'facts', index = -1, text = '' } = {}) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const state = entry.storage.get()
    const contact = (state.contacts || []).find((c) => c.name === name) || name
    let memory = entry.ai.getContactMemory(contact)
    if (listName === 'topicLog' || listName === 'mediaLog') {
      const contacts = (state.contacts || []).map((c) => {
        if (c.name !== name) return c
        const learning = { ...(c.learning || {}) }
        const arr = Array.isArray(learning[listName]) ? learning[listName] : []
        learning[listName] = arr.filter((_item, idx) => idx !== index)
        return { ...c, learning }
      })
      entry.storage.update({ contacts })
    } else {
      memory = entry.ai.memory.deleteFact(contact, { listName, index, text })
    }
    return { ok: true, memory, state: entry.storage.get() }
  }))
  ipcMain.handle('memory:clear', guarded((name) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    entry.ai.clearContactMemory(name)
    const state = entry.storage.get()
    const contacts = (state.contacts || []).map((c) => {
      if (c.name !== name || !c.learning) return c
      return { ...c, learning: { ...c.learning, facts: [], topicLog: [], mediaLog: [] } }
    })
    entry.storage.update({ contacts })
    return { ok: true, memory: entry.ai.getContactMemory(name), state: entry.storage.get() }
  }))
  ipcMain.handle('memory:dismiss-tier-suggestion', guarded((name) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const memory = entry.ai.memory.dismissTierSuggestion(name)
    return { ok: true, memory }
  }))

  ipcMain.handle('hooks:dismiss', guarded((payload = {}) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const res = recordDismissedHook(entry.storage.get(), payload)
    const afterDismiss = entry.storage.update(res.patch)
    // 代理口径：草稿箱点击「忽略钩子」同时作为 false_positive 计入主动触达质量保险丝
    const fuse = recordOutcome(afterDismiss, 'false_positive')
    entry.storage.update(fuse.patch)
    entry.storage.addLog?.({
      type: 'proactive_hook_dismissed',
      message: `已忽略 ${res.entry.contactName} 的搭话钩子（30 天抑制）`,
      detail: { name: res.entry.contactName, hookKey: res.entry.hookKey, hookCategory: res.entry.hookCategory, consecutiveDismisses: res.consecutiveDismisses },
    })
    if (res.cooldownTriggered) {
      entry.storage.addLog?.({
        type: 'proactive_cooldown_triggered',
        message: `${res.entry.contactName} 连续忽略满 3 次，已自动附加 7 天降频冷却`,
        detail: { name: res.entry.contactName },
      })
    }
    if (fuse.locked) {
      entry.storage.addLog?.({
        type: 'proactive_quality_fuse_locked',
        message: `主动触达质量保险丝触发锁死（${fuse.lockReason}）`,
        detail: { lockReason: fuse.lockReason, fpCount: fuse.fpCount, fabCount: fuse.fabCount },
      })
    }
    const afterState = entry.storage.get()
    emitAccountEvent(activeAccount, 'state_sync', { state: afterState })
    return { ok: true, ...res, qualityFuseLocked: fuse.locked, state: afterState }
  }))
  ipcMain.handle('hooks:mark-used', guarded((payload = {}) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const contactName = String(payload.contactName || payload.name || '').trim()
    const res = markHookUsed(entry.storage.get(), { contactName, draftId: payload.draftId })
    entry.storage.update(res.patch)
    entry.storage.addLog?.({
      type: 'proactive_hook_used',
      message: `已发出给 ${contactName} 的搭话文案（触发 7 天同联系人冷却）`,
      detail: { name: contactName, cooldownUntil: res.cooldownUntil },
    })
    const afterState = entry.storage.get()
    emitAccountEvent(activeAccount, 'state_sync', { state: afterState })
    return { ok: true, ...res, state: afterState }
  }))
  ipcMain.handle('hooks:save-draft-edit', guarded(({ id, text, copied = false } = {}) => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const state = entry.storage.get()
    const nowIso = new Date().toISOString()
    const pendingDrafts = (state.pendingDrafts || []).map((d) => {
      if (String(d.id) !== String(id)) return d
      const next = { ...d }
      if (typeof text === 'string' && text !== d.text) {
        if (!next.originalText) next.originalText = d.text || ''
        next.text = text
        next.editedAt = nowIso
      }
      if (copied) next.copiedAt = nowIso
      return next
    })
    const nextState = entry.storage.update({ pendingDrafts })
    return { ok: true, state: nextState }
  }))
  ipcMain.handle('hooks:sweep', guarded(() => {
    const entry = getActiveServices()
    if (!entry) throw new Error('本机配置尚未加载')
    const cur = entry.storage.get()
    const swept = sweepExpiredDismissedHooks(cur.dismissedHooks)
    const state = swept.length !== (cur.dismissedHooks || []).length
      ? entry.storage.update({ dismissedHooks: swept })
      : cur
    return { ok: true, count: swept.length, state }
  }))

  const proactiveHandlers = createProactiveHandlers({
    getEntry: getActiveServices,
    emitStateSync: (type, payload) => emitAccountEvent(activeAccount, type, payload),
  })
  ipcMain.handle('proactive:get-config', guarded(() => proactiveHandlers.getConfig()))
  ipcMain.handle('proactive:set-enabled', guarded((payload) => proactiveHandlers.setEnabled(payload)))
  ipcMain.handle('proactive:unlock', guarded(() => proactiveHandlers.unlock()))

  if (isTrialMode) {
    ipcMain.handle('trial:record-usage', guarded((payload = {}) => {
      const entry = getActiveServices()
      if (!entry?.ai?.costGate) throw new Error('costGate 未就绪')
      const res = entry.ai.costGate.recordUsage({
        model: payload.model || 'gemini-4-hydrogen',
        module: payload.module || 'reply',
        usage: payload.usage || { prompt: 100000, completion: 33333 },
        cached: false,
        now: payload.now || Date.now(),
        meta: { trialTestEntry: true, ...(payload.meta || {}) },
      })
      return { ok: true, ...res, state: entry.storage.get() }
    }))
    ipcMain.handle('trial:simulate-daily-reset', guarded((payload = {}) => {
      const entry = getActiveServices()
      if (!entry) throw new Error('本机配置尚未加载')
      const cur = entry.storage.get()
      const yesterdayMs = Date.now() - 24 * 60 * 60 * 1000
      const yesterdayKey = payload.prevDate || localIsoDateKey(yesterdayMs)
      const prevLedger = cur.costLedger || {}
      const prevPro = normalizeProactiveEngineState(cur.proactiveEngine)
      const shiftedHistory = payload.shiftSendHistory
        ? (cur.sendHistory || []).map((item) => ({ ...item, at: new Date(yesterdayMs).toISOString() }))
        : cur.sendHistory
      entry.storage.update({
        sendHistory: shiftedHistory,
        costLedger: { ...prevLedger, date: yesterdayKey },
        dailyQuotaMeta: { date: yesterdayKey, lastResetAt: cur.dailyQuotaMeta?.lastResetAt || '' },
        proactiveEngine: { ...prevPro, daily: { date: yesterdayKey, count: Number(prevPro.daily?.count || 0) } },
      })
      const res = runDailyResetForAccount(activeAccount, { dateKey: payload.nextDate || localIsoDateKey(Date.now()), now: Date.now() })
      return { ok: true, ...res }
    }))
    ipcMain.handle('trial:set-window-size', guarded(({ width = 1280, height = 820 } = {}) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setContentSize(Math.max(960, Number(width) || 1280), Math.max(640, Number(height) || 820))
      }
      return { ok: true }
    }))
  }
}

app.whenReady().then(() => {
  appendBootLog(`[${new Date().toISOString()}] app.whenReady started\n`)
  if (!hasSingleInstanceLock) return
  if (process.platform === 'win32' && !isTrialMode) {
    app.setAppUserModelId('douyin-reply-assistant.desktop')
    ownsBytedanceProtocol = app.setAsDefaultProtocolClient(BYTEDANCE_PROTOCOL)
  }

  // 账号索引；首次运行把旧版根 state.json 迁移为 default 账号
  let index = readAccountIndex()
  if (!index.list.length) {
    const legacyState = path.join(app.getPath('userData'), 'state.json')
    const defaultId = 'default'
    const dir = path.join(accountRoot(), defaultId)
    fs.mkdirSync(dir, { recursive: true })
    if (fs.existsSync(legacyState) && !fs.existsSync(path.join(dir, 'state.json'))) {
      try { fs.copyFileSync(legacyState, path.join(dir, 'state.json')) } catch {}
    }
    index = { active: defaultId, list: [{ id: defaultId, name: '默认账号' }] }
    writeAccountIndex(index)
  }
  providersStore = new SharedProvidersStore(app.getPath('userData'))
  appendBootLog(`[${new Date().toISOString()}] starting account services, accounts=${index.list.map(i=>i.id).join(',')}\n`)
  for (const item of index.list) startAccountServices(item.id)
  activeAccount = (index.active && services.has(index.active)) ? index.active : (index.list[0]?.id || null)

  getActiveStorage()?.addLog?.({ type: 'app_boot', message: `抖音回复助手 v${app.getVersion()} 已启动`, detail: { version: app.getVersion() } })
  registerAiHandlers()
  registerMemoryAndHookHandlers()
  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.setBackgroundColor(resolveWindowBgColor()) } catch {}
      mainWindow.webContents.send('theme:native-changed', { shouldUseDarkColors: nativeTheme.shouldUseDarkColors })
    }
  })
  appendBootLog(`[${new Date().toISOString()}] creating window and tray\n`)
  createWindow()
  createTray()
  appendBootLog(`[${new Date().toISOString()}] window and tray created, windows=${BrowserWindow.getAllWindows().length}\n`)

  // 定时执行轻量工作集修剪（启动 30 秒后首跑，之后每 15 分钟一次，配合 global.gc 保持低内存常驻）
  trimStartupTimer = setTimeout(trimAppWorkingSet, 30000)
  trimIntervalTimer = setInterval(trimAppWorkingSet, 15 * 60 * 1000)
  // 启动时执行一次幂等跨日检查，并挂「距次日 00:00:02」一次性定时器（与 worker 每轮 localDateKey 双保险）
  runDailyResetAll()
  scheduleMidnightResetTimer()
  app.on('activate', () => {
    showMainWindow()
  })
})

app.on('window-all-closed', () => {
  appendBootLog(`[${new Date().toISOString()}] app window-all-closed (isQuitting=${isQuitting}, windows=${BrowserWindow.getAllWindows().length})\n`)
  if (isQuitting || isTrialMode) app.quit()
})

app.on('before-quit', (event) => {
  if (quitCleanupDone) return
  event.preventDefault()
  isQuitting = true
  appendBootLog(`[${new Date().toISOString()}] app before-quit cleanup start\n`)
  if (midnightResetTimer) {
    clearTimeout(midnightResetTimer)
    midnightResetTimer = null
  }
  if (trimStartupTimer) {
    clearTimeout(trimStartupTimer)
    trimStartupTimer = null
  }
  if (trimIntervalTimer) {
    clearInterval(trimIntervalTimer)
    trimIntervalTimer = null
  }
  const cleanups = [...services.values()].map((entry) => Promise.resolve().then(() => entry.douyin?.destroy()).catch(() => {}))
  const timeout = new Promise((resolve) => setTimeout(resolve, 5000))
  Promise.race([Promise.allSettled(cleanups), timeout]).finally(() => {
    if (ownsBytedanceProtocol) {
      try { app.removeAsDefaultProtocolClient(BYTEDANCE_PROTOCOL) } catch {}
      ownsBytedanceProtocol = false
    }
    quitCleanupDone = true
    appendBootLog(`[${new Date().toISOString()}] app before-quit cleanup done\n`)
    app.quit()
  })
})
