'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync, execSync } = require('node:child_process');
const { fileURLToPath } = require('node:url');
const { findFfmpegPath } = require('./asr-engine.cjs');
const {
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
} = require('./browser-driver.cjs');

const MAX_STREAM_BYTES = 30 * 1024 * 1024;
const DEFAULT_LAUNCH_ARGS = Object.freeze([
  '--no-proxy-server',
  '--mute-audio',
  '--disable-save-password-bubble',
]);

/**
 * Lazy-resolve Playwright using the verified Phase 0 candidate path strategy
 * (global @playwright/mcp bundled playwright preferred, then local playwright/playwright-core).
 * Never invoked at module require() time.
 */
function resolvePlaywright({
  workDir = path.resolve(__dirname, '..'),
  env = process.env,
  execSyncFn = execSync,
  existsSyncFn = fs.existsSync,
  requireFn = require,
  resolveFn = require.resolve,
} = {}) {
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', '@playwright', 'mcp', 'node_modules', 'playwright'),
    path.join(env.APPDATA || '', 'npm', 'node_modules', '@playwright', 'mcp', 'node_modules', 'playwright'),
  ];

  try {
    const globalRoot = String(
      execSyncFn('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || ''
    ).trim();
    if (globalRoot) {
      candidates.push(path.join(globalRoot, '@playwright', 'mcp', 'node_modules', 'playwright'));
    }
  } catch {
    // ignore npm root -g failure
  }

  for (const candidate of candidates) {
    if (candidate && existsSyncFn(candidate)) {
      return { playwright: requireFn(candidate), source: candidate };
    }
  }

  for (const localPkg of ['playwright', 'playwright-core']) {
    try {
      const resolved = resolveFn(localPkg, { paths: [workDir, __dirname, path.resolve(__dirname, '..')] });
      return { playwright: requireFn(resolved), source: resolved };
    } catch {
      // continue
    }
  }

  throw new Error('Cannot resolve playwright from global @playwright/mcp or local node_modules');
}

function findMsPlaywrightChromium(env = process.env) {
  const base = path.join(env.LOCALAPPDATA || '', 'ms-playwright');
  if (!base || !fs.existsSync(base)) return null;
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return null;
  }
  const chromiumDirs = entries
    .filter((e) => e.isDirectory() && /^chromium[-_]/i.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();

  for (const dir of chromiumDirs) {
    for (const rel of [path.join('chrome-win64', 'chrome.exe'), path.join('chrome-win', 'chrome.exe')]) {
      const full = path.join(base, dir, rel);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function resolveBrowserChoice(playwright, env = process.env) {
  try {
    const defaultExec = playwright?.chromium?.executablePath?.();
    if (defaultExec && fs.existsSync(defaultExec)) {
      return { launchTarget: { executablePath: defaultExec }, label: `chromium (${defaultExec})` };
    }
  } catch {
    // ignore
  }
  const msChromium = findMsPlaywrightChromium(env);
  if (msChromium) {
    return { launchTarget: { executablePath: msChromium }, label: `chromium (${msChromium})` };
  }
  return { launchTarget: { channel: 'msedge' }, label: 'channel:msedge' };
}

function buildCleanBrowserEnv(baseEnv = process.env) {
  const cleanEnv = { ...baseEnv };
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete cleanEnv[key];
  }
  return cleanEnv;
}

/**
 * Four-signal risk/unauth/anomaly detector (detection-only, never handles or bypasses).
 */
async function detectSafetyState(page, context) {
  const url = String(page?.url?.() || '');
  const evalResult = await page
    .evaluate(() => {
      const text = String(document.body?.innerText || '');

      // Signal 1: Risk / Captcha / Security verification check
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const style = window.getComputedStyle(el);
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          Number.parseFloat(style.opacity) !== 0
        );
      };
      const secsdk = [...document.querySelectorAll('[id*="secsdk_captcha" i], [class*="secsdk_captcha" i]')].find(isVisible);
      const captchaIframe = [...document.querySelectorAll('iframe[src*="captcha" i]')].find(isVisible);
      const visibleCaptchaClass = [...document.querySelectorAll('[class*="captcha" i]')].find(isVisible);
      const riskTextMatch = text.match(/(拖动滑块|完成安全验证|安全验证|滑块)/);
      if (secsdk || captchaIframe || visibleCaptchaClass || riskTextMatch) {
        return {
          kind: 'risk',
          reason: secsdk
            ? 'selector:secsdk_captcha'
            : captchaIframe
              ? 'selector:iframe[src*=captcha]'
              : visibleCaptchaClass
                ? 'selector:[class*=captcha]'
                : `text:${riskTextMatch[1]}`,
        };
      }

      // Signal 2: Not logged in / forced logout check
      const href = String(location.href || '');
      const hasChatUi = Boolean(
        document.querySelector('[class*="conversationConversationListwrapper"], [class*="messageEditorimChatEditorContainer"]')
      );
      const urlLogin = /(?:passport\.douyin\.com|sso\.douyin\.com|\/login\b)/i.test(href);
      const loginModal = [...document.querySelectorAll('[role="dialog"], [class*="login" i], [class*="Login" i], [class*="modal" i]')].find(
        (el) => {
          const r = el.getBoundingClientRect();
          if (r.width < 100 || r.height < 80) return false;
          const t = String(el.innerText || '');
          return /(扫码登录|验证码登录|密码登录|立即登录|登录后|请先登录)/.test(t);
        }
      );
      const bodyLoginOnly = !hasChatUi && /(扫码登录|验证码登录|密码登录|立即登录|登录后查看私信|请先登录)/.test(text);
      if (urlLogin || loginModal || bodyLoginOnly) {
        return {
          kind: 'unauth',
          reason: urlLogin ? `url:${href}` : loginModal ? 'login_modal' : 'login_prompt_no_chat_ui',
        };
      }

      // Signal 3: Account anomaly / ban / restriction check
      const urlAnomaly = /\/(?:account_ban|ban|punish|appeal)\b/i.test(href);
      const modalText = [...document.querySelectorAll('[role="dialog"], [class*="modal" i], [class*="toast" i], [class*="ban" i], [class*="limit" i], [class*="error" i]')]
        .map((el) => String(el.innerText || ''))
        .join('\n');
      const nonChatText = (() => {
        if (!hasChatUi) return text;
        const clone = document.body?.cloneNode(true);
        if (!clone) return modalText;
        clone
          .querySelectorAll('[class*="MessageBoxContent" i], [class*="MessageItem" i], [class*="conversationConversationItemwrapper"]')
          .forEach((n) => n.remove());
        return String(clone.innerText || '') + '\n' + modalText;
      })();
      const anomalyMatch = nonChatText.match(
        /(账号已被封禁|账号异常|账号已受限|功能已被限制|私信功能已被限制|违反社区|已被永久封禁|账号已冻结|暂时无法使用私信)/
      );
      if (urlAnomaly || anomalyMatch) {
        return {
          kind: 'anomaly',
          reason: urlAnomaly ? `url:${href}` : `text:${anomalyMatch[1]}`,
        };
      }

      return { kind: 'ok', hasChatUi };
    })
    .catch((err) => ({ kind: 'eval_error', reason: err.message }));

  if (evalResult.kind === 'risk') return { exitCode: EXIT_CODE.RISK, ...evalResult, url };
  if (evalResult.kind === 'unauth') return { exitCode: EXIT_CODE.UNAUTH, ...evalResult, url };
  if (evalResult.kind === 'anomaly') return { exitCode: EXIT_CODE.ANOMALY, ...evalResult, url };

  // Signal 4: Missing auth cookies when chat UI is absent on douyin.com/chat
  if (evalResult.kind === 'ok' && !evalResult.hasChatUi && url.includes('douyin.com/chat') && context?.cookies) {
    const cookies = await context.cookies('https://www.douyin.com').catch(() => []);
    const hasAuthCookie = cookies.some((c) => AUTH_COOKIE_NAMES.includes(c.name));
    if (!hasAuthCookie) {
      return { exitCode: EXIT_CODE.UNAUTH, kind: 'unauth', reason: 'missing_auth_cookies', url };
    }
  }

  return { exitCode: EXIT_CODE.OK, ...evalResult, url };
}

async function downloadVideoSample(targetUrl, requestHeaders = {}, destPath, maxBytes = MAX_STREAM_BYTES, hops = 0) {
  if (hops > 5) {
    return { ok: false, bytes: 0, error: 'too_many_redirects' };
  }
  const parsed = new URL(targetUrl);
  const client = parsed.protocol === 'http:' ? http : https;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (resObj) => {
      if (settled) return;
      settled = true;
      resolve(resObj);
    };

    const headers = {
      'User-Agent': 'Mozilla/5.0',
      Referer: 'https://www.douyin.com/',
      Origin: 'https://www.douyin.com',
      Accept: '*/*',
      ...requestHeaders,
      Range: requestHeaders.Range || `bytes=0-${maxBytes - 1}`,
    };

    const req = client.request(
      targetUrl,
      { method: 'GET', headers, timeout: 25000 },
      (res) => {
        const statusCode = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(statusCode) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          downloadVideoSample(nextUrl, requestHeaders, destPath, maxBytes, hops + 1).then(finish);
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          finish({ ok: false, statusCode, bytes: 0, error: `http_${statusCode}` });
          return;
        }

        const contentType = String(res.headers['content-type'] || '');
        const out = fs.createWriteStream(destPath);
        let written = 0;
        let truncatedByLimit = false;

        out.on('error', (err) => {
          res.destroy();
          finish({ ok: false, statusCode, bytes: written, contentType, error: err.message });
        });

        res.on('data', (chunk) => {
          if (settled) return;
          const remaining = maxBytes - written;
          if (remaining <= 0) {
            truncatedByLimit = true;
            res.destroy();
            out.end(() => finish({ ok: true, statusCode, bytes: written, contentType, truncatedByLimit }));
            return;
          }
          if (chunk.length > remaining) {
            const slice = chunk.subarray(0, remaining);
            written += slice.length;
            truncatedByLimit = true;
            out.write(slice);
            res.destroy();
            out.end(() => finish({ ok: true, statusCode, bytes: written, contentType, truncatedByLimit }));
            return;
          }
          written += chunk.length;
          out.write(chunk);
        });

        res.on('end', () => {
          out.end(() => finish({ ok: true, statusCode, bytes: written, contentType, truncatedByLimit }));
        });

        res.on('close', () => {
          if (!settled) {
            out.end(() => finish({ ok: written > 0, statusCode, bytes: written, contentType, truncatedByLimit }));
          }
        });

        res.on('error', (err) => {
          out.end(() => finish({ ok: written > 0, statusCode, bytes: written, contentType, error: err.message }));
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('download_timeout_25s'));
    });

    req.on('error', (err) => {
      finish({ ok: false, bytes: 0, error: err.message });
    });

    req.end();
  });
}

function safeHost(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'blob:' && u.pathname) {
      try {
        return `blob:${new URL(u.pathname).hostname}`;
      } catch {
        return 'blob';
      }
    }
    return u.hostname || u.protocol;
  } catch {
    return 'unknown';
  }
}

function safePathOnly(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return String(rawUrl || '').split('?')[0].slice(0, 120);
  }
}

const WORK_VIDEO_MARK_ATTR = 'data-xusheng-work-video';
const WORK_VIDEO_RULE_ATTR = 'data-xusheng-work-video-rule';
const WORK_VIDEO_WAIT_MS = 9000;

/**
 * Select the primary work <video> element on a direct work page and stamp it with
 * a DOM marker attribute so Path A (screenshot) and Path B (stream download) operate
 * on the exact same element.
 *
 * Priority:
 *   1) Ancestor chain (id/class/data-*) contains awemeId -> 'aweme_container'
 *   2) currentSrc host ends with .douyinvod.com -> 'douyinvod_host'
 *   3) Largest visible area -> 'largest_visible'
 *
 * Exclusion / demotion:
 *   - *.douyinstatic.com candidates never win when any non-douyinstatic candidate exists.
 *   - Rendered size < 100x100 or duration <= 3s candidates are demoted when a better/longer candidate exists.
 *
 * @param {import('playwright').Page} page
 * @param {{ awemeId?: string, preferMarked?: boolean }} [options]
 * @returns {Promise<object|null>}
 */
async function selectWorkVideo(page, { awemeId = '', preferMarked = true } = {}) {
  if (!page || page.isClosed?.()) return null;
  const effectiveAwemeId = String(awemeId || '').trim();
  return page
    .evaluate(
      ({ targetAwemeId, useMarked, markAttr, ruleAttr }) => {
        const allVideos = [...document.querySelectorAll('video')];
        const candidateCount = allVideos.length;
        if (candidateCount === 0) return null;

        const getHost = (rawUrl) => {
          if (!rawUrl) return '';
          try {
            const u = new URL(rawUrl, window.location.href);
            if (u.protocol === 'blob:' && u.pathname) {
              try {
                return String(new URL(u.pathname).hostname || '').toLowerCase();
              } catch {
                return '';
              }
            }
            return String(u.hostname || '').toLowerCase();
          } catch {
            return '';
          }
        };

        const hasAwemeIdInAncestors = (videoEl, idStr) => {
          if (!idStr) return false;
          let cur = videoEl;
          while (cur && cur.nodeType === 1 && cur.tagName !== 'HTML' && cur.tagName !== 'BODY') {
            if (cur.id && String(cur.id).includes(idStr)) return true;
            if (typeof cur.className === 'string' && cur.className.includes(idStr)) return true;
            if (cur.attributes) {
              for (let i = 0; i < cur.attributes.length; i += 1) {
                const attr = cur.attributes[i];
                if (!attr) continue;
                const attrName = String(attr.name || '').toLowerCase();
                if (attrName === 'id' || attrName === 'class' || attrName.startsWith('data-')) {
                  if (String(attr.value || '').includes(idStr)) return true;
                }
              }
            }
            cur = cur.parentElement;
          }
          return false;
        };

        const items = allVideos.map((v, idx) => {
          const r = v.getBoundingClientRect();
          const style = window.getComputedStyle(v);
          const styleVisible =
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            Number.parseFloat(style.opacity) !== 0;
          const largeEnough = r.width >= 100 && r.height >= 100;
          const inViewport =
            r.bottom > 0 &&
            r.top < window.innerHeight &&
            r.right > 0 &&
            r.left < window.innerWidth;
          const visible = largeEnough && inViewport && styleVisible;
          const area = Math.max(0, r.width) * Math.max(0, r.height);
          const duration = Number.isFinite(v.duration) ? v.duration : 0;
          const sourceEl = v.querySelector('source');
          const src = v.currentSrc || v.src || (sourceEl ? sourceEl.src : '') || '';
          const host = getHost(src);
          const isDouyinstatic = host === 'douyinstatic.com' || host.endsWith('.douyinstatic.com');
          const isDouyinvod = host === 'douyinvod.com' || host.endsWith('.douyinvod.com');
          const hasAweme = hasAwemeIdInAncestors(v, targetAwemeId);
          return {
            v,
            idx,
            r,
            area,
            largeEnough,
            visible,
            duration,
            readyState: Number(v.readyState || 0),
            videoWidth: Number(v.videoWidth || 0),
            videoHeight: Number(v.videoHeight || 0),
            src,
            host,
            isDouyinstatic,
            isDouyinvod,
            hasAweme,
            isMarked: v.getAttribute(markAttr) === '1',
          };
        });

        let chosen = useMarked ? items.find((x) => x.isMarked) || null : null;
        let selectionRule = '';

        if (chosen) {
          selectionRule = chosen.hasAweme
            ? 'aweme_container'
            : chosen.isDouyinvod
              ? 'douyinvod_host'
              : chosen.v.getAttribute(ruleAttr) || 'largest_visible';
        } else {
          const nonStatic = items.filter((x) => !x.isDouyinstatic);
          const pool = nonStatic.length > 0 ? nonStatic : items;

          const hasLargeCandidate = pool.some((x) => x.largeEnough);
          const maxDuration = Math.max(0, ...pool.map((x) => x.duration));
          for (const item of pool) {
            const smallDemoted = !item.largeEnough && hasLargeCandidate;
            const shortDemoted = item.duration > 0 && item.duration <= 3 && maxDuration > item.duration;
            item.demoted = smallDemoted || shortDemoted;
          }

          const nonDemoted = pool.filter((x) => !x.demoted);
          const rankedPool = nonDemoted.length > 0 ? nonDemoted : pool;

          rankedPool.sort((a, b) => {
            const aTier = a.hasAweme ? 3 : a.isDouyinvod ? 2 : a.visible ? 1 : 0;
            const bTier = b.hasAweme ? 3 : b.isDouyinvod ? 2 : b.visible ? 1 : 0;
            if (bTier !== aTier) return bTier - aTier;
            if (b.visible !== a.visible) return Number(b.visible) - Number(a.visible);
            const aReady = a.readyState >= 1 ? 1 : 0;
            const bReady = b.readyState >= 1 ? 1 : 0;
            if (bReady !== aReady) return bReady - aReady;
            if (b.area !== a.area) return b.area - a.area;
            if (b.duration !== a.duration) return b.duration - a.duration;
            return a.idx - b.idx;
          });

          chosen = rankedPool[0] || items[0];
          selectionRule = chosen.hasAweme
            ? 'aweme_container'
            : chosen.isDouyinvod
              ? 'douyinvod_host'
              : 'largest_visible';
        }

        if (!chosen) return null;

        for (const item of items) {
          if (item.v === chosen.v) {
            item.v.setAttribute(markAttr, '1');
            item.v.setAttribute(ruleAttr, selectionRule);
          } else {
            item.v.removeAttribute(markAttr);
            item.v.removeAttribute(ruleAttr);
          }
        }

        chosen.v.muted = true;
        return {
          readyState: chosen.readyState,
          currentTime: Number(chosen.v.currentTime || 0),
          duration: chosen.duration,
          videoWidth: chosen.videoWidth,
          videoHeight: chosen.videoHeight,
          currentSrc: chosen.src,
          selectionRule,
          candidateCount,
          rect: { x: chosen.r.x, y: chosen.r.y, width: chosen.r.width, height: chosen.r.height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      },
      {
        targetAwemeId: effectiveAwemeId,
        useMarked: Boolean(preferMarked),
        markAttr: WORK_VIDEO_MARK_ATTR,
        ruleAttr: WORK_VIDEO_RULE_ATTR,
      }
    )
    .catch(() => null);
}

/**
 * Playwright persistent-context driver implementing BrowserDriver for server/headless-capable automation.
 * Playwright is lazy-loaded inside open() so requiring this file without Playwright installed never throws.
 */
class PlaywrightBrowserDriver extends BrowserDriver {
  /**
   * @param {object} [options]
   * @param {string} [options.profileDir]
   * @param {boolean} [options.headless=false] - Headed by default; set true to run headless.
   * @param {Array<object>} [options.cookies]
   * @param {string} [options.cookiesPath]
   * @param {{ width: number, height: number }} [options.viewport]
   * @param {string} [options.locale='zh-CN']
   * @param {string} [options.timezoneId='Asia/Shanghai']
   * @param {boolean} [options.cleanProxyEnv=true]
   * @param {string} [options.ffmpegPath]
   * @param {object} [options.playwright] - Optional pre-resolved Playwright instance for testing.
   * @param {Function} [options.resolvePlaywrightFn] - Optional resolver override for testing.
   */
  constructor(options = {}) {
    super(options);
    this.kind = 'playwright';
    this.profileDir = options.profileDir || path.join(os.tmpdir(), 'douyin-pw-profile');
    this.headless = options.headless !== undefined ? Boolean(options.headless) : false;
    this.cookies = Array.isArray(options.cookies) ? options.cookies : null;
    this.cookiesPath = options.cookiesPath || '';
    this.viewport = options.viewport || { width: 1280, height: 800 };
    this.locale = options.locale || 'zh-CN';
    this.timezoneId = options.timezoneId || 'Asia/Shanghai';
    this.cleanProxyEnv = options.cleanProxyEnv !== false;
    this.ffmpegPath = options.ffmpegPath || '';
    this._injectedPlaywright = options.playwright || null;
    this._resolvePlaywrightFn = typeof options.resolvePlaywrightFn === 'function' ? options.resolvePlaywrightFn : resolvePlaywright;

    this.playwright = null;
    this.playwrightSource = '';
    this.context = null;
    this._openingPromise = null;
    this.chatPage = null;
    this.workPage = null;
    this._workAwemeId = '';
    this._workUrl = '';
    this._workCommentRecords = [];
    this._workStreamCandidates = [];
    this._workListenerAttached = false;
  }

  async _checkAndReportRisk(page, surface) {
    if (!page || !this.context) return { exitCode: EXIT_CODE.OK, kind: 'ok' };
    const state = await detectSafetyState(page, this.context);
    if (state.exitCode !== EXIT_CODE.OK) {
      this.emitRiskSignal({
        kind: state.kind,
        exitCode: state.exitCode,
        reason: state.reason,
        url: state.url || String(page.url?.() || ''),
        surface,
      });
    }
    return state;
  }

  _loadCookiesToInject(overrideCookies, overrideCookiesPath) {
    if (Array.isArray(overrideCookies) && overrideCookies.length) {
      return sanitizeCookiesForContext(overrideCookies);
    }
    const targetPath = overrideCookiesPath || this.cookiesPath;
    if (targetPath && fs.existsSync(targetPath)) {
      const raw = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      return sanitizeCookiesForContext(raw);
    }
    if (Array.isArray(this.cookies) && this.cookies.length) {
      return sanitizeCookiesForContext(this.cookies);
    }
    return [];
  }

  /** @override */
  async open(options = {}) {
    if (this.context) {
      return { ok: true, playwrightSource: this.playwrightSource, headless: this.headless };
    }
    if (this._openingPromise) {
      return this._openingPromise;
    }
    this._openingPromise = (async () => {
      fs.mkdirSync(this.profileDir, { recursive: true });

      if (this._injectedPlaywright) {
        this.playwright = this._injectedPlaywright;
        this.playwrightSource = 'injected';
      } else {
        const resolved = this._resolvePlaywrightFn({ workDir: options.workDir });
        this.playwright = resolved.playwright;
        this.playwrightSource = resolved.source;
      }

      const headless = options.headless !== undefined ? Boolean(options.headless) : this.headless;
      const { launchTarget, label } = resolveBrowserChoice(this.playwright);
      const launchEnv = this.cleanProxyEnv ? buildCleanBrowserEnv() : { ...process.env };
      const launchArgs = Array.isArray(options.args) ? options.args : [...DEFAULT_LAUNCH_ARGS];

      this.context = await this.playwright.chromium.launchPersistentContext(this.profileDir, {
        ...launchTarget,
        headless,
        locale: this.locale,
        timezoneId: this.timezoneId,
        viewport: this.viewport,
        env: launchEnv,
        args: launchArgs,
      });

      const sanitizedCookies = this._loadCookiesToInject(options.cookies, options.cookiesPath);
      if (sanitizedCookies.length) {
        await this.context.addCookies(sanitizedCookies);
      }

      return {
        ok: true,
        playwrightSource: this.playwrightSource,
        browserLabel: label,
        headless,
        cookiesInjected: sanitizedCookies.length,
      };
    })();
    try {
      return await this._openingPromise;
    } finally {
      this._openingPromise = null;
    }
  }

  /** @override */
  async close() {
    this._workListenerAttached = false;
    this.chatPage = null;
    this.workPage = null;
    if (this.context) {
      try {
        await this.context.close();
      } catch {
        // ignore close errors
      }
      this.context = null;
    }
  }

  async _ensureContext() {
    if (!this.context) {
      await this.open();
    }
    return this.context;
  }

  async _ensureChatPage() {
    const context = await this._ensureContext();
    if (this.chatPage && !this.chatPage.isClosed?.()) return this.chatPage;
    const pages = typeof context.pages === 'function' ? context.pages() : [];
    this.chatPage = pages.find((p) => p !== this.workPage && !p.isClosed?.()) || (await context.newPage());
    return this.chatPage;
  }

  /** @override */
  async openChatPage({ url = CHAT_URL, waitReady = true, timeout = 20000 } = {}) {
    const page = await this._ensureChatPage();
    const currentUrl = String(page.url?.() || '');
    if (!currentUrl || currentUrl === 'about:blank' || (url !== CHAT_URL && currentUrl !== url) || !currentUrl.includes('/chat')) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.max(10000, timeout) });
    }

    if (!waitReady) {
      const safety = await this._checkAndReportRisk(page, 'chat');
      return { ok: safety.exitCode === EXIT_CODE.OK, url: String(page.url?.() || url), ready: Boolean(safety.hasChatUi), safety };
    }

    const started = Date.now();
    while (Date.now() - started < timeout) {
      const state = await this._checkAndReportRisk(page, 'chat');
      if (state.exitCode !== EXIT_CODE.OK) {
        return { ok: false, url: state.url, ready: false, safety: state };
      }
      if (state.hasChatUi) {
        await sleep(300);
        const recheck = await this._checkAndReportRisk(page, 'chat');
        return { ok: recheck.exitCode === EXIT_CODE.OK, url: recheck.url, ready: recheck.exitCode === EXIT_CODE.OK, safety: recheck };
      }
      await sleep(500);
    }

    const finalState = await this._checkAndReportRisk(page, 'chat');
    if (finalState.hasChatUi && finalState.exitCode === EXIT_CODE.OK) {
      return { ok: true, url: finalState.url, ready: true, safety: finalState };
    }
    throw new Error('抖音聊天页面未加载完成，请在登录窗口确认已经登录并进入私信页');
  }

  /** @override */
  async listConversations({ lightweight = false } = {}) {
    const page = await this._ensureChatPage();
    const raw = await page.evaluate(
      ({ timeReSource, extractPreviewSrc, extractTimeSrc, extractStreakSrc, lightweightMode }) => {
        const wrapper = document.querySelector('[class*="conversationConversationListwrapper"]');
        if (!wrapper) return [];
        const CONVERSATION_TIME_RE = new RegExp(timeReSource);
        const extractConversationPreview = eval(`(${extractPreviewSrc})`);
        const extractConversationTimeLabel = eval(`(${extractTimeSrc})`);
        const extractStreakCount = eval(`(${extractStreakSrc})`);

        const nodes = [...wrapper.querySelectorAll('[class*="conversationConversationItemwrapper"]')];
        const seen = new Set();
        return nodes
          .map((node) => {
            const lines = (node.innerText || '')
              .split(/\n+/)
              .map((v) => v.trim())
              .filter(Boolean);
            const image = node.querySelector('img');
            const name = lines[0] || '';
            if (!name || name.length > 40 || seen.has(name)) return null;
            seen.add(name);

            const unreadNode = node.querySelector('[class*="unread" i], [data-e2e*="unread" i], [aria-label*="未读"]');
            const unreadLabel = (
              unreadNode?.innerText ||
              unreadNode?.textContent ||
              unreadNode?.getAttribute('aria-label') ||
              ''
            ).trim();
            const unread = Boolean(unreadNode);
            const unreadCount = Number((unreadLabel.match(/\d+/) || [unread ? 1 : 0])[0]) || (unread ? 1 : 0);

            if (lightweightMode) {
              return { id: name, name, unread, unreadCount };
            }

            const previewNode = node.querySelector('[class*="ConversationItemHinttextBox"]');
            const timeNode = node.querySelector('[class*="time" i], [class*="date" i], [class*="ConversationItemtime" i]');
            const streakNode = node.querySelector('[class*="commonStreaknormalText"]');
            const streakText = streakNode?.innerText || streakNode?.textContent || '';
            let preview = extractConversationPreview(
              lines,
              previewNode?.innerText || previewNode?.textContent || '',
              streakText
            );
            const sentAtLabel = extractConversationTimeLabel(
              lines,
              timeNode?.innerText || timeNode?.textContent || ''
            );
            const mediaHint = node.querySelector(
              'video, [class*="video" i], [class*="player" i], [class*="sticker" i], [class*="emoji" i], [class*="card" i]'
            );
            if (mediaHint && !/(?:视频|图集|图片|动图|表情|分享|作品|播放|▶|⏵|媒体)/i.test(preview)) {
              preview = '[媒体] ' + (preview || '复合消息');
            }
            const fire = extractStreakCount(streakText, lines);
            const fromMe = lines.slice(1).some((l) => /^你[：:]/.test(l.trim())) ? true : null;
            const messageKey = unread ? preview + '\u241f' + (unreadLabel || 'unread') : preview;
            return {
              id: name,
              name,
              avatar: image?.src || '',
              fire,
              preview,
              messageKey,
              unread,
              unreadLabel,
              unreadCount,
              fromMe,
              sentAtLabel,
            };
          })
          .filter(Boolean);
      },
      {
        timeReSource: CONVERSATION_TIME_RE.source,
        extractPreviewSrc: extractConversationPreview.toString(),
        extractTimeSrc: extractConversationTimeLabel.toString(),
        extractStreakSrc: extractStreakCount.toString(),
        lightweightMode: lightweight,
      }
    );

    return raw.filter((c) => c && c.name && !isJunkContactName(c.name));
  }

  /** @override */
  async openConversation(name, { timeout = 6000 } = {}) {
    const page = await this._ensureChatPage();
    const targetName = String(name || '').trim();
    if (!targetName) throw new Error('联系人名称不能为空');

    const checkTargetFn = (target) => {
      const editor = document.querySelector(
        '[class*="messageEditorimChatEditorContainer"] [contenteditable="true"], [class*="messageEditorimChatEditorContainer"] textarea, [contenteditable="true"][data-placeholder]'
      );
      const hasEmpty = Boolean(document.querySelector('[class*="RightPanelEmpty"]'));
      if (!editor || hasEmpty) return { ready: false, reason: 'editor_not_ready' };

      const wrapper = document.querySelector('[class*="conversationConversationListwrapper"]');
      const rows = wrapper ? [...wrapper.querySelectorAll('[class*="conversationConversationItemwrapper"]')] : [];
      let activeName = '';
      for (const row of rows) {
        const cls = String(row.className || '') + ' ' + [...row.children].map((c) => c.className || '').join(' ');
        if (
          /(?:^|[\s_-])(active|selected|current|focus|is-active)(?:[\s_-]|$)/i.test(cls) ||
          row.getAttribute('aria-selected') === 'true'
        ) {
          activeName = ((row.innerText || '').split(/\n+/)[0] || '').trim();
          break;
        }
      }

      const headers = [
        ...document.querySelectorAll(
          '[class*="imChatHeader" i], [class*="ChatHeader" i], [class*="chatHeader" i], [class*="headerTitle" i], [class*="chatTitle" i], [class*="conversationTitle" i], [class*="RightPanel" i] [class*="header" i], [class*="RightPanel" i] [class*="title" i], [class*="name" i]'
        ),
      ].filter((n) => {
        const r = n.getBoundingClientRect();
        return r.left > 200 && r.top >= 0 && r.top <= 120 && r.width > 20 && r.height > 10;
      });
      const headerText = headers.map((n) => (n.innerText || n.textContent || '').trim()).join(' ');

      const isTargetMatch =
        (activeName && (activeName === target || activeName.includes(target) || target.includes(activeName))) ||
        (headerText && (headerText.includes(target) || target.includes(headerText)));

      const isOthers =
        (activeName && activeName !== target && !activeName.includes(target) && !target.includes(activeName)) ||
        (headerText &&
          !headerText.includes(target) &&
          rows.some((r) => {
            const n = ((r.innerText || '').split(/\n+/)[0] || '').trim();
            return n && n !== target && headerText.includes(n);
          }));

      if (isOthers && !isTargetMatch) {
        return { ready: false, activeName, headerText, isOthers: true };
      }
      if (isTargetMatch) {
        return { ready: true, activeName, headerText };
      }
      return { ready: false, activeName, headerText, isOthers: false };
    };

    const initial = await page.evaluate(checkTargetFn, targetName).catch(() => null);
    if (initial?.ready) {
      return { ok: true, activeName: initial.activeName || targetName, headerText: initial.headerText || '' };
    }

    const point = await page
      .evaluate((target) => {
        const wrapper = document.querySelector('[class*="conversationConversationListwrapper"]');
        if (!wrapper) return null;
        const rows = [...wrapper.querySelectorAll('[class*="conversationConversationItemwrapper"]')];
        const row =
          rows.find((node) => ((node.innerText || '').split(/\n+/)[0] || '').trim() === target) ||
          rows.find((node) => (node.innerText || '').includes(target));
        if (!row) return null;
        row.scrollIntoView({ block: 'nearest' });
        const rect = row.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      }, targetName)
      .catch(() => null);

    if (!point) throw new Error(`没有在当前私信列表中找到联系人：${name}`);

    await page.mouse.click(point.x, point.y);

    const started = Date.now();
    let lastDomClickAt = 0;
    let lastActiveName = '';
    while (Date.now() - started < timeout) {
      const check = await page.evaluate(checkTargetFn, targetName).catch(() => null);
      if (check?.ready) {
        await this._checkAndReportRisk(page, 'chat');
        return { ok: true, activeName: check.activeName || targetName, headerText: check.headerText || '' };
      }
      if (check?.activeName) lastActiveName = check.activeName;

      if (Date.now() - lastDomClickAt >= 500) {
        lastDomClickAt = Date.now();
        await page
          .evaluate((target) => {
            const rows = [...document.querySelectorAll('[class*="conversationConversationItemwrapper"]')];
            const row =
              rows.find((node) => ((node.innerText || '').split(/\n+/)[0] || '').trim() === target) ||
              rows.find((node) => (node.innerText || '').includes(target));
            if (!row) return false;
            row.scrollIntoView({ block: 'nearest' });
            row.click();
            row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
            row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            return true;
          }, targetName)
          .catch(() => false);
      }
      await sleep(150);
    }

    throw new Error(`点击联系人后未成功切换到目标聊天窗口：期望“${targetName}”，当前停留在“${lastActiveName || '其他会话'}”`);
  }

  /** @override */
  async readMessages({ maxCount, limit } = {}) {
    const page = await this._ensureChatPage();
    const cap = Math.max(1, Math.min(100, Number(maxCount ?? limit ?? 20) || 20));
    return page.evaluate(
      ({ rowSelector, mediaSelector, editorSelector, pickRoleSrc, capCount }) => {
        const pickLatestChatMessageRole = eval(`(${pickRoleSrc})`);
        const editor = document.querySelector(editorSelector);
        const editorRect = editor?.getBoundingClientRect() || null;

        const primary = [...document.querySelectorAll('[class*="MessageItemTextcontainer"]')];
        const candidates = primary.length
          ? primary
          : [...document.querySelectorAll('[class*="messageItem"], [data-e2e*="message-item"], ' + rowSelector + ', ' + mediaSelector)];

        const rows = candidates
          .filter((node, index) => {
            const rect = node.getBoundingClientRect();
            if (!rect.width || !rect.height) return false;
            return !candidates.some(
              (other, otherIndex) =>
                otherIndex !== index &&
                other.parentElement === node &&
                other.getBoundingClientRect().height >= rect.height * 0.7
            );
          })
          .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);

        const messages = [];
        for (const node of rows) {
          const rawLines = (node.innerText || '')
            .split(/\n+/)
            .map((part) => part.trim())
            .filter(Boolean);
          const text = rawLines
            .filter((part) => !/^(已读|未读|\d{1,2}:\d{2}|昨天|今天)$/.test(part))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (!text || text.length > 500) continue;

          const row = node.closest(rowSelector) || node;
          const rowRect = row.getBoundingClientRect();
          let signature = '';
          for (let current = row, depth = 0; current && depth < 4; current = current.parentElement, depth += 1) {
            signature += ' ' + String(current.className || '');
          }
          const me =
            /isFromMe|MessageItemTextisFromMe/i.test(signature) ||
            /(?:^|[\s_-])(self|mine|my|right|send|owner)(?:[\s_-]|$)/i.test(signature);
          const them = /(?:^|[\s_-])(other|left|receive|peer)(?:[\s_-]|$)/i.test(signature);
          const bubble = node.querySelector('[class*="content"], [class*="text"], [class*="bubble"]') || node;
          const bubbleRect = bubble.getBoundingClientRect();
          const rowStyle = window.getComputedStyle(row);
          const isFlexEnd = rowStyle.justifyContent === 'flex-end' || rowStyle.flexDirection === 'row-reverse';
          const distRight = Math.abs(rowRect.right - bubbleRect.right);
          const distLeft = Math.abs(bubbleRect.left - rowRect.left);

          const avatar = row.querySelector('[class*="avatar" i], img[src*="avatar"], [class*="Avatar" i]');
          const ar = avatar ? avatar.getBoundingClientRect() : null;
          const avatarRect = ar && ar.width > 0 ? { left: ar.left, width: ar.width } : null;

          const roleRaw = pickLatestChatMessageRole(
            [
              {
                withinMessageRow: true,
                rect: { top: rowRect.top, left: bubbleRect.left, width: bubbleRect.width, height: bubbleRect.height },
                avatarRect,
                distRight,
                distLeft,
                avatarDistRight: avatarRect ? Math.abs(rowRect.right - (avatarRect.left + avatarRect.width)) : null,
                avatarDistLeft: avatarRect ? Math.abs(avatarRect.left - rowRect.left) : null,
                isRightAligned: isFlexEnd || distRight + 30 < distLeft,
                isLeftAligned: distLeft + 30 < distRight,
                me,
                them,
              },
            ],
            {
              innerWidth: window.innerWidth,
              editorRect: editorRect ? { left: editorRect.left, width: editorRect.width } : null,
            }
          );

          const role = roleRaw === 'me' ? 'me' : 'contact';
          const last = messages[messages.length - 1];
          if (!last || last.role !== role || last.text !== text) {
            messages.push({ role, text });
          }
        }
        return messages.slice(-capCount);
      },
      {
        rowSelector: CHAT_MESSAGE_ROW_SELECTOR,
        mediaSelector: CHAT_MESSAGE_MEDIA_SELECTOR,
        editorSelector: EDITOR_SELECTOR,
        pickRoleSrc: pickLatestChatMessageRole.toString(),
        capCount: cap,
      }
    );
  }

  /** @override */
  async focusEditor({ timeout = 8000, selectAll = false, checkOnly = false } = {}) {
    const page = await this._ensureChatPage();
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const editor = await page
        .evaluate(
          ({ sel, shouldFocus, shouldSelect }) => {
            const node = document.querySelector(sel);
            if (!node) return null;
            const disabled = Boolean(node.disabled || node.getAttribute('aria-disabled') === 'true');
            if (!disabled && shouldFocus) {
              node.focus();
              if (shouldSelect) {
                if ('select' in node) node.select();
                else {
                  const selection = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  selection.removeAllRanges();
                  selection.addRange(range);
                }
              }
            }
            return {
              ok: !disabled,
              tag: node.tagName,
              disabled,
              placeholder: node.getAttribute('placeholder') || node.getAttribute('data-placeholder') || '',
            };
          },
          { sel: EDITOR_SELECTOR, shouldFocus: !checkOnly, shouldSelect: Boolean(selectAll) }
        )
        .catch(() => null);
      if (editor && !editor.disabled) return editor;
      await sleep(300);
    }
    throw new Error('已找到联系人，但没有找到可用的私信输入框');
  }

  /** @override */
  async insertText(text, { allowedDrafts = [] } = {}) {
    const page = await this._ensureChatPage();
    const value = String(text || '').trim();
    const state = await page.evaluate(
      ({ sel, val }) => {
        const editor = document.querySelector(sel);
        if (!editor || editor.disabled || editor.getAttribute('aria-disabled') === 'true') return { ok: false };
        const current = 'value' in editor ? editor.value : editor.innerText;
        const normalized = [...String(current || '')]
          .filter((c) => ![0x200b, 0x200c, 0x200d, 0xfeff].includes(c.charCodeAt(0)))
          .join('')
          .trim();
        if (normalized && normalized !== val) return { ok: false, occupied: true, current };
        if (normalized === val) return { ok: true, current };
        editor.focus();
        if ('value' in editor) {
          editor.value = val;
        } else {
          const selection = window.getSelection();
          selection.removeAllRanges();
          const range = document.createRange();
          range.selectNodeContents(editor);
          selection.addRange(range);
          if (!document.execCommand('insertText', false, val)) editor.textContent = val;
        }
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: val }));
        const updated = 'value' in editor ? editor.value : editor.innerText;
        const normalizedUpdated = [...String(updated || '')]
          .filter((c) => ![0x200b, 0x200c, 0x200d, 0xfeff].includes(c.charCodeAt(0)))
          .join('')
          .trim();
        return { ok: normalizedUpdated === val, current: updated };
      },
      { sel: EDITOR_SELECTOR, val: value }
    );

    if (state?.occupied) {
      const currentDraft = normalizeEditorText(state.current);
      const allowed = [value, ...(Array.isArray(allowedDrafts) ? allowedDrafts : [])].map(normalizeEditorText).filter(Boolean);
      if (!allowed.includes(currentDraft)) throw new Error('The message editor already contains unsent text');
      return { ok: true, occupied: true, acceptedExistingDraft: true, current: currentDraft };
    }

    if (!state?.ok) {
      await this.focusEditor({ selectAll: true, checkOnly: false });
      await page.keyboard.insertText(value);
      await sleep(150);
      const inserted = await page
        .evaluate(
          ({ sel, val }) => {
            const editor = document.querySelector(sel);
            const current = editor ? ('value' in editor ? editor.value : editor.innerText) : '';
            return (
              [...String(current || '')]
                .filter((c) => ![0x200b, 0x200c, 0x200d, 0xfeff].includes(c.charCodeAt(0)))
                .join('')
                .trim() === val
            );
          },
          { sel: EDITOR_SELECTOR, val: value }
        )
        .catch(() => false);
      if (!inserted) throw new Error('私信内容没有成功写入输入框，抖音页面结构可能已经更新');
    }

    return { ok: true, current: value };
  }

  /** @override */
  async clickSend({ timeout = 5000 } = {}) {
    const page = await this._ensureChatPage();
    const beforeText = await page.evaluate((sel) => {
      const editor = document.querySelector(sel);
      return editor ? ('value' in editor ? editor.value : editor.innerText) : '';
    }, EDITOR_SELECTOR);
    if (!normalizeEditorText(beforeText)) throw new Error('Cannot send an empty message');

    const target = await page.evaluate(FIND_SEND_TARGET_JS);
    const point = target ? { x: target.x, y: target.y } : null;

    const pressEnter = async () => {
      await page
        .evaluate((sel) => {
          const editor = document.querySelector(sel);
          if (editor) {
            editor.focus();
            editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          }
        }, EDITOR_SELECTOR)
        .catch(() => {});
      await page.keyboard.press('Enter').catch(() => {});
    };

    if (target && !target.fallback && point) {
      await page.mouse.click(point.x, point.y);
    } else {
      await pressEnter();
    }

    const started = Date.now();
    let fallbackAttempted = false;
    while (Date.now() - started < timeout) {
      await sleep(250);
      const after = await page.evaluate((sel) => {
        const editor = document.querySelector(sel);
        return {
          found: Boolean(editor),
          text: editor ? ('value' in editor ? editor.value : editor.innerText) : '',
        };
      }, EDITOR_SELECTOR);
      if (after?.found && !normalizeEditorText(after.text)) return { ok: true };
      if (!fallbackAttempted && Date.now() - started >= 800) {
        fallbackAttempted = true;
        await pressEnter();
        if (point) await page.mouse.click(point.x, point.y);
      } else if (Date.now() - started >= 2500) {
        await pressEnter();
      }
    }
    throw new Error(
      `Douyin did not confirm the message was sent; send point=${point ? `(${point.x}, ${point.y})` : 'none'}${target?.fallback ? ' (fallback coordinate)' : ''}`
    );
  }

  /** @override */
  async captureChatPage({ clip, path: filePath, fullPage = false, encoding = 'buffer' } = {}) {
    const page = await this._ensureChatPage();
    const shotOpts = {
      ...(clip ? { clip } : {}),
      ...(filePath ? { path: filePath } : {}),
      fullPage: Boolean(fullPage && !clip),
    };
    const buf = await page.screenshot(shotOpts);
    if (encoding === 'dataUrl') {
      return `data:image/png;base64,${Buffer.from(buf).toString('base64')}`;
    }
    return buf;
  }

  async _ensureWorkPage() {
    const context = await this._ensureContext();
    if (this.workPage && !this.workPage.isClosed?.()) return this.workPage;
    this.workPage = await context.newPage();
    this._workListenerAttached = false;
    return this.workPage;
  }

  _attachWorkListeners(page) {
    if (this._workListenerAttached) return;
    this._workListenerAttached = true;
    page.on('response', async (res) => {
      try {
        const url = String(res.url?.() || '');
        const headers = typeof res.headers === 'function' ? res.headers() : {};
        const ct = String(headers['content-type'] || '');
        const cl = Number(headers['content-length'] || 0);

        if (/^video\//i.test(ct) || /douyinvod\.com|v\d+-web\.|bytevcloud/i.test(url)) {
          if (!/douyinstatic\.com|\.js(?:\?|$)|\.css(?:\?|$)|\.png(?:\?|$)|\.jpg(?:\?|$)|\.webp(?:\?|$)/i.test(url)) {
            this._workStreamCandidates.push({
              url,
              host: safeHost(url),
              status: res.status(),
              contentType: ct,
              contentLength: cl,
            });
          }
        }

        if (/aweme\/v1\/web\/comment\/list/i.test(url)) {
          const rec = {
            pathOnly: safePathOnly(url),
            status: res.status(),
            commentsArrayLen: 0,
            items: [],
            comments: [],
            structuredComments: [],
            parseError: null,
          };
          try {
            const json = await res.json();
            const parsed = parseCommentListPayload(json, 50);
            rec.commentsArrayLen = parsed.totalLen;
            rec.items = parsed.items;
            rec.comments = parsed.comments;
            rec.structuredComments = parsed.structuredComments;
          } catch (err) {
            rec.parseError = err.message;
          }
          this._workCommentRecords.push(rec);
        }
      } catch {
        // ignore listener errors
      }
    });
  }

  /** @override */
  async openWorkPage(url, { waitMs = 1500, timeout = 30000 } = {}) {
    if (!url || !String(url).trim()) {
      throw new Error('openWorkPage requires a direct work URL');
    }
    const targetUrl = String(url).trim();
    const page = await this._ensureWorkPage();
    this._attachWorkListeners(page);

    this._workUrl = targetUrl;
    this._workAwemeId = extractAwemeIdFromUrl(targetUrl);
    this._workCommentRecords = [];
    this._workStreamCandidates = [];

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout });
    if (waitMs > 0) await sleep(waitMs);

    await page
      .evaluate(() => {
        try {
          document.querySelectorAll('video').forEach((v) => {
            v.pause();
            v.muted = true;
          });
        } catch {
          // ignore
        }
      })
      .catch(() => {});

    const safety = await this._checkAndReportRisk(page, 'work');
    if (safety.exitCode !== EXIT_CODE.OK) {
      return {
        ok: false,
        url: safety.url || targetUrl,
        awemeId: this._workAwemeId,
        isNotePage: /\/note\//i.test(targetUrl),
        redirectMismatch: false,
        safety,
      };
    }

    const loadedUrl = String(page.url?.() || targetUrl);
    const loadedId = extractAwemeIdFromUrl(loadedUrl);
    const redirectMismatch = Boolean(this._workAwemeId && loadedId && loadedId !== this._workAwemeId);

    return {
      ok: !redirectMismatch,
      url: loadedUrl,
      awemeId: this._workAwemeId,
      isNotePage: /\/note\//i.test(loadedUrl),
      redirectMismatch,
      safety,
    };
  }

  /**
   * Capture frames from the currently open work page using BOTH paths:
   * - Path A: Playwright page.screenshot({ clip }) (never uses canvas getImageData)
   * - Path B: video.currentSrc -> download with session headers -> vendor\ffmpeg frame extraction + luma stats
   * @override
   */
  async captureWorkFrames({ maxFrames = 2, ratios, outputDir = '', ffmpegPath = '', settleMs = 450, awemeId = '', waitTimeoutMs = WORK_VIDEO_WAIT_MS } = {}) {
    const empty = {
      ok: false,
      path1Passed: false,
      path2Passed: false,
      frames: [],
      labels: [],
      decoded: 0,
      durationSec: 0,
      video: null,
      path1Frames: [],
      path2Frames: [],
      streamDownload: { ok: false, bytes: 0, error: 'not_attempted' },
      ffmpegFound: false,
      ffmpegPath: null,
      albumDataUrls: [],
      albumLabels: [],
      albumCount: 0,
    };
    const page = this.workPage;
    if (!page || page.isClosed?.()) return empty;

    const ffmpeg = findFfmpegPath(ffmpegPath);
    const frameLimit = Math.max(1, Math.min(4, Math.floor(Number(maxFrames) || 2)));
    const tempDir = outputDir || fs.mkdtempSync(path.join(os.tmpdir(), 'xusheng-pw-frames-'));
    const shouldCleanupTempDir = !outputDir;
    const effectiveAwemeId = String(
      awemeId || this._workAwemeId || extractAwemeIdFromUrl(page.url?.() || '') || ''
    ).trim();

    try {
      // Poll up to ~9s for an aweme_container or douyinvod_host candidate with readyState >= 1
      let metrics = null;
      let usedFallback = false;
      let fallbackReason = null;
      const waitLimitMs = Math.max(500, Number(waitTimeoutMs) || WORK_VIDEO_WAIT_MS);
      const waitStarted = Date.now();
      while (Date.now() - waitStarted < waitLimitMs) {
        metrics = await selectWorkVideo(page, { awemeId: effectiveAwemeId, preferMarked: false });
        const isPriority =
          metrics && (metrics.selectionRule === 'aweme_container' || metrics.selectionRule === 'douyinvod_host');
        if (isPriority && metrics.readyState >= 1 && (metrics.duration > 0 || metrics.videoWidth > 0)) {
          break;
        }
        await sleep(250);
      }

      const isPriorityReady =
        metrics &&
        (metrics.selectionRule === 'aweme_container' || metrics.selectionRule === 'douyinvod_host') &&
        metrics.readyState >= 1 &&
        (metrics.duration > 0 || metrics.videoWidth > 0);
      if (!isPriorityReady) {
        const finalCheck = await selectWorkVideo(page, { awemeId: effectiveAwemeId, preferMarked: false });
        if (finalCheck) metrics = finalCheck;
        if (metrics) {
          if (metrics.selectionRule !== 'aweme_container' && metrics.selectionRule !== 'douyinvod_host') {
            usedFallback = true;
            fallbackReason = 'no_priority_candidate_timeout';
          } else if (metrics.readyState < 1) {
            usedFallback = true;
            fallbackReason = 'priority_not_ready_timeout';
          }
        }
      }

      if (!metrics) {
        return { ...empty, ffmpegFound: Boolean(ffmpeg), ffmpegPath: ffmpeg || null };
      }

      if (usedFallback) {
        console.warn(
          `[playwright-driver] captureWorkFrames fallback (${fallbackReason}): rule=${metrics.selectionRule}, candidates=${metrics.candidateCount}, host=${safeHost(metrics.currentSrc)}`
        );
      }

      const computeSeekPlan = (durSec) => {
        const safeDur = durSec > 0 ? durSec : 10;
        const rList = Array.isArray(ratios) && ratios.length
          ? ratios.slice(0, frameLimit)
          : safeDur < 2
            ? [0.5]
            : [0.4, 0.75].slice(0, frameLimit);
        const points = rList.map((r) => {
          if (safeDur <= 0.6) return Number((safeDur * r).toFixed(2));
          return Number(Math.max(0.2, Math.min(safeDur - 0.15, safeDur * r)).toFixed(2));
        });
        return { safeDur, rList, points };
      };

      const { rList: ratioList, points: seekPointsSec } = computeSeekPlan(metrics.duration);

      const path1Frames = [];
      const path2Frames = [];
      const path1DataUrls = [];
      const path2DataUrls = [];
      const path1Labels = [];
      const path2Labels = [];

      // Path A: Page screenshot clip path (Playwright page.screenshot, never canvas getImageData)
      for (let i = 0; i < seekPointsSec.length; i += 1) {
        const targetSec = seekPointsSec[i];
        const selectedForSeek = await selectWorkVideo(page, { awemeId: effectiveAwemeId, preferMarked: true });
        const seekRes = await page
          .evaluate(({ t, markAttr }) => {
            return new Promise((resolve) => {
              const v = document.querySelector(`video[${markAttr}="1"]`);
              if (!v) return resolve({ ok: false, error: 'no_video' });
              let done = false;
              const finish = (via) => {
                if (done) return;
                done = true;
                v.removeEventListener('seeked', onSeeked);
                const r = v.getBoundingClientRect();
                resolve({
                  ok: true,
                  via,
                  currentTime: v.currentTime,
                  rect: { x: r.x, y: r.y, width: r.width, height: r.height },
                  viewport: { width: window.innerWidth, height: window.innerHeight },
                });
              };
              const onSeeked = () => finish('seeked');
              v.addEventListener('seeked', onSeeked, { once: true });
              try {
                v.pause();
                v.muted = true;
                v.currentTime = t;
              } catch (err) {
                return resolve({ ok: false, error: err.message });
              }
              setTimeout(() => finish('timeout_2s'), 2000);
            });
          }, { t: targetSec, markAttr: WORK_VIDEO_MARK_ATTR })
          .catch((err) => ({ ok: false, error: err.message }));

        if (settleMs > 0) await sleep(settleMs);
        const shotPath = path.join(tempDir, `frame-shot-${i + 1}.png`);
        let shotErr = null;
        let clipBox = null;
        let shotBuf = null;
        try {
          const rawRect = seekRes?.rect || selectedForSeek?.rect || metrics.rect;
          const vp = seekRes?.viewport || selectedForSeek?.viewport || metrics.viewport;
          clipBox = clampBoxToViewport(rawRect, vp);
          shotBuf = await page.screenshot({ path: shotPath, clip: clipBox });
        } catch (err) {
          shotErr = err.message;
        }
        const stats = shotErr ? { ok: false, bytes: 0, error: shotErr } : computeImageLumaStats(ffmpeg, shotPath);
        const nonBlack = Boolean(stats.nonBlack);
        path1Frames.push({
          method: 'screenshot',
          file: shotPath,
          targetTimeSec: targetSec,
          actualTimeSec: seekRes?.ok ? Number(Number(seekRes.currentTime || 0).toFixed(2)) : null,
          clip: clipBox,
          bytes: stats.bytes || 0,
          meanLuma: stats.meanLuma ?? null,
          stdev: stats.stdev ?? null,
          variance: stats.variance ?? null,
          nonBlack,
          error: stats.error || null,
        });
        if (nonBlack && shotBuf) {
          path1DataUrls.push(`data:image/png;base64,${Buffer.from(shotBuf).toString('base64')}`);
          path1Labels.push(`正片截图@${Math.round(ratioList[i] * 100)}%`);
        }
      }

      // Path B: Re-run selector for fresh metrics before selecting stream (never reuse stale initial metrics.currentSrc)
      const freshMetrics = await selectWorkVideo(page, { awemeId: effectiveAwemeId, preferMarked: true });
      const finalMetrics = freshMetrics || metrics;
      const { safeDur: finalDuration, rList: finalRatioList, points: finalSeekPointsSec } = computeSeekPlan(
        finalMetrics.duration > 0 ? finalMetrics.duration : metrics.duration
      );

      let streamUrl = '';
      let streamSourceType = '';
      if (/^(?:https?|file):\/\//i.test(finalMetrics.currentSrc)) {
        streamUrl = finalMetrics.currentSrc;
        streamSourceType = 'video.currentSrc';
      } else if (this._workStreamCandidates.length > 0) {
        const sorted = [...this._workStreamCandidates].sort((a, b) => {
          const aVid = /^video\//i.test(a.contentType) ? 1 : 0;
          const bVid = /^video\//i.test(b.contentType) ? 1 : 0;
          if (bVid !== aVid) return bVid - aVid;
          return (b.contentLength || 0) - (a.contentLength || 0);
        });
        streamUrl = sorted[0].url;
        streamSourceType = 'network_response';
      }

      let localVideoPath = '';
      let downloadInfo = {
        sourceType: streamSourceType || null,
        host: streamUrl ? safeHost(streamUrl) : null,
        src: streamUrl ? safePathOnly(streamUrl) : null,
        ok: false,
        bytes: 0,
        error: 'no_stream_url',
      };
      if (streamUrl) {
        if (/^file:\/\//i.test(streamUrl)) {
          try {
            const p = fileURLToPath(streamUrl);
            if (fs.existsSync(p)) {
              localVideoPath = p;
              downloadInfo = {
                sourceType: 'file_currentSrc',
                host: 'file',
                src: safePathOnly(streamUrl),
                ok: true,
                statusCode: 200,
                bytes: fs.statSync(p).size,
                contentType: 'video/mp4',
                truncatedByLimit: false,
                error: null,
              };
            } else {
              downloadInfo = { sourceType: 'file_currentSrc', host: 'file', src: safePathOnly(streamUrl), ok: false, bytes: 0, error: 'local_file_missing' };
            }
          } catch (err) {
            downloadInfo = { sourceType: 'file_currentSrc', host: 'file', src: safePathOnly(streamUrl), ok: false, bytes: 0, error: err.message };
          }
        } else {
          const streamSamplePath = path.join(tempDir, 'stream-sample.mp4');
          const reqHeaders = await this.getRequestHeaders(streamUrl);
          const dl = await downloadVideoSample(streamUrl, reqHeaders, streamSamplePath, MAX_STREAM_BYTES);
          downloadInfo = { sourceType: streamSourceType, host: safeHost(streamUrl), src: safePathOnly(streamUrl), ...dl };
          if (dl.ok && dl.bytes > 0) localVideoPath = streamSamplePath;
        }
      }

      for (let i = 0; i < finalSeekPointsSec.length; i += 1) {
        const targetSec = finalSeekPointsSec[i];
        const outPath = path.join(tempDir, `frame-ffmpeg-${i + 1}.jpg`);
        let extractErr = null;
        if (!ffmpeg) {
          extractErr = 'ffmpeg_not_found';
        } else if (!localVideoPath || !downloadInfo.ok) {
          extractErr = `stream_unavailable:${downloadInfo.error || 'empty'}`;
        } else {
          try {
            if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
            execFileSync(
              ffmpeg,
              ['-y', '-v', 'error', '-ss', String(targetSec), '-i', localVideoPath, '-frames:v', '1', '-q:v', '2', outPath],
              { timeout: 15000, windowsHide: true }
            );
            if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
              extractErr = 'ffmpeg_produced_empty_file';
            }
          } catch (err) {
            extractErr = String(err.message || '').split(/\r?\n/)[0];
          }
        }
        const stats = extractErr ? { ok: false, bytes: 0, error: extractErr } : computeImageLumaStats(ffmpeg, outPath);
        const nonBlack = Boolean(stats.nonBlack);
        path2Frames.push({
          method: 'ffmpeg',
          file: outPath,
          targetTimeSec: targetSec,
          bytes: stats.bytes || 0,
          meanLuma: stats.meanLuma ?? null,
          stdev: stats.stdev ?? null,
          variance: stats.variance ?? null,
          nonBlack,
          error: stats.error || null,
        });
        if (nonBlack && fs.existsSync(outPath)) {
          path2DataUrls.push(`data:image/jpeg;base64,${fs.readFileSync(outPath).toString('base64')}`);
          path2Labels.push(`正片帧@${Math.round(finalRatioList[i] * 100)}%`);
        }
      }

      const path1Passed = path1Frames.some((f) => f.nonBlack);
      const path2Passed = path2Frames.some((f) => f.nonBlack);
      const frames = path2DataUrls.length ? path2DataUrls : path1DataUrls;
      const labels = path2DataUrls.length ? path2Labels : path1Labels;

      return {
        ok: path1Passed || path2Passed,
        path1Passed,
        path2Passed,
        frames,
        labels,
        decoded: frames.length,
        durationSec: Number(finalMetrics.duration) || 0,
        video: {
          duration: Number(finalDuration.toFixed(2)),
          videoWidth: finalMetrics.videoWidth,
          videoHeight: finalMetrics.videoHeight,
          currentSrcDomain: safeHost(finalMetrics.currentSrc),
          seekPointsSec: finalSeekPointsSec,
          selectionRule: finalMetrics.selectionRule,
          candidateCount: finalMetrics.candidateCount,
          selectionFallback: usedFallback,
          ...(fallbackReason ? { fallbackReason } : {}),
        },
        path1Frames,
        path2Frames,
        streamDownload: downloadInfo,
        ffmpegFound: Boolean(ffmpeg),
        ffmpegPath: ffmpeg || null,
        albumDataUrls: [],
        albumLabels: [],
        albumCount: 0,
      };
    } finally {
      if (shouldCleanupTempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  /**
   * Read work comments via BOTH strategies:
   * 1) Network interception of aweme/v1/web/comment/list JSON responses
   * 2) DOM comment panel extraction
   * Returns a unified structure.
   * @override
   */
  async readWorkComments({ limit = 20, scrolls = 1, waitMs = 300, scrollDelayMs = 200 } = {}) {
    const empty = {
      ok: false,
      title: '',
      description: '',
      author: '',
      source: this._workUrl || '',
      methodUsed: 'none',
      comments: [],
      structuredComments: [],
      apiComments: [],
      apiStructuredComments: [],
      domComments: [],
      domStructuredComments: [],
      networkResponsesCount: 0,
    };
    const page = this.workPage;
    if (!page || page.isClosed?.()) return empty;

    const maxItems = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));

    // Try opening comment panel if a comment trigger button exists
    await page
      .evaluate(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 12 || r.height < 12) return false;
          const st = getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity) !== 0;
        };
        const selectors = [
          '[data-e2e="feed-comment-icon"]',
          '[data-e2e*="comment-icon" i]',
          '[data-e2e*="video-comment" i]',
          '[aria-label*="评论"]',
        ];
        for (const sel of selectors) {
          const btn = [...document.querySelectorAll(sel)].find(isVisible);
          if (btn) {
            btn.click();
            return true;
          }
        }
        return false;
      })
      .catch(() => false);

    if (waitMs > 0) await sleep(waitMs);

    const scrollRounds = Math.max(0, Math.min(5, Math.floor(Number(scrolls) || 0)));
    for (let i = 0; i < scrollRounds; i += 1) {
      await page
        .evaluate(() => {
          const candidates = [
            ...document.querySelectorAll(
              '[data-e2e="comment-list"], [class*="comment-mainContent" i], [class*="CommentList" i], [class*="commentList" i], [id*="comment" i]'
            ),
          ];
          for (const el of candidates) {
            if (!el || ['MAIN', 'BODY', 'HTML'].includes(el.tagName)) continue;
            if (el.scrollHeight > el.clientHeight + 20) {
              el.scrollTop = el.scrollTop + 600;
              return true;
            }
          }
          return false;
        })
        .catch(() => false);
      if (scrollDelayMs > 0) await sleep(scrollDelayMs);
    }

    // Strategy 1: Network intercepted aweme/v1/web/comment/list JSON responses
    const apiComments = [];
    const apiStructuredComments = [];
    for (const rec of this._workCommentRecords) {
      for (const sc of rec.structuredComments || []) {
        if (!sc?.text || apiComments.includes(sc.text)) continue;
        apiComments.push(sc.text);
        apiStructuredComments.push(sc);
        if (apiComments.length >= maxItems) break;
      }
      if (apiComments.length >= maxItems) break;
    }

    // Strategy 2: DOM comment panel extraction + page metadata
    const domExtracted = await page
      .evaluate((cap) => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const meta = (sel, max = 500) =>
          clean(document.querySelector(sel)?.content || document.querySelector(sel)?.getAttribute('content') || '').slice(0, max);

        const title = clean(meta('meta[property="og:title"]') || meta('meta[name="title"]') || document.title).slice(0, 120);
        const description = clean(
          meta('meta[property="og:description"]', 500) ||
            meta('meta[name="description"]', 500) ||
            document.querySelector('[data-e2e*="desc"], [class*="desc" i], [class*="caption" i]')?.innerText ||
            ''
        ).slice(0, 500);
        const author = clean(
          document.querySelector('[data-e2e="video-author-name"], [data-e2e*="author-name"], [class*="authorName" i], [class*="author-name" i]')?.innerText || ''
        ).slice(0, 60);

        // Strategy 2a: data-e2e="comment-item"
        const s1Nodes = [...document.querySelectorAll('[data-e2e="comment-item"], [data-e2e*="comment-item" i]')];
        const s1Items = [];
        for (const node of s1Nodes) {
          const rect = node.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const nickNode = node.querySelector('[data-e2e*="comment-username" i], [class*="user-name" i], [class*="nickname" i], a[href*="/user/"]');
          const textNode = node.querySelector('[data-e2e="comment-content"], [data-e2e*="comment-text" i], [class*="comment-item-content" i], p, span[class*="text" i]');
          const diggNode = node.querySelector('[data-e2e*="like" i], [class*="like" i], [class*="digg" i]');
          const lines = (node.innerText || '').split(/\n+/).map(clean).filter(Boolean);
          const nickname = clean(nickNode?.innerText || lines[0] || '') || '(unknown)';
          let text = clean(textNode?.innerText || '');
          if (!text) {
            text = lines.find((l, idx) => idx > 0 && l !== nickname && !/^\d+$/.test(l) && !/回复|展开|前$|小时|分钟|天|IP/.test(l)) || '';
          }
          const diggMatch = clean(diggNode?.innerText || '').match(/\d+/);
          const diggCount = diggMatch ? Number(diggMatch[0]) : 0;
          if (text) {
            s1Items.push({ nickname: nickname.slice(0, 30), text: text.slice(0, 180), diggCount });
          }
          if (s1Items.length >= cap) break;
        }

        // Strategy 2b: panel structural blocks fallback
        let s2Items = [];
        if (s1Items.length === 0) {
          const panel =
            document.querySelector('[data-e2e="comment-list"]') ||
            document.querySelector('[class*="comment-mainContent" i]') ||
            document.querySelector('[class*="CommentList" i]') ||
            document.querySelector('[class*="commentList" i]');
          if (panel) {
            const blocks = [...panel.querySelectorAll('[class*="comment-item" i], [class*="CommentItem" i], [class*="item" i]')].filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 120 && r.height > 30 && r.height < 400;
            });
            for (const blk of blocks) {
              if (blocks.some((other) => other !== blk && blk.contains(other) && other.innerText === blk.innerText)) continue;
              const lines = (blk.innerText || '').split(/\n+/).map(clean).filter(Boolean);
              if (lines.length < 2) continue;
              const nickEl = blk.querySelector('a[href*="/user/"], [class*="name" i]');
              const nickname = clean(nickEl?.innerText || lines[0]);
              const body = lines.find((l) => l !== nickname && l.length > 0 && !/^(回复|赞|分享|\d+(?:\.\d+)?[wW万]?)$/.test(l) && !/\d+(?:分钟|小时|天)前/.test(l)) || '';
              const diggLine = lines.find((l) => /^\d+$/.test(l));
              if (body) {
                s2Items.push({ nickname: nickname.slice(0, 30), text: body.slice(0, 180), diggCount: diggLine ? Number(diggLine) : 0 });
              }
              if (s2Items.length >= cap) break;
            }
          }
        }

        const chosen = s1Items.length > 0 ? s1Items : s2Items;
        const domStrategy = s1Items.length > 0 ? 'dom_comment_item' : s2Items.length > 0 ? 'dom_panel_blocks' : 'none';
        return {
          title,
          description,
          author,
          source: location.href,
          domStrategy,
          domStructuredComments: chosen,
          domComments: chosen.map((c) => c.text),
        };
      }, maxItems)
      .catch(() => ({
        title: '',
        description: '',
        author: '',
        source: this._workUrl || '',
        domStrategy: 'none',
        domStructuredComments: [],
        domComments: [],
      }));

    const domComments = Array.isArray(domExtracted?.domComments) ? domExtracted.domComments : [];
    const domStructuredComments = Array.isArray(domExtracted?.domStructuredComments) ? domExtracted.domStructuredComments : [];
    const useNetwork = apiComments.length > 0;
    const comments = useNetwork ? apiComments : domComments;
    const structuredComments = useNetwork ? apiStructuredComments : domStructuredComments;
    const methodUsed = useNetwork ? 'network_intercept' : domExtracted?.domStrategy || 'none';

    return {
      ok: Boolean(comments.length || domExtracted?.title || domExtracted?.description),
      title: domExtracted?.title || '',
      description: domExtracted?.description || '',
      author: domExtracted?.author || '',
      source: domExtracted?.source || this._workUrl || '',
      methodUsed,
      comments,
      structuredComments,
      apiComments,
      apiStructuredComments,
      domComments,
      domStructuredComments,
      networkResponsesCount: this._workCommentRecords.length,
    };
  }

  /** @override */
  async injectScript(script, { target = 'chat', arg, timeoutMs = 5000 } = {}) {
    const page = target === 'work' ? this.workPage : this.chatPage;
    if (!page || page.isClosed?.()) return null;
    const evalPromise =
      typeof script === 'function'
        ? page.evaluate(script, arg)
        : page.evaluate((code) => (0, eval)(code), String(script || ''));
    let timer;
    try {
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      });
      return await Promise.race([evalPromise, timeoutPromise]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** @override */
  async getRequestHeaders(url) {
    const headers = {
      Accept: '*/*',
      Referer: 'https://www.douyin.com/',
      Origin: 'https://www.douyin.com',
      'User-Agent': 'Mozilla/5.0',
    };
    const page = this.workPage || this.chatPage;
    if (page && !page.isClosed?.()) {
      const ua = await page.evaluate(() => navigator.userAgent).catch(() => '');
      if (ua) headers['User-Agent'] = ua;
    }
    if (this.context?.cookies && /^https?:\/\//i.test(String(url || ''))) {
      const cookies = await this.context.cookies(url).catch(() => []);
      if (Array.isArray(cookies) && cookies.length) {
        headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }
    }
    return headers;
  }
}

module.exports = {
  PlaywrightBrowserDriver,
  DEFAULT_LAUNCH_ARGS,
  resolvePlaywright,
  resolveBrowserChoice,
  findMsPlaywrightChromium,
  buildCleanBrowserEnv,
  detectSafetyState,
  downloadVideoSample,
  selectWorkVideo,
};
