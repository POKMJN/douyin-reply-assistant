const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { createDaemon } = require('../server/daemon.cjs');
const { OfflineBrowserDriver } = require('../server/offline-driver.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-daemon-e2e-'));
}

function httpReq(baseUrl, pathname, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const req = http.request(u, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function startMockAiServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      requests.push({ method: req.method, url: req.url, body: parsed });

      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gemini-3.8-flash' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'mock-chat-1',
          model: parsed?.model || 'gemini-3.8-flash',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '好呀周六晚上一起去吃火锅' },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 120, completion_tokens: 18 },
        }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, requests });
    });
  });
}

function openSseClient(baseUrl, cookie) {
  return new Promise((resolve, reject) => {
    const u = new URL('/api/events', baseUrl);
    const events = [];
    const req = http.request(u, { method: 'GET', headers: { Cookie: cookie } }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE failed: ${res.statusCode}`));
        return;
      }
      let buf = '';
      let currentEvent = 'message';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const raw = line.slice(5).trim();
            let data = raw;
            try { data = JSON.parse(raw); } catch {}
            events.push({ event: currentEvent, data });
            currentEvent = 'message';
          }
        }
      });
      resolve({
        events,
        close: () => { try { req.destroy(); } catch {} },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('a) Daemon E2E 子进程：health/鉴权/状态/SSE/mock驱动注入消息→mock模型→发送落盘→单实例锁→停机', async () => {
  const dataDir = makeTempDir();
  const mockAi = await startMockAiServer();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminPassword = 'E2E-Test-Password-123!';

  // Seed fixture account state with baseline contact & autoReply enabled
  const accDir = path.join(dataDir, 'accounts', 'acc-fixture');
  fs.mkdirSync(accDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({
    active: 'acc-fixture',
    list: [{ id: 'acc-fixture', name: '测试夹具号' }],
  }), 'utf8');
  fs.writeFileSync(path.join(accDir, 'state.json'), JSON.stringify({
    version: 2,
    automation: {
      autoReply: true,
      paused: false,
      sparks: [],
      sparkTasks: [],
      dailyLimit: 30,
      maxPerContactDaily: 25,
      blacklist: [],
      aiDisabledContacts: [],
    },
    contacts: [{
      id: '小美',
      name: '小美',
      preview: '昨天聊到这',
      profile: { relationship: '朋友' },
      learning: { messages: [], topicLog: [], mediaLog: [], facts: [] },
      turn: { lastHandledKey: '', lastOutgoingAt: 0 },
    }],
    lastSeenPairs: [{ name: '小美', preview: '昨天聊到这', at: Date.now() }],
    logs: [{ id: 1, at: new Date().toISOString(), type: 'app_boot', message: 'fixture seed log', detail: {} }],
    settings: {
      refreshInterval: '5',
      twoMessageChance: 0,
      showAiModelLabel: false,
      aiReplyDraftOnly: false,
      longTermMemory: false,
      quietHours: false,
      defaultReplyMode: 'economy',
    },
  }), 'utf8');

  // Baseline mailbox before incoming message
  const mailboxPath = path.join(dataDir, 'mock-driver-mailbox.json');
  const sentPath = path.join(dataDir, 'mock-driver-sent.json');
  fs.writeFileSync(mailboxPath, JSON.stringify({
    connected: true,
    conversations: [{ id: '小美', name: '小美', preview: '昨天聊到这', unread: false, fire: 3 }],
    messagesByContact: { 小美: [{ role: 'contact', text: '昨天聊到这' }] },
  }), 'utf8');

  const preloadPath = path.join(ROOT, 'tests', 'fixtures', 'mock-driver-preload.cjs');
  const daemonPath = path.join(ROOT, 'server', 'daemon.cjs');

  const child = spawn(process.execPath, ['-r', preloadPath, daemonPath], {
    cwd: ROOT,
    env: {
      ...process.env,
      DOUYIN_DATA_DIR: dataDir,
      DOUYIN_PANEL_HOST: '127.0.0.1',
      DOUYIN_PANEL_PORT: String(port),
      DOUYIN_ADMIN_PASSWORD: adminPassword,
      DOUYIN_DRIVER_MODE: 'headless',
      DOUYIN_DRIVER_OFFLINE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  child.stdout.on('data', (d) => { stdoutBuf += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderrBuf += d.toString('utf8'); });

  let sse = null;
  try {
    // Wait until /api/health responds 200
    const deadline = Date.now() + 12000;
    let health = null;
    while (Date.now() < deadline) {
      try {
        const res = await httpReq(baseUrl, '/api/health');
        if (res.status === 200) { health = res; break; }
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    assert.ok(health && health.status === 200, `health 应返回 200，stderr=${stderrBuf}`);
    assert.equal(health.json.ok, true);
    assert.ok(health.json.version);
    assert.equal(Object.keys(health.json).length, 2, 'health 只应返回 {ok,version}');

    // Static index.html serves with web-bridge.js injected before app.js
    const indexRes = await httpReq(baseUrl, '/');
    assert.equal(indexRes.status, 200);
    const bridgeIdx = indexRes.text.indexOf('/web/web-bridge.js');
    const appIdx = indexRes.text.indexOf('./app.js');
    assert.ok(bridgeIdx > 0 && appIdx > bridgeIdx, 'index.html 必须在 app.js 之前注入 /web/web-bridge.js');

    // Unauthenticated /api/status must return 401
    const unauthStatus = await httpReq(baseUrl, '/api/status');
    assert.equal(unauthStatus.status, 401);

    // Wrong password login must return 401
    const badLogin = await httpReq(baseUrl, '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { password: 'wrong-password' },
    });
    assert.equal(badLogin.status, 401);

    // Correct password login returns HttpOnly; SameSite=Strict cookie
    const goodLogin = await httpReq(baseUrl, '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { password: adminPassword },
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers['set-cookie']?.[0] || '';
    assert.ok(setCookie.includes('dra_session='), '应下发 dra_session Cookie');
    assert.ok(/HttpOnly/i.test(setCookie));
    assert.ok(/SameSite=Strict/i.test(setCookie));
    const cookie = setCookie.split(';')[0];

    // Check /api/status sees fixture account & logs
    const statusRes = await httpReq(baseUrl, '/api/status', { headers: { Cookie: cookie } });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.ok, true);
    assert.equal(statusRes.json.driverMode, 'headless');
    assert.equal(statusRes.json.accounts[0].id, 'acc-fixture');
    assert.ok(statusRes.json.accounts[0].recentLogs.length >= 1, '应能看到 fixture 日志');

    // Configure local 127.0.0.1 mock model provider (zero real API cost)
    const saveProvRes = await httpReq(baseUrl, '/api/ai/providers', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: {
        name: 'local-mock-ai',
        model: 'gemini-3.8-flash',
        baseUrl: `http://127.0.0.1:${mockAi.port}/v1`,
        apiKey: 'sk-local-mock',
      },
    });
    assert.equal(saveProvRes.status, 200);
    assert.equal(saveProvRes.json.ok, true);

    // Connect SSE and verify event push on simulated state update
    sse = await openSseClient(baseUrl, cookie);
    await new Promise((r) => setTimeout(r, 200));
    await httpReq(baseUrl, '/api/automation/update', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: { appearance: { theme: 'dark' } },
    });
    const sseDeadline = Date.now() + 4000;
    while (Date.now() < sseDeadline) {
      if (sse.events.some((e) => e.event === 'douyin_event' && e.data?.type === 'state_sync')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(sse.events.some((e) => e.event === 'connected'), 'SSE 应收到 connected');
    assert.ok(sse.events.some((e) => e.event === 'douyin_event' && e.data?.type === 'state_sync'), 'SSE 应收到 state_sync 推送');

    // Second instance with same dataDir must fail due to single-instance lock
    const dupDaemon = createDaemon({
      configOverrides: { dataDir, port: 0, host: '127.0.0.1', driverOffline: true, adminPassword },
      startWorkers: false,
    });
    await assert.rejects(() => dupDaemon.start(), /另一个 daemon 实例正在运行/);

    // Inject a new incoming message from 小美 into the mock driver mailbox
    fs.writeFileSync(mailboxPath, JSON.stringify({
      connected: true,
      conversations: [{ id: '小美', name: '小美', preview: '周末去吃火锅吗', unread: true, fire: 3, sentAtLabel: '刚刚' }],
      messagesByContact: { 小美: [{ role: 'contact', text: '周末去吃火锅吗' }] },
    }), 'utf8');

    // Wait for automation worker to poll -> call 127.0.0.1 mock AI -> send via mock driver -> persist sendHistory
    const roundDeadline = Date.now() + 20000;
    let sentRecords = [];
    while (Date.now() < roundDeadline) {
      if (fs.existsSync(sentPath)) {
        try {
          sentRecords = JSON.parse(fs.readFileSync(sentPath, 'utf8'));
          if (sentRecords.length > 0) break;
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    assert.ok(sentRecords.length >= 1, `mock 驱动应收到自动回复发送记录，stdout=${stdoutBuf} stderr=${stderrBuf}`);
    assert.equal(sentRecords[0].name, '小美');
    assert.ok(sentRecords[0].text.includes('吃火锅'), `发送文本应来自 mock 模型: ${sentRecords[0].text}`);

    assert.ok(mockAi.requests.some((r) => r.url === '/v1/chat/completions'), 'AI 回复必须经由 127.0.0.1 mock 模型端点');
    assert.ok(!stderrBuf.includes('BLOCKED-EXTERNAL-NETWORK'), `严禁任何外网连接: ${stderrBuf}`);

    const finalState = await httpReq(baseUrl, '/api/automation/state', { headers: { Cookie: cookie } });
    assert.equal(finalState.status, 200);
    assert.ok(Array.isArray(finalState.json.sendHistory) && finalState.json.sendHistory.length >= 1, 'state.sendHistory 应有发送记录');
    assert.equal(finalState.json.sendHistory.at(-1).name, '小美');
  } finally {
    if (sse) sse.close();
    child.kill();
    await new Promise((r) => child.once('exit', r));
    await new Promise((r) => mockAi.server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a2) Daemon 优雅停机：stop() 停止轮询、关闭驱动并释放单实例锁', async () => {
  const dataDir = makeTempDir();
  let closed = false;
  const driver = new OfflineBrowserDriver();
  driver.close = async () => { closed = true; };

  const daemon = createDaemon({
    configOverrides: {
      dataDir,
      host: '127.0.0.1',
      port: 0,
      driverOffline: true,
      adminPassword: 'StopTestPassword!',
    },
    driverFactory: () => driver,
    startWorkers: true,
  });

  try {
    await daemon.start();
    const lockPath = path.join(dataDir, 'daemon.lock');
    assert.ok(fs.existsSync(lockPath), '启动后应生成 daemon.lock');
    await daemon.stop({ reason: 'test_stop' });
    assert.equal(closed, true, '优雅停机应调用 driver.close()');
    assert.equal(fs.existsSync(lockPath), false, '优雅停机应清理 daemon.lock');
    const ndjsonLines = fs.readFileSync(path.join(dataDir, 'logs', 'daemon.log'), 'utf8')
      .trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const stoppedEntry = ndjsonLines.find((e) => e.event === 'daemon_stopped');
    assert.ok(stoppedEntry, 'NDJSON 日志必须记录 daemon_stopped');
    assert.equal(stoppedEntry.detail.reason, 'test_stop');
  } finally {
    await daemon.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
