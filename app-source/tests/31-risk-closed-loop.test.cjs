const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createDaemon } = require('../server/daemon.cjs');
const { OfflineBrowserDriver } = require('../server/offline-driver.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-risk-loop-'));
}

function reqJson(baseUrl, pathname, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const req = http.request(u, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(JSON.stringify(body));
    req.end();
  });
}

function startMockWebhook() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(raw); } catch {}
      received.push({ method: req.method, url: req.url, body: json });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, received });
    });
  });
}

test('c) 风控闭环：mock 驱动触发 onRiskSignal → 自动暂停 + 状态置「需验证」+ webhook 告警 → resume 清除并恢复', async () => {
  const dataDir = makeTempDir();
  const webhook = await startMockWebhook();
  const drivers = new Map();
  const adminToken = 'risk-test-bearer';

  const daemon = createDaemon({
    configOverrides: {
      dataDir,
      port: 0,
      driverOffline: true,
      adminPassword: 'RiskPassword!123',
      adminToken,
      webhookUrl: `http://127.0.0.1:${webhook.port}/alert`,
    },
    driverFactory: ({ accountId }) => {
      const d = new OfflineBrowserDriver();
      drivers.set(accountId, d);
      return d;
    },
    startWorkers: false,
  });

  try {
    const info = await daemon.start();
    const baseUrl = `http://${info.host}:${info.port}`;
    const authHeaders = { Authorization: `Bearer ${adminToken}` };

    // Enable autoReply on default account before risk signal
    await reqJson(baseUrl, '/api/automation/update', {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: { automation: { autoReply: true, paused: false } },
    });

    const beforeStatus = await reqJson(baseUrl, '/api/status', { headers: authHeaders });
    assert.equal(beforeStatus.status, 200);
    assert.equal(beforeStatus.json.accounts[0].verificationRequired, false);
    assert.equal(beforeStatus.json.accounts[0].statusLabel, 'running');

    // Emit risk signal via mock driver
    const driver = drivers.get('default');
    assert.ok(driver, 'default driver 应已装配');
    driver.emitRiskSignal({
      kind: 'risk',
      exitCode: 10,
      reason: 'selector:secsdk_captcha',
      surface: 'chat',
    });

    // Wait briefly for async webhook POST
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && webhook.received.length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const afterRisk = await reqJson(baseUrl, '/api/status', { headers: authHeaders });
    assert.equal(afterRisk.status, 200);
    const accAfterRisk = afterRisk.json.accounts[0];
    assert.equal(accAfterRisk.paused, true, '触发风控后账号必须立即暂停');
    assert.equal(accAfterRisk.verificationRequired, true, '触发风控后必须标记 verificationRequired=true');
    assert.equal(accAfterRisk.statusLabel, '需验证', '状态必须置为「需验证」');
    assert.equal(accAfterRisk.risk?.signal?.reason, 'selector:secsdk_captcha');

    const douyinStatus = await reqJson(baseUrl, '/api/douyin/status', { headers: authHeaders });
    assert.equal(douyinStatus.json.verification, true);

    assert.equal(webhook.received.length, 1, '应向 DOUYIN_WEBHOOK_URL POST 一条告警 JSON');
    assert.equal(webhook.received[0].body.event, 'risk_signal');
    assert.equal(webhook.received[0].body.status, '需验证');
    assert.equal(webhook.received[0].body.accountId, 'default');

    // Call resume endpoint -> clears risk flag and restores automation
    const resumeRes = await reqJson(baseUrl, '/api/accounts/default/risk/resume', {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: {},
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.json.ok, true);
    assert.equal(resumeRes.json.risk, null);

    const afterResume = await reqJson(baseUrl, '/api/status', { headers: authHeaders });
    const accAfterResume = afterResume.json.accounts[0];
    assert.equal(accAfterResume.paused, false);
    assert.equal(accAfterResume.verificationRequired, false);
    assert.equal(accAfterResume.statusLabel, 'running');
  } finally {
    await daemon.stop();
    await new Promise((r) => webhook.server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
