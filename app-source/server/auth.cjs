'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SESSION_COOKIE_NAME = 'dra_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

function hashPassword(password, saltHex = '') {
  const pwd = String(password || '');
  if (!pwd) throw new Error('口令不能为空');
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const derived = crypto.scryptSync(pwd, salt, 64);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyPassword(password, storedHash) {
  const pwd = String(password || '');
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !pwd) return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (salt.length < 8 || expected.length !== 64) return false;
    const actual = crypto.scryptSync(pwd, salt, 64);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function signSessionCookie(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', String(secret)).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySessionCookie(token, secret, nowMs = Date.now()) {
  const raw = String(token || '');
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot >= raw.length - 1 || !secret) return null;
  const data = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', String(secret)).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Number.isFinite(Number(parsed.exp)) || Number(parsed.exp) <= nowMs) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  const raw = String(cookieHeader || '');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function timingSafeTextEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || ''), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b || ''), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function normalizeClientIp(req) {
  const raw = String(req?.socket?.remoteAddress || '127.0.0.1');
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

class AuthManager {
  constructor({ dataDir, adminPassword = '', adminPasswordHash = '', sessionSecret = '', adminToken = '', nowFn = Date.now, logger = null } = {}) {
    this.dataDir = dataDir ? path.resolve(dataDir) : '';
    this.nowFn = typeof nowFn === 'function' ? nowFn : Date.now;
    this.logger = logger;
    this.adminToken = String(adminToken || '').trim();
    this.loginAttempts = new Map();

    this.sessionSecret = this._resolveSessionSecret(sessionSecret);
    this.passwordHash = this._resolvePasswordHash({ adminPassword, adminPasswordHash });
  }

  _resolveSessionSecret(explicitSecret) {
    if (explicitSecret) return String(explicitSecret);
    if (this.dataDir) {
      const secFile = path.join(this.dataDir, '.session-secret');
      if (fs.existsSync(secFile)) {
        const stored = fs.readFileSync(secFile, 'utf8').trim();
        if (stored.length >= 32) return stored;
      }
      fs.mkdirSync(this.dataDir, { recursive: true });
      const generated = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(secFile, generated, { encoding: 'utf8', mode: 0o600 });
      return generated;
    }
    return crypto.randomBytes(32).toString('hex');
  }

  _resolvePasswordHash({ adminPassword, adminPasswordHash }) {
    if (adminPasswordHash) {
      return String(adminPasswordHash).trim();
    }
    if (adminPassword) {
      const hashed = hashPassword(adminPassword);
      if (this.dataDir) {
        const authPath = path.join(this.dataDir, 'auth.json');
        if (!fs.existsSync(authPath)) {
          fs.mkdirSync(this.dataDir, { recursive: true });
          const tmpPath = `${authPath}.tmp`;
          fs.writeFileSync(tmpPath, JSON.stringify({ adminPasswordHash: hashed, createdAt: new Date(this.nowFn()).toISOString() }, null, 2), { encoding: 'utf8', mode: 0o600 });
          fs.renameSync(tmpPath, authPath);
        }
      }
      return hashed;
    }
    if (this.dataDir) {
      const authPath = path.join(this.dataDir, 'auth.json');
      if (fs.existsSync(authPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
          if (parsed?.adminPasswordHash) return String(parsed.adminPasswordHash).trim();
        } catch {
          // ignore malformed auth.json
        }
      }
    }
    return '';
  }

  hasConfiguredPassword() {
    return Boolean(this.passwordHash);
  }

  login(password, ipRaw = '127.0.0.1') {
    const ip = String(ipRaw || '127.0.0.1');
    const now = this.nowFn();
    const record = this.loginAttempts.get(ip) || { failures: 0, lockedUntil: 0 };

    if (record.lockedUntil > now) {
      const retryAfterSec = Math.max(1, Math.ceil((record.lockedUntil - now) / 1000));
      this.logger?.warn('auth_locked', `IP ${ip} 处于登录锁定期间，拒绝请求`, { detail: { ip, retryAfterSec } });
      return { ok: false, status: 429, error: `登录失败次数过多，请 ${Math.ceil(retryAfterSec / 60)} 分钟后再试`, retryAfterSec };
    }

    if (!this.passwordHash) {
      return { ok: false, status: 401, error: '未配置管理员口令（请设置 DOUYIN_ADMIN_PASSWORD 或 DOUYIN_ADMIN_PASSWORD_HASH）' };
    }

    if (!verifyPassword(password, this.passwordHash)) {
      const failures = (record.lockedUntil > 0 && record.lockedUntil <= now ? 0 : record.failures) + 1;
      const lockedUntil = failures >= MAX_LOGIN_FAILURES ? now + LOCKOUT_MS : 0;
      this.loginAttempts.set(ip, { failures, lockedUntil });
      this.logger?.warn('auth_failed', `管理员登录口令错误（IP ${ip}，第 ${failures} 次）`, { detail: { ip, failures, locked: Boolean(lockedUntil) } });
      if (lockedUntil) {
        return { ok: false, status: 429, error: '连续失败 5 次，已锁定 15 分钟', retryAfterSec: Math.ceil(LOCKOUT_MS / 1000) };
      }
      return { ok: false, status: 401, error: '口令错误' };
    }

    this.loginAttempts.delete(ip);
    const token = signSessionCookie(
      { iat: now, exp: now + SESSION_TTL_MS, jti: crypto.randomBytes(12).toString('hex') },
      this.sessionSecret
    );
    const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
    this.logger?.info('auth_login_ok', `管理员登录成功（IP ${ip}）`, { detail: { ip } });
    return { ok: true, status: 200, cookie, expiresAt: new Date(now + SESSION_TTL_MS).toISOString() };
  }

  buildLogoutCookie() {
    return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }

  authenticateRequest(req) {
    const authHeader = String(req?.headers?.authorization || '');
    if (authHeader) {
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (!match || !this.adminToken) {
        return { ok: false, method: 'bearer' };
      }
      const provided = match[1].trim();
      if (provided && timingSafeTextEqual(provided, this.adminToken)) {
        return { ok: true, method: 'bearer' };
      }
      return { ok: false, method: 'bearer' };
    }

    const cookies = parseCookies(req?.headers?.cookie || '');
    const rawCookie = cookies[SESSION_COOKIE_NAME];
    if (!rawCookie) return { ok: false, method: 'none' };
    const session = verifySessionCookie(rawCookie, this.sessionSecret, this.nowFn());
    if (!session) return { ok: false, method: 'cookie' };
    return { ok: true, method: 'cookie', session };
  }
}

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  MAX_LOGIN_FAILURES,
  LOCKOUT_MS,
  hashPassword,
  verifyPassword,
  signSessionCookie,
  verifySessionCookie,
  parseCookies,
  normalizeClientIp,
  AuthManager,
};
