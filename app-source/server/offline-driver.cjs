'use strict';

const { BrowserDriver } = require('../electron/browser-driver.cjs');

/**
 * Offline/fixture BrowserDriver used when DOUYIN_DRIVER_OFFLINE=1.
 * Never launches a real browser and never connects to douyin.com.
 */
class OfflineBrowserDriver extends BrowserDriver {
  constructor(options = {}) {
    super(options);
    this.kind = 'offline-stub';
    this.driverMode = options.driverMode || 'headed';
    this.headless = Boolean(options.headless);
    this.opened = false;
    this.connected = Boolean(options.connected);
    this.conversations = Array.isArray(options.conversations) ? options.conversations : [];
    this.messagesByContact = options.messagesByContact || {};
    this.sentMessages = [];
  }

  async open() {
    this.opened = true;
    return { ok: true, offline: true, driverMode: this.driverMode, headless: this.headless };
  }

  async close() {
    this.opened = false;
  }

  async openChatPage() {
    return { ok: this.connected, offline: true, ready: this.connected };
  }

  async listConversations() {
    return structuredClone(this.conversations);
  }

  async openConversation(name) {
    this.activeConversation = String(name || '');
    return { ok: true, activeName: this.activeConversation, headerText: this.activeConversation };
  }

  async readMessages() {
    return structuredClone(this.messagesByContact[this.activeConversation] || []);
  }

  async focusEditor() {
    return { ok: true, tag: 'DIV', disabled: false };
  }

  async insertText(text) {
    this._draftText = String(text || '');
    return { ok: true, current: this._draftText };
  }

  async clickSend() {
    this.sentMessages.push({
      name: this.activeConversation || '',
      text: this._draftText || '',
      at: new Date().toISOString(),
    });
    this._draftText = '';
    return { ok: true };
  }

  async captureChatPage() {
    return null;
  }

  async openWorkPage(url) {
    return { ok: false, offline: true, url: String(url || '') };
  }

  async captureWorkFrames() {
    return { ok: false, path1Passed: false, path2Passed: false, frames: [], labels: [], decoded: 0, durationSec: 0, path1Frames: [], path2Frames: [] };
  }

  async readWorkComments() {
    return { ok: false, title: '', description: '', author: '', source: '', methodUsed: 'offline', comments: [], structuredComments: [], apiComments: [], apiStructuredComments: [], domComments: [], domStructuredComments: [], networkResponsesCount: 0 };
  }

  async injectScript(script) {
    const s = String(script || '');
    if (s.includes('isTargetMatch')) {
      return { isTargetMatch: true, activeName: this.activeConversation || '', headerText: this.activeConversation || '' };
    }
    return false;
  }

  async getRequestHeaders() {
    return { Cookie: this.connected ? 'sessionid=offline_fixture' : '' };
  }
}

module.exports = { OfflineBrowserDriver };
