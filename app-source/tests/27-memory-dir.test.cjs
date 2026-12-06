// 联系人记忆目录透传测试：验证 makeSharedProvidersView 透传 filePath 后 resolveMemoryDir 命中 storage.filePath 分支，不触发 electron 回退
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const electron = require('electron')

const { JsonStorage } = require('../electron/storage.cjs')
const { SharedProvidersStore, createSharedProvidersView } = require('../electron/providers-store.cjs')
const { resolveMemoryDir, ContactMemoryStore } = require('../electron/contact-memory.cjs')
const { AiService } = require('../electron/ai-service.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-memdir-'))
}

test('1. createSharedProvidersView 透传 JsonStorage.filePath，resolveMemoryDir 命中 storage.filePath 分支且不回退 electron.app.getPath', () => {
  const dataDir = makeTempDir()
  const accountDir = path.join(dataDir, 'accounts', 'acc-alpha')
  fs.mkdirSync(accountDir, { recursive: true })

  const prevApp = electron.app
  let electronFallbackCalled = 0
  electron.app = {
    getPath: () => {
      electronFallbackCalled += 1
      throw new Error('不应触发 electron.app.getPath 回退')
    },
  }

  try {
    const providersStore = new SharedProvidersStore(dataDir)
    const baseStorage = new JsonStorage(accountDir)
    // 确认 baseStorage 仅带 filePath（不带 accountDir/memoryDir）时也命中 storage.filePath 分支
    const wrapped = createSharedProvidersView(baseStorage, () => providersStore)

    assert.equal(wrapped.filePath, path.join(accountDir, 'state.json'))
    assert.equal(wrapped.accountDir, undefined)

    const prevEnv = process.env.DRA_MEMORY_DIR
    delete process.env.DRA_MEMORY_DIR
    try {
      const resolved = resolveMemoryDir({ storage: wrapped })
      assert.equal(resolved, path.join(accountDir, 'contact-memory'))
      assert.equal(electronFallbackCalled, 0, '绝不能触发 electron.app.getPath 回退')

      const store = new ContactMemoryStore({ storage: wrapped })
      assert.equal(store.getDir(), path.join(accountDir, 'contact-memory'))
      store.write('好友甲', { facts: [{ text: '喜欢拿铁', category: 'preference', at: new Date().toISOString() }] })
      const files = fs.readdirSync(path.join(accountDir, 'contact-memory'))
      assert.equal(files.length, 1, '记忆文件应准确落到 <dataDir>/accounts/<accountId>/contact-memory/')
    } finally {
      if (prevEnv !== undefined) process.env.DRA_MEMORY_DIR = prevEnv
    }
  } finally {
    electron.app = prevApp
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('2. 双账号记忆目录物理隔离且共享同一份 providers.json', () => {
  const dataDir = makeTempDir()
  const dirA = path.join(dataDir, 'accounts', 'acc-a')
  const dirB = path.join(dataDir, 'accounts', 'acc-b')
  fs.mkdirSync(dirA, { recursive: true })
  fs.mkdirSync(dirB, { recursive: true })

  const prevApp = electron.app
  electron.app = {
    getPath: () => {
      throw new Error('不应触发 electron 回退')
    },
  }

  try {
    const providersStore = new SharedProvidersStore(dataDir)
    const storageA = createSharedProvidersView(new JsonStorage(dirA), () => providersStore)
    const storageB = createSharedProvidersView(new JsonStorage(dirB), () => providersStore)

    storageA.update({ providers: [{ name: '共享主模型', model: 'gemini-4-hydrogen', baseUrl: 'https://relay.test/v1' }] })
    assert.equal(storageB.get().providers.length, 1, 'providers 共享生效')

    const aiA = new AiService(storageA)
    const aiB = new AiService(storageB)
    aiA.memory.write('测试联系人', { facts: [{ text: '来自A账号记忆', category: 'identity', at: new Date().toISOString() }] })
    aiB.memory.write('测试联系人', { facts: [{ text: '来自B账号记忆', category: 'identity', at: new Date().toISOString() }] })

    assert.equal(aiA.memory.getDir(), path.join(dirA, 'contact-memory'))
    assert.equal(aiB.memory.getDir(), path.join(dirB, 'contact-memory'))
    assert.ok(aiA.getContactMemory('测试联系人').facts.some((f) => f.text === '来自A账号记忆'))
    assert.ok(!aiA.getContactMemory('测试联系人').facts.some((f) => f.text === '来自B账号记忆'))
    assert.ok(aiB.getContactMemory('测试联系人').facts.some((f) => f.text === '来自B账号记忆'))
  } finally {
    electron.app = prevApp
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('3. 静态锁定：main.cjs 中 makeSharedProvidersView 经 createSharedProvidersView 透传路径且 startAccountServices 传 memoryDir', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8')
  assert.ok(mainSrc.includes('createSharedProvidersView'), 'main.cjs 必须使用 createSharedProvidersView 透传 filePath/accountDir')
  assert.ok(mainSrc.includes("memoryDir: path.join(dir, 'contact-memory')"), 'startAccountServices 必须显式透传 memoryDir')
})
