const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createDaemon } = require('../server/daemon.cjs');
const { verifyPassword } = require('../server/auth.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-auth-sec-'));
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

test('b) 鉴权专项：scrypt加盐不落明文、5次失败锁15分钟、Cookie篡改401、Bearer校验、CSP无CORS、默认回环', async () => {
  const dataDir = makeTempDir();
  const password = 'SuperSecretAdminPass!2026';
  const adminToken = 'health-bearer-token-xyz';
  const daemon = createDaemon({
    configOverrides: {
      dataDir,
      port: 0,
      driverOffline: true,
      adminPassword: password,
      adminToken,
      sessionSecret: 'independent-session-secret-for-test-only-32bytes',
    },
    startWorkers: false,
  });

  try {
    const info = await daemon.start();
    assert.equal(info.host, '127.0.0.1', '默认监听地址必须为 127.0.0.1 回环');
    const baseUrl = `http://${info.host}:${info.port}`;

    // Check auth.json stored scrypt hash only, NEVER plaintext password
    const authJsonPath = path.join(dataDir, 'auth.json');
    assert.ok(fs.existsSync(authJsonPath), '首次启动应落盘 auth.json 哈希');
    const authRaw = fs.readFileSync(authJsonPath, 'utf8');
    assert.ok(!authRaw.includes(password), '绝不能在磁盘落盘明文口令');
    const authParsed = JSON.parse(authRaw);
    assert.ok(authParsed.adminPasswordHash.startsWith('scrypt$'), '口令必须以 scrypt 加盐哈希存储');
    assert.equal(verifyPassword(password, authParsed.adminPasswordHash), true);

    // Check CSP & no CORS headers on both API and static HTML
    const healthRes = await reqJson(baseUrl, '/api/health');
    assert.equal(healthRes.status, 200);
    assert.ok(String(healthRes.headers['content-security-policy'] || '').includes("default-src 'self'"));
    assert.equal(healthRes.headers['access-control-allow-origin'], undefined, '不得开放 CORS');

    const htmlRes = await reqJson(baseUrl, '/');
    assert.equal(htmlRes.status, 200);
    assert.ok(String(htmlRes.headers['content-security-policy'] || '').includes("default-src 'self'"));
    assert.equal(htmlRes.headers['access-control-allow-origin'], undefined);

    // Bearer token: valid allowed on /api/status, wrong rejected 401
    const bearerOk = await reqJson(baseUrl, '/api/status', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(bearerOk.status, 200);
    assert.equal(bearerOk.json.ok, true);

    const bearerBad = await reqJson(baseUrl, '/api/status', {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(bearerBad.status, 401);

    // Cookie tampering -> 401
    const loginBeforeLock = await reqJson(baseUrl, '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { password },
    });
    assert.equal(loginBeforeLock.status, 200);
    const validCookie = loginBeforeLock.headers['set-cookie'][0].split(';')[0];
    const tamperedCookie = validCookie.slice(0, -3) + 'AAA';
    const tamperedRes = await reqJson(baseUrl, '/api/status', {
      headers: { Cookie: tamperedCookie },
    });
    assert.equal(tamperedRes.status, 401, '篡改签名 Cookie 必须返回 401');

    // Rate limit: 5 consecutive wrong password attempts -> 429 lockout (even correct password rejected during lockout)
    for (let i = 1; i <= 4; i += 1) {
      const failRes = await reqJson(baseUrl, '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { password: `wrong-${i}` },
      });
      assert.equal(failRes.status, 401, `第 ${i} 次失败应返回 401`);
    }
    const fifthFail = await reqJson(baseUrl, '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { password: 'wrong-5' },
    });
    assert.equal(fifthFail.status, 429, '连续第 5 次失败应触发 15 分钟锁定 429');

    const correctDuringLock = await reqJson(baseUrl, '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { password },
    });
    assert.equal(correctDuringLock.status, 429, '锁定期间即使输入正确口令也必须被拒绝');
  } finally {
    await daemon.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
