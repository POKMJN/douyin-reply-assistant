const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktopApp', {
  getInfo: () => ipcRenderer.invoke('app:info'),
  checkUpdate: () => ipcRenderer.invoke('app:check-update'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  copyText: (text) => ipcRenderer.invoke('app:copy-text', text),
  douyin: {
    openLogin: () => ipcRenderer.invoke('douyin:open-login'),
    getStatus: () => ipcRenderer.invoke('douyin:status'),
    logout: () => ipcRenderer.invoke('douyin:logout'),
    syncContacts: () => ipcRenderer.invoke('douyin:sync-contacts'),
    learnContact: (name) => ipcRenderer.invoke('douyin:learn-contact', name),
    sendMessage: (name, text) => ipcRenderer.invoke('douyin:send-message', { name, text }),
  },
  automation: {
    getState: () => ipcRenderer.invoke('automation:get-state'),
    update: (config) => ipcRenderer.invoke('automation:update', config),
  },
  accounts: {
    list: () => ipcRenderer.invoke('accounts:list'),
    add: () => ipcRenderer.invoke('accounts:add'),
    switch: (accountId) => ipcRenderer.invoke('accounts:switch', accountId),
    rename: (accountId, name) => ipcRenderer.invoke('accounts:rename', { accountId, name }),
    logout: (accountId) => ipcRenderer.invoke('accounts:logout', accountId),
    wipe: (accountId) => ipcRenderer.invoke('accounts:wipe', accountId),
    activeState: () => ipcRenderer.invoke('accounts:active-state'),
    onChanged: (listener) => {
      const handler = (_event, payload) => listener(payload)
      ipcRenderer.on('account:changed', handler)
      return () => ipcRenderer.removeListener('account:changed', handler)
    },
  },
  memory: {
    get: (name) => ipcRenderer.invoke('memory:get', name),
    releaseBreaker: (name, unfreezeDrafts = true) => ipcRenderer.invoke('memory:release-breaker', { name, unfreezeDrafts }),
    setTier: (name, tier, lock) => ipcRenderer.invoke('memory:set-tier', { name, tier, lock }),
    lockTier: (name, locked) => ipcRenderer.invoke('memory:lock-tier', { name, locked }),
    deleteFact: (name, listName, index, text) => ipcRenderer.invoke('memory:delete-fact', { name, listName, index, text }),
    clear: (name) => ipcRenderer.invoke('memory:clear', name),
    dismissSuggestion: (name) => ipcRenderer.invoke('memory:dismiss-tier-suggestion', name),
  },
  hooks: {
    dismiss: (payload) => ipcRenderer.invoke('hooks:dismiss', payload),
    markUsed: (payload) => ipcRenderer.invoke('hooks:mark-used', payload),
    saveDraftEdit: (payload) => ipcRenderer.invoke('hooks:save-draft-edit', payload),
    sweep: () => ipcRenderer.invoke('hooks:sweep'),
  },
  proactive: {
    getConfig: () => ipcRenderer.invoke('proactive:get-config'),
    setEnabled: (enabled) => ipcRenderer.invoke('proactive:set-enabled', { enabled }),
    unlock: () => ipcRenderer.invoke('proactive:unlock'),
  },
  trial: {
    recordUsage: (payload) => ipcRenderer.invoke('trial:record-usage', payload),
    simulateDailyReset: (payload) => ipcRenderer.invoke('trial:simulate-daily-reset', payload),
    setWindowSize: (width, height) => ipcRenderer.invoke('trial:set-window-size', { width, height }),
  },
  ai: {
    saveProvider: (provider) => ipcRenderer.invoke('ai:save-provider', provider),
    deleteProvider: (name) => ipcRenderer.invoke('ai:delete-provider', name),
    setPrimaryProvider: (name) => ipcRenderer.invoke('ai:set-primary-provider', name),
    testProvider: (index) => ipcRenderer.invoke('ai:test-provider', index),
    fetchModels: (payload) => ipcRenderer.invoke('ai:fetch-models', payload),
    normalizeBaseUrl: (value) => ipcRenderer.invoke('ai:normalize-base-url', value),
    draft: (payload) => ipcRenderer.invoke('ai:draft', payload),
    trainLearn: (payload) => ipcRenderer.invoke('train:learn', payload),
    getSkills: () => ipcRenderer.invoke('ai:get-skills'),
    saveSkills: (skills) => ipcRenderer.invoke('ai:save-skills', skills),
    importSkills: (rawText) => ipcRenderer.invoke('ai:import-skills', rawText),
    clearLearning: (name) => ipcRenderer.invoke('ai:clear-learning', name),
  },
  onThemeChanged: (listener) => {
    const handler = (_event, payload) => listener(payload)
    ipcRenderer.on('theme:native-changed', handler)
    return () => ipcRenderer.removeListener('theme:native-changed', handler)
  },
  onDouyinEvent: (listener) => {
    const handler = (_event, payload) => listener(payload)
    ipcRenderer.on('douyin:event', handler)
    return () => ipcRenderer.removeListener('douyin:event', handler)
  },
  onNavigate: (listener) => {
    const handler = (_event, payload) => listener(payload)
    ipcRenderer.on('app:navigate', handler)
    return () => ipcRenderer.removeListener('app:navigate', handler)
  },
})
