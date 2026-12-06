'use strict';

// Test-only preload for daemon E2E:
// 1) Enforces zero outbound non-loopback network connections (blocks any non-127.0.0.1/localhost request).
// 2) Wires OfflineBrowserDriver to a fixture mailbox/sent-log JSON under DOUYIN_DATA_DIR so the E2E test
//    can inject simulated incoming messages into the child process and inspect mock-driver send records.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

process.env.AISA_MIN_PROVIDER_GAP_MS = '0';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1']);

function assertLoopbackHost(host, label) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!h || LOOPBACK_HOSTS.has(h)) return;
  throw new Error(`BLOCKED-EXTERNAL-NETWORK (${label}): ${h}`);
}

const origNetConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = args[0];
  if (first && typeof first === 'object' && first.host) {
    assertLoopbackHost(first.host, 'net.connect');
  } else if (typeof args[0] === 'number' && typeof args[1] === 'string') {
    assertLoopbackHost(args[1], 'net.connect');
  }
  return origNetConnect.apply(this, args);
};

const origHttpRequest = http.request;
http.request = function (urlOrOpts, ...rest) {
  if (typeof urlOrOpts === 'string' || urlOrOpts instanceof URL) {
    assertLoopbackHost(new URL(String(urlOrOpts)).hostname, 'http.request');
  } else if (urlOrOpts && typeof urlOrOpts === 'object') {
    assertLoopbackHost(urlOrOpts.hostname || urlOrOpts.host?.split(':')[0] || '127.0.0.1', 'http.request');
  }
  return origHttpRequest.call(this, urlOrOpts, ...rest);
};

const origHttpsRequest = https.request;
https.request = function (urlOrOpts, ...rest) {
  if (typeof urlOrOpts === 'string' || urlOrOpts instanceof URL) {
    assertLoopbackHost(new URL(String(urlOrOpts)).hostname, 'https.request');
  } else if (urlOrOpts && typeof urlOrOpts === 'object') {
    assertLoopbackHost(urlOrOpts.hostname || urlOrOpts.host?.split(':')[0], 'https.request');
  }
  return origHttpsRequest.call(this, urlOrOpts, ...rest);
};

if (typeof globalThis.fetch === 'function') {
  const origFetch = globalThis.fetch;
  globalThis.fetch = function (input, init) {
    const raw = typeof input === 'string' ? input : input?.url;
    if (raw) assertLoopbackHost(new URL(raw).hostname, 'fetch');
    return origFetch.call(this, input, init);
  };
}

const { OfflineBrowserDriver } = require('../../server/offline-driver.cjs');

function getMailboxPath() {
  const dataDir = process.env.DOUYIN_DATA_DIR || path.resolve(__dirname, '..', '..', 'server-data');
  return path.join(dataDir, 'mock-driver-mailbox.json');
}

function getSentPath() {
  const dataDir = process.env.DOUYIN_DATA_DIR || path.resolve(__dirname, '..', '..', 'server-data');
  return path.join(dataDir, 'mock-driver-sent.json');
}

function readMailbox() {
  try {
    return JSON.parse(fs.readFileSync(getMailboxPath(), 'utf8'));
  } catch {
    return { connected: true, conversations: [], messagesByContact: {} };
  }
}

OfflineBrowserDriver.prototype.getRequestHeaders = async function () {
  const box = readMailbox();
  return { Cookie: box.connected === false ? '' : 'sessionid=mock_e2e_cookie' };
};

OfflineBrowserDriver.prototype.openChatPage = async function () {
  const box = readMailbox();
  const ok = box.connected !== false;
  return { ok, offline: true, ready: ok };
};

OfflineBrowserDriver.prototype.listConversations = async function () {
  const box = readMailbox();
  return Array.isArray(box.conversations) ? box.conversations : [];
};

OfflineBrowserDriver.prototype.openConversation = async function (name) {
  this.activeConversation = String(name || '');
  return { ok: true, activeName: this.activeConversation, headerText: this.activeConversation };
};

OfflineBrowserDriver.prototype.readMessages = async function () {
  const box = readMailbox();
  return (box.messagesByContact && box.messagesByContact[this.activeConversation]) || [];
};

OfflineBrowserDriver.prototype.insertText = async function (text) {
  this._draftText = String(text || '');
  return { ok: true, current: this._draftText };
};

OfflineBrowserDriver.prototype.clickSend = async function () {
  const sentPath = getSentPath();
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(sentPath, 'utf8'));
  } catch {
    list = [];
  }
  list.push({
    name: this.activeConversation || '',
    text: this._draftText || '',
    at: new Date().toISOString(),
  });
  fs.writeFileSync(sentPath, JSON.stringify(list, null, 2), 'utf8');
  this._draftText = '';
  return { ok: true };
};

OfflineBrowserDriver.prototype.injectScript = async function (script) {
  const s = String(script || '');
  if (s.includes('isTargetMatch')) {
    return { isTargetMatch: true, activeName: this.activeConversation || '', headerText: this.activeConversation || '' };
  }
  if (s.includes('pickLatestChatMessageRole') || s.includes('withinMessageRow')) {
    return 'contact';
  }
  return false;
};
