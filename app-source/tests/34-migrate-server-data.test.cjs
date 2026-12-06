'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  migrateServerData,
  transformStateForDraftMode,
  takeSourceSnapshot,
  verifySourceSnapshot,
} = require('../server/migrate-server-data.cjs');
const { configureSafeStorage, safeStorage } = require('../server/electron-shim.cjs');

function makeTempDir(prefix = 'dra-mig-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeV10Cipher(plainText, aesKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const enc = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from('v10', 'ascii'), iv, enc, tag]).toString('base64');
}

function buildSourceFixture(srcDir, aesKey) {
  const defaultDir = path.join(srcDir, 'accounts', 'default');
  const accDir = path.join(srcDir, 'accounts', 'acc-mtfg63k5');
  fs.mkdirSync(path.join(defaultDir, 'contact-memory'), { recursive: true });
  fs.mkdirSync(path.join(accDir, 'contact-memory'), { recursive: true });

  fs.writeFileSync(
    path.join(srcDir, 'accounts.json'),
    JSON.stringify({
      active: 'default',
      list: [
        { id: 'default', name: '默认账号' },
        { id: 'acc-mtfg63k5', name: '账号 2026/8/30 14:47:28' },
      ],
    }, null, 2),
    'utf8'
  );

  // Local State with fake DPAPI header wrapping aesKey (tested with injected unprotectFn)
  fs.writeFileSync(
    path.join(srcDir, 'Local State'),
    JSON.stringify({
      os_crypt: {
        encrypted_key: Buffer.concat([Buffer.from('DPAPI', 'ascii'), aesKey]).toString('base64'),
      },
    }),
    'utf8'
  );

  const fakeToken = 'sk-test-token-for-migration-fixture-0001';
  fs.writeFileSync(
    path.join(srcDir, 'providers.json'),
    JSON.stringify({
      providers: [
        { name: 'gemini-4-hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://api.gpt.ge/v1', keyCipher: makeFakeV10Cipher(fakeToken, aesKey) },
        { name: 'gemini-3.8-flash', model: 'gemini-3.8-flash', baseUrl: 'https://api.gpt.ge/v1', keyCipher: makeFakeV10Cipher(fakeToken, aesKey) },
      ],
    }),
    'utf8'
  );

  // Default account must NEVER be copied
  fs.writeFileSync(path.join(defaultDir, 'state.json'), JSON.stringify({ version: 2, secretMarker: 'DO_NOT_COPY' }), 'utf8');
  fs.writeFileSync(path.join(defaultDir, 'contact-memory', 'secret.json'), '{"name":"default-only"}', 'utf8');

  const accState = {
    version: 2,
    automation: {
      autoReply: false,
      paused: true,
      sparks: [{ id: 1, name: '好友A', time: '10:00' }],
      sparkTasks: [{ id: 'st-1', name: '好友A', time: '09:00', freq: 'daily', enabled: true }],
      dailyLimit: 50,
      maxPerContactDaily: 25,
      blacklist: ['黑名单1'],
      aiDisabledContacts: ['停用1', '停用2'],
    },
    contacts: [
      { id: '好友A', name: '好友A', profile: { relationship: '朋友' }, learning: { messages: [], facts: ['养猫'], topicLog: [], mediaLog: [] }, turn: { lastHandledKey: 'k1', lastOutgoingAt: 123 } },
    ],
    providers: [],
    aiSkills: [{ id: 's1', name: '技能1' }],
    logs: [{ id: 100, at: '2026-12-04T01:00:00.000Z', type: 'app_boot', message: 'boot' }],
    sendHistory: [{ id: 1, name: '好友A', text: '旧记录' }],
    pendingDrafts: [],
    costLedger: { month: '2026-12', monthUsd: 0.0239478, entries: [{ module: 'spark_task', usd: 0.0239478 }] },
    appearance: { theme: 'auto', defaultTone: '自然' },
    settings: {
      aiReplyDraftOnly: false,
      dailyBudgetUsd: 0.2,
      monthlyBudgetUsd: 5,
      proactive: { enabled: false },
      twoMessageChance: 0.35,
    },
  };
  fs.writeFileSync(path.join(accDir, 'state.json'), JSON.stringify(accState), 'utf8');
  fs.writeFileSync(path.join(accDir, 'contact-memory', '好友A_001.json'), '{"facts":["养猫"]}', 'utf8');
  fs.writeFileSync(path.join(accDir, 'work-cache.json'), '{"version":1,"entries":{"aweme:123":{"ok":true}}}', 'utf8');

  return { accState, fakeToken };
}

test('1. transformStateForDraftMode 精确仅改动五处（其余字段完全不变）', () => {
  const srcDir = makeTempDir('dra-mig-diff-');
  try {
    const aesKey = crypto.randomBytes(32);
    const { accState } = buildSourceFixture(srcDir, aesKey);
    const beforeClone = structuredClone(accState);

    const next = transformStateForDraftMode(accState);

    // 源对象不被就地修改
    assert.deepStrictEqual(accState, beforeClone);

    // 精确验证五处改动
    assert.equal(next.settings.aiReplyDraftOnly, true);
    assert.equal(next.automation.autoReply, true);
    assert.equal(next.automation.paused, false);
    assert.deepStrictEqual(next.automation.sparkTasks, []);
    assert.deepStrictEqual(next.sendHistory, []);

    // 将这五处还原后，其余全部字段必须与原状态逐字节/深结构完全一致
    const restored = structuredClone(next);
    restored.settings.aiReplyDraftOnly = accState.settings.aiReplyDraftOnly;
    restored.automation.autoReply = accState.automation.autoReply;
    restored.automation.paused = accState.automation.paused;
    restored.automation.sparkTasks = structuredClone(accState.automation.sparkTasks);
    restored.sendHistory = structuredClone(accState.sendHistory);
    assert.deepStrictEqual(restored, accState);
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
});

test('2. migrateServerData 只迁副账号、重加密 providers、不碰生产、两次运行幂等', () => {
  const srcDir = makeTempDir('dra-mig-src-');
  const dstDir = makeTempDir('dra-mig-dst-');
  const sessionSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  try {
    const aesKey = crypto.randomBytes(32);
    const { accState, fakeToken } = buildSourceFixture(srcDir, aesKey);
    const mockUnprotect = (payload) => Buffer.from(payload);

    // 预先在 dest 放一个陈旧文件，验证二次运行或迁移能覆盖写干净
    fs.mkdirSync(path.join(dstDir, 'accounts', 'acc-mtfg63k5', 'contact-memory'), { recursive: true });
    fs.writeFileSync(path.join(dstDir, 'accounts', 'acc-mtfg63k5', 'contact-memory', 'stale.json'), '{}', 'utf8');

    const res1 = migrateServerData({
      sourceDir: srcDir,
      destDir: dstDir,
      accountId: 'acc-mtfg63k5',
      sessionSecret,
      unprotectFn: mockUnprotect,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.sourceVerifiedUnchanged, true);
    assert.equal(res1.providers.count, 2);
    assert.equal(res1.providers.allEqual, true);
    assert.deepStrictEqual(res1.providers.lengths, [fakeToken.length, fakeToken.length]);
    assert.equal(res1.contactMemoryCopied, 1);
    assert.equal(res1.workCacheCopied, true);

    // default 账号绝不被复制
    assert.equal(fs.existsSync(path.join(dstDir, 'accounts', 'default')), false);

    // accounts.json 只含 acc-mtfg63k5
    const dstAccounts = JSON.parse(fs.readFileSync(path.join(dstDir, 'accounts.json'), 'utf8'));
    assert.deepStrictEqual(dstAccounts, {
      active: 'acc-mtfg63k5',
      list: [{ id: 'acc-mtfg63k5', name: '账号 2026/8/30 14:47:28' }],
    });

    // 陈旧 contact-memory 文件应被清除
    assert.equal(fs.existsSync(path.join(dstDir, 'accounts', 'acc-mtfg63k5', 'contact-memory', 'stale.json')), false);
    assert.equal(fs.existsSync(path.join(dstDir, 'accounts', 'acc-mtfg63k5', 'contact-memory', '好友A_001.json')), true);

    // state.json 五处改动且其余一致
    const dstState = JSON.parse(fs.readFileSync(path.join(dstDir, 'accounts', 'acc-mtfg63k5', 'state.json'), 'utf8'));
    assert.equal(dstState.settings.aiReplyDraftOnly, true);
    assert.equal(dstState.automation.autoReply, true);
    assert.equal(dstState.automation.paused, false);
    assert.deepStrictEqual(dstState.automation.sparkTasks, []);
    assert.deepStrictEqual(dstState.sendHistory, []);
    assert.equal(dstState.costLedger.monthUsd, accState.costLedger.monthUsd);
    assert.equal(dstState.contacts.length, 1);

    // providers.json 使用 srv1: 格式且 electron-shim 可用同 sessionSecret 解密回原文
    const dstProviders = JSON.parse(fs.readFileSync(path.join(dstDir, 'providers.json'), 'utf8'));
    configureSafeStorage({ dataDir: dstDir, sessionSecret });
    for (const p of dstProviders.providers) {
      const buf = Buffer.from(p.keyCipher, 'base64');
      assert.equal(buf.subarray(0, 5).toString('utf8'), 'srv1:');
      assert.equal(safeStorage.decryptString(buf), fakeToken);
    }

    // 第二次运行（验证幂等，覆盖写干净）
    const res2 = migrateServerData({
      sourceDir: srcDir,
      destDir: dstDir,
      accountId: 'acc-mtfg63k5',
      sessionSecret,
      unprotectFn: mockUnprotect,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.contactMemoryCopied, 1);
    const dstState2 = JSON.parse(fs.readFileSync(path.join(dstDir, 'accounts', 'acc-mtfg63k5', 'state.json'), 'utf8'));
    assert.deepStrictEqual(dstState2, dstState);
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dstDir, { recursive: true, force: true });
  }
});

test('3. CLI 入口可运行且源快照篡改检测能触发 BLOCKED-生产被动', () => {
  const srcDir = makeTempDir('dra-mig-cli-src-');
  const dstDir = makeTempDir('dra-mig-cli-dst-');
  try {
    const aesKey = crypto.randomBytes(32);
    buildSourceFixture(srcDir, aesKey);
    // 用不含 keyCipher 的 providers.json 跑两次 CLI（不依赖真实 Windows DPAPI）
    fs.writeFileSync(path.join(srcDir, 'providers.json'), JSON.stringify({ providers: [] }), 'utf8');

    const scriptPath = path.resolve(__dirname, '..', 'server', 'migrate-server-data.cjs');
    const out1 = execFileSync(process.execPath, [scriptPath, '--source', srcDir, '--dest', dstDir, '--account', 'acc-mtfg63k5'], { encoding: 'utf8' });
    const parsed1 = JSON.parse(out1);
    assert.equal(parsed1.ok, true);
    assert.equal(parsed1.stateCounts.sendHistory, 0);
    assert.equal(parsed1.stateCounts.aiReplyDraftOnly, true);

    const out2 = execFileSync(process.execPath, [scriptPath, '--source', srcDir, '--dest', dstDir, '--account', 'acc-mtfg63k5'], { encoding: 'utf8' });
    const parsed2 = JSON.parse(out2);
    assert.equal(parsed2.ok, true);

    // 验证源快照比对报错
    const before = takeSourceSnapshot({ sourceDir: srcDir, accountId: 'acc-mtfg63k5' });
    fs.writeFileSync(path.join(srcDir, 'providers.json'), '{"providers":[{"name":"x"}]}', 'utf8');
    const after = takeSourceSnapshot({ sourceDir: srcDir, accountId: 'acc-mtfg63k5' });
    assert.throws(() => verifySourceSnapshot(before, after), /BLOCKED-生产被动/);
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dstDir, { recursive: true, force: true });
  }
});
