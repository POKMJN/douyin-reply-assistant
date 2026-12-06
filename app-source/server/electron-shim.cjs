'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const PREFIX_SRV1 = Buffer.from('srv1:', 'utf8');
const PREFIX_STUB = Buffer.from('stub:', 'utf8');

let activeKey = null;
let activeKeyDir = '';

function deriveKeyFromSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function loadOrCreateMasterKey(dataDir, sessionSecret) {
  if (sessionSecret) {
    return deriveKeyFromSecret(`safeStorage:${sessionSecret}`);
  }
  if (dataDir) {
    const resolved = path.resolve(dataDir);
    const keyPath = path.join(resolved, '.master.key');
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
    fs.mkdirSync(resolved, { recursive: true });
    const rawKey = crypto.randomBytes(32);
    fs.writeFileSync(keyPath, rawKey.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    return rawKey;
  }
  if (!activeKey) {
    activeKey = crypto.randomBytes(32);
  }
  return activeKey;
}

function configureSafeStorage({ dataDir = '', sessionSecret = '' } = {}) {
  const nextDir = dataDir ? path.resolve(dataDir) : '';
  if (nextDir !== activeKeyDir || sessionSecret || !activeKey) {
    activeKeyDir = nextDir;
    activeKey = loadOrCreateMasterKey(nextDir, sessionSecret);
  }
}

function getKey() {
  if (!activeKey) {
    activeKey = crypto.randomBytes(32);
  }
  return activeKey;
}

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString(plainText) {
    const text = String(plainText ?? '');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
    const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([PREFIX_SRV1, iv, tag, enc]);
  },
  decryptString(buf) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
    if (buf.subarray(0, PREFIX_SRV1.length).equals(PREFIX_SRV1)) {
      const payload = buf.subarray(PREFIX_SRV1.length);
      if (payload.length < 28) return '';
      const iv = payload.subarray(0, 12);
      const tag = payload.subarray(12, 28);
      const enc = payload.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    }
    if (buf.subarray(0, PREFIX_STUB.length).equals(PREFIX_STUB)) {
      return buf.subarray(PREFIX_STUB.length).toString('utf8');
    }
    return '';
  },
};

const sessionStub = {
  fromPartition() {
    return {
      clearStorageData: async () => {},
      cookies: {
        get: async () => [],
      },
    };
  },
};

class BrowserWindowStub {
  constructor() {
    this._destroyed = true;
  }
  isDestroyed() {
    return true;
  }
  destroy() {}
}

const electronShim = new Proxy(
  {
    safeStorage,
    session: sessionStub,
    BrowserWindow: BrowserWindowStub,
  },
  {
    get(target, prop) {
      if (prop in target) return target[prop];
      return function ElectronNoopStub() {};
    },
  }
);

function installElectronShim(options = {}) {
  configureSafeStorage(options);
  if (Module.__xushengStubbed) return electronShim;
  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, ...args) {
    if (request === 'electron') return __filename;
    return originalResolve.call(this, request, ...args);
  };
  Module.__xushengStubbed = true;
  return electronShim;
}

module.exports = electronShim;
module.exports.installElectronShim = installElectronShim;
module.exports.configureSafeStorage = configureSafeStorage;
module.exports.safeStorage = safeStorage;
module.exports.session = sessionStub;
module.exports.BrowserWindow = BrowserWindowStub;
