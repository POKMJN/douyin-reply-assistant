// 修改三验证：晨间播报/定时问候调度与入口已移除并封死
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const { JsonStorage, defaults, migrateLegacy } = require('../electron/storage.cjs')
const { DouyinService } = require('../electron/automation.cjs')

test('修改三：sendTask / sendAiSparkTask 永久封死且 runAutomation 不再调度 sparks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-mod3-'))
  try {
    const storage = new JsonStorage(dir)
    storage.update({
      automation: {
        autoReply: false,
        paused: false,
        sparks: [
          { id: 'sp-1', name: '测试联系人', kind: 'aiSpark', time: '00:00', enabled: true },
        ],
      },
    })

    let sendCalled = false
    let draftSparkCalled = false
    const svc = new DouyinService({
      storage,
      ai: {
        draftSparkMessage: async () => {
          draftSparkCalled = true
          return { ok: true, text: '早安' }
        },
      },
    })
    svc.sendMessage = async () => {
      sendCalled = true
      return { ok: true }
    }

    await assert.rejects(() => svc.sendTask('测试联系人', { kind: 'aiSpark', name: '测试联系人' }), /已永久下线/)
    await assert.rejects(() => svc.sendAiSparkTask('测试联系人', { kind: 'aiSpark', name: '测试联系人' }), /已永久下线/)
    assert.equal(sendCalled, false)
    assert.equal(draftSparkCalled, false)

    // 验证 runAutomation 空闲休眠守卫忽略存量 sparks
    let recycled = false
    svc.window = { isDestroyed: () => false, isVisible: () => false }
    svc.recycleChatWindow = () => { recycled = true }
    await svc.runAutomation()
    assert.equal(recycled, true, '晨间播报下线后，仅有存量 sparks 且无实时任务时应允许休眠')
    assert.equal(sendCalled, false)
    assert.equal(draftSparkCalled, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('修改三：weatherCity 设置项与前端/preload/main 播报入口已清除', () => {
  assert.equal('weatherCity' in defaults.settings, false, 'defaults.settings 不应再包含 weatherCity')
  const migrated = migrateLegacy({ settings: { weatherCity: '银川', defaultReplyMode: 'economy' } })
  assert.equal('weatherCity' in migrated.settings, false, 'migrateLegacy 应剥离存量 weatherCity')

  const root = path.resolve(__dirname, '..')
  const appJs = fs.readFileSync(path.join(root, 'dist', 'app.js'), 'utf8')
  const mainCjs = fs.readFileSync(path.join(root, 'electron', 'main.cjs'), 'utf8')
  const preloadCjs = fs.readFileSync(path.join(root, 'electron', 'preload.cjs'), 'utf8')

  for (const token of ['weatherCity', 'test-weather', 'spark-preview', '续火花播报', '今日播报预览', 'spark-send-now']) {
    assert.equal(appJs.includes(token), false, `dist/app.js 不应再包含 ${token}`)
  }
  assert.equal(mainCjs.includes('weatherCity'), false, 'main.cjs 不应再同步 weatherCity')
  assert.equal(mainCjs.includes('fetchWeatherContext'), false, 'main.cjs 不应再引入 fetchWeatherContext')
  assert.equal(preloadCjs.includes('draftSpark'), false, 'preload.cjs 不应再暴露 draftSpark')
  assert.equal(preloadCjs.includes('getWeather'), false, 'preload.cjs 不应再暴露 getWeather')
  assert.equal(preloadCjs.includes('sendTask'), false, 'preload.cjs 不应再暴露 sendTask')
})
