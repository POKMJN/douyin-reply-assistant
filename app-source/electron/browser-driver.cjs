'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const CHAT_URL = 'https://www.douyin.com/chat?isPopup=1';

const EXIT_CODE = Object.freeze({
  OK: 0,
  RISK: 10,
  UNAUTH: 11,
  ANOMALY: 12,
  FAIL: 13,
});

const EDITOR_SELECTOR =
  '[class*="messageEditorimChatEditorContainer"] [contenteditable="true"], [class*="messageEditorimChatEditorContainer"] textarea, [contenteditable="true"][data-placeholder], [class*="chat" i] [contenteditable="true"], [class*="message" i] [contenteditable="true"], textarea[placeholder], [contenteditable="true"]';

const CHAT_MESSAGE_ROW_SELECTOR =
  '[class*="MessageBoxContentrowBox"], [class*="messageMessageBoxcontentBox"], [class*="MessageBoxContentcolumnBox"], [data-e2e*="message-item"], [data-e2e*="messageItem"]';

const CHAT_MESSAGE_MEDIA_SELECTOR =
  '[class*="sticker"], [class*="emoji"], [class*="imageMsg"], [class*="mediaMsg"], [class*="cardMsg"], [class*="ShareAweme" i]';

const CHAT_READY_SELECTOR =
  '[class*="conversationConversationListwrapper"], [class*="messageEditorimChatEditorContainer"]';

const CONVERSATION_TIME_RE =
  /^(?:刚刚|昨天|今天|星期[一二三四五六日天]|\d{1,2}:\d{2}|\d+(?:分钟|小时|天)前|\d{1,2}月\d{1,2}日)$/;

const AUTH_COOKIE_NAMES = Object.freeze([
  'sessionid',
  'sessionid_ss',
  'sid_guard',
  'sid_tt',
  'uid_tt',
  'uid_tt_ss',
  'passport_auth_status',
  'passport_auth_status_ss',
]);

const FIND_SEND_TARGET_JS = `(() => {
  const editorSelector = ${JSON.stringify(EDITOR_SELECTOR)};
  const visible = (node) => {
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return rect.width >= 16 && rect.height >= 16 && rect.bottom > 0 && rect.top < innerHeight && style.visibility !== 'hidden' && style.display !== 'none' && node.getAttribute('aria-disabled') !== 'true' && !node.disabled;
  };
  const center = (node) => {
    const rect = node.getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), rect };
  };
  const editor = document.querySelector(editorSelector);
  const editorRect = editor?.getBoundingClientRect?.();
  const known = [...document.querySelectorAll('.e2e-send-msg-btn, [class*="messageMsgInputpublishBtn"], [class*="send" i], [class*="publish" i], [aria-label*="发送"], [title*="发送"]')].find(visible);
  if (known) return center(known);

  if (editorRect) {
    const candidates = [...document.querySelectorAll('button, [role="button"], [aria-label], [title], svg, div, span')]
      .map((node) => {
        let target = node.closest('button, [role="button"], [aria-label], [title]') || node;
        for (let depth = 0; target && depth < 4 && !visible(target); depth += 1) target = target.parentElement;
        if (!visible(target)) return null;
        const rect = target.getBoundingClientRect();
        const text = [target.innerText, target.getAttribute('aria-label'), target.getAttribute('title'), target.className].join(' ');
        const overlapsEditor = rect.bottom >= editorRect.top - 24 && rect.top <= editorRect.bottom + 24;
        const rightOfEditor = rect.left >= editorRect.left + Math.min(160, editorRect.width * 0.35);
        const inBottomComposer = rect.top >= innerHeight - 140 && rect.right >= innerWidth - 240;
        const looksSend = /(发送|send|publish|submit|arrow|up)/i.test(text);
        if (!overlapsEditor && !inBottomComposer && !looksSend) return null;
        if (/文件|表情|emoji|folder|image|attach|图片|相册/i.test(text)) return null;
        const score = (looksSend ? 60 : 0) + (rightOfEditor ? 30 : 0) + (inBottomComposer ? 30 : 0) + rect.right / 100;
        return { target, rect, score };
      })
      .filter(Boolean)
      .sort((left, right) => right.score - left.score || right.rect.right - left.rect.right);
    if (candidates[0]) return center(candidates[0].target);

    return { x: Math.round(Math.min(innerWidth - 36, Math.max(editorRect.right + 36, innerWidth - 64))), y: Math.round(editorRect.top + editorRect.height / 2), fallback: 'editor-right-coordinate' };
  }

  return null;
})()`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeEditorText(text) {
  return String(text || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
}

function isJunkContactName(value) {
  const s = String(value || '').trim();
  return !s || /^\d+$/.test(s);
}

function pickLatestChatMessageRole(candidates, { editorRect, innerWidth = 0 } = {}) {
  const divider = editorRect ? editorRect.left + editorRect.width / 2 : innerWidth * 0.65;
  const rows = (Array.isArray(candidates) ? candidates : [])
    .filter((item) => item && item.withinMessageRow === true && item.rect && item.rect.width > 0 && item.rect.height > 0)
    .sort((left, right) => right.rect.top - left.rect.top);
  if (!rows.length) return null;
  const last = rows[0];
  if (last.me === true) return 'me';
  if (last.them === true) return 'contact';
  if (last.isRightAligned === true) return 'me';
  if (last.isLeftAligned === true) return 'contact';
  if (typeof last.distRight === 'number' && typeof last.distLeft === 'number') {
    if (last.distRight + 30 < last.distLeft) return 'me';
    if (last.distLeft + 30 < last.distRight) return 'contact';
  }
  if (last.avatarRect && last.avatarRect.width > 0) {
    if (typeof last.avatarDistRight === 'number' && typeof last.avatarDistLeft === 'number') {
      if (last.avatarDistRight + 30 < last.avatarDistLeft) return 'me';
      if (last.avatarDistLeft + 30 < last.avatarDistRight) return 'contact';
    }
    return last.avatarRect.left + last.avatarRect.width / 2 > divider ? 'me' : 'contact';
  }
  return last.rect.left + last.rect.width / 2 > divider ? 'me' : 'contact';
}

function extractConversationPreview(lines, explicitPreview = '', explicitStreak = '') {
  const preview = String(explicitPreview || '').replace(/\s+/g, ' ').trim();
  if (preview) return preview.slice(0, 180);

  const normalized = (Array.isArray(lines) ? lines : [])
    .map((value) => String(value || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const streak = String(explicitStreak || '').trim();
  const metadataNumberIndex = normalized.findIndex((value, index) => index > 0 && index <= 2 && /^\d{1,4}$/.test(value));
  return normalized
    .filter((value, index) => {
      if (index === 0 || value === streak || index === metadataNumberIndex) return false;
      return !/^(?:刚刚|昨天|今天|星期[一二三四五六日天]|\d{1,2}:\d{2}|\d+(?:分钟|小时|天)前|已读|未读)$/.test(value);
    })
    .join(' ')
    .slice(0, 180);
}

function extractConversationTimeLabel(lines, explicitTime = '') {
  const explicit = String(explicitTime || '').replace(/\s+/g, ' ').trim();
  if (explicit && CONVERSATION_TIME_RE.test(explicit)) return explicit;
  return (
    (Array.isArray(lines) ? lines : [])
      .map((value) => String(value || '').replace(/\s+/g, ' ').trim())
      .find((value, index) => index > 0 && CONVERSATION_TIME_RE.test(value)) || ''
  );
}

function extractStreakCount(explicitStreak = '', lines = []) {
  const explicit = String(explicitStreak || '').match(/\d+/);
  if (explicit) return Number(explicit[0]);
  const labelled = (Array.isArray(lines) ? lines : []).find((value) => /火花|连续\s*\d+\s*天|^\d+\s*天$/.test(String(value)));
  return Number((String(labelled || '').match(/\d+/) || [0])[0]);
}

function sanitizeCookiesForContext(rawCookies) {
  if (!Array.isArray(rawCookies)) return [];
  return rawCookies
    .filter((c) => c && c.name && c.domain)
    .map((c) => {
      const item = {
        name: String(c.name),
        value: String(c.value ?? ''),
        domain: String(c.domain),
        path: String(c.path || '/'),
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
        sameSite: c.sameSite || 'Lax',
      };
      if (typeof c.expires === 'number' && c.expires > 0) {
        item.expires = c.expires;
      }
      return item;
    });
}

function clampBoxToViewport(rect, viewport) {
  const vw = Math.max(1, Number(viewport?.width) || 1280);
  const vh = Math.max(1, Number(viewport?.height) || 800);
  const x = Math.max(0, Math.min(vw - 1, Math.floor(Number(rect?.x) || 0)));
  const y = Math.max(0, Math.min(vh - 1, Math.floor(Number(rect?.y) || 0)));
  const right = Math.min(vw, Math.ceil((Number(rect?.x) || 0) + (Number(rect?.width) || 1)));
  const bottom = Math.min(vh, Math.ceil((Number(rect?.y) || 0) + (Number(rect?.height) || 1)));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

function extractAwemeIdFromUrl(url) {
  const raw = String(url || '');
  return (
    raw.match(/(?:modal_id=|\/(?:video|note)\/)(\d+)/)?.[1] ||
    raw.match(/\d{15,22}/)?.[0] ||
    ''
  );
}

/**
 * Parse a Douyin comment/list JSON payload into normalized comment items.
 * @param {object|null|undefined} payload
 * @param {number} [limit=50]
 * @returns {{ totalLen: number, items: Array<{ nickname: string, text: string, diggCount?: number, digg_count: number, authorId?: string, isTop: boolean, isAuthor: boolean, isAuthorDigged: boolean }>, comments: string[], structuredComments: Array<object> }}
 */
function parseCommentListPayload(payload, limit = 50) {
  const maxItems = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
  if (!payload || !Array.isArray(payload.comments)) {
    return { totalLen: 0, items: [], comments: [], structuredComments: [] };
  }
  const items = [];
  const comments = [];
  const structuredComments = [];
  for (const c of payload.comments) {
    if (!c) continue;
    const text = String(c.text || c.comment_text || c.content || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const nickname = String(c.user?.nickname || c.user?.unique_id || '').trim() || '(unknown)';
    const rawDigg = c.digg_count ?? c.diggCount;
    const hasDigg = rawDigg !== undefined && rawDigg !== null && Number.isFinite(Number(rawDigg));
    const diggCount = hasDigg ? Math.max(0, Math.floor(Number(rawDigg))) : 0;
    const authorId = String(c.user?.sec_uid || c.user?.uid || c.sec_uid || c.user_id || '').trim();
    const labelText = String(
      c.label_text ||
        (Array.isArray(c.label_list) ? c.label_list.map((l) => l?.text || l?.label_text || '').join(' ') : '') ||
        ''
    );
    const isTop = Boolean(c.stick_label || c.is_top || c.top);
    const isAuthor = Boolean(c.is_author || c.author_reply || /作者/.test(labelText));
    const isAuthorDigged = Boolean(c.is_author_digged || c.author_digged);
    const trimmed = text.slice(0, 180);
    items.push({
      nickname,
      text: trimmed,
      diggCount,
      digg_count: diggCount,
      ...(authorId ? { authorId } : {}),
      isTop,
      isAuthor,
      isAuthorDigged,
    });
    if (!comments.includes(trimmed)) {
      comments.push(trimmed);
      structuredComments.push({
        nickname,
        text: trimmed,
        ...(hasDigg ? { diggCount } : {}),
        ...(authorId ? { authorId } : {}),
        isTop,
        isAuthor,
        isAuthorDigged,
      });
    }
    if (comments.length >= maxItems) break;
  }
  return {
    totalLen: payload.comments.length,
    items,
    comments,
    structuredComments,
  };
}

/**
 * Decode an image file via ffmpeg to raw rgb24 and compute luminance statistics.
 * Never uses browser canvas getImageData (blocked on cross-origin media).
 * @param {string} ffmpegPath
 * @param {string} filePath
 * @returns {{ ok: boolean, bytes?: number, pixelCount?: number, meanLuma?: number, stdev?: number, variance?: number, nonBlack?: boolean, error?: string }}
 */
function computeImageLumaStats(ffmpegPath, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'file_missing' };
  }
  const bytes = fs.statSync(filePath).size;
  if (!ffmpegPath) {
    return { ok: false, bytes, error: 'ffmpeg_missing_for_decode' };
  }
  try {
    const rawRgb = execFileSync(
      ffmpegPath,
      ['-v', 'error', '-i', filePath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true }
    );
    const pixelCount = Math.floor(rawRgb.length / 3);
    if (pixelCount <= 0) {
      return { ok: false, bytes, error: 'decoded_zero_pixels' };
    }
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < pixelCount * 3; i += 3) {
      const lum = 0.299 * rawRgb[i] + 0.587 * rawRgb[i + 1] + 0.114 * rawRgb[i + 2];
      sum += lum;
      sumSq += lum * lum;
    }
    const mean = sum / pixelCount;
    const variance = Math.max(0, sumSq / pixelCount - mean * mean);
    const stdev = Math.sqrt(variance);
    return {
      ok: true,
      bytes,
      pixelCount,
      meanLuma: Number(mean.toFixed(2)),
      stdev: Number(stdev.toFixed(2)),
      variance: Number(variance.toFixed(2)),
      nonBlack: mean > 8 && variance > 5,
    };
  } catch (err) {
    return { ok: false, bytes, error: err.message };
  }
}

/**
 * @typedef {object} ConversationItem
 * @property {string} id
 * @property {string} name
 * @property {string} [avatar]
 * @property {number} [fire]
 * @property {string} preview
 * @property {string} [messageKey]
 * @property {boolean} unread
 * @property {string} [unreadLabel]
 * @property {number} [unreadCount]
 * @property {boolean|null} [fromMe]
 * @property {string} [sentAtLabel]
 */

/**
 * @typedef {object} ChatMessageItem
 * @property {'me'|'contact'} role
 * @property {string} text
 */

/**
 * @typedef {object} RiskSignal
 * @property {'risk'|'unauth'|'anomaly'} kind
 * @property {number} [exitCode]
 * @property {string} reason
 * @property {string} [url]
 * @property {'chat'|'work'} [surface]
 * @property {object} [detail]
 */

/**
 * @typedef {object} WorkFrameStat
 * @property {'screenshot'|'ffmpeg'} method
 * @property {string} [file]
 * @property {number} targetTimeSec
 * @property {number|null} [actualTimeSec]
 * @property {object|null} [clip]
 * @property {number} bytes
 * @property {number|null} meanLuma
 * @property {number|null} stdev
 * @property {number|null} variance
 * @property {boolean} nonBlack
 * @property {string|null} error
 */

/**
 * @typedef {object} WorkFramesResult
 * @property {boolean} ok
 * @property {boolean} path1Passed
 * @property {boolean} path2Passed
 * @property {string[]} frames - Base64 data URLs of extracted non-black frames
 * @property {string[]} labels
 * @property {number} decoded
 * @property {number} durationSec
 * @property {WorkFrameStat[]} path1Frames
 * @property {WorkFrameStat[]} path2Frames
 * @property {string[]} [albumDataUrls]
 * @property {string[]} [albumLabels]
 * @property {number} [albumCount]
 */

/**
 * @typedef {object} WorkCommentsResult
 * @property {boolean} ok
 * @property {string} title
 * @property {string} description
 * @property {string} author
 * @property {string} source
 * @property {string} methodUsed
 * @property {string[]} comments
 * @property {Array<object>} structuredComments
 * @property {string[]} apiComments
 * @property {Array<object>} apiStructuredComments
 * @property {string[]} domComments
 * @property {Array<object>} domStructuredComments
 * @property {number} networkResponsesCount
 * @property {string} [error]
 */

/**
 * Abstract browser automation driver interface.
 *
 * Strictly scoped to two surfaces:
 * 1) Chat surface (Douyin private messaging page)
 * 2) Direct work-link surface (a specific work URL provided by the caller)
 *
 * Never exposes feed/browsing primitives.
 */
class BrowserDriver {
  /**
   * @param {object} [options]
   */
  constructor(options = {}) {
    this.options = options;
    this._riskListeners = new Set();
  }

  /**
   * Initialize and open the underlying browser context / runtime.
   * @param {object} [options]
   * @returns {Promise<{ ok: boolean, [key: string]: any }>}
   */
  async open(_options = {}) {
    throw new Error('BrowserDriver.open() not implemented');
  }

  /**
   * Close all pages/windows/contexts managed by this driver and release resources.
   * @returns {Promise<void>}
   */
  async close() {
    throw new Error('BrowserDriver.close() not implemented');
  }

  /**
   * Open or focus the Douyin chat surface and optionally wait until chat UI is ready.
   * @param {{ url?: string, show?: boolean, focus?: boolean, waitReady?: boolean, timeout?: number }} [options]
   * @returns {Promise<{ ok: boolean, url?: string, ready?: boolean }>}
   */
  async openChatPage(_options = {}) {
    throw new Error('BrowserDriver.openChatPage() not implemented');
  }

  /**
   * Scrape visible conversation list entries from the chat surface.
   * @param {{ lightweight?: boolean }} [options]
   * @returns {Promise<ConversationItem[]>}
   */
  async listConversations(_options = {}) {
    throw new Error('BrowserDriver.listConversations() not implemented');
  }

  /**
   * Select and activate the conversation matching `name`, verifying target match and editor readiness.
   * @param {string} name
   * @param {{ timeout?: number }} [options]
   * @returns {Promise<{ ok: boolean, activeName?: string, headerText?: string }>}
   */
  async openConversation(_name, _options = {}) {
    throw new Error('BrowserDriver.openConversation() not implemented');
  }

  /**
   * Read visible messages in the currently active chat conversation.
   * @param {{ maxCount?: number, limit?: number }} [options]
   * @returns {Promise<ChatMessageItem[]>}
   */
  async readMessages(_options = {}) {
    throw new Error('BrowserDriver.readMessages() not implemented');
  }

  /**
   * Wait for the chat message editor to become available and focus it.
   * @param {{ timeout?: number, selectAll?: boolean, checkOnly?: boolean }} [options]
   * @returns {Promise<{ ok: boolean, tag?: string, disabled?: boolean, placeholder?: string }>}
   */
  async focusEditor(_options = {}) {
    throw new Error('BrowserDriver.focusEditor() not implemented');
  }

  /**
   * Insert text into the currently focused chat message editor.
   * @param {string} text
   * @param {{ allowedDrafts?: string[] }} [options]
   * @returns {Promise<{ ok: boolean, occupied?: boolean, current?: string }>}
   */
  async insertText(_text, _options = {}) {
    throw new Error('BrowserDriver.insertText() not implemented');
  }

  /**
   * Trigger send on the chat surface and wait for send confirmation (editor cleared).
   * @param {{ expectedText?: string, timeout?: number }} [options]
   * @returns {Promise<{ ok: boolean }>}
   */
  async clickSend(_options = {}) {
    throw new Error('BrowserDriver.clickSend() not implemented');
  }

  /**
   * Capture a screenshot of the chat page (full page or clipped region).
   * @param {{ clip?: { x: number, y: number, width: number, height: number }, path?: string, fullPage?: boolean, encoding?: 'buffer'|'dataUrl', maxWidth?: number, maxHeight?: number, quality?: number }} [options]
   * @returns {Promise<Buffer|string|null>}
   */
  async captureChatPage(_options = {}) {
    throw new Error('BrowserDriver.captureChatPage() not implemented');
  }

  /**
   * Open a caller-provided direct work URL (video or note page, or local fixture URL) in an isolated work page.
   * Must never navigate to feed pages.
   * @param {string} url
   * @param {{ waitMs?: number, timeout?: number }} [options]
   * @returns {Promise<{ ok: boolean, url: string, awemeId?: string, isNotePage?: boolean, redirectMismatch?: boolean }>}
   */
  async openWorkPage(_url, _options = {}) {
    throw new Error('BrowserDriver.openWorkPage() not implemented');
  }

  /**
   * Extract video frames (via screenshot clip path and/or stream download + ffmpeg path) or album images
   * from the currently open direct work page. Never uses canvas getImageData.
   * @param {{ maxFrames?: number, ratios?: number[], awemeId?: string, outputDir?: string, ffmpegPath?: string }} [options]
   * @returns {Promise<WorkFramesResult>}
   */
  async captureWorkFrames(_options = {}) {
    throw new Error('BrowserDriver.captureWorkFrames() not implemented');
  }

  /**
   * Read comments and metadata from the currently open direct work page using both
   * network comment/list interception and DOM comment panel parsing.
   * @param {{ limit?: number, scrolls?: number, waitMs?: number, scrollDelayMs?: number }} [options]
   * @returns {Promise<WorkCommentsResult>}
   */
  async readWorkComments(_options = {}) {
    throw new Error('BrowserDriver.readWorkComments() not implemented');
  }

  /**
   * Execute a JavaScript snippet/function inside the target page context ('chat' or 'work').
   * @param {string|Function} script
   * @param {{ target?: 'chat'|'work', arg?: any, timeoutMs?: number }} [options]
   * @returns {Promise<any>}
   */
  async injectScript(_script, _options = {}) {
    throw new Error('BrowserDriver.injectScript() not implemented');
  }

  /**
   * Resolve HTTP request headers (User-Agent, Referer, Cookie) for downloading media associated with `url`.
   * @param {string} url
   * @returns {Promise<Record<string, string>>}
   */
  async getRequestHeaders(_url) {
    throw new Error('BrowserDriver.getRequestHeaders() not implemented');
  }

  /**
   * Register a callback invoked when a risk/captcha/unauth/anomaly signal is observed.
   * Detection only: drivers must only report signals and never attempt to solve or bypass challenges.
   * @param {(signal: RiskSignal) => void} callback
   * @returns {() => void} Unsubscribe function
   */
  onRiskSignal(callback) {
    if (typeof callback !== 'function') return () => {};
    this._riskListeners.add(callback);
    return () => this._riskListeners.delete(callback);
  }

  /**
   * Emit a risk signal to all registered listeners.
   * @param {RiskSignal} signal
   * @protected
   */
  emitRiskSignal(signal) {
    for (const listener of this._riskListeners) {
      try {
        listener(signal);
      } catch {
        // listener errors must not break driver flow
      }
    }
  }
}

module.exports = {
  CHAT_URL,
  EXIT_CODE,
  EDITOR_SELECTOR,
  CHAT_MESSAGE_ROW_SELECTOR,
  CHAT_MESSAGE_MEDIA_SELECTOR,
  CHAT_READY_SELECTOR,
  CONVERSATION_TIME_RE,
  AUTH_COOKIE_NAMES,
  FIND_SEND_TARGET_JS,
  sleep,
  normalizeEditorText,
  isJunkContactName,
  pickLatestChatMessageRole,
  extractConversationPreview,
  extractConversationTimeLabel,
  extractStreakCount,
  sanitizeCookiesForContext,
  clampBoxToViewport,
  extractAwemeIdFromUrl,
  parseCommentListPayload,
  computeImageLumaStats,
  BrowserDriver,
};
