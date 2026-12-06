'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BrowserWindow, session } = require('electron');
const {
  CHAT_URL,
  EDITOR_SELECTOR,
  CHAT_READY_SELECTOR,
  CONVERSATION_TIME_RE,
  FIND_SEND_TARGET_JS,
  sleep,
  normalizeEditorText,
  extractConversationPreview,
  extractConversationTimeLabel,
  extractStreakCount,
  extractAwemeIdFromUrl,
  parseCommentListPayload,
  BrowserDriver,
} = require('./browser-driver.cjs');

async function safeExec(win, script, timeoutMs = 3000, fallback = null) {
  if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) return fallback;
  let timer;
  try {
    const promise = win.webContents.executeJavaScript(script);
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
    });
    return await Promise.race([promise, timeoutPromise]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

function buildScriptSource(script, arg) {
  if (typeof script === 'function') {
    const fnSrc = script.toString();
    return arg === undefined ? `(${fnSrc})()` : `(${fnSrc})(${JSON.stringify(arg)})`;
  }
  return String(script || '');
}

/**
 * Thin Electron BrowserWindow / session / sendInputEvent adapter implementing BrowserDriver.
 * Preserves existing desktop behavior without altering Electron timing, selectors, or guardrails.
 */
class ElectronBrowserDriver extends BrowserDriver {
  /**
   * @param {object} [options]
   * @param {string} [options.partition]
   * @param {Function} [options.onVideoUrlCaptured]
   * @param {Function} [options.onDetailIdCaptured]
   * @param {Function} [options.onDidFinishLoad]
   * @param {Function} [options.onWindowClosed]
   * @param {typeof BrowserWindow} [options.BrowserWindowClass]
   * @param {typeof session} [options.electronSession]
   */
  constructor(options = {}) {
    super(options);
    this.kind = 'electron';
    this.partition = options.partition || 'persist:douyin-account';
    this._BrowserWindow = options.BrowserWindowClass || BrowserWindow;
    this._session = options.electronSession || session;
    this.window = null;
    this.workWindow = null;
    this._detailListenerAttached = false;
    this._onVideoUrlCaptured = typeof options.onVideoUrlCaptured === 'function' ? options.onVideoUrlCaptured : null;
    this._onDetailIdCaptured = typeof options.onDetailIdCaptured === 'function' ? options.onDetailIdCaptured : null;
    this._onDidFinishLoad = typeof options.onDidFinishLoad === 'function' ? options.onDidFinishLoad : null;
    this._onWindowClosed = typeof options.onWindowClosed === 'function' ? options.onWindowClosed : null;
    this._lastWorkUrl = '';
    this._lastWorkAwemeId = '';
  }

  getChatWindow() {
    return this.window;
  }

  setChatWindow(win) {
    this.window = win || null;
  }

  /**
   * Synchronous window creation matching legacy DouyinService.ensureWindow(show).
   * @param {{ show?: boolean }} [options]
   * @returns {BrowserWindow}
   */
  ensureChatWindowSync({ show = false } = {}) {
    if (this.window && !this.window.isDestroyed()) {
      if (show) this.window.show();
      return this.window;
    }

    const BW = this._BrowserWindow;
    const ses = this._session;

    this.window = new BW({
      width: 1180,
      height: 820,
      minWidth: 900,
      minHeight: 620,
      show,
      title: '抖音账号登录 · 续声',
      autoHideMenuBar: true,
      webPreferences: {
        partition: this.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    const isVideoDetailUrl = (url) => /^https?:\/\/[^/]*douyin\.com\/(?:video|note)\//i.test(String(url || ''));
    const captureVideoUrl = (url) => {
      if (isVideoDetailUrl(url)) {
        this._onVideoUrlCaptured?.(url);
        return true;
      }
      return false;
    };

    this.window.webContents.on('will-navigate', (event, url) => {
      if (/^bytedance:/i.test(url) || captureVideoUrl(url)) event.preventDefault();
    });
    this.window.webContents.on('will-redirect', (event, url) => {
      if (/^bytedance:/i.test(url) || captureVideoUrl(url)) event.preventDefault();
    });
    this.window.webContents.on('will-frame-navigate', (event, details) => {
      if (/^bytedance:/i.test(details.url) || captureVideoUrl(details.url)) event.preventDefault();
    });
    this.window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^bytedance:/i.test(url) || captureVideoUrl(url)) return { action: 'deny' };
      return { action: 'allow' };
    });

    const captureDetailId = (url) => {
      const id = String(url || '').match(/aweme_id[=/\-](\d{10,20})|aweme\/v1\/web\/aweme\/detail\/(\d{10,20})|video\/(\d{10,20})|note\/(\d{10,20})/i);
      if (id) {
        const found = id[1] || id[2] || id[3] || id[4];
        if (found) {
          this._onDetailIdCaptured?.(found);
          return found;
        }
      }
      return '';
    };

    const attachDetailListener = () => {
      const winSession = this.window?.webContents?.session || (typeof ses?.fromPartition === 'function' ? ses.fromPartition(this.partition) : null);
      if (!winSession?.webRequest || this._detailListenerAttached) return;
      this._detailListenerAttached = true;
      winSession.webRequest.onBeforeRequest({ urls: ['*://*.douyin.com/*', '*://*.amemv.com/*', '*://*.douyinpic.com/*'] }, (details, callback) => {
        if (/aweme\/v1\/web\/aweme\/detail|aweme\/v1\/web\/comment|aweme\/detail/i.test(details.url)) {
          captureDetailId(details.url);
        }
        callback({});
      });
    };
    attachDetailListener();

    this.window.on('closed', () => {
      this._detailListenerAttached = false;
      this._onWindowClosed?.();
    });
    this.window.webContents.on('did-finish-load', () => {
      this._onDidFinishLoad?.(this.window);
    });
    this.window.on('close', (event) => {
      if (!this.window.__forceClose) {
        event.preventDefault();
        this.window.hide();
      }
    });
    this.window.loadURL(CHAT_URL);
    return this.window;
  }

  /** @override */
  async open(options = {}) {
    this.ensureChatWindowSync({ show: Boolean(options.show) });
    return { ok: true };
  }

  /** @override */
  async close() {
    if (this.window && !this.window.isDestroyed()) {
      this.window.__forceClose = true;
      try {
        this.window.destroy();
      } catch {
        // ignore destroy error
      }
    }
    this.window = null;
    if (this.workWindow && !this.workWindow.isDestroyed()) {
      try {
        this.workWindow.destroy();
      } catch {
        // ignore destroy error
      }
    }
    this.workWindow = null;
  }

  /** @override */
  async openChatPage({ url = CHAT_URL, show = false, focus = false, waitReady = true, timeout = 15000 } = {}) {
    const win = this.ensureChatWindowSync({ show });
    const currentUrl = String(win.webContents.getURL() || '');
    if (focus) {
      if (!currentUrl.startsWith('https://www.douyin.com/')) {
        await win.loadURL(url);
      }
      win.focus();
      if (!waitReady) return { ok: true, url: String(win.webContents.getURL() || url), ready: true };
    } else if (!currentUrl.startsWith('https://www.douyin.com/chat')) {
      win.loadURL(url).catch(() => {});
    }

    if (!waitReady) return { ok: true, url: currentUrl || url, ready: true };

    const started = Date.now();
    while (Date.now() - started < timeout) {
      const ready = await win.webContents
        .executeJavaScript(`Boolean(document.querySelector(${JSON.stringify(CHAT_READY_SELECTOR)}))`)
        .catch(() => false);
      if (ready) {
        return { ok: true, url: String(win.webContents.getURL() || url), ready: true };
      }
      await sleep(700);
    }
    throw new Error('抖音聊天页面未加载完成，请在登录窗口确认已经登录并进入私信页');
  }

  /** @override */
  async listConversations(_options = {}) {
    const win = this.ensureChatWindowSync({ show: false });
    return win.webContents.executeJavaScript(`(() => {
      const wrapper = document.querySelector('[class*="conversationConversationListwrapper"]')
      if (!wrapper) return []
      const extractConversationPreview = ${extractConversationPreview.toString()}
      const CONVERSATION_TIME_RE = ${CONVERSATION_TIME_RE.toString()}
      const extractConversationTimeLabel = ${extractConversationTimeLabel.toString()}
      const extractStreakCount = ${extractStreakCount.toString()}
      const nodes = [...wrapper.querySelectorAll('[class*="conversationConversationItemwrapper"]')]
      const seen = new Set()
      return nodes.map((node) => {
        const lines = (node.innerText || '').split(/\\n+/).map(v => v.trim()).filter(Boolean)
        const image = node.querySelector('img')
        const name = lines[0] || ''
        if (!name || name.length > 40 || seen.has(name)) return null
        seen.add(name)
        const previewNode = node.querySelector('[class*="ConversationItemHinttextBox"]')
        const timeNode = node.querySelector('[class*="time" i], [class*="date" i], [class*="ConversationItemtime" i]')
        const streakNode = node.querySelector('[class*="commonStreaknormalText"]')
        const streakText = streakNode?.innerText || streakNode?.textContent || ''
        let preview = extractConversationPreview(lines, previewNode?.innerText || previewNode?.textContent || '', streakText)
        const sentAtLabel = extractConversationTimeLabel(lines, timeNode?.innerText || timeNode?.textContent || '')
        const mediaHint = node.querySelector('video, [class*="video" i], [class*="player" i], [class*="sticker" i], [class*="emoji" i], [class*="card" i]')
        if (mediaHint && !/(?:视频|图集|图片|动图|表情|分享|作品|播放|▶|⏵|媒体)/i.test(preview)) preview = '[媒体] ' + (preview || '复合消息')
        const fire = extractStreakCount(streakText, lines)
        const fromMe = lines.slice(1).some(l => /^你[：:]/.test(l.trim())) ? true : null
        const unreadNode = node.querySelector('[class*="unread" i], [data-e2e*="unread" i], [aria-label*="未读"]')
        const unreadLabel = (unreadNode?.innerText || unreadNode?.textContent || unreadNode?.getAttribute('aria-label') || '').trim()
        const unread = Boolean(unreadNode)
        const messageKey = unread ? preview + '\\u241f' + (unreadLabel || 'unread') : preview
        return { id: name, name, avatar: image?.src || '', fire, preview, messageKey, unread, unreadLabel, fromMe, sentAtLabel }
      }).filter(Boolean)
    })()`);
  }

  /** @override */
  async openConversation(name, { timeout = 6000 } = {}) {
    await this.openChatPage({ waitReady: true });
    const win = this.window;
    const targetName = String(name || '').trim();
    if (!targetName) throw new Error('联系人名称不能为空');

    const initialCheck = await safeExec(
      win,
      `(() => {
        const target = ${JSON.stringify(targetName)}
        const editor = document.querySelector('[class*="messageEditorimChatEditorContainer"] [contenteditable="true"], [class*="messageEditorimChatEditorContainer"] textarea, [contenteditable="true"][data-placeholder]')
        if (!editor || document.querySelector('[class*="RightPanelEmpty"]')) return { isAlreadyTarget: false }

        const wrapper = document.querySelector('[class*="conversationConversationListwrapper"]')
        const rows = wrapper ? [...wrapper.querySelectorAll('[class*="conversationConversationItemwrapper"]')] : []
        let activeName = ''
        for (const row of rows) {
          const cls = String(row.className || '') + ' ' + [...row.children].map(c => c.className || '').join(' ')
          if (/(?:^|[\\s_-])(active|selected|current|focus|is-active)(?:[\\s_-]|$)/i.test(cls) || row.getAttribute('aria-selected') === 'true') {
            activeName = ((row.innerText || '').split(/\\n+/)[0] || '').trim()
            break
          }
        }
        const headers = [...document.querySelectorAll('[class*="imChatHeader" i], [class*="ChatHeader" i], [class*="chatHeader" i], [class*="headerTitle" i], [class*="chatTitle" i], [class*="conversationTitle" i], [class*="RightPanel" i] [class*="header" i], [class*="RightPanel" i] [class*="title" i], [class*="name" i]')]
          .filter(n => {
            const r = n.getBoundingClientRect()
            return r.left > 200 && r.top >= 0 && r.top <= 120 && r.width > 20 && r.height > 10
          })
        const headerText = headers.map(n => (n.innerText || n.textContent || '').trim()).join(' ')

        const matchActive = activeName && (activeName === target || activeName.includes(target) || target.includes(activeName))
        const matchHeader = headerText && (headerText.includes(target) || target.includes(headerText))
        return {
          isAlreadyTarget: Boolean(matchActive || matchHeader),
          activeName,
          headerText
        }
      })()`,
      2000,
      null
    );

    if (initialCheck?.isAlreadyTarget) {
      return { ok: true, activeName: initialCheck.activeName || targetName, headerText: initialCheck.headerText || '' };
    }

    const point = await safeExec(
      win,
      `(() => {
        const target = ${JSON.stringify(targetName)}
        const wrapper = document.querySelector('[class*="conversationConversationListwrapper"]')
        if (!wrapper) return null
        const rows = [...wrapper.querySelectorAll('[class*="conversationConversationItemwrapper"]')]
        const row = rows.find(node => ((node.innerText || '').split(/\\n+/)[0] || '').trim() === target)
          || rows.find(node => (node.innerText || '').includes(target))
        if (!row) return null
        row.scrollIntoView({ block: 'nearest' })
        const rect = row.getBoundingClientRect()
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
      })()`,
      2500,
      null
    );
    if (!point) throw new Error(`没有在当前私信列表中找到联系人：${name}`);

    win.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
    win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: point.x, y: point.y });
    win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: point.x, y: point.y });

    const started = Date.now();
    let lastDomClickAt = 0;
    let lastActiveName = '';
    while (Date.now() - started < timeout) {
      const check = await safeExec(
        win,
        `(() => {
          const target = ${JSON.stringify(targetName)}
          const editor = document.querySelector('[class*="messageEditorimChatEditorContainer"] [contenteditable="true"], [class*="messageEditorimChatEditorContainer"] textarea, [contenteditable="true"][data-placeholder]')
          const hasEmpty = Boolean(document.querySelector('[class*="RightPanelEmpty"]'))
          if (!editor || hasEmpty) return { ready: false, reason: 'editor_not_ready' }

          const wrapper = document.querySelector('[class*="conversationConversationListwrapper"]')
          const rows = wrapper ? [...wrapper.querySelectorAll('[class*="conversationConversationItemwrapper"]')] : []
          let activeName = ''
          for (const row of rows) {
            const cls = String(row.className || '') + ' ' + [...row.children].map(c => c.className || '').join(' ')
            if (/(?:^|[\\s_-])(active|selected|current|focus|is-active)(?:[\\s_-]|$)/i.test(cls) || row.getAttribute('aria-selected') === 'true') {
              activeName = ((row.innerText || '').split(/\\n+/)[0] || '').trim()
              break
            }
          }

          const headers = [...document.querySelectorAll('[class*="imChatHeader" i], [class*="ChatHeader" i], [class*="chatHeader" i], [class*="headerTitle" i], [class*="chatTitle" i], [class*="conversationTitle" i], [class*="RightPanel" i] [class*="header" i], [class*="RightPanel" i] [class*="title" i], [class*="name" i]')]
            .filter(n => {
              const r = n.getBoundingClientRect()
              return r.left > 200 && r.top >= 0 && r.top <= 120 && r.width > 20 && r.height > 10
            })
          const headerText = headers.map(n => (n.innerText || n.textContent || '').trim()).join(' ')

          const isTargetMatch = (activeName && (activeName === target || activeName.includes(target) || target.includes(activeName)))
            || (headerText && (headerText.includes(target) || target.includes(headerText)))

          const isOthers = (activeName && activeName !== target && !activeName.includes(target) && !target.includes(activeName))
            || (headerText && !headerText.includes(target) && rows.some(r => {
              const n = ((r.innerText || '').split(/\\n+/)[0] || '').trim()
              return n && n !== target && headerText.includes(n)
            }))

          if (isOthers && !isTargetMatch) {
            return { ready: false, activeName, headerText, isOthers: true }
          }
          if (isTargetMatch) {
            return { ready: true, activeName, headerText }
          }
          return { ready: false, activeName, headerText, isOthers: false }
        })()`,
        2000,
        null
      );

      if (check?.ready) {
        return { ok: true, activeName: check.activeName || targetName, headerText: check.headerText || '' };
      }
      if (check?.activeName) lastActiveName = check.activeName;

      if (Date.now() - lastDomClickAt >= 500) {
        lastDomClickAt = Date.now();
        await safeExec(
          win,
          `(() => {
            const target = ${JSON.stringify(targetName)}
            const rows = [...document.querySelectorAll('[class*="conversationConversationItemwrapper"]')]
            const row = rows.find(node => ((node.innerText || '').split(/\\n+/)[0] || '').trim() === target)
              || rows.find(node => (node.innerText || '').includes(target))
            if (!row) return false
            row.scrollIntoView({ block: 'nearest' })
            row.click()
            row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
            row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
            row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
            return true
          })()`,
          1500,
          false
        );
      }

      await sleep(150);
    }

    throw new Error(`点击联系人后未成功切换到目标聊天窗口：期望“${targetName}”，当前停留在“${lastActiveName || '其他会话'}”`);
  }

  /** @override */
  async readMessages({ maxCount, limit, window: explicitWin } = {}) {
    const win = explicitWin || this.window;
    if (!win || win.isDestroyed?.()) return [];
    const cap = Math.max(1, Math.min(100, Number(maxCount ?? limit ?? 20) || 20));
    return win.webContents.executeJavaScript(`(() => {
      const editor = document.querySelector('[class*="messageEditorimChatEditorContainer"] [contenteditable="true"], [class*="messageEditorimChatEditorContainer"] textarea, [contenteditable="true"][data-placeholder]')
      const editorRect = editor?.getBoundingClientRect()
      const primary = [...document.querySelectorAll('[class*="MessageItemTextcontainer"]')]
      const candidates = primary.length ? primary : [...document.querySelectorAll('[class*="messageItem"], [data-e2e*="message-item"]')]
      const rows = candidates.filter((node, index) => {
        const rect = node.getBoundingClientRect()
        if (!rect.width || !rect.height) return false
        return !candidates.some((other, otherIndex) => otherIndex !== index && other.parentElement === node && other.getBoundingClientRect().height >= rect.height * 0.7)
      }).sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)
      const messages = []
      for (const node of rows) {
        const raw = (node.innerText || '').split(/\\n+/).map((part) => part.trim()).filter(Boolean)
        const text = raw.filter((part) => !/^(已读|未读|\\d{1,2}:\\d{2}|昨天|今天)$/.test(part)).join(' ').replace(/\\s+/g, ' ').trim()
        if (!text || text.length > 500) continue
        let signature = ''
        for (let current = node, depth = 0; current && depth < 4; current = current.parentElement, depth += 1) signature += ' ' + String(current.className || '')
        const selfByClass = /MessageItemTextisFromMe/i.test(signature) || /(?:^|[\\s_-])(self|mine|my|right|send|owner)(?:[\\s_-]|$)/i.test(signature)
        const contactByClass = /(?:^|[\\s_-])(other|left|receive|peer)(?:[\\s_-]|$)/i.test(signature)
        const bubble = node.querySelector('[class*="content"], [class*="text"], [class*="bubble"]') || node
        const rect = bubble.getBoundingClientRect()
        const center = rect.left + rect.width / 2
        const divider = editorRect ? editorRect.left + editorRect.width / 2 : window.innerWidth * 0.65
        const role = selfByClass ? 'me' : contactByClass ? 'contact' : center > divider ? 'me' : 'contact'
        const last = messages[messages.length - 1]
        if (!last || last.role !== role || last.text !== text) messages.push({ role, text })
      }
      return messages.slice(-${cap}).map(m => ({ role: m.role, text: m.text }))
    })()`);
  }

  /** @override */
  async focusEditor({ timeout = 8000, selectAll = false, checkOnly = false, window: explicitWin } = {}) {
    const win = explicitWin || this.window;
    if (!win || win.isDestroyed?.()) throw new Error('聊天窗口未打开');
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const editor = await win.webContents
        .executeJavaScript(
          `(() => {
            const node = document.querySelector(${JSON.stringify(EDITOR_SELECTOR)})
            if (!node) return null
            const disabled = Boolean(node.disabled || node.getAttribute('aria-disabled') === 'true')
            if (!disabled && ${JSON.stringify(!checkOnly)}) {
              node.focus()
              if (${JSON.stringify(Boolean(selectAll))}) {
                if ('select' in node) node.select()
                else {
                  const selection = window.getSelection()
                  const range = document.createRange()
                  range.selectNodeContents(node)
                  selection.removeAllRanges()
                  selection.addRange(range)
                }
              }
            }
            return { ok: !disabled, tag: node.tagName, disabled, placeholder: node.getAttribute('placeholder') || node.getAttribute('data-placeholder') || '' }
          })()`
        )
        .catch(() => null);
      if (editor && !editor.disabled) return editor;
      await sleep(400);
    }
    throw new Error('已找到联系人，但没有找到可用的私信输入框');
  }

  /** @override */
  async insertText(text, { allowedDrafts = [], window: explicitWin } = {}) {
    const win = explicitWin || this.window;
    if (!win || win.isDestroyed?.()) throw new Error('聊天窗口未打开');
    let value = String(text || '').trim();
    const editorState = await win.webContents
      .executeJavaScript(
        `(() => {
          const value = ${JSON.stringify(value)}
          const editor = document.querySelector(${JSON.stringify(EDITOR_SELECTOR)})
          if (!editor || editor.disabled || editor.getAttribute('aria-disabled') === 'true') return { ok: false }
          const current = 'value' in editor ? editor.value : editor.innerText
          const normalized = [...String(current || '')]
            .filter((character) => ![0x200B, 0x200C, 0x200D, 0xFEFF].includes(character.charCodeAt(0)))
            .join('').trim()
          if (normalized && normalized !== value) return { ok: false, occupied: true, current }
          if (normalized === value) return { ok: true, current }
          editor.focus()
          if ('value' in editor) {
            editor.value = value
          } else {
            const selection = window.getSelection()
            selection.removeAllRanges()
            const range = document.createRange()
            range.selectNodeContents(editor)
            selection.addRange(range)
            if (!document.execCommand('insertText', false, value)) editor.textContent = value
          }
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }))
          const updated = 'value' in editor ? editor.value : editor.innerText
          const normalizedUpdated = [...String(updated || '')]
            .filter((character) => ![0x200B, 0x200C, 0x200D, 0xFEFF].includes(character.charCodeAt(0)))
            .join('').trim()
          return { ok: normalizedUpdated === value, current: updated }
        })()`
      )
      .catch((error) => {
        throw new Error(`写入私信输入框失败：${error.message}`);
      });

    if (editorState?.occupied) {
      const currentDraft = normalizeEditorText(editorState.current);
      const allowed = [value, ...(Array.isArray(allowedDrafts) ? allowedDrafts : [])].map(normalizeEditorText).filter(Boolean);
      if (!allowed.includes(currentDraft)) throw new Error('The message editor already contains unsent text');
      return { ok: true, occupied: true, acceptedExistingDraft: true, current: currentDraft };
    }

    if (!editorState?.ok) {
      const focused = await this.focusEditor({ selectAll: true, checkOnly: false, window: win }).catch(() => null);
      if (focused?.ok) {
        await win.webContents.insertText(value);
        await sleep(150);
      }
      const inserted = await win.webContents
        .executeJavaScript(
          `(() => {
            const editor = document.querySelector(${JSON.stringify(EDITOR_SELECTOR)})
            const current = editor ? ('value' in editor ? editor.value : editor.innerText) : ''
            return [...String(current || '')].filter(character => ![0x200B, 0x200C, 0x200D, 0xFEFF].includes(character.charCodeAt(0))).join('').trim() === ${JSON.stringify(value)}
          })()`
        )
        .catch(() => false);
      if (!inserted) throw new Error('私信内容没有成功写入输入框，抖音页面结构可能已经更新');
    }

    return { ok: true, current: value };
  }

  /** @override */
  async clickSend({ timeout = 5000, window: explicitWin } = {}) {
    const win = explicitWin || this.window;
    if (!win || win.isDestroyed?.()) throw new Error('聊天窗口未打开');
    const before = await win.webContents
      .executeJavaScript(
        `(() => ({
          text: (() => { const editor = document.querySelector(${JSON.stringify(EDITOR_SELECTOR)}); return editor ? ('value' in editor ? editor.value : editor.innerText) : '' })(),
        }))()`
      )
      .catch((error) => {
        throw new Error(`发送前读取输入框失败：${error.message}`);
      });
    if (!normalizeEditorText(before.text)) throw new Error('Cannot send an empty message');
    const target = await win.webContents.executeJavaScript(FIND_SEND_TARGET_JS).catch((error) => {
      throw new Error(`点击发送按钮失败：${error.message}`);
    });
    const point = target ? { x: target.x, y: target.y } : null;
    const pressMouse = () => {
      if (!point) return;
      win.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
      win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: point.x, y: point.y });
      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: point.x, y: point.y });
    };
    const pressEnter = async () => {
      await win.webContents
        .executeJavaScript(
          `(() => {
            const editor = document.querySelector(${JSON.stringify(EDITOR_SELECTOR)})
            if (editor) {
              editor.focus()
              editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }))
            }
          })()`
        )
        .catch(() => {});
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    };
    if (target && !target.fallback) {
      pressMouse();
    } else {
      await pressEnter();
    }
    const started = Date.now();
    let after = { text: before.text };
    let fallbackAttempted = false;
    while (Date.now() - started < timeout) {
      await sleep(250);
      after = await win.webContents
        .executeJavaScript(
          `(() => {
            const editor = document.querySelector(${JSON.stringify(EDITOR_SELECTOR)})
            return {
              found: Boolean(editor),
              text: editor ? ('value' in editor ? editor.value : editor.innerText) : '',
            }
          })()`
        )
        .catch((error) => {
          throw new Error(`发送后读取输入框失败：${error.message}`);
        });
      if (after?.found && !normalizeEditorText(after.text)) return { ok: true };
      if (!fallbackAttempted && Date.now() - started >= 800) {
        fallbackAttempted = true;
        await pressEnter();
        if (point) pressMouse();
      } else if (Date.now() - started >= 2500) {
        await pressEnter();
      }
    }
    throw new Error(
      `Douyin did not confirm the message was sent; send point=${point ? `(${point.x}, ${point.y})` : 'none'}${target?.fallback ? ' (fallback coordinate)' : ''}`
    );
  }

  /** @override */
  async captureChatPage({ clip, path: filePath, encoding = 'buffer', maxWidth = 0, maxHeight = 0, quality = 58, window: explicitWin } = {}) {
    const win = explicitWin || this.window;
    if (!win || win.isDestroyed?.()) return null;
    const image = await win.webContents.capturePage(clip || undefined).catch(() => null);
    if (!image || image.isEmpty?.()) return null;
    let outImage = image;
    if (maxWidth > 0 || maxHeight > 0) {
      const size = image.getSize();
      const scale = Math.min(1, maxWidth > 0 ? maxWidth / size.width : 1, maxHeight > 0 ? maxHeight / size.height : 1);
      if (scale < 1) {
        outImage = image.resize({
          width: Math.max(1, Math.round(size.width * scale)),
          height: Math.max(1, Math.round(size.height * scale)),
          quality: 'good',
        });
      }
    }
    if (encoding === 'dataUrl') {
      const jpeg = outImage.toJPEG(quality);
      if (filePath) fs.writeFileSync(filePath, jpeg);
      return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    }
    const buf = typeof outImage.toPNG === 'function' ? outImage.toPNG() : outImage.toJPEG(quality);
    if (filePath) fs.writeFileSync(filePath, buf);
    return buf;
  }

  /** @override */
  async openWorkPage(url, { waitMs = 1800, timeout = 12000 } = {}) {
    if (!url) throw new Error('openWorkPage requires a work URL');
    const BW = this._BrowserWindow;
    if (!this.workWindow || this.workWindow.isDestroyed()) {
      this.workWindow = new BW({
        width: 980,
        height: 760,
        show: false,
        title: 'Douyin work viewer',
        autoHideMenuBar: true,
        webPreferences: {
          partition: this.partition,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      this.workWindow.webContents.setAudioMuted(true);
      const denyDeepLink = (event, targetUrl) => {
        if (/^bytedance:/i.test(targetUrl)) event.preventDefault();
      };
      this.workWindow.webContents.on('will-navigate', denyDeepLink);
      this.workWindow.webContents.on('will-redirect', denyDeepLink);
      this.workWindow.webContents.on('will-frame-navigate', (event, details) => denyDeepLink(event, details.url));
      this.workWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    }
    this._lastWorkUrl = String(url);
    this._lastWorkAwemeId = extractAwemeIdFromUrl(url);
    await Promise.race([
      this.workWindow.loadURL(this._lastWorkUrl).catch(() => {}),
      sleep(timeout),
    ]);
    if (this.workWindow.isDestroyed()) {
      return { ok: false, url: this._lastWorkUrl };
    }
    await this.workWindow.webContents
      .executeJavaScript(`(() => { try { document.querySelectorAll('video').forEach((v) => { v.pause(); v.muted = true }) } catch {} })()`)
      .catch(() => {});
    const loadedUrl = String(this.workWindow.webContents.getURL() || '');
    const loadedId = extractAwemeIdFromUrl(loadedUrl);
    const redirectMismatch = Boolean(this._lastWorkAwemeId && loadedId && loadedId !== this._lastWorkAwemeId);
    if (waitMs > 0) await sleep(waitMs);
    return {
      ok: !redirectMismatch,
      url: loadedUrl || this._lastWorkUrl,
      awemeId: this._lastWorkAwemeId,
      isNotePage: /\/note\//i.test(loadedUrl || this._lastWorkUrl),
      redirectMismatch,
    };
  }

  /** @override */
  async captureWorkFrames({ maxFrames = 2 } = {}) {
    const empty = { ok: false, path1Passed: false, path2Passed: false, frames: [], labels: [], decoded: 0, durationSec: 0, path1Frames: [], path2Frames: [] };
    if (!this.workWindow || this.workWindow.isDestroyed()) return empty;
    const frameLimit = Math.max(1, Math.min(4, Math.floor(Number(maxFrames) || 2)));
    const player = await this.workWindow.webContents
      .executeJavaScript(
        `(() => {
          const videos = [...document.querySelectorAll('video')];
          let best = null;
          for (const v of videos) {
            const r = v.getBoundingClientRect();
            const area = Math.max(0, r.width) * Math.max(0, r.height);
            if (!best || area > best.area) best = { v, area, r };
          }
          if (!best || best.area < 20000) return { hasVideo: false };
          const r = best.r;
          const x = Math.max(0, Math.floor(r.x));
          const y = Math.max(0, Math.floor(r.y));
          return {
            hasVideo: true,
            duration: Number(best.v.duration) || 0,
            rect: { x, y, width: Math.max(1, Math.min(Math.ceil(r.width), window.innerWidth - x)), height: Math.max(1, Math.min(Math.ceil(r.height), window.innerHeight - y)) },
          };
        })()`
      )
      .catch(() => null);
    if (!player?.hasVideo) return empty;
    const ratios = player.duration > 0 && player.duration < 2 ? [0.5] : [0.4, 0.75];
    const frames = [];
    const labels = [];
    const path1Frames = [];
    for (const ratio of ratios.slice(0, frameLimit)) {
      const seeked = await Promise.race([
        this.workWindow.webContents
          .executeJavaScript(
            `new Promise((resolve) => {
              const videos = [...document.querySelectorAll('video')];
              const v = videos.sort((a,b) => b.getBoundingClientRect().width*b.getBoundingClientRect().height - a.getBoundingClientRect().width*a.getBoundingClientRect().height)[0];
              if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return resolve(false);
              v.pause(); v.muted = true;
              const done = () => { v.removeEventListener('seeked', done); resolve(true); };
              v.addEventListener('seeked', done, { once: true });
              setTimeout(done, 1200);
              try { v.currentTime = Math.max(0, Math.min(v.duration - 0.05, v.duration * ${Number(ratio)})); } catch { resolve(false); }
            })`
          )
          .catch(() => false),
        sleep(1500).then(() => false),
      ]);
      if (!seeked) continue;
      await sleep(50);
      const image = await this.workWindow.webContents.capturePage(player.rect).catch(() => null);
      if (!image || image.isEmpty()) continue;
      const size = image.getSize();
      const scale = Math.min(1, 640 / size.width, 640 / size.height);
      const resized = scale < 1 ? image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: 'good' }) : image;
      const jpeg = resized.toJPEG(58);
      const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
      if (dataUrl.length <= 220000 && !frames.includes(dataUrl)) {
        frames.push(dataUrl);
        labels.push(ratio === 0.4 ? '正片帧@40%（起因铺垫）' : ratio === 0.75 ? '正片帧@75%（反转/结局）' : '正片帧@50%');
        path1Frames.push({
          method: 'screenshot',
          targetTimeSec: Number(((player.duration || 0) * ratio).toFixed(2)),
          bytes: jpeg.length,
          meanLuma: null,
          stdev: null,
          variance: null,
          nonBlack: true,
          error: null,
        });
      }
    }
    return {
      ok: frames.length > 0,
      path1Passed: frames.length > 0,
      path2Passed: false,
      frames,
      labels,
      decoded: frames.length,
      durationSec: Number(player.duration) || 0,
      path1Frames,
      path2Frames: [],
    };
  }

  /** @override */
  async readWorkComments({ limit = 20 } = {}) {
    if (!this.workWindow || this.workWindow.isDestroyed()) {
      return { ok: false, title: '', description: '', author: '', source: '', methodUsed: 'none', comments: [], structuredComments: [], apiComments: [], apiStructuredComments: [], domComments: [], domStructuredComments: [], networkResponsesCount: 0 };
    }
    const maxItems = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    const raw = await this.workWindow.webContents
      .executeJavaScript(
        `(async () => {
          const limit = ${JSON.stringify(maxItems)};
          const normalize = (v, m = 500) => String(v || '').replace(/\\s+/g, ' ').trim().slice(0, m);
          const title = normalize(document.querySelector('meta[property="og:title"]')?.content || document.title, 120);
          const description = normalize(document.querySelector('meta[property="og:description"]')?.content || document.querySelector('[data-e2e*="desc"], [class*="desc" i]')?.innerText, 500);
          const author = normalize(document.querySelector('[data-e2e="video-author-name"], [class*="authorName" i]')?.innerText || '', 60);
          const domComments = [];
          for (const node of [...document.querySelectorAll('[data-e2e="comment-item"], [data-e2e*="comment-content"]')]) {
            const text = normalize(node.innerText, 180);
            if (text.length >= 2 && !domComments.includes(text)) domComments.push(text);
            if (domComments.length >= limit) break;
          }
          return { title, description, author, domComments, source: location.href };
        })()`
      )
      .catch(() => ({ title: '', description: '', author: '', domComments: [], source: this._lastWorkUrl }));
    const domComments = Array.isArray(raw?.domComments) ? raw.domComments : [];
    const domStructuredComments = domComments.map((text) => ({ text }));
    return {
      ok: Boolean(domComments.length || raw?.title || raw?.description),
      title: raw?.title || '',
      description: raw?.description || '',
      author: raw?.author || '',
      source: raw?.source || this._lastWorkUrl,
      methodUsed: domComments.length ? 'dom_comment_item' : 'none',
      comments: domComments,
      structuredComments: domStructuredComments,
      apiComments: [],
      apiStructuredComments: [],
      domComments,
      domStructuredComments,
      networkResponsesCount: 0,
    };
  }

  /** @override */
  async injectScript(script, { target = 'chat', arg, timeoutMs = 3000, window: explicitWin } = {}) {
    const win = explicitWin || (target === 'work' ? this.workWindow : this.window);
    if (!win || win.isDestroyed?.()) return null;
    const source = buildScriptSource(script, arg);
    return safeExec(win, source, timeoutMs, null);
  }

  /** @override */
  async getRequestHeaders(url, { window: explicitWin } = {}) {
    const win = explicitWin || this.window;
    const headers = {
      Accept: '*/*',
      Referer: 'https://www.douyin.com/',
      'User-Agent': 'Mozilla/5.0',
    };
    try {
      const userAgent = typeof win?.webContents?.getUserAgent === 'function' ? win.webContents.getUserAgent() : '';
      if (userAgent) headers['User-Agent'] = userAgent;
    } catch {
      // ignore
    }
    try {
      const ses = this._session;
      const cookieSession = typeof ses?.fromPartition === 'function' ? ses.fromPartition(this.partition) : ses?.defaultSession;
      const cookies = await cookieSession?.cookies?.get?.({ url });
      if (Array.isArray(cookies) && cookies.length) {
        headers.Cookie = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
      }
    } catch {
      // ignore
    }
    return headers;
  }
}

module.exports = { ElectronBrowserDriver };
