// 本地音视频前置组件（Step 2）：
// - ffmpeg：场景切分（select='gt(scene,0.35)'+showinfo，禁用 PySceneDetect）、音频剥离与分段、>300s 截段、关键帧提取（15s 保底超时）、图片长边 <=1280px 缩放。
// - sherpa-onnx + paraformer-zh-small(int8)：本地纯 CPU 离线中文语音识别（18s 分段单次冷启解码，规避长段空输出并带分段时间戳）。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const REPO_ROOT = path.resolve(__dirname, '..')
const DEFAULT_FFMPEG_CANDIDATES = [
  process.env.FFMPEG_PATH || '',
  path.join(REPO_ROOT, 'vendor', 'ffmpeg', 'ffmpeg.exe'),
  path.join(REPO_ROOT, 'vendor', 'ffmpeg', 'ffmpeg'),
  path.join(REPO_ROOT, 'ffmpeg.exe'),
  path.join(REPO_ROOT, 'resources', 'ffmpeg.exe'),
]
const DEFAULT_SHERPA_BIN = path.join(REPO_ROOT, 'vendor', 'sherpa-onnx', 'bin', 'sherpa-onnx-offline.exe')
const DEFAULT_ASR_MODEL_DIR = path.join(REPO_ROOT, 'vendor', 'asr-models', 'sherpa-onnx-paraformer-zh-small-2024-03-09')

const SEGMENT_SECONDS = 18
const DEFAULT_DECODE_TIMEOUT_MS = 15000
const LONG_VIDEO_THRESHOLD_SEC = 300

function existingFile(p) {
  try {
    return p && fs.existsSync(p) && fs.statSync(p).isFile() ? p : ''
  } catch {
    return ''
  }
}

function findFfmpegPath(explicit = '') {
  if (existingFile(explicit)) return explicit
  for (const c of DEFAULT_FFMPEG_CANDIDATES) {
    if (existingFile(c)) return c
  }
  const names = process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg']
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) {
      const f = existingFile(path.join(dir, n))
      if (f) return f
    }
  }
  return ''
}

function findSherpaConfig({ exePath = '', modelDir = '' } = {}) {
  const exe = existingFile(exePath) || existingFile(DEFAULT_SHERPA_BIN)
  const dir = modelDir && fs.existsSync(modelDir) ? modelDir : (fs.existsSync(DEFAULT_ASR_MODEL_DIR) ? DEFAULT_ASR_MODEL_DIR : '')
  const model = dir ? existingFile(path.join(dir, 'model.int8.onnx')) || existingFile(path.join(dir, 'model.onnx')) : ''
  const tokens = dir ? existingFile(path.join(dir, 'tokens.txt')) : ''
  return { exe, dir, model, tokens, ready: Boolean(exe && model && tokens) }
}

function isAsciiPath(p) {
  return /^[\x20-\x7E]+$/.test(String(p || ''))
}

function makeAsciiWorkDir(prefix = 'xusheng-asr-') {
  const sysTmp = os.tmpdir()
  if (isAsciiPath(sysTmp)) {
    return fs.mkdtempSync(path.join(sysTmp, prefix))
  }
  const fallbackBase = path.join(REPO_ROOT, '.tmp-asr')
  fs.mkdirSync(fallbackBase, { recursive: true })
  return fs.mkdtempSync(path.join(fallbackBase, prefix))
}

function runCommand(file, args, { cwd = REPO_ROOT, timeoutMs = DEFAULT_DECODE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (err, res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(res)
    }
    const timer = setTimeout(() => {
      const err = new Error(`${path.basename(file)} timed out after ${timeoutMs}ms`)
      err.code = 'PROCESS_TIMEOUT'
      try { child.kill('SIGKILL') } catch {}
      finish(err)
    }, timeoutMs)
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', (err) => finish(err))
    child.on('close', (code) => {
      if (code === 0) return finish(null, { stdout, stderr })
      const err = new Error(`${path.basename(file)} exited with code ${code}: ${stderr.trim().slice(-600)}`)
      err.code = code
      err.stdout = stdout
      err.stderr = stderr
      finish(err)
    })
  })
}

function parseDurationFromFfmpegOutput(stderr = '') {
  const m = String(stderr).match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  if (!m) return 0
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

function countEffectiveAsrChars(text = '') {
  const cleaned = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '')
  return [...cleaned].length
}

// >300s 视频按定稿截三段（头 60s + 中 60s + 尾 30s）
function buildLongVideoWindows(durationSec) {
  const dur = Math.max(0, Number(durationSec) || 0)
  if (dur <= LONG_VIDEO_THRESHOLD_SEC) {
    return [{ start: 0, duration: dur, label: 'full' }]
  }
  const midStart = Math.max(60, Math.floor((dur / 2) - 30))
  const tailStart = Math.max(midStart + 60, Math.floor(dur - 30))
  return [
    { start: 0, duration: 60, label: 'head_60s' },
    { start: midStart, duration: 60, label: 'mid_60s' },
    { start: tailStart, duration: Math.max(1, Math.min(30, dur - tailStart)), label: 'tail_30s' },
  ]
}

async function probeMedia(inputPath, { ffmpegPath = '' } = {}) {
  const ffmpeg = findFfmpegPath(ffmpegPath)
  if (!ffmpeg) throw new Error('missing_ffmpeg')
  let stderr = ''
  try {
    const res = await runCommand(ffmpeg, ['-hide_banner', '-i', inputPath], { timeoutMs: 8000 })
    stderr = res.stderr || ''
  } catch (err) {
    stderr = err.stderr || err.message || ''
  }
  const durationSec = parseDurationFromFfmpegOutput(stderr)
  const hasVideo = /Stream\s+#\d+:\d+.*Video:/i.test(stderr)
  const hasAudio = /Stream\s+#\d+:\d+.*Audio:/i.test(stderr)
  const resMatch = stderr.match(/Video:.*?(\d{2,5})x(\d{2,5})/)
  return {
    durationSec,
    hasVideo,
    hasAudio,
    width: resMatch ? Number(resMatch[1]) : 0,
    height: resMatch ? Number(resMatch[2]) : 0,
  }
}

// 场景切分：ffmpeg 内置 select='gt(scene,0.35)',showinfo（严禁 PySceneDetect）
async function detectSceneChanges(videoPath, { ffmpegPath = '', threshold = 0.35, durationSec = 0, timeoutMs = 25000 } = {}) {
  const ffmpeg = findFfmpegPath(ffmpegPath)
  if (!ffmpeg) throw new Error('missing_ffmpeg')
  if (!videoPath || !fs.existsSync(videoPath)) throw new Error('video_file_missing')
  const dur = durationSec > 0 ? durationSec : (await probeMedia(videoPath, { ffmpegPath: ffmpeg })).durationSec

  const parseShowinfo = (stderr = '', offsetSec = 0) => {
    const pts = []
    for (const line of String(stderr).split(/\r?\n/)) {
      if (!line.includes('showinfo')) continue
      const m = line.match(/pts_time:\s*([\d.]+)/)
      if (m) pts.push(Number((Number(m[1]) + offsetSec).toFixed(2)))
    }
    return pts
  }

  let timestamps = []
  let analyzedDuration = dur
  if (dur > LONG_VIDEO_THRESHOLD_SEC) {
    const windows = buildLongVideoWindows(dur)
    analyzedDuration = windows.reduce((sum, w) => sum + w.duration, 0)
    for (const w of windows) {
      const res = await runCommand(ffmpeg, [
        '-hide_banner', '-ss', String(w.start), '-t', String(w.duration),
        '-i', videoPath, '-vf', `select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-',
      ], { timeoutMs })
      timestamps.push(...parseShowinfo(res.stderr, w.start))
    }
  } else {
    const res = await runCommand(ffmpeg, [
      '-hide_banner', '-i', videoPath,
      '-vf', `select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-',
    ], { timeoutMs })
    timestamps = parseShowinfo(res.stderr, 0)
  }

  const uniqueTs = [...new Set(timestamps)].sort((a, b) => a - b)
  const effectiveDur = Math.max(1, analyzedDuration || dur || 1)
  const densityPer15s = Number(((uniqueTs.length / effectiveDur) * 15).toFixed(3))
  return {
    sceneCount: uniqueTs.length,
    timestamps: uniqueTs,
    durationSec: dur,
    analyzedDurationSec: analyzedDuration,
    densityPer15s,
  }
}

// 按指定时间戳抽帧（缩放长边 <=1280px，15s 超时保底出帧，0 帧返回 visual_failed）
async function extractVideoFrames(videoPath, timestampsSec = [], {
  ffmpegPath = '',
  maxLongEdge = 1280,
  jpegQuality = 4,
  timeoutMs = DEFAULT_DECODE_TIMEOUT_MS,
} = {}) {
  const ffmpeg = findFfmpegPath(ffmpegPath)
  if (!ffmpeg) throw new Error('missing_ffmpeg')
  if (!videoPath || !fs.existsSync(videoPath)) {
    return { frames: [], labels: [], timestamps: [], visualFailed: true, error: 'video_file_missing' }
  }
  const targets = (Array.isArray(timestampsSec) ? timestampsSec : [])
    .map((t) => Math.max(0, Number(t) || 0))
    .filter((t, idx, arr) => idx === 0 || Math.abs(t - arr[idx - 1]) >= 0.05)

  if (!targets.length) {
    return { frames: [], labels: [], timestamps: [], visualFailed: true, error: 'no_target_timestamps' }
  }

  const workDir = makeAsciiWorkDir('xusheng-frames-')
  const frames = []
  const labels = []
  const extractedTs = []
  const scaleFilter = `scale='if(gte(iw,ih),min(${maxLongEdge},iw),-2)':'if(gte(iw,ih),-2,min(${maxLongEdge},ih))'`
  try {
    for (let i = 0; i < targets.length; i += 1) {
      const ts = targets[i]
      const outJpg = path.join(workDir, `frame_${String(i).padStart(3, '0')}.jpg`)
      try {
        await runCommand(ffmpeg, [
          '-y', '-loglevel', 'error', '-ss', ts.toFixed(2), '-i', videoPath,
          '-frames:v', '1', '-vf', scaleFilter, '-q:v', String(jpegQuality), outJpg,
        ], { timeoutMs })
        if (fs.existsSync(outJpg) && fs.statSync(outJpg).size > 200) {
          const b64 = fs.readFileSync(outJpg).toString('base64')
          frames.push(`data:image/jpeg;base64,${b64}`)
          labels.push(`正片帧@${ts.toFixed(1)}s`)
          extractedTs.push(ts)
        }
      } catch {
        // 单帧超时或失败继续提取其余时间戳，最后若 0 帧才打 visual_failed
      }
    }
    return {
      frames,
      labels,
      timestamps: extractedTs,
      visualFailed: frames.length === 0,
      error: frames.length === 0 ? 'decoded_zero_frames' : '',
    }
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }) } catch {}
  }
}

// 图片长边 <= 1280px 缩放（供 M0 图文路径复用）
async function resizeImageToMaxEdge(imagePathOrDataUrl, { ffmpegPath = '', maxLongEdge = 1280, timeoutMs = 10000 } = {}) {
  const raw = String(imagePathOrDataUrl || '').trim()
  if (!raw) return ''
  const ffmpeg = findFfmpegPath(ffmpegPath)
  if (!ffmpeg) return raw
  const workDir = makeAsciiWorkDir('xusheng-img-')
  try {
    let inputPath = raw
    if (raw.startsWith('data:image/')) {
      const m = raw.match(/^data:image\/([a-z0-9+]+);base64,(.+)$/i)
      if (!m) return raw
      const ext = m[1].toLowerCase() === 'png' ? '.png' : m[1].toLowerCase() === 'webp' ? '.webp' : '.jpg'
      inputPath = path.join(workDir, `in${ext}`)
      fs.writeFileSync(inputPath, Buffer.from(m[2], 'base64'))
    } else if (!fs.existsSync(raw)) {
      return raw
    }
    const outPath = path.join(workDir, 'out.jpg')
    const scaleFilter = `scale='if(gte(iw,ih),min(${maxLongEdge},iw),-2)':'if(gte(iw,ih),-2,min(${maxLongEdge},ih))'`
    await runCommand(ffmpeg, ['-y', '-loglevel', 'error', '-i', inputPath, '-vf', scaleFilter, '-q:v', '3', outPath], { timeoutMs })
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 100) {
      return `data:image/jpeg;base64,${fs.readFileSync(outPath).toString('base64')}`
    }
    return raw
  } catch {
    return raw
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }) } catch {}
  }
}

function relativeIfPossible(targetPath, cwd = REPO_ROOT) {
  const rel = path.relative(cwd, targetPath)
  return !rel.startsWith('..') && isAsciiPath(rel) ? rel : targetPath
}

// 本地 ASR 主函数：支持视频文件或 WAV/音频文件，>300s 按头60+中60+尾30截取，18s分段单次冷启识别
async function transcribeLocalAudio(inputPath, {
  ffmpegPath = '',
  sherpaExe = '',
  modelDir = '',
  numThreads = 4,
  durationSec = 0,
  timeoutMs = 30000,
} = {}) {
  const started = Date.now()
  if (!inputPath || !fs.existsSync(inputPath)) {
    throw new Error('音频或视频文件不存在')
  }
  const ffmpeg = findFfmpegPath(ffmpegPath)
  if (!ffmpeg) throw new Error('missing_ffmpeg')
  const sherpa = findSherpaConfig({ exePath: sherpaExe, modelDir })
  if (!sherpa.ready) throw new Error('missing_sherpa_onnx_or_model')

  const probe = durationSec > 0 ? { durationSec, hasAudio: true } : await probeMedia(inputPath, { ffmpegPath: ffmpeg })
  if (probe.hasAudio === false) {
    return {
      ok: true,
      hasAudio: false,
      text: '',
      segments: [],
      effectiveChars: 0,
      durationSec: probe.durationSec || 0,
      speechRate: 0,
      model: 'paraformer-zh-small-int8',
      provider: 'local-sherpa-onnx',
      elapsedMs: Date.now() - started,
    }
  }

  const workDir = makeAsciiWorkDir('xusheng-asr-')
  try {
    const dur = probe.durationSec || 0
    const windows = dur > LONG_VIDEO_THRESHOLD_SEC ? buildLongVideoWindows(dur) : [{ start: 0, duration: dur || 0, label: 'full' }]
    const chunkFiles = []
    const chunkOffsets = []

    for (let wIdx = 0; wIdx < windows.length; wIdx += 1) {
      const w = windows[wIdx]
      const pattern = path.join(workDir, `w${wIdx}_%03d.wav`)
      const ffArgs = ['-y', '-loglevel', 'error']
      if (w.start > 0) ffArgs.push('-ss', String(w.start))
      if (w.duration > 0) ffArgs.push('-t', String(w.duration))
      ffArgs.push(
        '-i', inputPath,
        '-vn', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '16000',
        '-f', 'segment', '-segment_time', String(SEGMENT_SECONDS),
        pattern,
      )
      await runCommand(ffmpeg, ffArgs, { timeoutMs })
      const files = fs.readdirSync(workDir)
        .filter((f) => f.startsWith(`w${wIdx}_`) && f.endsWith('.wav'))
        .sort()
      let offsetCursor = w.start
      for (const f of files) {
        const full = path.join(workDir, f)
        const bytes = fs.statSync(full).size
        const chunkDur = Math.max(0, (bytes - 44) / 32000)
        if (chunkDur < 0.08) continue
        chunkFiles.push(full)
        chunkOffsets.push({ startSec: Number(offsetCursor.toFixed(2)), endSec: Number((offsetCursor + chunkDur).toFixed(2)), durationSec: chunkDur })
        offsetCursor += chunkDur
      }
    }

    if (!chunkFiles.length) {
      return {
        ok: true,
        hasAudio: false,
        text: '',
        segments: [],
        effectiveChars: 0,
        durationSec: dur,
        speechRate: 0,
        model: 'paraformer-zh-small-int8',
        provider: 'local-sherpa-onnx',
        elapsedMs: Date.now() - started,
      }
    }

    // 关键：以 REPO_ROOT 为 cwd 并传相对路径给 model/tokens，避免 Windows 窄字符集中文路径报错
    const tokensArg = relativeIfPossible(sherpa.tokens, REPO_ROOT)
    const modelArg = relativeIfPossible(sherpa.model, REPO_ROOT)
    const wavArgs = chunkFiles.map((f) => (isAsciiPath(f) ? f : relativeIfPossible(f, REPO_ROOT)))
    const res = await runCommand(sherpa.exe, [
      `--tokens=${tokensArg}`,
      `--paraformer=${modelArg}`,
      `--num-threads=${Math.max(1, Math.min(8, Number(numThreads) || 4))}`,
      ...wavArgs,
    ], { cwd: REPO_ROOT, timeoutMs })

    const lines = `${res.stdout || ''}\n${res.stderr || ''}`
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith('{'))
    const segments = []
    for (let i = 0; i < chunkFiles.length; i += 1) {
      let segText = ''
      try {
        segText = String(JSON.parse(lines[i] || '{}').text || '').replace(/\s+/g, ' ').trim()
      } catch {}
      segments.push({
        startSec: chunkOffsets[i].startSec,
        endSec: chunkOffsets[i].endSec,
        text: segText,
      })
    }
    const text = segments.map((s) => s.text).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
    const effectiveChars = countEffectiveAsrChars(text)
    const analyzedDur = chunkOffsets.reduce((s, c) => s + c.durationSec, 0) || dur || 1
    const speechRate = Number((effectiveChars / Math.max(1, analyzedDur)).toFixed(3))
    return {
      ok: true,
      hasAudio: true,
      text,
      segments,
      effectiveChars,
      durationSec: dur || Number(analyzedDur.toFixed(2)),
      analyzedDurationSec: Number(analyzedDur.toFixed(2)),
      speechRate,
      model: 'paraformer-zh-small-int8',
      provider: 'local-sherpa-onnx',
      elapsedMs: Date.now() - started,
    }
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }) } catch {}
  }
}

module.exports = {
  SEGMENT_SECONDS,
  DEFAULT_DECODE_TIMEOUT_MS,
  LONG_VIDEO_THRESHOLD_SEC,
  findFfmpegPath,
  findSherpaConfig,
  countEffectiveAsrChars,
  buildLongVideoWindows,
  probeMedia,
  detectSceneChanges,
  extractVideoFrames,
  resizeImageToMaxEdge,
  transcribeLocalAudio,
}
