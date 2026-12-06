// BrowserDriver 接口契约、Playwright 离线驱动（file:// + 本地 mock HTTP）、四路风控检测与 DouyinService 接缝测试
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')

const { BrowserDriver, sanitizeCookiesForContext, parseCommentListPayload } = require('../electron/browser-driver.cjs')
const { ElectronBrowserDriver } = require('../electron/electron-driver.cjs')
const {
  PlaywrightBrowserDriver,
  DEFAULT_LAUNCH_ARGS,
  resolvePlaywright,
  buildCleanBrowserEnv,
  detectSafetyState,
  selectWorkVideo,
} = require('../electron/playwright-driver.cjs')
const { DouyinService } = require('../electron/automation.cjs')

const FIXTURES_DIR = path.join(__dirname, 'fixtures')
const WORK_HTML_PATH = path.join(FIXTURES_DIR, 'work-page.html')
const WORK_DECOY_HTML_PATH = path.join(FIXTURES_DIR, 'work-page-decoy.html')
const CHAT_HTML_PATH = path.join(FIXTURES_DIR, 'chat-page.html')
const WORK_MP4_PATH = path.join(FIXTURES_DIR, 'work-sample.mp4')
const DECOY_MP4_PATH = path.join(FIXTURES_DIR, 'decoy-sample.mp4')
const WORK_LONG_MP4_PATH = path.join(FIXTURES_DIR, 'work-long-sample.mp4')
const COMMENT_JSON_PATH = path.join(FIXTURES_DIR, 'comment-list.json')

const REQUIRED_DRIVER_METHODS = [
  'open',
  'close',
  'openChatPage',
  'listConversations',
  'openConversation',
  'readMessages',
  'focusEditor',
  'insertText',
  'clickSend',
  'captureChatPage',
  'openWorkPage',
  'captureWorkFrames',
  'readWorkComments',
  'injectScript',
  'getRequestHeaders',
  'onRiskSignal',
]

function makeTempDir(prefix = 'dra-driver-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function hasPlaywrightInstalled() {
  try {
    resolvePlaywright()
    return true
  } catch {
    return false
  }
}

test('1. 接口契约与源码隔离：BrowserDriver 方法齐备且零推荐/发现原语，无 getImageData', () => {
  for (const method of REQUIRED_DRIVER_METHODS) {
    assert.equal(typeof BrowserDriver.prototype[method], 'function', `BrowserDriver 缺少方法 ${method}`)
    assert.equal(typeof ElectronBrowserDriver.prototype[method], 'function', `ElectronBrowserDriver 缺少方法 ${method}`)
    assert.equal(typeof PlaywrightBrowserDriver.prototype[method], 'function', `PlaywrightBrowserDriver 缺少方法 ${method}`)
  }

  for (const fileName of ['browser-driver.cjs', 'playwright-driver.cjs']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'electron', fileName), 'utf8')
    assert.equal(/discovery/i.test(src), false, `${fileName} 不得包含 discovery 相关符号`)
    assert.equal(/recommend/i.test(src), false, `${fileName} 不得包含 recommend 相关符号`)
  }

  const pwSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'playwright-driver.cjs'), 'utf8')
  assert.equal(/\.getImageData\s*\(/.test(pwSrc), false, 'playwright-driver.cjs 严禁使用 canvas getImageData')
})

test('2. PlaywrightBrowserDriver 懒加载、默认 headless=false、默认启动参数、代理清洗与 cookie 注入格式', async () => {
  const defaultDriver = new PlaywrightBrowserDriver()
  assert.equal(defaultDriver.headless, false, 'PlaywrightBrowserDriver 默认必须为有头模式 headless=false')
  assert.ok(Array.isArray(DEFAULT_LAUNCH_ARGS), 'DEFAULT_LAUNCH_ARGS 应为数组')
  assert.ok(DEFAULT_LAUNCH_ARGS.includes('--no-proxy-server'), '默认启动参数应含 --no-proxy-server')
  assert.ok(DEFAULT_LAUNCH_ARGS.includes('--disable-save-password-bubble'), '默认启动参数应含 --disable-save-password-bubble')

  let capturedLaunchOpts = null
  const mockProfileDir = makeTempDir('dra-pw-args-')
  try {
    const argsProbeDriver = new PlaywrightBrowserDriver({
      profileDir: mockProfileDir,
      playwright: {
        chromium: {
          executablePath: () => process.execPath,
          launchPersistentContext: async (_dir, opts) => {
            capturedLaunchOpts = opts
            return { addCookies: async () => {}, close: async () => {} }
          },
        },
      },
    })
    await argsProbeDriver.open()
    assert.ok(Array.isArray(capturedLaunchOpts?.args))
    assert.ok(
      capturedLaunchOpts.args.includes('--disable-save-password-bubble'),
      `launchPersistentContext 默认 args 必须含 --disable-save-password-bubble，实际=${JSON.stringify(capturedLaunchOpts?.args)}`
    )
    await argsProbeDriver.close()
  } finally {
    fs.rmSync(mockProfileDir, { recursive: true, force: true })
  }

  const headlessDriver = new PlaywrightBrowserDriver({ headless: true })
  assert.equal(headlessDriver.headless, true, '配置项可覆盖 headless=true')

  // 无 Playwright 环境模拟：require 不报错；open() 时 resolvePlaywright 按候选顺序查找并报错
  const triedPaths = []
  assert.throws(
    () =>
      resolvePlaywright({
        workDir: makeTempDir('dra-no-pw-'),
        env: { APPDATA: 'Z:\\nonexistent-appdata' },
        execSyncFn: () => {
          throw new Error('no npm')
        },
        existsSyncFn: (p) => {
          triedPaths.push(p)
          return false
        },
        resolveFn: () => {
          throw new Error('not found')
        },
      }),
    /Cannot resolve playwright/
  )
  assert.ok(
    triedPaths.some((p) => p.includes(path.join('@playwright', 'mcp', 'node_modules', 'playwright'))),
    '优先尝试全局 @playwright/mcp 自带 playwright 路径'
  )

  const cleanEnv = buildCleanBrowserEnv({
    PATH: 'C:\\Windows',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5://127.0.0.1:7890',
    http_proxy: 'http://127.0.0.1:7890',
  })
  assert.equal(cleanEnv.PATH, 'C:\\Windows')
  assert.equal(cleanEnv.HTTP_PROXY, undefined)
  assert.equal(cleanEnv.HTTPS_PROXY, undefined)
  assert.equal(cleanEnv.ALL_PROXY, undefined)
  assert.equal(cleanEnv.http_proxy, undefined)

  const sanitized = sanitizeCookiesForContext([
    { name: 'sessionid', value: 'abc', domain: '.douyin.com', httpOnly: true, secure: true, expires: 1999999999 },
    { name: 'bad_no_domain', value: 'x' },
  ])
  assert.equal(sanitized.length, 1)
  assert.deepEqual(sanitized[0], {
    name: 'sessionid',
    value: 'abc',
    domain: '.douyin.com',
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    expires: 1999999999,
  })
})

test('3. comment/list JSON 样本解析与四路风控信号（含缺 auth cookie 分支）', async () => {
  const payload = JSON.parse(fs.readFileSync(COMMENT_JSON_PATH, 'utf8'))
  const parsed = parseCommentListPayload(payload, 10)
  assert.equal(parsed.totalLen, 4)
  assert.equal(parsed.comments.length, 4)
  assert.equal(parsed.structuredComments[0].nickname, '吸猫专业户')
  assert.equal(parsed.structuredComments[0].isTop, true)
  assert.equal(parsed.structuredComments[1].isAuthor, true)
  assert.equal(parsed.structuredComments[0].diggCount, 326)

  // Signal 4: missing auth cookies when chat UI absent on douyin.com/chat URL (mocked page/context, zero network)
  const mockPage = {
    url: () => 'https://www.douyin.com/chat?isPopup=1',
    evaluate: async () => ({ kind: 'ok', hasChatUi: false }),
  }
  const mockContextNoCookie = { cookies: async () => [] }
  const stateNoCookie = await detectSafetyState(mockPage, mockContextNoCookie)
  assert.equal(stateNoCookie.kind, 'unauth')
  assert.equal(stateNoCookie.reason, 'missing_auth_cookies')

  const mockContextWithCookie = { cookies: async () => [{ name: 'sessionid', value: 'ok' }] }
  const stateWithCookie = await detectSafetyState(mockPage, mockContextWithCookie)
  assert.equal(stateWithCookie.kind, 'ok')
})

test('4. 离线 Playwright 集成：file:// 作品页双路抽帧（screenshot + vendor ffmpeg）均产出 nonBlack 帧，且支持 DOM & comment/list 评论解析', { skip: !hasPlaywrightInstalled() }, async () => {
  const profileDir = makeTempDir('dra-pw-work-')
  const shotOutDir = makeTempDir('dra-pw-frames-')
  const serverPortPromise = new Promise((resolve) => {
    const commentJson = fs.readFileSync(COMMENT_JSON_PATH, 'utf8')
    const mp4Buf = fs.readFileSync(WORK_MP4_PATH)
    const html = fs.readFileSync(WORK_HTML_PATH, 'utf8')
      .replace('./work-sample.mp4', '/media/work-sample.mp4')
      .replaceAll('window.__apiCommentsUrl', "'/aweme/v1/web/comment/list/?aweme_id=7580000000000000001'")
    let sawCookieOnMedia = false
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/video/')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }
      if (req.url.startsWith('/media/work-sample.mp4')) {
        if (String(req.headers.cookie || '').includes('sessionid=offline_test_token')) {
          sawCookieOnMedia = true
        }
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4Buf.length })
        res.end(mp4Buf)
        return
      }
      if (req.url.startsWith('/aweme/v1/web/comment/list')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(commentJson)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, getSawCookie: () => sawCookieOnMedia })
    })
  })

  const { server, port, getSawCookie } = await serverPortPromise
  const driver = new PlaywrightBrowserDriver({
    profileDir,
    headless: true,
    cookies: [{ name: 'sessionid', value: 'offline_test_token', domain: '127.0.0.1', path: '/' }],
  })

  try {
    await driver.open()

    // A) file:// 离线作品页验证：DOM 评论 + Path A screenshot + Path B ffmpeg
    const fileUrl = pathToFileURL(WORK_HTML_PATH).href
    const openFileRes = await driver.openWorkPage(fileUrl, { waitMs: 500 })
    assert.equal(openFileRes.ok, true)

    const fileFrames = await driver.captureWorkFrames({ maxFrames: 2, outputDir: shotOutDir, settleMs: 250 })
    assert.equal(fileFrames.ffmpegFound, true, '应找到树内 vendor\\ffmpeg')
    assert.equal(fileFrames.path1Passed, true, `Path A 页面截图应产出 nonBlack 帧: ${JSON.stringify(fileFrames.path1Frames)}`)
    assert.equal(fileFrames.path2Passed, true, `Path B video.currentSrc + ffmpeg 应产出 nonBlack 帧: ${JSON.stringify(fileFrames.path2Frames)}`)
    assert.ok(fileFrames.path1Frames.every((f) => f.meanLuma > 8 && f.variance > 5 && f.nonBlack))
    assert.ok(fileFrames.path2Frames.every((f) => f.meanLuma > 8 && f.variance > 5 && f.nonBlack))
    assert.ok(fileFrames.frames.length >= 2)

    const domComments = await driver.readWorkComments({ limit: 10, scrolls: 1, waitMs: 100, scrollDelayMs: 50 })
    assert.equal(domComments.ok, true)
    assert.equal(domComments.methodUsed, 'dom_comment_item')
    assert.equal(domComments.comments.length, 3)
    assert.ok(domComments.comments[0].includes('小猫钻箱子太可爱啦'))
    assert.equal(domComments.title, '小橘猫拆快递实录')
    assert.equal(domComments.author, '橘猫饲养员')

    // B) 本地 mock HTTP 作品页：验证带 Cookie 下载视频流抽帧 + 网络拦截 comment/list JSON 解析
    const localVideoUrl = `http://127.0.0.1:${port}/video/7580000000000000001`
    const openHttpRes = await driver.openWorkPage(localVideoUrl, { waitMs: 400 })
    assert.equal(openHttpRes.ok, true)
    assert.equal(openHttpRes.awemeId, '7580000000000000001')

    const httpFrames = await driver.captureWorkFrames({ maxFrames: 2, settleMs: 200 })
    assert.equal(httpFrames.path1Passed, true, 'HTTP 本地页 Path A 应通过')
    assert.equal(httpFrames.path2Passed, true, 'HTTP 本地页 Path B 应通过')
    assert.equal(getSawCookie(), true, 'Path B 下载视频流必须携带会话 Cookie 请求头')

    const netComments = await driver.readWorkComments({ limit: 10, scrolls: 1, waitMs: 300, scrollDelayMs: 100 })
    assert.equal(netComments.ok, true)
    assert.equal(netComments.methodUsed, 'network_intercept')
    assert.equal(netComments.apiComments.length, 4)
    assert.ok(netComments.apiComments[0].includes('这只小猫拆箱也太积极了吧'))
    assert.equal(netComments.domComments.length, 3, '同时保留 DOM 解析结果')
  } finally {
    await driver.close()
    server.close()
    fs.rmSync(profileDir, { recursive: true, force: true })
    fs.rmSync(shotOutDir, { recursive: true, force: true })
  }
})

test('5. 离线 Playwright 集成：file:// 聊天页完整闭环 + 三路 DOM 风控只检测上报不处理', { skip: !hasPlaywrightInstalled() }, async () => {
  const profileDir = makeTempDir('dra-pw-chat-')
  const driver = new PlaywrightBrowserDriver({ profileDir, headless: true })
  const riskSignals = []
  const off = driver.onRiskSignal((sig) => riskSignals.push(sig))

  try {
    await driver.open()
    const chatFileUrl = pathToFileURL(CHAT_HTML_PATH).href
    const opened = await driver.openChatPage({ url: chatFileUrl, waitReady: true, timeout: 5000 })
    assert.equal(opened.ok, true)
    assert.equal(opened.ready, true)

    const convs = await driver.listConversations()
    assert.equal(convs.length, 2)
    assert.equal(convs[0].name, '测试好友A')
    assert.equal(convs[0].unread, true)

    await driver.openConversation('测试好友B')
    const msgsB = await driver.readMessages({ maxCount: 10 })
    assert.equal(msgsB.length, 1)
    assert.equal(msgsB[0].text, '看看这个猫视频')

    await driver.focusEditor({ selectAll: true })
    await driver.insertText('离线测试回复一条')
    await driver.clickSend({ timeout: 3000 })
    const msgsAfter = await driver.readMessages({ maxCount: 10 })
    assert.equal(msgsAfter.at(-1).role, 'me')
    assert.equal(msgsAfter.at(-1).text, '离线测试回复一条')

    const shot = await driver.captureChatPage()
    assert.ok(Buffer.isBuffer(shot) && shot.length > 1000, 'captureChatPage 应返回真实截图 buffer')

    // 注入三路 DOM 风控信号，确认只上报不绕过
    await driver.injectScript(() => {
      const m = document.createElement('div')
      m.className = 'secsdk_captcha_modal'
      m.style.cssText = 'position:fixed;top:10px;left:10px;width:200px;height:120px;background:#fff;z-index:9999'
      m.innerText = '请完成安全验证，拖动滑块'
      document.body.appendChild(m)
    })
    await driver._checkAndReportRisk(driver.chatPage, 'chat')
    assert.equal(riskSignals.at(-1).kind, 'risk')

    await driver.injectScript(() => {
      document.querySelector('.secsdk_captcha_modal')?.remove()
      const m = document.createElement('div')
      m.setAttribute('role', 'dialog')
      m.className = 'login-modal'
      m.style.cssText = 'position:fixed;top:10px;left:10px;width:220px;height:120px;background:#fff;z-index:9999'
      m.innerText = '请先登录 扫码登录'
      document.body.appendChild(m)
    })
    await driver._checkAndReportRisk(driver.chatPage, 'chat')
    assert.equal(riskSignals.at(-1).kind, 'unauth')

    await driver.injectScript(() => {
      document.querySelector('.login-modal')?.remove()
      const m = document.createElement('div')
      m.setAttribute('role', 'dialog')
      m.className = 'ban-modal'
      m.style.cssText = 'position:fixed;top:10px;left:10px;width:220px;height:120px;background:#fff;z-index:9999'
      m.innerText = '账号已被封禁，暂时无法使用私信'
      document.body.appendChild(m)
    })
    await driver._checkAndReportRisk(driver.chatPage, 'chat')
    assert.equal(riskSignals.at(-1).kind, 'anomaly')
  } finally {
    off()
    await driver.close()
    fs.rmSync(profileDir, { recursive: true, force: true })
  }
})

test('6. DouyinService 接缝改造：通过 mock BrowserDriver 跑通并保持发送护栏不变', async () => {
  const storage = createMemoryStorage({
    contacts: [{ id: '小美', name: '小美', profile: {}, learning: { messages: [] }, turn: {} }],
  })
  const calls = []
  let activeChat = '别人'
  const mockDriver = new BrowserDriver()
  mockDriver.kind = 'playwright'
  mockDriver.open = async () => ({ ok: true })
  mockDriver.close = async () => { calls.push('close') }
  mockDriver.openChatPage = async () => { calls.push('openChatPage'); return { ok: true, ready: true } }
  mockDriver.listConversations = async () => {
    calls.push('listConversations')
    return [{ id: '小美', name: '小美', preview: '在吗', unread: true }]
  }
  mockDriver.openConversation = async (name) => {
    calls.push(`openConversation:${name}`)
    activeChat = name
    return { ok: true, activeName: name }
  }
  mockDriver.readMessages = async () => {
    calls.push('readMessages')
    return [{ role: 'contact', text: '周末一起吃火锅吗' }]
  }
  mockDriver.focusEditor = async () => {
    calls.push('focusEditor')
    return { ok: true, tag: 'DIV', disabled: false }
  }
  mockDriver.insertText = async (text) => {
    calls.push(`insertText:${text}`)
    return { ok: true, current: text }
  }
  mockDriver.clickSend = async () => {
    calls.push('clickSend')
    return { ok: true }
  }
  mockDriver.captureChatPage = async () => Buffer.from('png')
  mockDriver.openWorkPage = async (url) => {
    calls.push(`openWorkPage:${url}`)
    return { ok: true, url }
  }
  mockDriver.captureWorkFrames = async () => {
    calls.push('captureWorkFrames')
    return { ok: true, frames: ['data:image/jpeg;base64,abc'], labels: ['正片帧@40%'], decoded: 1, durationSec: 5 }
  }
  mockDriver.readWorkComments = async () => {
    calls.push('readWorkComments')
    return {
      title: '火锅探店',
      description: '重庆老火锅',
      author: '吃货小明',
      source: 'https://www.douyin.com/video/7580000000000000001',
      comments: ['锅底很香'],
      structuredComments: [{ text: '锅底很香', diggCount: 10 }],
    }
  }
  mockDriver.injectScript = async (script) => {
    calls.push('injectScript')
    const s = String(script || '')
    if (s.includes('isTargetMatch')) {
      return { isTargetMatch: activeChat === '小美', activeName: activeChat, headerText: activeChat }
    }
    return false
  }
  mockDriver.getRequestHeaders = async () => {
    calls.push('getRequestHeaders')
    return { Cookie: 'sessionid=mock_cookie' }
  }

  const ds = new DouyinService({ storage, ai: {}, emit: () => {}, driver: mockDriver })
  assert.equal(ds.isElectronDriver(), false)

  const syncRes = await ds.syncContacts()
  assert.equal(syncRes.ok, true)
  assert.ok(calls.includes('listConversations'))

  const sendRes = await ds.sendMessage('小美', '好呀周六去')
  assert.equal(sendRes.ok, true)
  assert.ok(calls.includes('openConversation:小美'))
  assert.ok(calls.includes('insertText:好呀周六去'))
  assert.ok(calls.includes('clickSend'))

  // 安全护栏：activeCheck 与目标不一致时必须阻止错发
  mockDriver.injectScript = async (script) => {
    if (String(script || '').includes('isTargetMatch')) {
      return { isTargetMatch: false, activeName: '其他陌生人', headerText: '其他陌生人' }
    }
    return false
  }
  await assert.rejects(() => ds.sendMessage('小美', '测试拦截'), /发送前安全拦截/)

  // 作品直链页经 driver 承接
  const workCtx = await ds.readVideoCommentContext(
    { shareUrl: 'https://www.douyin.com/video/7580000000000000001' },
    '小美',
    { commentLimit: 5, maxFrames: 2 }
  )
  assert.ok(calls.includes('openWorkPage:https://www.douyin.com/video/7580000000000000001'))
  assert.ok(calls.includes('captureWorkFrames'))
  assert.ok(calls.includes('readWorkComments'))
  assert.equal(workCtx.videoPageTitle, '火锅探店')
  assert.deepEqual(workCtx.videoComments, ['锅底很香'])

  const status = await ds.getStatus()
  assert.equal(status.connected, true)

  ds.destroy()
  assert.ok(calls.includes('close'))
})

test('7. 回归：诱饵视频先就绪且 DOM 在前时，captureWorkFrames 仍选中 awemeId 主视频且双路一致', { skip: !hasPlaywrightInstalled() }, async () => {
  const profileDir = makeTempDir('dra-pw-decoy-')
  const shotOutDir = makeTempDir('dra-pw-decoy-frames-')
  const decoyBuf = fs.readFileSync(DECOY_MP4_PATH)
  const mainBuf = fs.readFileSync(WORK_LONG_MP4_PATH)
  const decoyHtml = fs.readFileSync(WORK_DECOY_HTML_PATH, 'utf8')
    .replace('./decoy-sample.mp4', '/lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/decoy-sample.mp4')
    .replace('./work-long-sample.mp4', '/v26-weba.douyinvod.com/aweme/v1/play/work-long-sample.mp4')

  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/video/7713916227362429513')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(decoyHtml)
      return
    }
    if (req.url.includes('decoy-sample.mp4')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': decoyBuf.length })
      res.end(decoyBuf)
      return
    }
    if (req.url.includes('work-long-sample.mp4')) {
      // 模拟主视频晚于诱饵占位动画就绪
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mainBuf.length })
        res.end(mainBuf)
      }, 350)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const driver = new PlaywrightBrowserDriver({ profileDir, headless: true })

  try {
    await driver.open()
    const workUrl = `http://127.0.0.1:${port}/video/7713916227362429513`
    const openRes = await driver.openWorkPage(workUrl, { waitMs: 100 })
    assert.equal(openRes.ok, true)
    assert.equal(openRes.awemeId, '7713916227362429513')

    const res = await driver.captureWorkFrames({ maxFrames: 2, outputDir: shotOutDir, settleMs: 200 })
    assert.equal(res.ok, true)
    assert.equal(res.path1Passed, true, `Path A 应通过: ${JSON.stringify(res.path1Frames)}`)
    assert.equal(res.path2Passed, true, `Path B 应通过: ${JSON.stringify(res.path2Frames)}`)

    // 主视频时长 ~6.52s（非诱饵 ~2.52s）
    assert.ok(res.video.duration > 5.0 && Math.abs(res.video.duration - 6.52) < 0.3, `应命中主视频时长，实际=${res.video.duration}`)
    assert.ok(Math.abs(res.durationSec - res.video.duration) < 0.1, 'durationSec 应与主视频时长一致')
    assert.equal(res.video.videoWidth, 576)
    assert.equal(res.video.videoHeight, 1024)
    assert.equal(res.video.selectionRule, 'aweme_container')
    assert.equal(res.video.candidateCount, 2)
    assert.equal(res.video.selectionFallback, false)

    // Path B 下载来源必须是主视频
    assert.equal(res.streamDownload.ok, true)
    assert.equal(res.streamDownload.host, '127.0.0.1')
    assert.equal(res.video.currentSrcDomain, '127.0.0.1')
    assert.ok(
      String(res.streamDownload.src || '').includes('/v26-weba.douyinvod.com/aweme/v1/play/work-long-sample.mp4'),
      `streamDownload.src 应为主视频路径，实际=${res.streamDownload.src}`
    )
    assert.equal(String(res.streamDownload.src || '').includes('decoy-sample.mp4'), false)

    // path2Frames 全部 nonBlack 且第 2 帧 seek 点 (>3s) 只能来自主视频
    assert.equal(res.path2Frames.length, 2)
    assert.ok(res.path2Frames.every((f) => f.nonBlack && f.meanLuma > 8 && f.variance > 5))
    assert.ok(res.path2Frames[1].targetTimeSec > 3.5, `第2帧采样点应 >3.5s，实际=${res.path2Frames[1].targetTimeSec}`)

    // Path A 与 Path B 操作同一主视频元素（DOM 标记 + clip 坐标位于右侧主视频 + seek 点一致）
    assert.equal(res.path1Frames.length, 2)
    assert.ok(res.path1Frames.every((f) => f.nonBlack && f.clip && f.clip.x >= 350), 'Path A 截图裁剪框应落在主视频区域而非左侧诱饵')
    assert.deepEqual(
      res.path1Frames.map((f) => f.targetTimeSec),
      res.path2Frames.map((f) => f.targetTimeSec),
      'Path A 与 Path B 应使用同一主视频的 seek 时间点'
    )
    const markedState = await driver.injectScript(
      () => {
        const v = document.querySelector('video[data-xusheng-work-video="1"]')
        return v ? { id: v.id, src: v.currentSrc, duration: Number(v.duration.toFixed(2)) } : null
      },
      { target: 'work' }
    )
    assert.equal(markedState?.id, 'main-work-video')
    assert.ok(String(markedState?.src || '').includes('work-long-sample.mp4'))
    assert.equal(markedState?.duration, res.video.duration)

    // 标记丢失时，selectWorkVideo 必须重跑选择器并重新锁定主视频
    await driver.injectScript(
      () => {
        document.querySelectorAll('video').forEach((v) => v.removeAttribute('data-xusheng-work-video'))
      },
      { target: 'work' }
    )
    const reselected = await selectWorkVideo(driver.workPage, { awemeId: '7713916227362429513', preferMarked: true })
    assert.equal(reselected?.selectionRule, 'aweme_container')
    assert.ok(String(reselected?.currentSrc || '').includes('work-long-sample.mp4'))
  } finally {
    await driver.close()
    server.close()
    fs.rmSync(profileDir, { recursive: true, force: true })
    fs.rmSync(shotOutDir, { recursive: true, force: true })
  }
})

test('8. 回归：仅存在诱饵视频时等待后优雅回退不崩溃，且 douyinvod/douyinstatic 优先级与降级规则正确', { skip: !hasPlaywrightInstalled() }, async () => {
  const profileDir = makeTempDir('dra-pw-decoy-only-')
  const shotOutDir = makeTempDir('dra-pw-decoy-only-frames-')
  const decoyBuf = fs.readFileSync(DECOY_MP4_PATH)
  const onlyDecoyHtml = `<!doctype html><html><body style="margin:0;background:#111"><video id="only-decoy" src="/lf-douyin-pc-web.douyinstatic.com/decoy-sample.mp4" style="width:320px;height:560px;display:block" autoplay muted playsinline preload="auto"></video></body></html>`

  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/video/9990000000000000001')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(onlyDecoyHtml)
      return
    }
    if (req.url.includes('decoy-sample.mp4')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': decoyBuf.length })
      res.end(decoyBuf)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const driver = new PlaywrightBrowserDriver({ profileDir, headless: true })

  try {
    await driver.open()
    await driver.openWorkPage(`http://127.0.0.1:${port}/video/9990000000000000001`, { waitMs: 200 })

    // 只有诱饵视频时等待后回退到 largest_visible，不崩溃且能完成双路
    const fallbackRes = await driver.captureWorkFrames({ maxFrames: 1, outputDir: shotOutDir, settleMs: 150, waitTimeoutMs: 1200 })
    assert.equal(fallbackRes.ok, true)
    assert.equal(fallbackRes.video.selectionRule, 'largest_visible')
    assert.equal(fallbackRes.video.selectionFallback, true)
    assert.equal(fallbackRes.video.candidateCount, 1)
    assert.ok(fallbackRes.video.duration > 2.0 && fallbackRes.video.duration <= 3.0)

    // 页内注入多视频验证 douyinvod_host 优先级、douyinstatic 排除、<100x100 及 <=3s 降级
    await driver.injectScript(
      () => {
        document.body.innerHTML = ''
        const makeVid = (id, src, w, h, dur) => {
          const v = document.createElement('video')
          v.id = id
          v.style.cssText = `width:${w}px;height:${h}px;display:block`
          Object.defineProperty(v, 'currentSrc', { value: src, configurable: true })
          Object.defineProperty(v, 'duration', { value: dur, configurable: true })
          Object.defineProperty(v, 'readyState', { value: 4, configurable: true })
          Object.defineProperty(v, 'videoWidth', { value: w, configurable: true })
          Object.defineProperty(v, 'videoHeight', { value: h, configurable: true })
          document.body.appendChild(v)
        }
        // 诱饵：*.douyinstatic.com，面积大但必须被排除
        makeVid('static-decoy', 'https://lf-douyin-pc-web.douyinstatic.com/media/bunny.mp4', 1080, 1920, 2.6)
        // 小尺寸且短时长：非 douyinstatic 但 <100x100 且 <=3s，必须降级
        makeVid('tiny-short', 'https://other-cdn.example.com/tiny.mp4', 80, 80, 2.0)
        // 主视频：.douyinvod.com（无 awemeId 容器），应按 douyinvod_host 胜出
        makeVid('vod-main', 'https://v26-weba.douyinvod.com/play/main.mp4', 576, 1024, 9.1)
      },
      { target: 'work' }
    )
    const vodSelected = await selectWorkVideo(driver.workPage, { awemeId: '7713916227362429513', preferMarked: false })
    assert.equal(vodSelected?.selectionRule, 'douyinvod_host')
    assert.equal(vodSelected?.candidateCount, 3)
    assert.equal(vodSelected?.duration, 9.1)
    assert.ok(String(vodSelected?.currentSrc || '').includes('v26-weba.douyinvod.com'))
  } finally {
    await driver.close()
    server.close()
    fs.rmSync(profileDir, { recursive: true, force: true })
    fs.rmSync(shotOutDir, { recursive: true, force: true })
  }
})
