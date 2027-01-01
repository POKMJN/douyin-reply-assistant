const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')

const { JsonStorage, migrateLegacy } = require('../electron/storage.cjs')
const { DEFAULT_PILOT_CONTACTS } = require('../electron/topic-warmth.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-v210-'))
}

test('v2.1.0: migrateLegacy preserves lastSeenPairs independently from lastSentPairs', () => {
  const seen = [{ name: '甲', key: 'k-seen', at: 1000 }]
  const sent = [{ name: '乙', key: 'k-sent', at: 2000 }]
  const migrated = migrateLegacy({
    version: 2,
    lastSeenPairs: seen,
    lastSentPairs: sent,
  })
  assert.deepEqual(migrated.lastSeenPairs, seen)
  assert.deepEqual(migrated.lastSentPairs, sent)
})

test('v2.1.0: JsonStorage keeps lastSeenPairs across reload even when lastSentPairs is empty', () => {
  const dir = makeTempDir()
  try {
    const s1 = new JsonStorage(dir)
    const seen = [{ name: '联系人A', key: 'msg-1', at: Date.now() }]
    s1.update({ lastSeenPairs: seen, lastSentPairs: [] })
    const s2 = new JsonStorage(dir)
    assert.deepEqual(s2.get().lastSeenPairs, seen)
    assert.deepEqual(s2.get().lastSentPairs, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.1.0: default pilotContacts is empty and explicit user config is preserved', () => {
  const dir = makeTempDir()
  try {
    assert.deepEqual(DEFAULT_PILOT_CONTACTS, [])
    const s1 = new JsonStorage(dir)
    assert.deepEqual(s1.get().settings.topicWarmth.pilotContacts, [])
    s1.update({ settings: { topicWarmth: { pilotContacts: ['自定义联系人'] } } })
    const s2 = new JsonStorage(dir)
    assert.deepEqual(s2.get().settings.topicWarmth.pilotContacts, ['自定义联系人'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
