// 阶段 A 交界透传单测：automation.cjs -> ai-service.cjs draft() 全量入参与缺省降级
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const {
  normalizeCapturedMedia,
  normalizeCommentContext,
  mergePublicMediaContext,
  buildDraftMediaPayload,
  cacheIncomingVideoFile,
} = require('../electron/automation.cjs')
const { AiService, providerCooldowns } = require('../electron/ai-service.cjs')
const { evaluateCommentConsensus } = require('../electron/comment-consensus.cjs')
const { TIERS } = require('../electron/video-pipeline.cjs')
const { findFfmpegPath } = require('../electron/asr-engine.cjs')

const HYDROGEN = { name: '氢主写', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const FLASH = { name: '闪分析', model: 'gemini-3.8-flash', baseUrl: 'https://relay.test/v1', capabilities: ['vision'] }
const SAMPLE_FRAME = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-handoff-'))
}

test('交界归一化与透传：保留 URL/awemeId/durationSec/全量images/structuredComments/videoPath，假路径剔除', async () => {
  const dir = makeTempDir()
  try {
    const fakeVideo = path.join(dir, 'sample.mp4')
    fs.writeFileSync(fakeVideo, Buffer.alloc(2048, 1))
    const missingVideo = path.join(dir, 'not-exists.mp4')

    const allImages = Array.from({ length: 11 }, (_, i) => `https://img.test/${i + 1}.jpg`)
    const structuredComments = [
      { text: '万一他在给小猫搜魂呢', diggCount: 3770, authorId: 'sec_u1', isTop: false, isAuthor: false, isAuthorDigged: true },
      { text: '确实像修仙搜魂现场太绝了', diggCount: 620, authorId: 'sec_u2', isTop: false, isAuthor: false, isAuthorDigged: false },
      { text: '小猫眯眼真乖啊', diggCount: 45, authorId: 'sec_u3', isTop: false, isAuthor: false, isAuthorDigged: false },
    ]

    const commentMeta = normalizeCommentContext({
      title: '猫仙人抚顶',
      comments: structuredComments.map((c) => c.text),
      structuredComments,
    }, 20)
    assert.equal(commentMeta.structuredComments.length, 3)
    assert.equal(commentMeta.structuredComments[0].diggCount, 3770)
    assert.equal(commentMeta.structuredComments[0].authorId, 'sec_u1')
    assert.equal(commentMeta.structuredComments[0].isAuthorDigged, true)

    const merged = mergePublicMediaContext(commentMeta, '', 20)
    assert.equal(merged.structuredComments.length, 3)

    const captured = normalizeCapturedMedia({
      ...merged,
      frames: allImages.slice(0, 4),
      mediaKind: 'media',
      videoUrl: 'https://video.test/play.mp4',
      shareUrl: 'https://www.douyin.com/note/7706793274090445425',
      durationSec: 23.45,
      images: allImages,
      videoPath: fakeVideo,
    })

    assert.equal(captured.frames.length, 4, 'frames 保持 <=4 向后兼容')
    assert.equal(captured.images.length, 11, 'images 必须保留全部 11 张原图')
    assert.equal(captured.awemeId, '7706793274090445425', '应从 shareUrl 自动提取 awemeId')
    assert.equal(captured.shareUrl, 'https://www.douyin.com/note/7706793274090445425')
    assert.equal(captured.videoUrl, 'https://video.test/play.mp4')
    assert.equal(captured.durationSec, 23.45)
    assert.equal(captured.videoPath, fakeVideo)
    assert.equal(captured.structuredComments.length, 3)

    const draftPayload = buildDraftMediaPayload(captured)
    assert.equal(draftPayload.videoPath, fakeVideo)

    // 不存在的本地视频路径必须被省略，不许传假路径
    const badPathCaptured = normalizeCapturedMedia({
      frames: [SAMPLE_FRAME],
      mediaKind: 'video',
      videoPath: missingVideo,
    })
    assert.equal('videoPath' in badPathCaptured, false, '不存在的 videoPath 必须省略')
    const badDraftPayload = buildDraftMediaPayload({ frames: [SAMPLE_FRAME], videoPath: missingVideo })
    assert.equal('videoPath' in badDraftPayload, false)

    // 最小落盘 helper：下载成功给路径，失败省略（返回空串）
    const server = http.createServer((req, res) => {
      if (req.url === '/ok.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' })
        res.end(Buffer.alloc(4096, 7))
      } else {
        res.writeHead(404)
        res.end('not found')
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = server.address().port
      const cacheDir = path.join(dir, 'video-cache')
      const okPath = await cacheIncomingVideoFile(`http://127.0.0.1:${port}/ok.mp4`, {}, { awemeId: '7703363352441129914', cacheDir })
      assert.ok(okPath && fs.existsSync(okPath) && fs.statSync(okPath).size === 4096)
      const failPath = await cacheIncomingVideoFile(`http://127.0.0.1:${port}/missing.mp4`, {}, { awemeId: '7703363352441129915', cacheDir })
      assert.equal(failPath, '')
    } finally {
      server.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('draft() 透传齐全：吃真实 durationSec 定档、吃带赞数评论出共识、图文吃全量 images', async () => {
  providerCooldowns.clear()
  const dir = makeTempDir()
  try {
    const ffmpeg = findFfmpegPath()
    assert.ok(ffmpeg, '需要内置 ffmpeg 用于视频本地预处理')
    const mp4 = path.join(dir, 'short_18s.mp4')
    execFileSync(ffmpeg, [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=9',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=9',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v', 'libx264', '-preset', 'ultrafast', mp4,
    ])

    const storage = new JsonStorage(dir)
    storage.update({
      providers: [FLASH, HYDROGEN],
      settings: { defaultReplyMode: 'full', simulatedBudgetLevel: 0, costGateMode: 'shadow' },
    })

    const apiCalls = []
    const ai = new AiService(storage, {
      workCacheFile: path.join(dir, 'work-cache.json'),
      transport: async (_url, _opts, body) => {
        const parsed = JSON.parse(String(body))
        const userText = Array.isArray(parsed.messages?.[1]?.content)
          ? parsed.messages[1].content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
          : String(parsed.messages?.[1]?.content || '')
        const imageCount = Array.isArray(parsed.messages?.[1]?.content)
          ? parsed.messages[1].content.filter((c) => c.type === 'image_url').length
          : 0
        const hasVideoUrl = JSON.stringify(parsed.messages).includes('video_url')
        apiCalls.push({ model: parsed.model, imageCount, hasVideoUrl, userText })

        if (hasVideoUrl) {
          return { choices: [{ message: { content: '未获取到有效画面，帧数为0' } }], usage: { prompt_tokens: 50, completion_tokens: 10 } }
        }
        if (parsed.model === 'gemini-3.8-flash') {
          return {
            choices: [{ message: { content: '【内容类型】实拍内容清晰明确，共展示相关场景变化。\n话题记录：透传测试作品' } }],
            usage: { prompt_tokens: 500, completion_tokens: 40 },
          }
        }
        return {
          choices: [{ message: { content: '这波画面切换得真利索，配合评论区那句搜魂太有梗了' } }],
          usage: { prompt_tokens: 400, completion_tokens: 30 },
        }
      },
    })

    const structuredComments = [
      { text: '万一他在给小猫搜魂呢笑死', diggCount: 3770, authorId: 'u1', isTop: false, isAuthor: false, isAuthorDigged: false },
      { text: '真的好像修仙搜魂现场太绝了', diggCount: 650, authorId: 'u2', isTop: false, isAuthor: false, isAuthorDigged: false },
      { text: '小猫眯眼一脸享受', diggCount: 90, authorId: 'u3', isTop: false, isAuthor: false, isAuthorDigged: false },
    ]
    const contact = { name: '熟客测试', profile: { modeOverride: 'full' }, learning: { messages: [] } }

    // 1) 视频透传：传入 videoPath + durationSec=18 + structuredComments -> 应命中 M1-ShortFull 且共识启用（而非 missing_comment_metrics）
    const videoMedia = buildDraftMediaPayload(normalizeCapturedMedia({
      frames: [SAMPLE_FRAME, SAMPLE_FRAME],
      mediaKind: 'video',
      detectedVideo: true,
      videoReady: true,
      decodedVideoFrames: 2,
      videoPath: mp4,
      videoUrl: 'https://video.test/18s.mp4',
      shareUrl: 'https://www.douyin.com/video/7706793274090445425',
      awemeId: '7706793274090445425',
      durationSec: 18,
      videoPageTitle: '短视频透传测试',
      videoComments: structuredComments.map((c) => c.text),
      structuredComments,
    }))
    const origAnalyzeWork = ai.analyzeWork.bind(ai)
    let capturedWorkResult = null
    ai.analyzeWork = async (args) => {
      capturedWorkResult = await origAnalyzeWork(args)
      return capturedWorkResult
    }

    const draftVideo = await ai.draft({
      contact,
      incoming: '[视频]',
      videoFrames: videoMedia,
    })
    assert.equal(draftVideo.ok, true)
    assert.ok(capturedWorkResult, 'draft() 应进入 analyzeWork 全量管线')
    assert.equal(capturedWorkResult.tier, TIERS.M1_SHORT_FULL, '应根据真实 durationSec=18 判定 M1-ShortFull')
    assert.equal(capturedWorkResult.frames.length, 18, '18s 视频应按 1FPS 抽满 18 帧而非旧 4 帧限制')
    assert.equal(capturedWorkResult.consensus.enabled, true, '共识引擎应拿到 diggCount/authorId 并启用共识')
    assert.notEqual(capturedWorkResult.consensus.reason, 'missing_comment_metrics')

    // 2) 长视频（durationSec=95，纯文本标题+评论+frames）-> 根据真实时长进入 M2-Sampled（全面模式）
    const longMedia = buildDraftMediaPayload(normalizeCapturedMedia({
      frames: [SAMPLE_FRAME, SAMPLE_FRAME, SAMPLE_FRAME, SAMPLE_FRAME],
      mediaKind: 'video',
      detectedVideo: true,
      videoReady: true,
      decodedVideoFrames: 4,
      awemeId: '7706793274090445499',
      durationSec: 95,
      videoPageTitle: '长视频分档测试',
    }))
    await ai.draft({ contact, incoming: '[视频]', videoFrames: longMedia })
    assert.equal(capturedWorkResult.tier, TIERS.M2_SAMPLED, 'durationSec=95 >30s 在全面模式应判定 M2-Sampled')

    // 3) 图文透传：frames 被切为 4 张，但 images 透传了 11 张 -> 全面模式 M0-ImageText 必须吃满 9 张
    const elevenImages = Array.from({ length: 11 }, () => SAMPLE_FRAME)
    const albumMedia = buildDraftMediaPayload(normalizeCapturedMedia({
      frames: elevenImages.slice(0, 4),
      images: elevenImages,
      albumImageCount: 11,
      mediaKind: 'media',
      awemeId: '7706535774648642277',
      shareUrl: 'https://www.douyin.com/note/7706535774648642277',
      videoPageTitle: '多图全量测试',
    }))
    const callsBeforeAlbum = apiCalls.length
    await ai.draft({ contact, incoming: '[图片]', videoFrames: albumMedia })
    assert.equal(capturedWorkResult.tier, TIERS.M0_IMAGE_TEXT)
    assert.equal(capturedWorkResult.frames.length, 9, '全面模式图文应走头3+中3+尾3取 9 张而非 frames 4 张')
    const albumFlashCall = apiCalls.slice(callsBeforeAlbum).find((c) => c.model === 'gemini-3.8-flash')
    assert.equal(albumFlashCall.imageCount, 9, '实际送给分析模型的图片数必须为 9')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})

test('字段全缺省时行为与上一树一致：走既有降级且保留 missing_comment_metrics 诚实标记', async () => {
  providerCooldowns.clear()
  const storage = createMemoryStorage({
    providers: [FLASH, HYDROGEN],
    settings: { defaultReplyMode: 'full', videoRecognitionMode: 'smart', videoAnalysisFirst: true },
  })
  const calls = []
  const ai = new AiService(storage, {
    transport: async (_url, _opts, body) => {
      const parsed = JSON.parse(String(body))
      calls.push({ model: parsed.model })
      return {
        choices: [{ message: { content: calls.length === 1 ? '画面显示一只橘猫趴在桌子上。\n话题记录：橘猫视频' : '哈哈这小猫趴得可真踏实呀' } }],
        usage: { prompt_tokens: 200, completion_tokens: 20 },
      }
    },
  })

  let analyzeWorkCalled = false
  const origAnalyzeWork = ai.analyzeWork.bind(ai)
  ai.analyzeWork = async (...args) => {
    analyzeWorkCalled = true
    return origAnalyzeWork(...args)
  }

  // 仅传上一树既有的精简 mediaCapture（无 videoPath/durationSec/images/structuredComments/awemeId/shareUrl）
  const legacyPayload = buildDraftMediaPayload(normalizeCapturedMedia({
    frames: [SAMPLE_FRAME, SAMPLE_FRAME],
    mediaKind: 'video',
    detectedVideo: true,
    videoReady: true,
    decodedVideoFrames: 2,
    videoPageTitle: '橘猫日常',
    videoComments: ['这猫真可爱呀', '在哪里买的猫窝'],
  }))

  assert.equal('videoPath' in legacyPayload, false)
  assert.equal('durationSec' in legacyPayload, false)
  assert.equal('images' in legacyPayload, false)
  assert.equal('structuredComments' in legacyPayload, false)

  const res = await ai.draft({
    contact: { name: '老友', learning: { messages: [] } },
    incoming: '[视频]',
    videoFrames: legacyPayload,
  })
  assert.equal(res.ok, true)
  assert.equal(analyzeWorkCalled, false, '无新增透传字段时应走上一树既有路径')
  assert.equal(calls.length, 2, '应执行既有 analyzeMediaFrames + 回复生成')

  // 纯字符串评论传给共识引擎时，仍诚实标记 missing_comment_metrics（不造假赞数）
  const consensus = evaluateCommentConsensus(legacyPayload.videoComments)
  assert.equal(consensus.enabled, false)
  assert.equal(consensus.reason, 'missing_comment_metrics')
})

test('原生视频静默拒识多种话术（帧数为 0 / 画面帧数为空 / 无有效画面）均回退 1FPS 抽帧', async () => {
  providerCooldowns.clear()
  const ffmpeg = findFfmpegPath()
  assert.ok(ffmpeg, '需要内置 ffmpeg')
  const dir = makeTempDir()
  try {
    const mp4 = path.join(dir, 'clip_4s.mp4')
    execFileSync(ffmpeg, [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=2',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v', 'libx264', '-preset', 'ultrafast', mp4,
    ])
    const phrases = [
      '【内容类型】无法确认，当前视频帧数为 0 且无有效转写。',
      '【内容类型】视频画面帧数为空且未接收到有效画面，无法判断。',
      '【内容类型】无有效画面且未提供有效关键帧，无法分析。',
    ]
    for (let idx = 0; idx < phrases.length; idx += 1) {
      const storage = new JsonStorage(path.join(dir, `st-${idx}`))
      storage.update({ providers: [FLASH, HYDROGEN], settings: { defaultReplyMode: 'economy', costGateMode: 'shadow' } })
      const payloads = []
      const ai = new AiService(storage, {
        workCacheFile: path.join(dir, `wc-${idx}.json`),
        transport: async (_url, _opts, body) => {
          const parsed = JSON.parse(String(body))
          payloads.push(parsed)
          if (JSON.stringify(parsed.messages).includes('video_url')) {
            return { choices: [{ message: { content: phrases[idx] } }], usage: { prompt_tokens: 100, completion_tokens: 30 } }
          }
          return { choices: [{ message: { content: '【内容类型】测试视频，画面有红蓝切换。\n话题记录：红蓝切换视频' } }], usage: { prompt_tokens: 400, completion_tokens: 30 } }
        },
      })
      const out = await ai.analyzeWork({
        contact: { profile: { relationshipTier: 'none' } },
        workKey: `native-fallback-${idx}`,
        mediaKind: 'video',
        videoPath: mp4,
        durationSec: 4,
      })
      assert.equal(out.tier, TIERS.M1_SHORT_FULL)
      assert.equal(out.usedNativeVideo, false, `拒识话术 ${idx} 必须触发抽帧回退`)
      assert.equal(out.frames.length, 4, `4s 视频应抽满 4 帧`)
      assert.equal(payloads.length, 2)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    providerCooldowns.clear()
  }
})
