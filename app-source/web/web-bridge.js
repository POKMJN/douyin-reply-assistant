(() => {
  'use strict';

  const douyinEventListeners = new Set();
  const accountChangedListeners = new Set();
  let eventSource = null;
  let sseOpenedOnce = false;
  let authPromise = null;

  function showLoginOverlay() {
    if (typeof document === 'undefined' || !document.body) {
      return Promise.reject(new Error('未登录且无可用登录界面'));
    }
    if (authPromise) return authPromise;

    authPromise = new Promise((resolve) => {
      const existing = document.getElementById('dra-web-login-overlay');
      if (existing) existing.remove();

      const overlay = document.createElement('div');
      overlay.id = 'dra-web-login-overlay';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(15,23,42,0.72);display:flex;align-items:center;justify-content:center;padding:16px;';
      overlay.innerHTML = [
        '<div style="background:var(--panel,#1c1c1e);color:var(--text,#f5f5f7);border:1px solid var(--border,rgba(255,255,255,0.14));border-radius:14px;padding:22px;width:360px;max-width:100%;box-shadow:0 18px 48px rgba(0,0,0,0.35);font-family:system-ui,-apple-system,sans-serif;">',
        '  <div style="font-size:16px;font-weight:700;margin-bottom:6px;">抖音回复助手 · 控制台登录</div>',
        '  <div style="font-size:12px;opacity:0.75;margin-bottom:14px;">请输入管理员口令以访问自动化面板与状态接口</div>',
        '  <form id="dra-web-login-form">',
        '    <input id="dra-web-login-pwd" type="password" autocomplete="current-password" placeholder="管理员口令" style="width:100%;box-sizing:border-box;padding:9px 11px;border-radius:8px;border:1px solid var(--border,rgba(255,255,255,0.18));background:var(--panel-2,#2c2c2e);color:inherit;font-size:14px;margin-bottom:10px;" />',
        '    <div id="dra-web-login-err" style="color:#ff453a;font-size:12px;min-height:18px;margin-bottom:8px;"></div>',
        '    <button id="dra-web-login-submit" type="submit" style="width:100%;padding:9px 14px;border-radius:8px;border:none;background:#0a84ff;color:#fff;font-size:14px;font-weight:600;cursor:pointer;">登录</button>',
        '  </form>',
        '</div>',
      ].join('\n');
      document.body.appendChild(overlay);

      const form = overlay.querySelector('#dra-web-login-form');
      const input = overlay.querySelector('#dra-web-login-pwd');
      const errBox = overlay.querySelector('#dra-web-login-err');
      const submitBtn = overlay.querySelector('#dra-web-login-submit');
      if (input) input.focus();

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const password = input ? input.value : '';
        if (!password) {
          errBox.textContent = '请输入管理员口令';
          return;
        }
        submitBtn.disabled = true;
        submitBtn.textContent = '登录中…';
        errBox.textContent = '';
        try {
          const resp = await fetch('/api/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            errBox.textContent = data.error || `登录失败 (${resp.status})`;
            submitBtn.disabled = false;
            submitBtn.textContent = '登录';
            return;
          }
          overlay.remove();
          authPromise = null;
          connectEvents(true);
          resolve(true);
        } catch (err) {
          errBox.textContent = err?.message || '网络异常';
          submitBtn.disabled = false;
          submitBtn.textContent = '登录';
        }
      });
    });

    return authPromise;
  }

  async function requestApi(url, { method = 'GET', body } = {}, allowAuthRetry = true) {
    const init = {
      method,
      credentials: 'same-origin',
      headers: {},
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const resp = await fetch(url, init);
    if (resp.status === 401 && allowAuthRetry) {
      await showLoginOverlay();
      return requestApi(url, { method, body }, false);
    }
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: resp.ok, raw: text };
    }
    if (!resp.ok) {
      throw new Error(data?.error || data?.message || `请求失败 (${resp.status})`);
    }
    return data;
  }

  function dispatchDouyinEvent(evt) {
    for (const listener of douyinEventListeners) {
      try {
        listener(evt);
      } catch {
        // ignore listener failure
      }
    }
  }

  function dispatchAccountChanged(payload) {
    for (const listener of accountChangedListeners) {
      try {
        listener(payload);
      } catch {
        // ignore listener failure
      }
    }
  }

  function connectEvents(forceRestart = false) {
    if (typeof EventSource === 'undefined') return;
    if (eventSource && !forceRestart) return;
    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        // ignore
      }
      eventSource = null;
    }

    const es = new EventSource('/api/events', { withCredentials: true });
    eventSource = es;

    es.addEventListener('open', () => {
      if (sseOpenedOnce) {
        // Reconnected after drop: pull full state from REST to stay aligned
        requestApi('/api/automation/state', {}, false)
          .then((state) => {
            if (state) dispatchDouyinEvent({ type: 'state_sync', payload: { state } });
          })
          .catch(() => {});
      }
      sseOpenedOnce = true;
    });

    es.addEventListener('douyin_event', (event) => {
      try {
        const parsed = JSON.parse(event.data);
        dispatchDouyinEvent(parsed);
      } catch {
        // ignore malformed SSE data
      }
    });

    es.addEventListener('account_changed', (event) => {
      try {
        const parsed = JSON.parse(event.data);
        dispatchAccountChanged(parsed);
      } catch {
        // ignore malformed SSE data
      }
    });
  }

  function disableDesktopOnlyControls() {
    if (typeof document === 'undefined') return;
    const selectors = [
      '[data-path="settings.launchOnStartup"]',
      '[data-path="settings.startMinimized"]',
      '[data-path="settings.minimizeToTray"]',
      '[data-act="check-update"]',
    ];
    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      for (const el of nodes) {
        if (!el.disabled) {
          el.disabled = true;
          el.title = '服务器网页版由 systemd 守护，此桌面专属项已禁用';
        }
      }
    }
  }

  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    const startObserver = () => {
      const root = document.getElementById('app') || document.body;
      if (!root) return;
      disableDesktopOnlyControls();
      const observer = new MutationObserver(() => disableDesktopOnlyControls());
      observer.observe(root, { childList: true, subtree: true });
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserver);
    } else {
      startObserver();
    }
  }

  const desktopApp = {
    getInfo: () => requestApi('/api/info'),
    checkUpdate: async () => ({ ok: true, hasUpdate: false, serverManaged: true }),
    openExternal: async () => false,
    copyText: async (text) => {
      const value = String(text ?? '');
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(value);
          return { ok: true };
        }
      } catch {
        // fallback below
      }
      try {
        if (typeof document !== 'undefined' && document.body) {
          const ta = document.createElement('textarea');
          ta.value = value;
          ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          return { ok: true };
        }
      } catch {
        // ignore
      }
      return { ok: false };
    },
    douyin: {
      openLogin: () => requestApi('/api/douyin/open-login', { method: 'POST', body: {} }),
      getStatus: () => requestApi('/api/douyin/status'),
      logout: () => requestApi('/api/douyin/logout', { method: 'POST', body: {} }),
      syncContacts: () => requestApi('/api/douyin/sync-contacts', { method: 'POST', body: {} }),
      learnContact: (name) => requestApi('/api/douyin/learn-contact', { method: 'POST', body: { name } }),
      sendMessage: (name, text) => requestApi('/api/douyin/send-message', { method: 'POST', body: { name, text } }),
    },
    automation: {
      getState: () => requestApi('/api/automation/state'),
      update: (config) => requestApi('/api/automation/update', { method: 'POST', body: config || {} }),
    },
    accounts: {
      list: () => requestApi('/api/accounts'),
      add: () => requestApi('/api/accounts', { method: 'POST', body: {} }),
      switch: (accountId) => requestApi('/api/accounts/switch', { method: 'POST', body: { accountId } }),
      rename: (accountId, name) => requestApi('/api/accounts/rename', { method: 'POST', body: { accountId, name } }),
      logout: (accountId) => requestApi('/api/accounts/logout', { method: 'POST', body: { accountId } }),
      wipe: (accountId) => requestApi('/api/accounts/wipe', { method: 'POST', body: { accountId } }),
      activeState: () => requestApi('/api/accounts/active-state'),
      onChanged: (listener) => {
        if (typeof listener !== 'function') return () => {};
        accountChangedListeners.add(listener);
        connectEvents();
        return () => accountChangedListeners.delete(listener);
      },
    },
    memory: {
      get: (name) => requestApi(`/api/memory?name=${encodeURIComponent(String(name || ''))}`),
      releaseBreaker: (name, unfreezeDrafts = true) => requestApi('/api/memory/release-breaker', { method: 'POST', body: { name, unfreezeDrafts } }),
      setTier: (name, tier, lock) => requestApi('/api/memory/set-tier', { method: 'POST', body: { name, tier, lock } }),
      lockTier: (name, locked) => requestApi('/api/memory/lock-tier', { method: 'POST', body: { name, locked } }),
      deleteFact: (name, listName, index, text) => requestApi('/api/memory/delete-fact', { method: 'POST', body: { name, listName, index, text } }),
      clear: (name) => requestApi('/api/memory/clear', { method: 'POST', body: { name } }),
      dismissSuggestion: (name) => requestApi('/api/memory/dismiss-suggestion', { method: 'POST', body: { name } }),
    },
    hooks: {
      dismiss: (payload) => requestApi('/api/hooks/dismiss', { method: 'POST', body: payload || {} }),
      markUsed: (payload) => requestApi('/api/hooks/mark-used', { method: 'POST', body: payload || {} }),
      saveDraftEdit: (payload) => requestApi('/api/hooks/save-draft-edit', { method: 'POST', body: payload || {} }),
      sweep: () => requestApi('/api/hooks/sweep', { method: 'POST', body: {} }),
    },
    proactive: {
      getConfig: () => requestApi('/api/proactive/config'),
      setEnabled: (enabled) => requestApi('/api/proactive/enabled', { method: 'POST', body: { enabled } }),
      unlock: () => requestApi('/api/proactive/unlock', { method: 'POST', body: {} }),
    },
    trial: {
      recordUsage: async () => ({ ok: false, unsupported: true }),
      simulateDailyReset: async () => ({ ok: false, unsupported: true }),
      setWindowSize: async () => ({ ok: true, noop: true }),
    },
    ai: {
      saveProvider: (provider) => requestApi('/api/ai/providers', { method: 'POST', body: provider || {} }),
      deleteProvider: (name) => requestApi('/api/ai/providers/delete', { method: 'POST', body: { name } }),
      setPrimaryProvider: (name) => requestApi('/api/ai/providers/primary', { method: 'POST', body: { name } }),
      testProvider: (index) => requestApi('/api/ai/providers/test', { method: 'POST', body: { index } }),
      fetchModels: (payload) => requestApi('/api/ai/fetch-models', { method: 'POST', body: payload || {} }),
      normalizeBaseUrl: (value) => requestApi('/api/ai/normalize-base-url', { method: 'POST', body: { value } }),
      draft: (payload) => requestApi('/api/ai/draft', { method: 'POST', body: payload || {} }),
      trainLearn: (payload) => requestApi('/api/ai/train-learn', { method: 'POST', body: payload || {} }),
      getSkills: () => requestApi('/api/ai/skills'),
      saveSkills: (skills) => requestApi('/api/ai/skills', { method: 'POST', body: { skills } }),
      importSkills: (rawText) => requestApi('/api/ai/skills/import', { method: 'POST', body: { rawText } }),
      clearLearning: (name) => requestApi('/api/ai/clear-learning', { method: 'POST', body: { name } }),
    },
    onThemeChanged: () => () => {},
    onDouyinEvent: (listener) => {
      if (typeof listener !== 'function') return () => {};
      douyinEventListeners.add(listener);
      connectEvents();
      return () => douyinEventListeners.delete(listener);
    },
    onNavigate: () => () => {},
  };

  if (typeof window !== 'undefined') {
    window.desktopApp = desktopApp;
  } else if (typeof globalThis !== 'undefined') {
    globalThis.window = { desktopApp };
  }
})();
