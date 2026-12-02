'use strict'
// 阶段 C 双模式全跑脚本（仅分析不发送，API Key 仅内存只读解密，成本走影子记账）
const { app } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-stagec-ud-'))
try {
  const copyLocalState = 'C:\\Users\\Administrator\\video-full\\appdata-copy\\Local State'
  if (fs.existsSync(copyLocalState)) fs.copyFileSync(copyLocalState, path.join(tempUserData, 'Local State'))
} catch {}
app.setPath('userData', tempUserData)

const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const { isRetiredVisionModel } = require('../electron/ai-service.cjs')

const WORKS_MEDIA_PATH = 'C:\\Users\\Administrator\\video-full\\out\\works-media.json'
const FROZEN_MD_PATH = 'C:\\Users\\Administrator\\video-full\\docs\\golden-samples-frozen-20261201.md'
const PROD_PROVIDERS_PATH = path.join(process.env.APPDATA || '', 'douyin-reply-assistant', 'providers.json')
const RAW_OUT_PATH = 'C:\\Users\\Administrator\\video-full\\out\\dual-mode-raw.json'
const LOG_PATH = 'C:\\Users\\Administrator\\video-full\\out\\dual-mode-run.log'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  try { fs.appendFileSync(LOG_PATH, line + '\n', 'utf8') } catch {}
  console.log(line)
}

function parseFrozenMetadata(mdPath) {
  const raw = fs.readFileSync(mdPath, 'utf8')
  const map = new Map()
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\|\s*(W\d{2})\s*\|\s*([^|]+)\|\s*(https:\/\/www\.douyin\.com\/(?:video|note)\/(\d+))\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|/)
    if (m) {
      map.set(m[1].trim(), {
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
  return map
}

function createInMemoryStorage(initial = {}) {
  let state = {
    version: 2,
    automation: { autoReply: false, paused: false, sparks: [], dailyLimit: 30, maxPerContactDaily: 25, blacklist: [], aiDisabledContacts: [] },
    contacts: [],
    providers: [],
    aiSkills: [],
    logs: [],
    sendHistory: [],
    pendingDrafts: [],
    costLedger: {
      date: '',
      month: '',
      todayUsd: 0,
      monthUsd: 0,
      byModel: {},
      byModule: {},
      entries: [],
      history: {},
      shadowAlertDate: '',
      haltAlertDate: '',
    },
    appearance: { theme: 'auto', defaultTone: '' },
    settings: {
      videoReplyEnabled: true,
      videoRecognitionEnabled: true,
      videoLowConfidenceReply: true,
      videoAnalysisFirst: true,
      videoRecognitionMode: 'smart',
      multiCandidateReply: false,
      twoMessageChance: 0,
      showAiModelLabel: true,
      failoverEnabled: true,
      longTermMemory: true,
      defaultReplyMode: 'economy',
      analysisModel: 'gemini-3.8-flash',
      costGateMode: 'shadow',
      simulatedBudgetLevel: 0,
      monthlyBudgetUsd: 5,
      dailyBudgetUsd: 0.2,
      shadowHardCapUsd: 15,
    },
    ...initial,
  }
  return {
    get: () => structuredClone(state),
    update(patch) {
      if (!patch || typeof patch !== 'object') return structuredClone(state)
      for (const [k, v] of Object.entries(patch)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && state[k] && typeof state[k] === 'object' && !Array.isArray(state[k])) {
          state[k] = { ...state[k], ...v }
        } else {
          state[k] = v
        }
      }
      return structuredClone(state)
    },
    addLog(entry) {
      state.logs = [{ id: Date.now(), at: new Date().toISOString(), ...entry }, ...state.logs].slice(0, 300)
      return structuredClone(state)
    },
  }
}

function buildAnalyzeArgs(work, meta) {
  const isImage = work.mediaKind === 'image'
  const validLocalImages = (Array.isArray(work.imagePaths) ? work.imagePaths : []).filter((p) => p && fs.existsSync(p))
  const fallbackRemoteImages = Array.isArray(work.imageUrls) ? work.imageUrls.filter(Boolean) : []
  const images = isImage ? (validLocalImages.length ? validLocalImages : fallbackRemoteImages) : []
  const validVideoPath = (!isImage && work.videoPath && fs.existsSync(work.videoPath)) ? work.videoPath : ''
  const isStrongMetaphor = meta?.typeCategory === '强隐喻/内涵' || /^W3[2-9]$|^W40$/.test(work.id)

  return {
    contact: { profile: { relationshipTier: 'none' } },
    incoming: isImage ? '[图文]' : '[视频]',
    workKey: `aweme:${work.awemeId}`,
    awemeId: work.awemeId,
    shareUrl: work.url,
    mediaKind: isImage ? 'image' : 'video',
    videoPath: validVideoPath,
    durationSec: isImage ? 0 : (Number(work.durationSec) || 0),
    images,
    title: work.detailFetched ? (work.title || '') : '',
    description: work.detailFetched ? (work.description || '') : '',
    comments: Array.isArray(work.structuredComments) ? work.structuredComments : [],
    isStrongMetaphor,
    allowNativeVideo: true,
    budgetLevel: 0,
  }
}

function summarizeResult(res, work, meta, elapsedMs) {
  return {
    id: work.id,
    awemeId: work.awemeId,
    titleLabel: meta?.titleLabel || work.title || '',
    typeCategory: meta?.typeCategory || work.typeCategory || '',
    expectedSummary: meta?.expectedSummary || '',
    mediaKind: work.mediaKind,
    measuredDurationSec: work.durationSec || 0,
    measuredImageCount: work.imageCount || 0,
    detailFetched: Boolean(work.detailFetched),
    hasVideoFile: Boolean(work.videoPath && fs.existsSync(work.videoPath)),
    hasImagesLocal: Boolean(Array.isArray(work.imagePaths) && work.imagePaths.some((p) => p && fs.existsSync(p))),
    inputCommentCount: Array.isArray(work.structuredComments) ? work.structuredComments.length : 0,
    ok: Boolean(res?.ok),
    aborted: Boolean(res?.aborted),
    tier: res?.tier || '',
    tierReason: res?.tierReason || res?.reason || '',
    pathVariant: res?.pathVariant || null,
    effectiveMode: res?.modeConfig?.mode || '',
    modeSource: res?.modeConfig?.source || '',
    modeResolvedBy: res?.modeConfig?.resolvedBy || '',
    usedNativeVideo: Boolean(res?.usedNativeVideo),
    visualFailed: Boolean(res?.visualFailed),
    frameCount: Array.isArray(res?.frames) ? res.frames.length : 0,
    analysisModel: res?.analysisModel || '',
    escalationModel: res?.escalationModel || '',
    escalated: Boolean(res?.escalated),
    asrChars: res?.asr?.effectiveChars || 0,
    asrText: String(res?.asrText || '').slice(0, 600),
    sceneCount: res?.scene?.sceneCount ?? null,
    consensusEnabled: Boolean(res?.consensus?.enabled),
    consensusReason: res?.consensus?.reason || '',
    consensusSummary: res?.consensus?.consensus?.summary || '',
    arbitrationVetoed: Boolean(res?.arbitration?.vetoedByVisualAudio),
    analysisText: String(res?.analysisText || ''),
    escalationText: String(res?.escalationText || ''),
    topic: String(res?.topic || ''),
    costUsd: Number(res?.costUsd || 0),
    tokens: res?.tokens || { prompt: 0, completion: 0, total: 0 },
    elapsedMs,
    error: res?.error || '',
  }
}

async function runModePass(modeName, works, metaMap, providers, existingMap, onProgress = null) {
  providerCooldowns.clear()
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), `dra-wc-${modeName}-`))
  const storage = createInMemoryStorage({
    providers,
    settings: {
      videoReplyEnabled: true,
      videoRecognitionEnabled: true,
      videoLowConfidenceReply: true,
      videoAnalysisFirst: true,
      videoRecognitionMode: 'smart',
      multiCandidateReply: false,
      twoMessageChance: 0,
      showAiModelLabel: true,
      failoverEnabled: true,
      longTermMemory: true,
      defaultReplyMode: modeName,
      analysisModel: 'gemini-3.8-flash',
      costGateMode: 'shadow',
      simulatedBudgetLevel: 0,
      monthlyBudgetUsd: 5,
      dailyBudgetUsd: 0.2,
      shadowHardCapUsd: 15,
    },
  })
  const ai = new AiService(storage, {
    workCacheFile: path.join(cacheDir, 'work-cache.json'),
  })

  const outList = []
  for (let i = 0; i < works.length; i += 1) {
    const w = works[i]
    const meta = metaMap.get(w.id) || {}
    if (existingMap.has(w.id)) {
      const cachedItem = existingMap.get(w.id)
      outList.push(cachedItem)
      logLine(`[${modeName}] SKIP_DONE ${w.id} cost=$${cachedItem.costUsd}`)
      continue
    }

    const t0 = Date.now()
    let summary
    try {
      const args = buildAnalyzeArgs(w, meta)
      const res = await ai.analyzeWork(args)
      summary = summarizeResult(res, w, meta, Date.now() - t0)
    } catch (err) {
      summary = {
        id: w.id,
        awemeId: w.awemeId,
        titleLabel: meta?.titleLabel || w.title || '',
        typeCategory: meta?.typeCategory || w.typeCategory || '',
        expectedSummary: meta?.expectedSummary || '',
        mediaKind: w.mediaKind,
        measuredDurationSec: w.durationSec || 0,
        ok: false,
        error: err.message,
        costUsd: 0,
        tokens: { prompt: 0, completion: 0, total: 0 },
        elapsedMs: Date.now() - t0,
      }
    }
    outList.push(summary)
    if (typeof onProgress === 'function') onProgress(outList, storage.get().costLedger)
    logLine(`[${modeName}] ${w.id} tier=${summary.tier} frames=${summary.frameCount} asr=${summary.asrChars} esc=${summary.escalated} cons=${summary.consensusEnabled} cost=$${summary.costUsd} (${summary.elapsedMs}ms)${summary.error ? ' ERR=' + summary.error : ''}`)
    await sleep(450)
  }

  const ledger = storage.get().costLedger
  try { fs.rmSync(cacheDir, { recursive: true, force: true }) } catch {}
  return { results: outList, ledger }
}

app.whenReady().then(async () => {
  try {
    try { fs.rmSync(LOG_PATH, { force: true }) } catch {}
    if (!fs.existsSync(WORKS_MEDIA_PATH)) throw new Error(`Missing ${WORKS_MEDIA_PATH}`)
    if (!fs.existsSync(PROD_PROVIDERS_PATH)) throw new Error(`Missing ${PROD_PROVIDERS_PATH}`)

    const worksData = JSON.parse(fs.readFileSync(WORKS_MEDIA_PATH, 'utf8'))
    const works = Array.isArray(worksData.works) ? worksData.works : []
    const metaMap = parseFrozenMetadata(FROZEN_MD_PATH)

    const prodProvidersRaw = JSON.parse(fs.readFileSync(PROD_PROVIDERS_PATH, 'utf8'))
    const providers = (Array.isArray(prodProvidersRaw.providers) ? prodProvidersRaw.providers : [])
      .filter((p) => !isRetiredVisionModel(p))
    logLine(`Loaded works=${works.length}, activeProviders=${providers.map((p) => p.model).join(',')}`)

    if (process.argv.includes('--diag')) {
      const { safeStorage } = require('electron')
      const testStorage = createInMemoryStorage({ providers, settings: { defaultReplyMode: 'economy', costGateMode: 'shadow' } })
      const testAi = new AiService(testStorage, { workCacheFile: path.join(os.tmpdir(), 'dra-diag-wc.json') })
      const keyLens = providers.map((p) => ({ model: p.model, keyLen: testAi.keyFor(p).length, baseUrl: p.baseUrl }))
      logLine(`DIAG safeStorage=${safeStorage.isEncryptionAvailable()} keys=${JSON.stringify(keyLens)}`)
      const r1 = await testAi.analyzeWork(buildAnalyzeArgs(works[0], metaMap.get(works[0].id)))
      logLine(`DIAG W01 ok=${r1.ok} cost=${r1.costUsd} textLen=${(r1.analysisText || '').length} logs=${JSON.stringify(testStorage.get().logs.slice(0, 6))}`)
      return
    }

    let prevData = {}
    if (fs.existsSync(RAW_OUT_PATH)) {
      try { prevData = JSON.parse(fs.readFileSync(RAW_OUT_PATH, 'utf8')) } catch {}
    }
    const ecoDone = new Map((prevData.economy?.results || []).filter((r) => r.ok).map((r) => [r.id, r]))
    const fullDone = new Map((prevData.full?.results || []).filter((r) => r.ok).map((r) => [r.id, r]))

    fs.mkdirSync(path.dirname(RAW_OUT_PATH), { recursive: true })
    let ecoSnapshot = prevData.economy || null
    let fullSnapshot = prevData.full || null

    const ecoRun = await runModePass('economy', works, metaMap, providers, ecoDone, (results, ledger) => {
      ecoSnapshot = { results, ledger }
      fs.writeFileSync(RAW_OUT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), economy: ecoSnapshot, full: fullSnapshot }, null, 2))
    })
    ecoSnapshot = ecoRun
    fs.writeFileSync(RAW_OUT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), economy: ecoSnapshot, full: fullSnapshot }, null, 2))

    const fullRun = await runModePass('full', works, metaMap, providers, fullDone, (results, ledger) => {
      fullSnapshot = { results, ledger }
      fs.writeFileSync(RAW_OUT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), economy: ecoSnapshot, full: fullSnapshot }, null, 2))
    })
    const ecoTotalCost = ecoRun.results.reduce((s, r) => s + Number(r.costUsd || 0), 0)
    const fullTotalCost = fullRun.results.reduce((s, r) => s + Number(r.costUsd || 0), 0)
    const ecoLedgerUsd = Number(ecoRun.ledger?.todayUsd || 0)
    const fullLedgerUsd = Number(fullRun.ledger?.todayUsd || 0)

    fs.writeFileSync(RAW_OUT_PATH, JSON.stringify({
      generatedAt: new Date().toISOString(),
      economy: ecoRun,
      full: fullRun,
      summary: {
        worksCount: works.length,
        economyPerItemSumUsd: Number(ecoTotalCost.toFixed(8)),
        economyLedgerUsd: ecoLedgerUsd,
        fullPerItemSumUsd: Number(fullTotalCost.toFixed(8)),
        fullLedgerUsd,
        combinedLedgerUsd: Number((ecoLedgerUsd + fullLedgerUsd).toFixed(8)),
      },
    }, null, 2))

    logLine(`DONE economyLedger=$${ecoLedgerUsd} fullLedger=$${fullLedgerUsd} combined=$${(ecoLedgerUsd + fullLedgerUsd).toFixed(8)}`)
  } catch (err) {
    logLine(`FATAL: ${err.stack || err.message}`)
    process.exitCode = 1
  } finally {
    try { fs.rmSync(tempUserData, { recursive: true, force: true }) } catch {}
    app.exit(process.exitCode || 0)
  }
})
