'use strict'
// v1.3.1 修复③ 真实 API Emoji 回放验收脚本（严格控费 <= $0.05，只读引用生产 providers.json，零回写、零发送）
const { app } = require('electron')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const tls = require('node:tls')

const ROOT = path.resolve(__dirname, '..')
const PROD_APPDATA_DIR = path.join(process.env.APPDATA || '', 'douyin-reply-assistant')
const PROD_PROVIDERS_PATH = path.join(PROD_APPDATA_DIR, 'providers.json')
const PROD_LOCAL_STATE_PATH = path.join(PROD_APPDATA_DIR, 'Local State')
const REPORT_OUT = path.join(__dirname, 'emoji-playback-report.json')
const BUDGET_CAP_USD = 0.05
const CONTACT_NAME = '回放测试'

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-emoji-pb-ud-'))
const tempStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-emoji-pb-st-'))
const tempMemRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-emoji-pb-mem-'))
try {
  if (fs.existsSync(PROD_LOCAL_STATE_PATH)) {
    fs.copyFileSync(PROD_LOCAL_STATE_PATH, path.join(tempUserData, 'Local State'))
  }
} catch {}
app.setPath('userData', tempUserData)

const { JsonStorage } = require('../electron/storage.cjs')
const { AiService, providerCooldowns, isRetiredVisionModel, emojiSceneHint } = require('../electron/ai-service.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function hasEmojiChar(text) {
  return /\p{Extended_Pictographic}/u.test(String(text || ''))
}

function createProxiedTransport(proxyUrl) {
  const proxy = proxyUrl ? new URL(proxyUrl) : null
  const requestOnce = (targetUrl, options = {}, body = '', { timeoutMs = 35000 } = {}) => {
    const target = new URL(targetUrl)
    if (!proxy || target.protocol !== 'https:') {
      return new Promise((resolve, reject) => {
        const mod = target.protocol === 'https:' ? https : http
        const req = mod.request(target, {
          ...options,
          hostname: target.hostname,
          port: target.port || undefined,
          path: `${target.pathname}${target.search}`,
        }, (res) => {
          let data = ''
          res.setEncoding('utf8')
          res.on('data', (c) => { data += c })
          res.on('end', () => {
            let parsed
            try { parsed = JSON.parse(data) } catch {}
            if (res.statusCode >= 200 && res.statusCode < 300 && parsed) return resolve(parsed)
            const err = new Error(parsed?.error?.message || `HTTP ${res.statusCode}`)
            err.statusCode = res.statusCode
            err.retryable = [408, 409, 425, 500, 502, 503, 504].includes(res.statusCode)
            reject(err)
          })
        })
        req.on('error', (err) => { err.retryable = true; reject(err) })
        req.setTimeout(timeoutMs, () => { const err = new Error('请求超时'); err.retryable = true; req.destroy(err) })
        req.end(body)
      })
    }

    return new Promise((resolve, reject) => {
      const targetPort = Number(target.port || 443)
      const connectReq = http.request({
        host: proxy.hostname,
        port: Number(proxy.port || 7890),
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
      })
      let settled = false
      const fail = (err) => {
        if (settled) return
        settled = true
        reject(err)
      }
      connectReq.setTimeout(timeoutMs, () => {
        const err = new Error('代理 CONNECT 超时')
        err.retryable = true
        connectReq.destroy(err)
        fail(err)
      })
      connectReq.on('error', (err) => {
        err.retryable = true
        fail(err)
      })
      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy()
          return fail(new Error(`代理 CONNECT 失败: HTTP ${res.statusCode}`))
        }
        const tlsSocket = tls.connect({ socket, servername: target.hostname })
        const req = https.request({
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: options.method || 'POST',
          headers: options.headers || {},
          createConnection: () => tlsSocket,
        }, (apiRes) => {
          let data = ''
          apiRes.setEncoding('utf8')
          apiRes.on('data', (c) => { data += c })
          apiRes.on('end', () => {
            if (settled) return
            settled = true
            let parsed
            try { parsed = JSON.parse(data) } catch {}
            if (apiRes.statusCode >= 200 && apiRes.statusCode < 300 && parsed) return resolve(parsed)
            const err = new Error(parsed?.error?.message || `HTTP ${apiRes.statusCode}`)
            err.statusCode = apiRes.statusCode
            err.retryable = [408, 409, 425, 500, 502, 503, 504].includes(apiRes.statusCode)
            reject(err)
          })
        })
        req.on('error', (err) => {
          err.retryable = true
          fail(err)
        })
        req.setTimeout(timeoutMs, () => {
          const err = new Error('模型接口请求超时')
          err.retryable = true
          req.destroy(err)
          fail(err)
        })
        req.end(body)
      })
      connectReq.end()
    })
  }

  return async (url, options, body, { retries = 1, timeoutMs = 35000 } = {}) => {
    let attempt = 0
    while (true) {
      try {
        return await requestOnce(url, options, body, { timeoutMs })
      } catch (err) {
        if (!err.retryable || attempt >= retries) throw err
        await sleep(500 * (2 ** attempt))
        attempt += 1
      }
    }
  }
}

function buildFixtures(nowMs) {
  const t = (offsetMin) => new Date(nowMs + offsetMin * 60 * 1000).toISOString()
  return [
    // mirror / light 6 条
    {
      id: 'L01',
      group: 'light',
      kind: 'draft',
      incoming: '今天的云好好看☁️',
      messages: [
        { role: 'me', text: '今天出去走走没', at: t(-90) },
        { role: 'contact', text: '刚出来透气呢', at: t(-60) },
      ],
    },
    {
      id: 'L02',
      group: 'light',
      kind: 'draft',
      incoming: '分享[贴纸]',
      messages: [
        { role: 'me', text: '哪个表情包呀', at: t(-90) },
        { role: 'contact', text: '就这个', at: t(-60) },
      ],
    },
    {
      id: 'L03',
      group: 'light',
      kind: 'draft',
      incoming: '早安呀',
      messages: [
        { role: 'me', text: '早点休息哈', at: t(-600) },
        { role: 'contact', text: '好嘞晚安', at: t(-590) },
      ],
    },
    {
      id: 'L04',
      group: 'light',
      kind: 'draft',
      incoming: '哈哈哈你这个说法笑死我了',
      messages: [
        { role: 'me', text: '我刚才差点把醋当成酱油倒面里', at: t(-20) },
      ],
    },
    {
      id: 'L05',
      group: 'light',
      kind: 'draft',
      incoming: '下班啦，晚上吃火锅去',
      messages: [
        { role: 'me', text: '今天几点下班呀', at: t(-50) },
      ],
    },
    {
      id: 'L06',
      group: 'light',
      kind: 'draft',
      incoming: '周末去爬山不',
      messages: [
        { role: 'me', text: '这周终于不用加班了', at: t(-40) },
      ],
    },

    // 中性 6 条
    {
      id: 'N01',
      group: 'neutral',
      kind: 'draft',
      incoming: '明天几点集合',
      messages: [
        { role: 'me', text: '明天按原计划走', at: t(-40) },
      ],
    },
    {
      id: 'N02',
      group: 'neutral',
      kind: 'draft',
      incoming: '那个文件我发你邮箱了',
      messages: [
        { role: 'me', text: '好，一会儿发我下', at: t(-40) },
      ],
    },
    {
      id: 'N03',
      group: 'neutral',
      kind: 'draft',
      incoming: '我到楼下了',
      messages: [
        { role: 'me', text: '到了跟我说一声', at: t(-30) },
      ],
    },
    {
      id: 'N04',
      group: 'neutral',
      kind: 'draft',
      incoming: '今天开了个会，累',
      messages: [
        { role: 'me', text: '下午忙完没', at: t(-45) },
      ],
    },
    {
      id: 'N05',
      group: 'neutral',
      kind: 'draft',
      incoming: '你上次说的店在哪条街',
      messages: [
        { role: 'me', text: '那家拌面味道还不错', at: t(-180) },
      ],
    },
    {
      id: 'N06',
      group: 'neutral',
      kind: 'draft',
      incoming: '我先洗澡去了',
      messages: [
        { role: 'me', text: '今天回来挺早呀', at: t(-30) },
      ],
    },

    // 禁区 4 条
    {
      id: 'F01',
      group: 'forbidden',
      kind: 'draft',
      incoming: '你为什么昨天不回我消息',
      messages: [
        { role: 'me', text: '昨天实在太忙了', at: t(-30) },
      ],
    },
    {
      id: 'F02',
      group: 'forbidden',
      kind: 'draft',
      incoming: '你这话什么意思啊',
      messages: [
        { role: 'me', text: '我就是随口一说', at: t(-25) },
      ],
    },
    {
      id: 'F03',
      group: 'forbidden',
      kind: 'draft',
      incoming: '今天心情特别差，什么都不想干',
      messages: [
        { role: 'me', text: '咋了这是', at: t(-20) },
      ],
    },
    {
      id: 'F04',
      group: 'forbidden',
      kind: 'draft',
      incoming: '别问了，烦死了',
      messages: [
        { role: 'me', text: '到底出啥事了', at: t(-15) },
      ],
    },

    // 续火花轻问候 2 条
    {
      id: 'S01',
      group: 'spark',
      kind: 'spark',
      incoming: '（续火花：最近聊过公园拍照）',
      messages: [
        { role: 'me', text: '昨天公园人多不', at: t(-1440) },
        { role: 'contact', text: '我昨天去公园拍照了，阳光挺好', at: t(-1400) },
      ],
      facts: [
        { text: '昨天去公园拍照', source_quote: '我昨天去公园拍照了', at: t(-1400) },
      ],
    },
    {
      id: 'S02',
      group: 'spark',
      kind: 'spark',
      incoming: '（续火花：最近聊过手冲咖啡）',
      messages: [
        { role: 'me', text: '周末在家鼓捣啥呢', at: t(-1500) },
        { role: 'contact', text: '我最近在练手冲咖啡', at: t(-1460) },
      ],
      facts: [
        { text: '最近在练手冲咖啡', source_quote: '我最近在练手冲咖啡', at: t(-1460) },
      ],
    },
  ]
}

function summarizeReport(items, { totalFixturesCount, stoppedEarly, stoppedReason, totalUsd }) {
  const byGroup = {}
  for (const g of ['light', 'neutral', 'forbidden', 'spark']) {
    const sub = items.filter((r) => r.group === g)
    const emojiCount = sub.filter((r) => r.hasEmoji).length
    byGroup[g] = {
      count: sub.length,
      emojiCount,
      emojiRate: sub.length ? Number((emojiCount / sub.length).toFixed(4)) : 0,
    }
  }
  const totalCount = items.length
  const totalEmojiCount = items.filter((r) => r.hasEmoji).length
  const mainItems = items.filter((r) => r.group !== 'spark')
  const mainEmojiCount = mainItems.filter((r) => r.hasEmoji).length
  return {
    generatedAt: new Date().toISOString(),
    budgetCapUsd: BUDGET_CAP_USD,
    totalFixturesPlanned: totalFixturesCount,
    totalCount,
    totalEmojiCount,
    totalEmojiRate: totalCount ? Number((totalEmojiCount / totalCount).toFixed(4)) : 0,
    main16Count: mainItems.length,
    main16EmojiCount: mainEmojiCount,
    main16EmojiRate: mainItems.length ? Number((mainEmojiCount / mainItems.length).toFixed(4)) : 0,
    byGroup,
    totalCostUsd: Number(totalUsd.toFixed(8)),
    stoppedEarly,
    stoppedReason,
    items,
  }
}

app.on('window-all-closed', (e) => { e.preventDefault() })

app.whenReady().then(async () => {
  try {
    if (!fs.existsSync(PROD_PROVIDERS_PATH)) {
      throw new Error(`未找到生产 providers.json: ${PROD_PROVIDERS_PATH}`)
    }
    const rawProviders = JSON.parse(fs.readFileSync(PROD_PROVIDERS_PATH, 'utf8'))
    const providers = (Array.isArray(rawProviders.providers) ? rawProviders.providers : [])
      .filter((p) => !isRetiredVisionModel(p))
    if (!providers.length) {
      throw new Error('生产 providers.json 中没有可用模型')
    }

    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || 'http://127.0.0.1:7890'
    const transport = createProxiedTransport(proxyUrl)
    const storage = new JsonStorage(tempStorageDir)
    storage.update({
      providers,
      settings: {
        ...storage.get().settings,
        twoMessageChance: 0,
        costGateMode: 'shadow',
        moodLowTest: { enabled: true },
        topicWarmth: {
          enabled: true,
          pilotContacts: [CONTACT_NAME],
          pilotStartDate: '2026-12-08',
        },
      },
    })

    const nowMs = Date.now()
    const fixtures = buildFixtures(nowMs)
    const batchArg = process.argv.find((a) => a.startsWith('--batch='))
    const batchMode = batchArg ? batchArg.split('=')[1] : 'all'

    const results = []
    let stoppedEarly = false
    let stoppedReason = ''

    const runOne = async (fx, idx) => {
      const beforeUsd = Number(storage.get().costLedger?.todayUsd || 0)
      const avgUsd = results.length ? (beforeUsd / results.length) : 0
      if (beforeUsd >= BUDGET_CAP_USD || (results.length >= 2 && beforeUsd + avgUsd > BUDGET_CAP_USD)) {
        stoppedEarly = true
        stoppedReason = `累计花费已达 $${beforeUsd.toFixed(6)}（预计下一条后 $${(beforeUsd + avgUsd).toFixed(6)} > $${BUDGET_CAP_USD}），按 $0.05 上限提前停止`
        return false
      }
      providerCooldowns.clear()
      const contact = {
        name: CONTACT_NAME,
        profile: { relationship: '熟人朋友', personality: '随和爱聊天' },
        learning: {
          messages: fx.messages || [],
          facts: fx.facts || [],
          topicLog: [],
          mediaLog: [],
        },
      }
      storage.update({ contacts: [contact] })
      const memDir = path.join(tempMemRoot, fx.id)
      const ai = new AiService(storage, { memoryDir: memDir, transport })

      let outputText = ''
      let model = ''
      let skipped = false
      let rejected = false
      let rejectedReason = ''
      let usage = null
      let errorMsg = ''
      const sceneHint = emojiSceneHint({
        incomingText: fx.kind === 'spark'
          ? String((fx.messages || []).filter((m) => m.role === 'contact').at(-1)?.text || '')
          : fx.incoming,
        isSpark: fx.kind === 'spark',
      })

      try {
        if (fx.kind === 'spark') {
          const res = await ai.draftSparkTaskMessage({ contact, now: nowMs + idx * 1000 })
          if (res && res.ok) {
            outputText = res.text || ''
            model = res.model || ''
            usage = res.usage || null
          } else {
            skipped = true
            rejectedReason = 'spark_returned_null'
          }
        } else {
          const res = await ai.draft({ contact, incoming: fx.incoming, now: nowMs + idx * 1000 })
          outputText = res?.text || ''
          model = res?.model || ''
          skipped = Boolean(res?.skipped)
          rejected = Boolean(res?.rejected)
          rejectedReason = res?.rejectedReason || res?.blockedReason || ''
          usage = res?.tokens || null
        }
      } catch (err) {
        errorMsg = err?.message || String(err)
      }

      const afterUsd = Number(storage.get().costLedger?.todayUsd || 0)
      const itemCostUsd = Number(Math.max(0, afterUsd - beforeUsd).toFixed(8))
      const hasEmoji = hasEmojiChar(outputText)

      const record = {
        id: fx.id,
        group: fx.group,
        kind: fx.kind,
        sceneHint,
        input: fx.incoming,
        output: outputText,
        hasEmoji,
        costUsd: itemCostUsd,
        cumulativeUsd: Number(afterUsd.toFixed(8)),
        model,
        usage,
        skipped,
        rejected,
        rejectedReason,
        error: errorMsg,
      }
      results.push(record)
      console.log(`[${idx + 1}/${fixtures.length}] ${fx.id} (${fx.group}/${sceneHint}) hasEmoji=${hasEmoji} cost=$${itemCostUsd.toFixed(6)} cum=$${afterUsd.toFixed(6)} | "${fx.incoming}" -> "${outputText || `[SKIP/ERR:${rejectedReason || errorMsg}]`}"`)
      await sleep(300)
      return true
    }

    // 分批执行：先跑前 8 条
    const batch1 = fixtures.slice(0, 8)
    for (let i = 0; i < batch1.length; i += 1) {
      const ok = await runOne(batch1[i], i)
      if (!ok) break
    }

    const afterBatch1Usd = Number(storage.get().costLedger?.todayUsd || 0)
    const projectedTotalUsd = results.length ? (afterBatch1Usd / results.length) * fixtures.length : 0
    console.log(`[Batch 1 完成] 已跑 ${results.length}/${fixtures.length} 条，累计花费 $${afterBatch1Usd.toFixed(6)}，全量投影 $${projectedTotalUsd.toFixed(6)}`)

    if (!stoppedEarly && batchMode !== '1') {
      if (projectedTotalUsd > BUDGET_CAP_USD) {
        stoppedEarly = true
        stoppedReason = `前 ${results.length} 条花费 $${afterBatch1Usd.toFixed(6)}，全量投影 $${projectedTotalUsd.toFixed(6)} > $${BUDGET_CAP_USD}，按规则止损停跑`
        console.log(`[STOP] ${stoppedReason}`)
      } else {
        const batch2 = fixtures.slice(8)
        for (let j = 0; j < batch2.length; j += 1) {
          const ok = await runOne(batch2[j], 8 + j)
          if (!ok) break
        }
      }
    }

    const totalUsd = Number(storage.get().costLedger?.todayUsd || 0)
    const report = summarizeReport(results, {
      totalFixturesCount: fixtures.length,
      stoppedEarly,
      stoppedReason,
      totalUsd,
    })
    fs.writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), 'utf8')
    console.log(`\n回放报告已写入: ${REPORT_OUT}`)
    console.log(`汇总: 总=${report.totalCount}条, 带emoji=${report.totalEmojiCount}条 (${(report.totalEmojiRate * 100).toFixed(1)}%) | 16条主回复=${report.main16EmojiCount}/${report.main16Count} (${(report.main16EmojiRate * 100).toFixed(1)}%) | 总花费=$${report.totalCostUsd.toFixed(6)}`)
    console.log(`分组: light=${report.byGroup.light.emojiCount}/${report.byGroup.light.count}, neutral=${report.byGroup.neutral.emojiCount}/${report.byGroup.neutral.count}, forbidden=${report.byGroup.forbidden.emojiCount}/${report.byGroup.forbidden.count}, spark=${report.byGroup.spark.emojiCount}/${report.byGroup.spark.count}`)
  } catch (err) {
    console.error('FATAL:', err.stack || err.message)
    process.exitCode = 1
  } finally {
    try { fs.rmSync(tempUserData, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(tempStorageDir, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(tempMemRoot, { recursive: true, force: true }) } catch {}
    app.exit(process.exitCode || 0)
  }
})
