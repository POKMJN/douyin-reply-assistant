'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SENSITIVE_KEYS = new Set([
  'password',
  'adminpassword',
  'adminpasswordhash',
  'apikey',
  'keycipher',
  'sessionsecret',
  'admintoken',
  'authorization',
  'cookie',
  'set-cookie',
  'token',
  'secret',
]);

function redactValue(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(String(k).toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * Structured NDJSON logger writing to <dataDir>/logs/daemon.log with an in-memory ring buffer.
 */
class DaemonLogger {
  constructor({ logFilePath, maxMemoryEntries = 500, onLog = null } = {}) {
    this.logFilePath = logFilePath ? path.resolve(logFilePath) : '';
    this.maxMemoryEntries = Math.max(50, Number(maxMemoryEntries) || 500);
    this.onLog = typeof onLog === 'function' ? onLog : null;
    this.ring = [];
    if (this.logFilePath) {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
    }
  }

  log(level, event, message, { accountId = '', detail = null } = {}) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ts: new Date().toISOString(),
      level: String(level || 'info'),
      event: String(event || 'daemon'),
      accountId: String(accountId || ''),
      message: String(message || ''),
      ...(detail !== null && detail !== undefined ? { detail: redactValue(detail) } : {}),
    };
    this.ring.unshift(entry);
    if (this.ring.length > this.maxMemoryEntries) {
      this.ring.length = this.maxMemoryEntries;
    }
    if (this.logFilePath) {
      try {
        fs.appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        // Disk write failure must not crash daemon loop
      }
    }
    if (this.onLog) {
      try {
        this.onLog(entry);
      } catch {
        // Listener error ignored
      }
    }
    return entry;
  }

  info(event, message, opts) {
    return this.log('info', event, message, opts);
  }

  warn(event, message, opts) {
    return this.log('warn', event, message, opts);
  }

  error(event, message, opts) {
    return this.log('error', event, message, opts);
  }

  getRecent(limit = 100) {
    const cap = Math.max(1, Math.min(this.maxMemoryEntries, Number(limit) || 100));
    return this.ring.slice(0, cap);
  }
}

module.exports = { DaemonLogger, redactValue };
