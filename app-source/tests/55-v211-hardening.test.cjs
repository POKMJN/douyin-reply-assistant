const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage } = require('../electron/storage.cjs')
const { compactSafeLines } = require('../tools/build-renderer.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v211-'))
}

test('v2.1.1: JsonStorage recovers from state.prev.json when state.json is corrupt', () => {
  const dir = makeTempDir()
  try {
    const s1 = new JsonStorage(dir)
    s1.update({ contacts: [{ id: 'c1', name: '张三', profile: {}, learning: { messages: [] } }] })
    // Rotate valid state.json -> state.prev.json
    const s2 = new JsonStorage(dir)
    assert.equal(s2.get().contacts.length, 1)
    assert.equal(fs.existsSync(path.join(dir, 'state.prev.json')), true)
    // Corrupt state.json
    fs.writeFileSync(path.join(dir, 'state.json'), '{corrupted json', 'utf8')
    const s3 = new JsonStorage(dir)
    assert.equal(s3.recoveredFrom, 'state.prev.json')
    assert.equal(s3.get().contacts.length, 1)
    assert.equal(s3.get().contacts[0].name, '张三')
    assert.ok(s3.get().logs.some((l) => l.type === 'storage_recovered'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.1.1: JsonStorage falls back to state.prev2.json when both state.json and prev are corrupt', () => {
  const dir = makeTempDir()
  try {
    const s1 = new JsonStorage(dir)
    s1.update({ contacts: [{ id: 'c2', name: '李四', profile: {}, learning: { messages: [] } }] })
    new JsonStorage(dir) // -> prev
    new JsonStorage(dir) // -> prev2
    fs.writeFileSync(path.join(dir, 'state.json'), 'bad1', 'utf8')
    fs.writeFileSync(path.join(dir, 'state.prev.json'), 'bad2', 'utf8')
    const recovered = new JsonStorage(dir)
    assert.equal(recovered.recoveredFrom, 'state.prev2.json')
    assert.equal(recovered.get().contacts[0].name, '李四')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.1.1: backupPreviousState never overwrites valid state.prev.json with corrupt state.json', () => {
  const dir = makeTempDir()
  try {
    const s1 = new JsonStorage(dir)
    s1.update({ contacts: [{ id: 'c3', name: '王五', profile: {}, learning: { messages: [] } }] })
    new JsonStorage(dir) // valid prev
    fs.writeFileSync(path.join(dir, 'state.json'), '{broken', 'utf8')
    new JsonStorage(dir)
    const prevParsed = JSON.parse(fs.readFileSync(path.join(dir, 'state.prev.json'), 'utf8'))
    assert.equal(prevParsed.contacts[0].name, '王五')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.1.1: compactSafeLines strips comments but keeps // lines inside template literals', () => {
  const input = [
    '  // real comment',
    '  const tpl = `line1',
    '// not a comment inside template',
    'line3`;',
    '  const x = 1',
  ].join('\n')
  const out = compactSafeLines(input)
  assert.equal(out.includes('real comment'), false)
  assert.equal(out.includes('// not a comment inside template'), true)
  assert.equal(out.includes('const x = 1'), true)
})
