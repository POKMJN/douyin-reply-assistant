'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

// Install pure-Node Electron shim BEFORE requiring any electron/*.cjs business modules.
const { installElectronShim, configureSafeStorage } = require('./electron-shim.cjs');
installElectronShim();

const { loadConfig } = require('./config.cjs');
const { DaemonLogger } = require('./logger.cjs');
const { acquireInstanceLock, releaseInstanceLock } = require('./instance-lock.cjs');
const { AuthManager, normalizeClientIp } = require('./auth.cjs');
const { OfflineBrowserDriver } = require('./offline-driver.cjs');

const { JsonStorage, normalizeContact } = require('../electron/storage.cjs');
const { SharedProvidersStore, createSharedProvidersView } = require('../electron/providers-store.cjs');
const { GlobalMonthlyBudgetLedger } = require('../electron/global-budget.cjs');
const { AiService, normalizeBaseUrl } = require('../electron/ai-service.cjs');
const { DouyinService } = require('../electron/automation.cjs');
const { PlaywrightBrowserDriver } = require('../electron/playwright-driver.cjs');
const { performDailyReset } = require('../electron/daily-reset.cjs');
const { createProactiveHandlers } = require('../electron/proactive-ipc.cjs');
const { recordDismissedHook, markHookUsed, sweepExpiredDismissedHooks } = require('../electron/hook-suppression.cjs');
const { recordOutcome } = require('../electron/proactive-engine.cjs');
const { computeGlobalStateSnapshot, computeNextMidnightDelayMs } = require('../electron/ui-state-helpers.cjs');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const STATIC_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function readPackageVersion(rootDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    return String(pkg.version || '1.2.0');
  } catch {
    return '1.2.0';
  }
}

function sendWebhookAlert(webhookUrl, payload) {
  if (!webhookUrl) return Promise.resolve({ ok: false, skipped: true });
  return new Promise((resolve) => {
    try {
      const parsed = new URL(webhookUrl);
      const client = parsed.protocol === 'https:' ? https : http;
      const body = JSON.stringify(payload);
      const req = client.request(
        parsed,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
          timeout: 5000,
        },
        (res) => {
          res.resume();
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, statusCode: res.statusCode });
        }
      );
      req.on('timeout', () => {
        req.destroy(new Error('webhook_timeout'));
      });
      req.on('error', (err) => {
        resolve({ ok: false, error: err.message });
      });
      req.write(body);
      req.end();
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('无效 JSON 请求体'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function applySecurityHeaders(res, { isHtmlOrAsset = false, extraHeaders = {} } = {}) {
  const csp = isHtmlOrAsset
    ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:"
    : "default-src 'self'";
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) res.setHeader(k, v);
  }
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  applySecurityHeaders(res, {
    isHtmlOrAsset: false,
    extraHeaders: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
  res.writeHead(statusCode);
  res.end(body);
}

function injectWebBridge(html) {
  const bridgeTag = '<script src="/web/web-bridge.js"></script>';
  if (html.includes('/web/web-bridge.js')) return html;
  const appTagRe = /<script\s+src=["']\.\/app\.js["']\s*><\/script>/i;
  if (appTagRe.test(html)) {
    return html.replace(appTagRe, `${bridgeTag}\n  <script src="./app.js"></script>`);
  }
  return html.replace('</body>', `  ${bridgeTag}\n</body>`);
}

function createDaemon(options = {}) {
  const config = loadConfig({
    argv: options.argv || [],
    env: options.env || process.env,
    rootDir: options.rootDir || path.resolve(__dirname, '..'),
    overrides: options.configOverrides || {},
  });

  const version = readPackageVersion(config.rootDir);
  const driverFactory = typeof options.driverFactory === 'function' ? options.driverFactory : null;
  const startWorkers = options.startWorkers !== false;
  const skipLock = Boolean(options.skipLock);

  fs.mkdirSync(config.dataDir, { recursive: true });
  configureSafeStorage({ dataDir: config.dataDir, sessionSecret: config.sessionSecret });

  const sseClients = new Set();
  const broadcastSse = (eventName, data) => {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const logger = new DaemonLogger({
    logFilePath: path.join(config.dataDir, 'logs', 'daemon.log'),
    maxMemoryEntries: 500,
    onLog: (entry) => {
      broadcastSse('daemon_log', entry);
    },
  });

  const auth = new AuthManager({
    dataDir: config.dataDir,
    adminPassword: config.adminPassword,
    adminPasswordHash: config.adminPasswordHash,
    sessionSecret: config.sessionSecret,
    adminToken: config.adminToken,
    logger,
  });

  const services = new Map();
  let providersStore = null;
  let globalBudgetLedger = null;
  let activeAccount = null;
  let midnightResetTimer = null;
  let sseHeartbeatTimer = null;
  let httpServer = null;
  let lockFilePath = '';
  let started = false;
  let stopping = false;

  const accountRoot = () => path.join(config.dataDir, 'accounts');
  const accountIndexPath = () => path.join(config.dataDir, 'accounts.json');

  function readAccountIndex() {
    try {
      const raw = JSON.parse(fs.readFileSync(accountIndexPath(), 'utf8'));
      const list = Array.isArray(raw.list) ? raw.list.filter((item) => item && item.id) : [];
      return { active: typeof raw.active === 'string' ? raw.active : (list[0]?.id || null), list };
    } catch {
      return { active: null, list: [] };
    }
  }

  function writeAccountIndex(index) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const target = accountIndexPath();
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf8');
    fs.renameSync(tmp, target);
  }

  function accountSummary(accountId) {
    const entry = services.get(accountId);
    let contacts = 0;
    let state = null;
    try {
      if (entry?.storage) {
        state = entry.storage.get();
        contacts = Array.isArray(state.contacts) ? state.contacts.length : 0;
      } else {
        const file = path.join(accountRoot(), accountId, 'state.json');
        if (fs.existsSync(file)) {
          state = JSON.parse(fs.readFileSync(file, 'utf8'));
          contacts = Array.isArray(state.contacts) ? state.contacts.length : 0;
        }
      }
    } catch {
      contacts = 0;
    }
    const riskRequired = Boolean(entry?.risk?.required || entry?.douyin?.verificationActive);
    const paused = Boolean(state?.automation?.paused);
    const autoReply = Boolean(state?.automation?.autoReply);
    const running = !paused && !riskRequired && autoReply;
    const statusLabel = riskRequired ? '需验证' : (paused ? 'paused' : (running ? 'running' : 'idle'));
    return { contacts, running, paused, verificationRequired: riskRequired, statusLabel };
  }

  function listAccounts() {
    const index = readAccountIndex();
    return {
      active: index.active,
      accounts: index.list.map((item) => ({ ...item, ...accountSummary(item.id) })),
    };
  }

  function getActiveServices() {
    return (activeAccount && services.get(activeAccount)) || null;
  }

  function getActiveStorage() {
    return getActiveServices()?.storage || null;
  }

  function requireActiveServices() {
    const entry = getActiveServices();
    if (!entry) throw new Error('账号配置尚未加载');
    return entry;
  }

  function emitAccountEvent(accountId, type, payload) {
    const evt = { type, payload, accountId };
    broadcastSse('douyin_event', evt);
    if (type === 'log' && payload) {
      broadcastSse('log', { accountId, entry: payload });
    }
  }

  function handleRiskSignal(accountId, signal) {
    const entry = services.get(accountId);
    if (!entry) return;
    if (entry.risk?.required) return;

    const triggeredAt = new Date().toISOString();
    entry.risk = {
      required: true,
      status: '需验证',
      signal: signal || { kind: 'risk', reason: 'unknown' },
      triggeredAt,
    };
    entry.douyin.verificationActive = true;

    const cur = entry.storage.get();
    const nextState = entry.storage.update({
      automation: {
        ...(cur.automation || {}),
        paused: true,
        globalSafetyBreaker: true,
        globalSafetyReason: 'verification_required',
      },
    });

    logger.warn('risk_signal_triggered', `账号 ${accountId} 触发风控信号，已自动暂停并置为「需验证」`, {
      accountId,
      detail: { signal, triggeredAt },
    });

    emitAccountEvent(accountId, 'verification', { required: true, signal, status: '需验证' });
    emitAccountEvent(accountId, 'state_sync', { state: nextState });
    broadcastSse('account_status', { accountId, status: accountSummary(accountId), risk: entry.risk });

    if (config.webhookUrl) {
      sendWebhookAlert(config.webhookUrl, {
        event: 'risk_signal',
        accountId,
        status: '需验证',
        signal,
        triggeredAt,
      }).then((res) => {
        if (!res.ok && !res.skipped) {
          logger.warn('risk_webhook_failed', `风控告警 Webhook 发送失败: ${res.error || res.statusCode}`, { accountId });
        } else if (res.ok) {
          logger.info('risk_webhook_sent', `风控告警已推送至 Webhook`, { accountId, detail: { statusCode: res.statusCode } });
        }
      });
    }
  }

  function resumeAccountRisk(accountId) {
    const targetId = accountId || activeAccount;
    const entry = services.get(targetId);
    if (!entry) throw new Error(`账号不存在: ${targetId}`);

    entry.risk = null;
    entry.douyin.verificationActive = false;

    const cur = entry.storage.get();
    const nextState = entry.storage.update({
      automation: {
        ...(cur.automation || {}),
        paused: false,
        globalSafetyBreaker: false,
        globalSafetyReason: '',
      },
    });

    const logEntry = {
      id: Date.now(),
      at: new Date().toISOString(),
      type: 'verification_cleared',
      message: '已清除风控验证标记，账号自动化恢复运行',
      detail: { operator: 'api', accountId: targetId },
    };
    entry.storage.addLog(logEntry);
    const finalState = entry.storage.get();

    logger.info('risk_resumed', `账号 ${targetId} 风控标记已清除并恢复`, { accountId: targetId });
    emitAccountEvent(targetId, 'log', logEntry);
    emitAccountEvent(targetId, 'verification', { required: false, status: 'normal' });
    emitAccountEvent(targetId, 'state_sync', { state: finalState });
    broadcastSse('account_status', { accountId: targetId, status: accountSummary(targetId), risk: null });

    if (startWorkers && !stopping) {
      entry.douyin.startWorker();
    }
    return { ok: true, accountId: targetId, risk: null, state: finalState };
  }

  function runDailyResetForAccount(accountId, { dateKey = '', now = Date.now() } = {}) {
    const entry = services.get(accountId);
    if (!entry) return null;
    const res = performDailyReset(entry.storage, entry.ai?.costGate, {
      now,
      dateKey,
      emit: (ev) => emitAccountEvent(accountId, ev.type, ev.payload),
    });
    if (res?.reset) {
      logger.info('daily_reset', `账号 ${accountId} 完成跨日重置 (${res.prevDate} -> ${res.date})`, { accountId });
    }
    return res;
  }

  function runDailyResetAll({ dateKey = '', now = Date.now() } = {}) {
    const results = [];
    for (const accountId of services.keys()) {
      try {
        results.push(runDailyResetForAccount(accountId, { dateKey, now }));
      } catch (err) {
        logger.error('daily_reset_error', `账号 ${accountId} 跨日重置失败: ${err.message}`, { accountId });
      }
    }
    return results;
  }

  function scheduleMidnightResetTimer() {
    if (midnightResetTimer) {
      clearTimeout(midnightResetTimer);
      midnightResetTimer = null;
    }
    const delayMs = computeNextMidnightDelayMs(Date.now());
    midnightResetTimer = setTimeout(() => {
      midnightResetTimer = null;
      runDailyResetAll();
      if (!stopping) scheduleMidnightResetTimer();
    }, delayMs);
    if (typeof midnightResetTimer.unref === 'function') midnightResetTimer.unref();
  }

  function createDriverForAccount({ accountId, accountDir, storage }) {
    const profileDir = path.join(accountDir, 'pw-profile');
    if (driverFactory) {
      return driverFactory({
        accountId,
        accountDir,
        profileDir,
        driverMode: config.driverMode,
        headless: config.driverMode === 'headless',
        storage,
      });
    }
    if (config.driverOffline) {
      return new OfflineBrowserDriver({
        profileDir,
        driverMode: config.driverMode,
        headless: config.driverMode === 'headless',
      });
    }
    return new PlaywrightBrowserDriver({
      profileDir,
      headless: config.driverMode === 'headless',
      locale: 'zh-CN',
      timezoneId: process.env.TZ || 'Asia/Shanghai',
    });
  }

  function startAccountServices(accountId) {
    if (services.has(accountId)) return services.get(accountId);
    const dir = path.join(accountRoot(), accountId);
    fs.mkdirSync(dir, { recursive: true });
    const baseStorage = new JsonStorage(dir);
    baseStorage.accountDir = dir;
    baseStorage.memoryDir = path.join(dir, 'contact-memory');
    const wrappedStorage = createSharedProvidersView(baseStorage, () => providersStore);

    const ai = new AiService(wrappedStorage, {
      memoryDir: baseStorage.memoryDir,
      globalBudget: globalBudgetLedger,
      accountId,
    });
    try {
      const rolled = ai.costGate?.rolloverIfNeeded?.();
      globalBudgetLedger.syncAccount(accountId, Number(rolled?.ledger?.monthUsd || 0));
    } catch {
      // ignore initial rollover error
    }
    ai.costGate?.onUsageRecorded?.(({ snapshot, costLedger }) => {
      emitAccountEvent(accountId, 'budget_updated', { snapshot, costLedger });
    });

    const driver = createDriverForAccount({ accountId, accountDir: dir, storage: wrappedStorage });
    const partition = accountId === 'default' ? 'persist:douyin-account' : `persist:douyin-account-${accountId}`;
    const douyin = new DouyinService({
      storage: wrappedStorage,
      ai,
      partition,
      driver,
      onDailyRollover: (dateKey) => runDailyResetForAccount(accountId, { dateKey }),
      emit: (event) => emitAccountEvent(accountId, event.type, event.payload),
    });

    const entry = {
      accountId,
      storage: wrappedStorage,
      ai,
      douyin,
      driver,
      risk: null,
    };
    services.set(accountId, entry);

    driver?.onRiskSignal?.((signal) => {
      handleRiskSignal(accountId, signal);
    });

    if (startWorkers) {
      douyin.startWorker();
      const profileDir = path.join(dir, 'pw-profile');
      if (!driverFactory && !config.driverOffline && fs.existsSync(profileDir) && typeof driver?.open === 'function') {
        Promise.resolve()
          .then(() => driver.open())
          .then(() => {
            logger.info('driver_opened', `账号 ${accountId} 浏览器驱动已打开`, { accountId });
          })
          .catch((err) => {
            logger.warn('driver_warm_open_failed', `账号 ${accountId} 浏览器预热打开失败: ${err.message}`, { accountId });
          });
      }
    }
    logger.info('account_started', `账号 ${accountId} 服务已装配 (${config.driverOffline ? 'offline-stub' : config.driverMode})`, {
      accountId,
      detail: { driverKind: driver?.kind || 'unknown', driverMode: config.driverMode },
    });
    return entry;
  }

  function stopAccountServices(accountId) {
    const entry = services.get(accountId);
    if (!entry) return;
    try {
      entry.douyin?.destroy();
    } catch {
      // ignore destroy errors
    }
    services.delete(accountId);
  }

  function activateAccount(accountId) {
    if (!services.has(accountId)) startAccountServices(accountId);
    activeAccount = accountId;
    return getActiveServices();
  }

  async function clearAccount(accountId, kind) {
    if (!accountId) throw new Error('账号不存在');
    const index = readAccountIndex();
    if (!index.list.some((item) => item.id === accountId)) throw new Error('账号不存在');

    if (kind === 'logout') {
      const entry = services.get(accountId);
      if (entry?.douyin) {
        entry.douyin.lastSeen?.clear?.();
        entry.douyin.lastSent?.clear?.();
        try {
          await entry.douyin.driver?.close?.();
        } catch {
          // ignore driver close error
        }
      }
      return { ok: true, kind: 'logout' };
    }

    if (kind === 'wipe') {
      stopAccountServices(accountId);
      fs.rmSync(path.join(accountRoot(), accountId), { recursive: true, force: true });
      try {
        globalBudgetLedger?.removeAccount(accountId);
      } catch {
        // ignore
      }
      const next = readAccountIndex();
      const list = next.list.filter((item) => item.id !== accountId);
      const active = next.active === accountId ? (list[0]?.id || null) : next.active;
      writeAccountIndex({ active, list });
      if (activeAccount === accountId && active) activateAccount(active);
      if (!activeAccount && active) activateAccount(active);
      return { ok: true, kind: 'wipe', active, accounts: listAccounts().accounts };
    }
    throw new Error('未知的清除类型');
  }

  function getStatusSnapshot() {
    const index = readAccountIndex();
    const accounts = index.list.map((item) => {
      const entry = services.get(item.id);
      const state = entry?.storage?.get?.() || {};
      const summary = accountSummary(item.id);
      const snap = computeGlobalStateSnapshot(state, {
        status: { verification: summary.verificationRequired },
      });
      return {
        id: item.id,
        name: item.name,
        active: item.id === activeAccount,
        running: summary.running,
        paused: summary.paused,
        verificationRequired: summary.verificationRequired,
        statusLabel: summary.statusLabel,
        risk: entry?.risk || null,
        loginPlaceholder: {
          connected: false,
          mode: config.driverOffline ? 'offline-stub' : `playwright-${config.driverMode}`,
        },
        budget: snap.budget,
        recentLogs: (state.logs || []).slice(0, 10),
      };
    });

    return {
      ok: true,
      version,
      pid: process.pid,
      host: config.host,
      port: getPort(),
      driverMode: config.driverMode,
      driverOffline: config.driverOffline,
      activeAccount,
      accounts,
      globalBudget: globalBudgetLedger ? globalBudgetLedger.getSnapshot() : null,
      recentDaemonLogs: logger.getRecent(30),
    };
  }

  const proactiveHandlers = createProactiveHandlers({
    getEntry: getActiveServices,
    emitStateSync: (type, payload) => emitAccountEvent(activeAccount, type, payload),
  });

  function serveStatic(reqPath, res) {
    if (reqPath === '/web/web-bridge.js') {
      const bridgeFile = path.join(config.rootDir, 'web', 'web-bridge.js');
      if (!fs.existsSync(bridgeFile)) {
        sendJson(res, 404, { ok: false, error: 'web-bridge.js not found' });
        return true;
      }
      const code = fs.readFileSync(bridgeFile, 'utf8');
      applySecurityHeaders(res, {
        isHtmlOrAsset: true,
        extraHeaders: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
      res.writeHead(200);
      res.end(code);
      return true;
    }

    const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    if (!relPath || relPath.includes('..') || relPath.includes('\\')) return false;
    const distDir = path.join(config.rootDir, 'dist');
    const targetFile = path.resolve(distDir, relPath);
    if (!targetFile.startsWith(distDir + path.sep) && targetFile !== path.join(distDir, 'index.html')) {
      return false;
    }
    if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      return false;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const mime = STATIC_MIME_TYPES[ext] || 'application/octet-stream';
    if (ext === '.html') {
      const rawHtml = fs.readFileSync(targetFile, 'utf8');
      const injected = injectWebBridge(rawHtml);
      applySecurityHeaders(res, {
        isHtmlOrAsset: true,
        extraHeaders: { 'Content-Type': mime, 'Cache-Control': 'no-cache' },
      });
      res.writeHead(200);
      res.end(injected);
      return true;
    }

    const buf = fs.readFileSync(targetFile);
    applySecurityHeaders(res, {
      isHtmlOrAsset: true,
      extraHeaders: { 'Content-Type': mime, 'Cache-Control': 'no-cache' },
    });
    res.writeHead(200);
    res.end(buf);
    return true;
  }

  async function handleApi(req, res, urlObj) {
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, version });
    }

    if (method === 'POST' && pathname === '/api/login') {
      const body = await readJsonBody(req);
      const ip = normalizeClientIp(req);
      const result = auth.login(body?.password, ip);
      if (!result.ok) {
        const headers = result.retryAfterSec ? { 'Retry-After': String(result.retryAfterSec) } : {};
        return sendJson(res, result.status || 401, { ok: false, error: result.error }, headers);
      }
      return sendJson(res, 200, { ok: true, expiresAt: result.expiresAt }, { 'Set-Cookie': result.cookie });
    }

    if (method === 'POST' && pathname === '/api/logout') {
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.buildLogoutCookie() });
    }

    // All remaining /api/* endpoints require authentication
    const authResult = auth.authenticateRequest(req);
    if (!authResult.ok) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    }

    if (method === 'GET' && pathname === '/api/events') {
      applySecurityHeaders(res, {
        isHtmlOrAsset: false,
        extraHeaders: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
      res.writeHead(200);
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, activeAccount, ts: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, getStatusSnapshot());
    }

    if (method === 'GET' && pathname === '/api/logs') {
      const limit = Number(urlObj.searchParams.get('limit') || 100);
      const accountId = urlObj.searchParams.get('accountId') || activeAccount;
      const entry = accountId ? services.get(accountId) : null;
      return sendJson(res, 200, {
        ok: true,
        daemonLogs: logger.getRecent(limit),
        accountLogs: entry?.storage?.get()?.logs || [],
      });
    }

    if (method === 'GET' && pathname === '/api/info') {
      return sendJson(res, 200, {
        name: '抖音回复助手',
        version,
        platform: process.platform,
        isTrial: false,
        webMode: true,
        driverMode: config.driverMode,
        driverOffline: config.driverOffline,
      });
    }

    if (method === 'GET' && pathname === '/api/app/check-update') {
      return sendJson(res, 200, { ok: true, hasUpdate: false, currentVersion: version, serverManaged: true });
    }

    // ---- Douyin routes ----
    if (method === 'GET' && pathname === '/api/douyin/status') {
      const entry = getActiveServices();
      if (!entry) return sendJson(res, 200, { connected: false, mode: config.driverMode, verification: false });
      const st = await entry.douyin.getStatus();
      return sendJson(res, 200, {
        ...st,
        verification: Boolean(entry.risk?.required || entry.douyin.verificationActive),
        risk: entry.risk || null,
      });
    }

    if (method === 'POST' && pathname === '/api/douyin/open-login') {
      const entry = requireActiveServices();
      if (config.driverOffline) {
        return sendJson(res, 200, { ok: true, offline: true, message: '离线模式未启动真实浏览器' });
      }
      return sendJson(res, 200, await entry.douyin.openLogin());
    }

    if (method === 'POST' && pathname === '/api/douyin/logout') {
      const entry = requireActiveServices();
      await clearAccount(entry.accountId, 'logout');
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/douyin/sync-contacts') {
      const entry = requireActiveServices();
      return sendJson(res, 200, await entry.douyin.syncContacts());
    }

    if (method === 'POST' && pathname === '/api/douyin/learn-contact') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      return sendJson(res, 200, await entry.douyin.learnConversation(body?.name));
    }

    if (method === 'POST' && pathname === '/api/douyin/send-message') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      return sendJson(res, 200, await entry.douyin.sendMessage(body?.name, body?.text));
    }

    // ---- Automation routes ----
    if (method === 'GET' && pathname === '/api/automation/state') {
      const entry = requireActiveServices();
      return sendJson(res, 200, entry.storage.get());
    }

    if (method === 'POST' && pathname === '/api/automation/update') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      const next = entry.storage.update(body || {});
      if (startWorkers && !stopping) entry.douyin.startWorker();
      emitAccountEvent(entry.accountId, 'state_sync', { state: next });
      return sendJson(res, 200, { ok: true, state: next });
    }

    // ---- Accounts routes ----
    if (method === 'GET' && pathname === '/api/accounts') {
      return sendJson(res, 200, listAccounts());
    }

    if (method === 'POST' && pathname === '/api/accounts') {
      const id = `acc-${Date.now().toString(36)}`;
      const name = `账号 ${new Date().toLocaleDateString('zh-CN')} ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
      const index = readAccountIndex();
      index.list.push({ id, name });
      index.active = id;
      writeAccountIndex(index);
      activateAccount(id);
      broadcastSse('account_changed', { active: id });
      return sendJson(res, 200, { ok: true, active: id, accounts: listAccounts().accounts });
    }

    if (method === 'POST' && pathname === '/api/accounts/switch') {
      const body = await readJsonBody(req);
      const accountId = String(body?.accountId || '');
      const index = readAccountIndex();
      if (!index.list.some((item) => item.id === accountId)) {
        return sendJson(res, 404, { ok: false, error: '账号不存在' });
      }
      index.active = accountId;
      writeAccountIndex(index);
      activateAccount(accountId);
      broadcastSse('account_changed', { active: accountId });
      return sendJson(res, 200, { ok: true, active: accountId, state: getActiveStorage().get() });
    }

    if (method === 'POST' && pathname === '/api/accounts/rename') {
      const body = await readJsonBody(req);
      const index = readAccountIndex();
      const item = index.list.find((entry) => entry.id === body?.accountId);
      if (!item) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      item.name = String(body?.name || '').trim() || item.name;
      writeAccountIndex(index);
      return sendJson(res, 200, { ok: true, accounts: listAccounts().accounts });
    }

    if (method === 'POST' && pathname === '/api/accounts/logout') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await clearAccount(body?.accountId, 'logout'));
    }

    if (method === 'POST' && pathname === '/api/accounts/wipe') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await clearAccount(body?.accountId, 'wipe'));
    }

    if (method === 'GET' && pathname === '/api/accounts/active-state') {
      return sendJson(res, 200, { active: activeAccount, state: getActiveStorage()?.get() ?? null });
    }

    // ---- Risk closed-loop resume routes ----
    if (method === 'POST' && pathname === '/api/risk/resume') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, resumeAccountRisk(body?.accountId || activeAccount));
    }

    const riskResumeMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/risk\/resume$/);
    if (method === 'POST' && riskResumeMatch) {
      return sendJson(res, 200, resumeAccountRisk(decodeURIComponent(riskResumeMatch[1])));
    }

    // ---- Memory routes ----
    if (method === 'GET' && pathname === '/api/memory') {
      const entry = requireActiveServices();
      const name = String(urlObj.searchParams.get('name') || '');
      const contact = (entry.storage.get().contacts || []).find((c) => c.name === name) || name;
      return sendJson(res, 200, { ok: true, memory: entry.ai.getContactMemory(contact) });
    }

    if (method === 'POST' && pathname === '/api/memory/release-breaker') {
      const entry = requireActiveServices();
      const { name, unfreezeDrafts = true } = await readJsonBody(req);
      const contact = (entry.storage.get().contacts || []).find((c) => c.name === name) || name;
      const memory = entry.ai.releaseEmotionBreaker(contact, { operator: 'manual', unfreezeDrafts });
      const nextState = entry.storage.get();
      emitAccountEvent(entry.accountId, 'state_sync', { state: nextState, memoryUpdated: { name, memory } });
      return sendJson(res, 200, { ok: true, memory, state: nextState });
    }

    if (method === 'POST' && pathname === '/api/memory/set-tier') {
      const entry = requireActiveServices();
      const { name, tier, lock } = await readJsonBody(req);
      const contact = (entry.storage.get().contacts || []).find((c) => c.name === name) || name;
      const memory = entry.ai.setRelationshipTier(contact, tier, { lock });
      if (memory && memory.tierSuggestion) {
        entry.ai.memory.dismissTierSuggestion(contact);
      }
      entry.storage.addLog?.({
        type: 'relationship_tier_changed',
        message: `已手动将 ${name} 的关系档位调整为 ${tier}`,
        detail: { name, tier, lock },
      });
      const nextMemory = entry.ai.getContactMemory(contact);
      const nextState = entry.storage.get();
      emitAccountEvent(entry.accountId, 'state_sync', { state: nextState, memoryUpdated: { name, memory: nextMemory } });
      return sendJson(res, 200, { ok: true, memory: nextMemory, state: nextState });
    }

    if (method === 'POST' && pathname === '/api/memory/lock-tier') {
      const entry = requireActiveServices();
      const { name, locked } = await readJsonBody(req);
      const contact = (entry.storage.get().contacts || []).find((c) => c.name === name) || name;
      const memory = entry.ai.lockRelationshipTier(contact, Boolean(locked));
      entry.storage.addLog?.({
        type: 'relationship_tier_locked',
        message: `${locked ? '已锁定' : '已解锁'} ${name} 的关系档位`,
        detail: { name, locked: Boolean(locked) },
      });
      const nextState = entry.storage.get();
      emitAccountEvent(entry.accountId, 'state_sync', { state: nextState, memoryUpdated: { name, memory } });
      return sendJson(res, 200, { ok: true, memory, state: nextState });
    }

    if (method === 'POST' && pathname === '/api/memory/delete-fact') {
      const entry = requireActiveServices();
      const { name, listName = 'facts', index = -1, text = '' } = await readJsonBody(req);
      const state = entry.storage.get();
      const contact = (state.contacts || []).find((c) => c.name === name) || name;
      let memory = entry.ai.getContactMemory(contact);
      if (listName === 'topicLog' || listName === 'mediaLog') {
        const contacts = (state.contacts || []).map((c) => {
          if (c.name !== name) return c;
          const learning = { ...(c.learning || {}) };
          const arr = Array.isArray(learning[listName]) ? learning[listName] : [];
          learning[listName] = arr.filter((_item, idx) => idx !== index);
          return { ...c, learning };
        });
        entry.storage.update({ contacts });
      } else {
        memory = entry.ai.memory.deleteFact(contact, { listName, index, text });
      }
      return sendJson(res, 200, { ok: true, memory, state: entry.storage.get() });
    }

    if (method === 'POST' && pathname === '/api/memory/clear') {
      const entry = requireActiveServices();
      const { name } = await readJsonBody(req);
      entry.ai.clearContactMemory(name);
      const state = entry.storage.get();
      const contacts = (state.contacts || []).map((c) => {
        if (c.name !== name || !c.learning) return c;
        return { ...c, learning: { ...c.learning, facts: [], topicLog: [], mediaLog: [] } };
      });
      entry.storage.update({ contacts });
      return sendJson(res, 200, { ok: true, memory: entry.ai.getContactMemory(name), state: entry.storage.get() });
    }

    if (method === 'POST' && pathname === '/api/memory/dismiss-suggestion') {
      const entry = requireActiveServices();
      const { name } = await readJsonBody(req);
      const memory = entry.ai.memory.dismissTierSuggestion(name);
      return sendJson(res, 200, { ok: true, memory });
    }

    // ---- Drafts & Hooks routes ----
    if (method === 'GET' && pathname === '/api/drafts') {
      const entry = requireActiveServices();
      return sendJson(res, 200, { ok: true, drafts: entry.storage.get().pendingDrafts || [] });
    }

    if (method === 'POST' && pathname === '/api/hooks/dismiss') {
      const entry = requireActiveServices();
      const payload = await readJsonBody(req);
      const resDismiss = recordDismissedHook(entry.storage.get(), payload);
      const afterDismiss = entry.storage.update(resDismiss.patch);
      const fuse = recordOutcome(afterDismiss, 'false_positive');
      entry.storage.update(fuse.patch);
      entry.storage.addLog?.({
        type: 'proactive_hook_dismissed',
        message: `已忽略 ${resDismiss.entry.contactName} 的搭话钩子（30 天抑制）`,
        detail: {
          name: resDismiss.entry.contactName,
          hookKey: resDismiss.entry.hookKey,
          hookCategory: resDismiss.entry.hookCategory,
          consecutiveDismisses: resDismiss.consecutiveDismisses,
        },
      });
      if (resDismiss.cooldownTriggered) {
        entry.storage.addLog?.({
          type: 'proactive_cooldown_triggered',
          message: `${resDismiss.entry.contactName} 连续忽略满 3 次，已自动附加 7 天降频冷却`,
          detail: { name: resDismiss.entry.contactName },
        });
      }
      if (fuse.locked) {
        entry.storage.addLog?.({
          type: 'proactive_quality_fuse_locked',
          message: `主动触达质量保险丝触发锁死（${fuse.lockReason}）`,
          detail: { lockReason: fuse.lockReason, fpCount: fuse.fpCount, fabCount: fuse.fabCount },
        });
      }
      const afterState = entry.storage.get();
      emitAccountEvent(entry.accountId, 'state_sync', { state: afterState });
      return sendJson(res, 200, { ok: true, ...resDismiss, qualityFuseLocked: fuse.locked, state: afterState });
    }

    if (method === 'POST' && pathname === '/api/hooks/mark-used') {
      const entry = requireActiveServices();
      const payload = await readJsonBody(req);
      const contactName = String(payload.contactName || payload.name || '').trim();
      const resUsed = markHookUsed(entry.storage.get(), { contactName, draftId: payload.draftId });
      entry.storage.update(resUsed.patch);
      entry.storage.addLog?.({
        type: 'proactive_hook_used',
        message: `已发出给 ${contactName} 的搭话文案（触发 7 天同联系人冷却）`,
        detail: { name: contactName, cooldownUntil: resUsed.cooldownUntil },
      });
      const afterState = entry.storage.get();
      emitAccountEvent(entry.accountId, 'state_sync', { state: afterState });
      return sendJson(res, 200, { ok: true, ...resUsed, state: afterState });
    }

    if (method === 'POST' && pathname === '/api/hooks/save-draft-edit') {
      const entry = requireActiveServices();
      const { id, text, copied = false } = await readJsonBody(req);
      const state = entry.storage.get();
      const nowIso = new Date().toISOString();
      const pendingDrafts = (state.pendingDrafts || []).map((d) => {
        if (String(d.id) !== String(id)) return d;
        const next = { ...d };
        if (typeof text === 'string' && text !== d.text) {
          if (!next.originalText) next.originalText = d.text || '';
          next.text = text;
          next.editedAt = nowIso;
        }
        if (copied) next.copiedAt = nowIso;
        return next;
      });
      const nextState = entry.storage.update({ pendingDrafts });
      return sendJson(res, 200, { ok: true, state: nextState });
    }

    if (method === 'POST' && pathname === '/api/hooks/sweep') {
      const entry = requireActiveServices();
      const cur = entry.storage.get();
      const swept = sweepExpiredDismissedHooks(cur.dismissedHooks);
      const state = swept.length !== (cur.dismissedHooks || []).length
        ? entry.storage.update({ dismissedHooks: swept })
        : cur;
      return sendJson(res, 200, { ok: true, count: swept.length, state });
    }

    // ---- Proactive routes ----
    if (method === 'GET' && pathname === '/api/proactive/config') {
      return sendJson(res, 200, proactiveHandlers.getConfig());
    }

    if (method === 'POST' && pathname === '/api/proactive/enabled') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, proactiveHandlers.setEnabled(body));
    }

    if (method === 'POST' && pathname === '/api/proactive/unlock') {
      return sendJson(res, 200, proactiveHandlers.unlock());
    }

    // ---- Spark tasks REST convenience routes ----
    if (method === 'GET' && pathname === '/api/spark-tasks') {
      const entry = requireActiveServices();
      return sendJson(res, 200, { ok: true, sparkTasks: entry.storage.get().automation?.sparkTasks || [] });
    }

    if (method === 'POST' && pathname === '/api/spark-tasks') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      const name = String(body?.name || '').trim();
      if (!name) return sendJson(res, 400, { ok: false, error: '缺少联系人名称' });
      const cur = entry.storage.get();
      const list = Array.isArray(cur.automation?.sparkTasks) ? [...cur.automation.sparkTasks] : [];
      const task = {
        id: String(body?.id || `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`),
        name,
        time: String(body?.time || '09:00'),
        freq: body?.freq === 'everyOtherDay' ? 'everyOtherDay' : 'daily',
        enabled: body?.enabled !== false,
        lastSentDate: String(body?.lastSentDate || ''),
      };
      const idx = list.findIndex((t) => t && t.id === task.id);
      if (idx >= 0) list[idx] = task;
      else list.push(task);
      const next = entry.storage.update({ automation: { ...(cur.automation || {}), sparkTasks: list } });
      emitAccountEvent(entry.accountId, 'state_sync', { state: next });
      return sendJson(res, 200, { ok: true, task, sparkTasks: next.automation.sparkTasks, state: next });
    }

    const sparkToggleMatch = pathname.match(/^\/api\/spark-tasks\/([^/]+)\/toggle$/);
    if (method === 'POST' && sparkToggleMatch) {
      const entry = requireActiveServices();
      const taskId = decodeURIComponent(sparkToggleMatch[1]);
      const cur = entry.storage.get();
      const list = (cur.automation?.sparkTasks || []).map((t) => (t && t.id === taskId ? { ...t, enabled: !t.enabled } : t));
      const next = entry.storage.update({ automation: { ...(cur.automation || {}), sparkTasks: list } });
      emitAccountEvent(entry.accountId, 'state_sync', { state: next });
      return sendJson(res, 200, { ok: true, sparkTasks: next.automation.sparkTasks, state: next });
    }

    const sparkDeleteMatch = pathname.match(/^\/api\/spark-tasks\/([^/]+)$/);
    if (method === 'DELETE' && sparkDeleteMatch) {
      const entry = requireActiveServices();
      const taskId = decodeURIComponent(sparkDeleteMatch[1]);
      const cur = entry.storage.get();
      const list = (cur.automation?.sparkTasks || []).filter((t) => t && t.id !== taskId);
      const next = entry.storage.update({ automation: { ...(cur.automation || {}), sparkTasks: list } });
      emitAccountEvent(entry.accountId, 'state_sync', { state: next });
      return sendJson(res, 200, { ok: true, sparkTasks: next.automation.sparkTasks, state: next });
    }

    // ---- AI routes ----
    if (method === 'POST' && pathname === '/api/ai/providers') {
      const entry = requireActiveServices();
      return sendJson(res, 200, entry.ai.saveProvider(await readJsonBody(req)));
    }

    if (method === 'POST' && pathname === '/api/ai/providers/delete') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      return sendJson(res, 200, entry.ai.deleteProvider(body?.name));
    }

    if (method === 'POST' && pathname === '/api/ai/providers/primary') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      return sendJson(res, 200, entry.ai.setPrimaryProvider(body?.name));
    }

    if (method === 'POST' && pathname === '/api/ai/providers/test') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      try {
        return sendJson(res, 200, await entry.ai.test(body?.index));
      } catch (err) {
        return sendJson(res, 200, { ok: false, message: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/ai/fetch-models') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      try {
        return sendJson(res, 200, await entry.ai.fetchModels(body));
      } catch (err) {
        return sendJson(res, 200, { ok: false, message: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/ai/normalize-base-url') {
      const body = await readJsonBody(req);
      try {
        return sendJson(res, 200, { ok: true, baseUrl: normalizeBaseUrl(body?.value) });
      } catch (err) {
        return sendJson(res, 200, { ok: false, message: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/ai/draft') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      return sendJson(res, 200, await entry.ai.draft(body));
    }

    if (method === 'POST' && pathname === '/api/ai/train-learn') {
      const entry = requireActiveServices();
      const payload = await readJsonBody(req);
      const name = String(payload?.name || '').trim();
      if (!name) return sendJson(res, 400, { ok: false, error: '缺少训练对象名称' });

      const before = entry.storage.get();
      if (!(before.contacts || []).some((c) => c.name === name)) {
        const created = normalizeContact({ id: name, name, profile: { relationship: payload?.relationship || '训练对象' } });
        entry.storage.update({ contacts: [...(before.contacts || []), created] });
      }
      if (payload?.incoming) {
        entry.douyin.recordConversationMessage(name, 'contact', String(payload.incoming).slice(0, 300), { id: name, name }, { human: true });
      }
      let learned = false;
      let examplesCount = 0;
      if (payload?.userText) {
        entry.douyin.recordConversationMessage(name, 'me', String(payload.userText).slice(0, 200), { id: name, name }, { human: true });
        const after = entry.storage.get();
        const contacts = [...(after.contacts || [])];
        const idx = contacts.findIndex((c) => c.name === name);
        if (idx >= 0) {
          const profile = { ...(contacts[idx].profile || {}) };
          const examples = (profile.examples || []).filter((item) => item !== payload.userText);
          examples.push(String(payload.userText).trim());
          profile.examples = examples.slice(-12);
          contacts[idx] = { ...contacts[idx], profile };
          entry.storage.update({ contacts });
          examplesCount = profile.examples.length;
        }
        learned = true;
      } else if (payload?.acceptAiText) {
        entry.douyin.recordConversationMessage(name, 'me', String(payload.acceptAiText).slice(0, 200), { id: name, name }, { human: false });
      }
      const after = entry.storage.get();
      const trained = (after.contacts || []).find((c) => c.name === name);
      return sendJson(res, 200, {
        ok: true,
        learned,
        examplesCount,
        styleSummary: trained?.learning?.ownerStyle?.summary || '样本不足',
        historyCount: trained?.learning?.messages?.length || 0,
      });
    }

    if (method === 'GET' && pathname === '/api/ai/skills') {
      return sendJson(res, 200, { ok: true, skills: getActiveStorage().get().aiSkills || [] });
    }

    if (method === 'POST' && pathname === '/api/ai/skills') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      return sendJson(res, 200, entry.ai.saveSkills(body?.skills));
    }

    if (method === 'POST' && pathname === '/api/ai/skills/import') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      return sendJson(res, 200, entry.ai.importSkills(body?.rawText));
    }

    if (method === 'POST' && pathname === '/api/ai/clear-learning') {
      const entry = requireActiveServices();
      const body = await readJsonBody(req);
      const name = String(body?.name || '');
      if (!name) return sendJson(res, 400, { ok: false, error: '缺少联系人名称' });
      const state = entry.storage.get();
      const contacts = (state.contacts || []).map((contact) => {
        if (contact.name !== name || !contact.learning) return contact;
        const next = { ...contact };
        delete next.learning;
        return next;
      });
      entry.storage.update({ contacts });
      return sendJson(res, 200, { ok: true, name });
    }

    return sendJson(res, 404, { ok: false, error: `未知接口: ${method} ${pathname}` });
  }

  function getPort() {
    const addr = httpServer?.address?.();
    return addr && typeof addr === 'object' ? addr.port : config.port;
  }

  async function start() {
    if (started) return { host: config.host, port: getPort() };
    stopping = false;

    if (!skipLock) {
      const lockPath = path.join(config.dataDir, 'daemon.lock');
      acquireInstanceLock(lockPath, { host: config.host, port: config.port });
      lockFilePath = lockPath;
    }

    let index = readAccountIndex();
    if (!index.list.length) {
      const legacyState = path.join(config.dataDir, 'state.json');
      const defaultId = 'default';
      const dir = path.join(accountRoot(), defaultId);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(legacyState) && !fs.existsSync(path.join(dir, 'state.json'))) {
        try {
          fs.copyFileSync(legacyState, path.join(dir, 'state.json'));
        } catch {
          // ignore
        }
      }
      index = { active: defaultId, list: [{ id: defaultId, name: '默认账号' }] };
      writeAccountIndex(index);
    }

    providersStore = new SharedProvidersStore(config.dataDir);
    globalBudgetLedger = new GlobalMonthlyBudgetLedger({
      userDataPath: config.dataDir,
      monthlyBudgetUsd: config.monthlyBudgetUsd,
    });

    for (const item of index.list) {
      startAccountServices(item.id);
    }
    activeAccount = (index.active && services.has(index.active)) ? index.active : (index.list[0]?.id || null);

    runDailyResetAll();
    scheduleMidnightResetTimer();

    httpServer = http.createServer(async (req, res) => {
      try {
        const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
        if (urlObj.pathname.startsWith('/api/')) {
          await handleApi(req, res, urlObj);
          return;
        }
        if ((req.method || 'GET').toUpperCase() === 'GET' && serveStatic(urlObj.pathname, res)) {
          return;
        }
        sendJson(res, 404, { ok: false, error: 'Not Found' });
      } catch (err) {
        const code = Number(err?.statusCode) || 500;
        logger.error('http_error', `请求处理异常: ${err.message}`, { detail: { url: req.url, code } });
        if (!res.headersSent) {
          sendJson(res, code, { ok: false, error: err.message || 'Internal Server Error' });
        }
      }
    });

    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.port, config.host, () => {
        httpServer.removeListener('error', reject);
        resolve();
      });
    });

    sseHeartbeatTimer = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(': heartbeat\n\n');
        } catch {
          sseClients.delete(client);
        }
      }
    }, 25000);
    if (typeof sseHeartbeatTimer.unref === 'function') sseHeartbeatTimer.unref();

    started = true;
    const actualPort = getPort();
    logger.info('daemon_started', `抖音回复助手守护进程已启动 http://${config.host}:${actualPort}`, {
      detail: {
        version,
        host: config.host,
        port: actualPort,
        dataDir: config.dataDir,
        driverMode: config.driverMode,
        driverOffline: config.driverOffline,
        accounts: index.list.map((i) => i.id),
      },
    });
    return { host: config.host, port: actualPort, dataDir: config.dataDir, version };
  }

  async function stop(opts = {}) {
    if (stopping) return;
    stopping = true;
    const stopReason = String(opts?.reason || 'stop');
    logger.info('daemon_stopping', `正在优雅停机：停止定时任务、自动化轮询与驱动… (${stopReason})`, {
      detail: { reason: stopReason },
    });

    if (midnightResetTimer) {
      clearTimeout(midnightResetTimer);
      midnightResetTimer = null;
    }
    if (sseHeartbeatTimer) {
      clearInterval(sseHeartbeatTimer);
      sseHeartbeatTimer = null;
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();

    for (const entry of services.values()) {
      try {
        entry.douyin?.destroy?.();
      } catch {
        // ignore
      }
      try {
        await entry.driver?.close?.();
      } catch {
        // ignore
      }
    }
    services.clear();

    if (httpServer) {
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        if (typeof httpServer.closeAllConnections === 'function') {
          httpServer.closeAllConnections();
        }
      });
      httpServer = null;
    }

    if (lockFilePath) {
      releaseInstanceLock(lockFilePath);
      lockFilePath = '';
    }
    started = false;
    logger.info('daemon_stopped', '守护进程已优雅停机', {
      detail: { reason: stopReason },
    });
  }

  return {
    config,
    version,
    logger,
    auth,
    services,
    getActiveServices,
    getActiveStorage,
    listAccounts,
    getStatusSnapshot,
    handleRiskSignal,
    resumeAccountRisk,
    runDailyResetAll,
    getPort,
    start,
    stop,
  };
}

async function runCli() {
  const cfg = loadConfig();
  if (cfg.dryRun) {
    const distHtml = path.join(cfg.rootDir, 'dist', 'index.html');
    const distJs = path.join(cfg.rootDir, 'dist', 'app.js');
    const bridgeJs = path.join(cfg.rootDir, 'web', 'web-bridge.js');
    const missing = [distHtml, distJs, bridgeJs].filter((f) => !fs.existsSync(f));
    if (missing.length) {
      console.error(`Dry-run check failed: missing files: ${missing.join(', ')}`);
      process.exit(1);
    }
    const version = readPackageVersion(cfg.rootDir);
    console.log(JSON.stringify({ ok: true, dryRun: true, version, host: cfg.host, port: cfg.port, driverMode: cfg.driverMode, dataDir: cfg.dataDir }));
    process.exit(0);
  }

  const daemon = createDaemon();
  let exitReasonLogged = false;
  let shutdownInProgress = false;
  const shutdown = async (sig) => {
    if (shutdownInProgress) return;
    shutdownInProgress = true;
    exitReasonLogged = true;
    daemon.logger.info('signal_received', `收到退出信号 ${sig}`, { detail: { signal: sig } });
    try {
      await daemon.stop({ reason: `signal:${sig}` });
    } catch {
      // ignore stop error on shutdown
    }
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.on(sig, () => shutdown(sig));
    } catch {
      // ignore unsupported platform signals
    }
  }
  process.on('uncaughtException', async (err) => {
    exitReasonLogged = true;
    daemon.logger.error('daemon_crash', `未捕获异常导致退出: ${err?.message || String(err)}`, {
      detail: { kind: 'uncaughtException', error: err?.message || String(err), stack: String(err?.stack || '').slice(0, 1000) },
    });
    try {
      await Promise.race([daemon.stop({ reason: 'uncaughtException' }), new Promise((r) => setTimeout(r, 2000))]);
    } catch {
      // ignore
    }
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    daemon.logger.error('daemon_unhandled_rejection', `未处理 Promise 拒绝: ${msg}`, {
      detail: { kind: 'unhandledRejection', error: msg },
    });
  });
  process.on('exit', (code) => {
    if (!exitReasonLogged) {
      exitReasonLogged = true;
      daemon.logger.warn('daemon_exit', `守护进程退出 (code=${code})`, {
        detail: { code, reason: 'process_exit_without_signal' },
      });
    }
    if (daemon.config?.dataDir) {
      releaseInstanceLock(path.join(daemon.config.dataDir, 'daemon.lock'));
    }
  });

  try {
    const info = await daemon.start();
    console.log(`douyin-reply-assistant daemon listening on http://${info.host}:${info.port} (dataDir=${info.dataDir}, driverMode=${daemon.config.driverMode})`);
  } catch (err) {
    console.error(`Daemon startup failed: ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  runCli();
}

module.exports = { createDaemon, injectWebBridge, applySecurityHeaders };
