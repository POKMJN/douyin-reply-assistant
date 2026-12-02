'use strict'
// 独立最小 Electron harness：仅用 appdata-copy 的 session 分区开 BrowserWindow 核验黄金集 40 条作品
// 绝不加载 main.cjs 或 automation.cjs，绝不触发任何私信发送/自动回复
const { app, BrowserWindow, session } = require('electron')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const path = require('node:path')

const USER_DATA_COPY = 'C:\\Users\\Administrator\\video-full\\appdata-copy'
const FROZEN_MD = 'C:\\Users\\Administrator\\video-full\\docs\\golden-samples-frozen-20261201.md'
const OUT_JSON = 'C:\\Users\\Administrator\\video-full\\out\\works-media.json'
const MEDIA_DIR = 'C:\\Users\\Administrator\\video-full\\media'

app.setPath('userData', USER_DATA_COPY)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const randBetween = (min, max) => Math.floor(min + Math.random() * (max - min + 1))
const STEP_LOG = 'C:\\Users\\Administrator\\video-full\\probe-step.log'
const stepLog = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  try { fs.appendFileSync(STEP_LOG, line) } catch {}
  console.log(msg)
}
const evalWithTimeout = (win, code, ms = 10000) => Promise.race([
  win.webContents.executeJavaScript(code).catch((e) => ({ __evalError: e.message })),
  sleep(ms).then(() => ({ __evalError: `eval_timeout_${ms}ms` })),
])

function parseFrozenWorks(mdPath) {
  const raw = fs.readFileSync(mdPath, 'utf8')
  const works = []
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\|\s*(W\d{2})\s*\|\s*([^|]+)\|\s*(https:\/\/www\.douyin\.com\/(?:video|note)\/(\d+))\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|/)
    if (m) {
      works.push({
        id: m[1].trim(),
        titleLabel: m[2].trim(),
        url: m[3].trim(),
        awemeId: m[4].trim(),
        typeCategory: m[5].trim(),
        frozenDuration: m[6].trim(),
        frozenImageCount: m[7].trim(),
        expectedSummary: m[8].trim(),
        selectionReason: m[9].trim(),
      })
    }
  }
  return works
}

function downloadBinary(url, destPath, headers = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too_many_redirects'))
    let parsed
    try { parsed = new URL(url) } catch (e) { return reject(e) }
    const client = parsed.protocol === 'https:' ? https : http
    const req = client.request(parsed, {
      method: 'GET',
      timeout: 30000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Referer: 'https://www.douyin.com/',
        ...headers,
      },
    }, (res) => {
      const status = Number(res.statusCode || 0)
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume()
        const next = new URL(res.headers.location, parsed).toString()
        downloadBinary(next, destPath, headers, redirects + 1).then(resolve, reject)
        return
      }
      if (status < 200 || status >= 300) {
        res.resume()
        return reject(new Error(`HTTP_${status}`))
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true })
      const tmp = `${destPath}.tmp`
      const out = fs.createWriteStream(tmp)
      let bytes = 0
      res.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > 120 * 1024 * 1024) {
          res.destroy()
          out.destroy()
          try { fs.rmSync(tmp, { force: true }) } catch {}
          reject(new Error('file_too_large'))
        }
      })
      res.pipe(out)
      out.on('finish', () => {
        out.close(() => {
          if (bytes < 512) {
            try { fs.rmSync(tmp, { force: true }) } catch {}
            return reject(new Error(`too_small_${bytes}`))
          }
          fs.renameSync(tmp, destPath)
          resolve({ bytes, contentType: String(res.headers['content-type'] || '') })
        })
      })
      out.on('error', (err) => {
        try { fs.rmSync(tmp, { force: true }) } catch {}
        reject(err)
      })
      res.on('error', (err) => {
        try { fs.rmSync(tmp, { force: true }) } catch {}
        reject(err)
      })
    })
    req.on('timeout', () => req.destroy(new Error('download_timeout')))
    req.on('error', reject)
    req.end()
  })
}

function extractStructuredComments(rawList = [], limit = 20) {
  const out = []
  const seen = new Set()
  for (const item of (Array.isArray(rawList) ? rawList : [])) {
    const text = String(item?.text || item?.comment_text || '').replace(/\s+/g, ' ').trim().slice(0, 180)
    if (text.length < 2 || seen.has(text)) continue
    seen.add(text)
    const rawDigg = item?.digg_count ?? item?.diggCount
    const hasDigg = rawDigg !== undefined && rawDigg !== null && Number.isFinite(Number(rawDigg))
    const authorId = String(item?.user?.sec_uid || item?.user?.uid || item?.sec_uid || item?.user_id || '').trim()
    const labelText = String(item?.label_text || (Array.isArray(item?.label_list) ? item.label_list.map((l) => l?.text || l?.label_text || '').join(' ') : '') || '')
    out.push({
      text,
      ...(hasDigg ? { diggCount: Math.max(0, Math.floor(Number(rawDigg))) } : {}),
      ...(authorId ? { authorId } : {}),
      isTop: Boolean(item?.stick_label || item?.is_top || item?.top),
      isAuthor: Boolean(item?.is_author || item?.author_reply || /作者/.test(labelText)),
      isAuthorDigged: Boolean(item?.is_author_digged || item?.author_digged),
    })
    if (out.length >= limit) break
  }
  return out
}

async function inspectWork(win, work, ses, { downloadMedia = false } = {}) {
  stepLog(`INSPECT_BEGIN ${work.id}`)
  const captured = { detailPayloads: [], commentPayloads: [] }
  const dbg = win.webContents.debugger
  if (!dbg.isAttached()) dbg.attach('1.3')
  stepLog(`DBG_ATTACHED ${work.id}`)
  await Promise.race([dbg.sendCommand('Network.enable'), sleep(4000)])
  stepLog(`NET_ENABLED ${work.id}`)

  const pendingBodies = new Map()
  const onMsg = (_event, method, params) => {
    if (method === 'Network.responseReceived') {
      const url = String(params?.response?.url || '')
      if (/\/aweme\/v1\/web\/aweme\/detail\//i.test(url) || /\/aweme\/v1\/web\/comment\/list\//i.test(url)) {
        pendingBodies.set(params.requestId, { url, status: params.response.status })
      }
    } else if (method === 'Network.loadingFinished') {
      const info = pendingBodies.get(params.requestId)
      if (info) {
        pendingBodies.delete(params.requestId)
        dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId }).then((res) => {
          try {
            const parsed = JSON.parse(res.body)
            if (/aweme\/detail/i.test(info.url)) captured.detailPayloads.push(parsed)
            else if (/comment\/list/i.test(info.url)) captured.commentPayloads.push(parsed)
          } catch {}
        }).catch(() => {})
      }
    }
  }
  dbg.on('message', onMsg)

  try {
    stepLog(`NAV_START ${work.id} ${work.url}`)
    await Promise.race([
      win.loadURL(work.url).catch((e) => stepLog(`NAV_ERR ${work.id} ${e.message}`)),
      sleep(12000),
    ])
    stepLog(`NAV_DONE ${work.id} url=${win.webContents.getURL()}`)
    await sleep(3000)

    // 暂停并静音视频，防切集
    await evalWithTimeout(win, `(() => {
      try { document.querySelectorAll('video').forEach((v) => { v.pause(); v.muted = true }) } catch {}
      return true
    })()`, 3000)

    // 尝试点击评论按钮并轻滚一次评论容器以触发 comment/list
    await evalWithTimeout(win, `(() => {
      try {
        const btns = [...document.querySelectorAll('button, [role="button"], [data-e2e*="comment" i], div, span')]
        const btn = btns.find((el) => {
          const r = el.getBoundingClientRect()
          const t = String(el.innerText || el.getAttribute('aria-label') || el.getAttribute('data-e2e') || '').trim()
          return r.width > 8 && r.height > 8 && (/^评论$/.test(t) || /feed-comment-icon/i.test(String(el.getAttribute('data-e2e') || '')))
        })
        if (btn) btn.click()
      } catch {}
      return true
    })()`, 3000)
    await sleep(2000)

    await evalWithTimeout(win, `(() => {
      try {
        const scrollers = [...document.querySelectorAll('[class*="comment" i], [data-e2e*="comment" i]')]
          .filter((n) => n && !['MAIN', 'BODY', 'HTML'].includes(n.tagName) && n.scrollHeight > n.clientHeight + 40)
          .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))
        if (scrollers[0]) scrollers[0].scrollBy(0, 420)
      } catch {}
      return true
    })()`, 3000)
    await sleep(1800)

    stepLog(`EVAL_DOM ${work.id}`)
    // 读取页面内信息，并在页面上下文顺手尝试 aweme/detail & comment/list（带 4.5s 超时）
    const domInfo = await evalWithTimeout(win, `(async () => {
      const targetId = ${JSON.stringify(work.awemeId)}
      const href = String(location.href || '')
      const title = document.title || ''
      const bodyText = String(document.body?.innerText || '').slice(0, 1500)
      const hasCaptcha = /(?:拖动滑块|完成拼图|安全验证|请完成验证|验证码|访问受限)/.test(bodyText)
      const hasLoginWall = /(?:登录后查看更多|扫码登录|登录抖音|手机验证码登录)/.test(bodyText) && !document.querySelector('video') && !/\\/note\\//.test(href)

      const videos = [...document.querySelectorAll('video')].map((v) => {
        const r = v.getBoundingClientRect()
        return {
          src: v.currentSrc || v.src || '',
          duration: Number(v.duration) || 0,
          readyState: v.readyState,
          area: r.width * r.height,
        }
      }).sort((a, b) => b.area - a.area)

      let renderDetail = null
      try {
        const el = document.getElementById('RENDER_DATA')
        if (el) {
          const parsed = JSON.parse(decodeURIComponent(el.textContent || ''))
          const walk = (val, depth) => {
            if (!val || typeof val !== 'object' || depth > 8 || renderDetail) return
            if (String(val.aweme_id || val.awemeId || '') === targetId && (val.video || val.images || val.desc)) {
              renderDetail = val
              return
            }
            for (const k of Object.keys(val)) walk(val[k], depth + 1)
          }
          walk(parsed, 0)
        }
      } catch {}

      const fetchWithTimeout = async (u) => {
        const ctrl = new AbortController()
        const t = setTimeout(() => ctrl.abort(), 4500)
        try {
          const r = await fetch(u, { credentials: 'include', signal: ctrl.signal })
          if (!r.ok) return { __httpStatus: r.status }
          return await r.json()
        } catch (e) {
          return { __fetchError: e.message }
        } finally {
          clearTimeout(t)
        }
      }

      const fetchDetail = await fetchWithTimeout('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=' + encodeURIComponent(targetId) + '&device_platform=webapp&aid=6383')
      const fetchComments = await fetchWithTimeout('https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=' + encodeURIComponent(targetId) + '&cursor=0&count=20&item_type=0&device_platform=webapp&aid=6383')

      const metaTitle = document.querySelector('meta[property="og:title"]')?.content || ''
      const metaDesc = document.querySelector('meta[name="description"]')?.content || ''

      return {
        href,
        title,
        metaTitle,
        metaDesc,
        hasCaptcha,
        hasLoginWall,
        bodySnippet: bodyText.slice(0, 300),
        videoEl: videos[0] || null,
        renderDetail,
        fetchDetail,
        fetchComments,
      }
    })()`, 14000)
    stepLog(`EVAL_DONE ${work.id} err=${domInfo?.__evalError || ''} netD=${captured.detailPayloads.length} netC=${captured.commentPayloads.length}`)

    // 汇总 detail
    const netDetail = captured.detailPayloads.map((p) => p?.aweme_detail || p?.aweme).find((d) => String(d?.aweme_id || '') === work.awemeId) || null
    const fetchDetail = (domInfo?.fetchDetail?.aweme_detail || domInfo?.fetchDetail?.aweme) || null
    const detail = [netDetail, fetchDetail, domInfo?.renderDetail].find((d) => d && String(d.aweme_id || d.awemeId || '') === work.awemeId)
      || netDetail || fetchDetail || domInfo?.renderDetail || null

    const rawDesc = String(detail?.desc || domInfo?.metaDesc || '').trim()
    const authorName = String(detail?.author?.nickname || '').trim()
    const detailDurationMs = Number(detail?.video?.duration || detail?.duration || 0)
    const videoElDur = Number(domInfo?.videoEl?.duration || 0)
    const durationSec = detailDurationMs > 0
      ? Number((detailDurationMs / 1000).toFixed(2))
      : (videoElDur > 0 ? Number(videoElDur.toFixed(2)) : 0)

    const playUrls = []
    const pushUrl = (u) => {
      const s = String(u || '').trim()
      if (/^https?:\/\//i.test(s) && !playUrls.includes(s)) playUrls.push(s)
    }
    for (const u of (detail?.video?.play_addr?.url_list || [])) pushUrl(u)
    for (const u of (detail?.video?.download_addr?.url_list || [])) pushUrl(u)
    if (domInfo?.videoEl?.src && !String(domInfo.videoEl.src).startsWith('blob:')) pushUrl(domInfo.videoEl.src)

    const imageUrls = (Array.isArray(detail?.images) ? detail.images : []).map((img) => {
      const list = img?.url_list || img?.urlList || []
      return list.find((u) => /^https?:\/\//i.test(String(u || ''))) || ''
    }).filter(Boolean)

    // 汇总 comments
    const rawComments = []
    for (const cp of captured.commentPayloads) {
      if (Array.isArray(cp?.comments)) rawComments.push(...cp.comments)
    }
    if (Array.isArray(domInfo?.fetchComments?.comments)) {
      rawComments.push(...domInfo.fetchComments.comments)
    }
    const structuredComments = extractStructuredComments(rawComments, 20)

    const isNote = imageUrls.length > 0 || Boolean(detail?.images?.length) || (work.url.includes('/note/') && !detail?.video?.play_addr)
    const mediaKind = isNote ? 'image' : 'video'

    let videoPath = ''
    let videoDownloadError = ''
    const imagePaths = []
    const imageDownloadErrors = []

    if (downloadMedia) {
      const cookies = await ses.cookies.get({ domain: 'douyin.com' }).catch(() => [])
      const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
      const reqHeaders = cookieHeader ? { Cookie: cookieHeader } : {}

      if (mediaKind === 'video') {
        const videoCandidates = playUrls.filter((u) => !/\.mp3(?:$|\?)|\/ies-music\//i.test(u))
        if (videoCandidates.length) {
          const dest = path.join(MEDIA_DIR, `${work.id}_${work.awemeId}.mp4`)
          for (const pu of videoCandidates) {
            try {
              await downloadBinary(pu, dest, reqHeaders)
              videoPath = dest
              videoDownloadError = ''
              break
            } catch (err) {
              videoDownloadError = err.message
            }
          }
        } else {
          videoDownloadError = 'no_play_url'
        }
      } else if (mediaKind === 'image' && imageUrls.length) {
        for (let idx = 0; idx < imageUrls.length; idx += 1) {
          const iu = imageUrls[idx]
          const ext = /\.webp(?:$|\?)/i.test(iu) ? '.webp' : /\.png(?:$|\?)/i.test(iu) ? '.png' : '.jpg'
          const dest = path.join(MEDIA_DIR, `${work.id}_${work.awemeId}_${String(idx + 1).padStart(2, '0')}${ext}`)
          try {
            await downloadBinary(iu, dest, reqHeaders)
            imagePaths.push(dest)
          } catch (err) {
            imageDownloadErrors.push({ index: idx, url: iu, error: err.message })
          }
        }
      }
    }

    return {
      id: work.id,
      awemeId: work.awemeId,
      url: work.url,
      typeCategory: work.typeCategory,
      mediaKind,
      loadedHref: domInfo?.href || '',
      hasCaptcha: Boolean(domInfo?.hasCaptcha),
      hasLoginWall: Boolean(domInfo?.hasLoginWall),
      title: String(domInfo?.title || domInfo?.metaTitle || '').slice(0, 120),
      description: rawDesc.slice(0, 500),
      author: authorName,
      durationSec: mediaKind === 'video' ? durationSec : 0,
      durationSource: detailDurationMs > 0 ? 'aweme_detail_ms' : (videoElDur > 0 ? 'video_element' : ''),
      playUrl: playUrls[0] || '',
      playUrls,
      videoPath,
      videoDownloadError,
      imageCount: imageUrls.length,
      imageUrls,
      imagePaths,
      imageDownloadErrors,
      structuredComments,
      commentCount: structuredComments.length,
      detailFetched: Boolean(detail),
      netDetailCount: captured.detailPayloads.length,
      netCommentCount: captured.commentPayloads.length,
      bodySnippet: domInfo?.bodySnippet || '',
    }
  } finally {
    dbg.removeListener('message', onMsg)
  }
}

app.whenReady().then(async () => {
  const args = process.argv.slice(1)
  const isProbe = args.includes('--probe')
  const onlyArg = args.find((a) => a.startsWith('--only='))
  const onlyIds = onlyArg ? new Set(onlyArg.split('=')[1].split(',').map((s) => s.trim()).filter(Boolean)) : null
  const partArg = args.find((a) => a.startsWith('--partition='))
  const partition = partArg ? partArg.split('=')[1] : 'persist:douyin-account'

  const ses = session.fromPartition(partition)
  const cookies = await ses.cookies.get({ domain: 'douyin.com' }).catch(() => [])
  const hasSessionId = cookies.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss' || c.name === 'sid_guard')
  console.log(JSON.stringify({
    event: 'session_check',
    userData: app.getPath('userData'),
    partition,
    cookieCount: cookies.length,
    hasSessionId,
    cookieNames: cookies.map((c) => c.name).slice(0, 20),
  }))

  stepLog(`PRE_WIN works_init`)
  const win = new BrowserWindow({
    width: 1120,
    height: 820,
    show: false,
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  win.webContents.setAudioMuted(true)

  const works = parseFrozenWorks(FROZEN_MD)
  const targets = isProbe
    ? [works[0], works.find((w) => w.id === 'W24')].filter(Boolean)
    : (onlyIds ? works.filter((w) => onlyIds.has(w.id)) : works)
  stepLog(`POST_WIN works=${works.length} targets=${targets.length}`)
  const results = []

  // 支持断点续采（如果非 probe 且已有 works-media.json）
  const existingMap = new Map()
  const allExistingById = new Map()
  if (!isProbe && fs.existsSync(OUT_JSON)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_JSON, 'utf8'))
      for (const item of (Array.isArray(prev?.works) ? prev.works : [])) {
        if (item?.id) allExistingById.set(item.id, item)
        if (item?.id && (item.durationSec > 0 || item.imageCount > 0) && !item.hasCaptcha) {
          existingMap.set(item.id, item)
        }
      }
    } catch {}
  }

  for (let i = 0; i < targets.length; i += 1) {
    const w = targets[i]
    if (!isProbe && existingMap.has(w.id)) {
      results.push(existingMap.get(w.id))
      console.log(`SKIP_CACHED ${w.id}`)
      continue
    }
    const res = await inspectWork(win, w, ses, { downloadMedia: !isProbe })
    results.push(res)
    const summaryLine = JSON.stringify({
      id: res.id,
      mediaKind: res.mediaKind,
      durationSec: res.durationSec,
      durationSource: res.durationSource,
      videoPath: res.videoPath,
      videoErr: res.videoDownloadError,
      imageCount: res.imageCount,
      imagePaths: res.imagePaths.length,
      comments: res.commentCount,
      hasCaptcha: res.hasCaptcha,
      hasLoginWall: res.hasLoginWall,
      detailFetched: res.detailFetched,
    })
    stepLog(summaryLine)
    if (res.hasCaptcha || res.hasLoginWall) {
      stepLog(`BLOCKED at ${res.id}: hasCaptcha=${res.hasCaptcha} hasLoginWall=${res.hasLoginWall}`)
      break
    }
    if (!isProbe) {
      if (onlyIds) allExistingById.set(res.id, res)
      const toSave = onlyIds ? works.map((item) => allExistingById.get(item.id)).filter(Boolean) : results
      fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true })
      fs.writeFileSync(OUT_JSON, JSON.stringify({
        generatedAt: new Date().toISOString(),
        channel: `electron-appdata-copy (${partition})`,
        total: works.length,
        collected: toSave.length,
        works: toSave,
      }, null, 2))
    }
    if (i < targets.length - 1) {
      await sleep(isProbe ? 2000 : randBetween(2600, 4800))
    }
  }

  if (isProbe) {
    const probePath = 'C:\\Users\\Administrator\\video-full\\out\\probe-channel1.json'
    fs.mkdirSync(path.dirname(probePath), { recursive: true })
    fs.writeFileSync(probePath, JSON.stringify({
      userData: app.getPath('userData'),
      partition,
      cookieCount: cookies.length,
      hasSessionId,
      cookieNames: cookies.map((c) => c.name),
      results,
    }, null, 2))
    console.log('PROBE_DETAIL_JSON=' + JSON.stringify(results, null, 2))
  }
  try { if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach() } catch {}
  win.destroy()
  app.exit(0)
}).catch((err) => {
  console.error('HARNESS_ERROR', err)
  app.exit(1)
})
