const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { safeStorage } = require('electron')
const { SharedProvidersStore } = require('../electron/providers-store.cjs')
const { JsonStorage } = require('../electron/storage.cjs')
const { AiService } = require('../electron/ai-service.cjs')

const ROOT = path.resolve(__dirname, '..')

test('v2.1.2: CSP removes unsafe-inline from script-src and index.html uses external theme-init.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8')
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8')
  assert.ok(fs.existsSync(path.join(ROOT, 'dist', 'theme-init.js')))
  assert.ok(html.includes('<script src="./theme-init.js"></script>'))
  assert.ok(html.includes("script-src 'self';"))
  assert.equal(/script-src[^;]*'unsafe-inline'/.test(html), false)
  assert.ok(mainSrc.includes("script-src 'self';"))
  assert.equal(/script-src[^;]*'unsafe-inline'/.test(mainSrc), false)
})

test('v2.1.2: SharedProvidersStore strips accidental plaintext apiKey on save', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v212-ps-'))
  try {
    const store = new SharedProvidersStore(dir)
    store.save([{ name: 'p1', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1', apiKey: 'sk-should-not-persist', keyCipher: 'ZW5j' }])
    const raw = fs.readFileSync(path.join(dir, 'providers.json'), 'utf8')
    assert.equal(raw.includes('sk-should-not-persist'), false)
    assert.equal(raw.includes('"apiKey"'), false)
    assert.equal(JSON.parse(raw).providers[0].keyCipher, 'ZW5j')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.1.2: saveProvider throws instead of silently dropping apiKey when safeStorage unavailable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v212-ss-'))
  const origFn = safeStorage.isEncryptionAvailable
  try {
    safeStorage.isEncryptionAvailable = () => false
    const storage = new JsonStorage(dir)
    const ai = new AiService(storage, { memoryDir: path.join(dir, 'mem') })
    assert.throws(() => {
      ai.saveProvider({ name: 'p1', model: 'gemini-3.8-flash', baseUrl: 'https://example.com/v1', apiKey: 'secret-key' })
    }, /安全存储不可用/)
  } finally {
    safeStorage.isEncryptionAvailable = origFn
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
