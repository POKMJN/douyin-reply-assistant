const S = {
  section: 'overview',
  info: null,
  accounts: { active: null, accounts: [] },
  data: null,
  status: { connected: false },
  selected: '',
  contactSearch: '',
  chatFilter: 'all', // 'all' | 'contact' | 'me'
  lastChatStreamSig: '',
  lastChatStreamScope: '',
  chatPinnedToBottom: true,
  draftsTab: 'all', // 'all' | 'reply' | 'proactive'
  drawerOpen: true,
  overlayDrawerOpen: false,
  memoryTab: 'facts', // 'facts' | 'topicLog' | 'mediaLog'
  memoryByName: {},
  manualDrafts: {},
  draftEdits: {},
  copiedDraftIds: {},
  expandedQuotes: {},
  highlightDraftId: null,
  profileEditing: false,
  notice: null,
  noticeTimer: null,
  logFilter: { type: '', keyword: '' },
  expandedLogGroups: {},
  logVisibleGroups: 50,
  providerEditing: null,
  modelOptions: [],
  modelFetchMsg: '',
  basePreviewTimer: null,
  lastDraftsSig: '',
  lastOverviewSig: '',
  lastLockDotSig: '',
  dateOverride: '',
  train: { name: '', log: [], draft: null, lastIncoming: '' },
  ttlStamp: Date.now(),
}

function computeGlobalStateSnapshot(data = S.data, opts = {}) {
  const snap = UiHelpers.computeGlobalStateSnapshot(data || {}, {
    memoryByName: opts.memoryByName || S.memoryByName || {},
    status: opts.status || S.status || {},
    now: opts.now ?? Date.now(),
    dateKey: opts.dateKey ?? (S.dateOverride || ''),
  })
  if (data === S.data) S.lastSnapshot = snap
  return snap
}

function getResponsiveBreakpoint() {
  const w = typeof window !== 'undefined' ? window.innerWidth : 1280
  return UiHelpers.classifyResponsiveBreakpoint(w)
}

function syncResponsiveDomClasses() {
  const bp = getResponsiveBreakpoint()
  const layout = document.querySelector('.layout')
  if (layout) {
    layout.classList.remove('bp-wide', 'bp-medium', 'bp-narrow')
    layout.classList.add(`bp-${bp.tier}`)
  }
  const drawer = document.getElementById('memory-drawer')
  const backdrop = document.getElementById('memory-drawer-backdrop')
  const isOverlay = bp.drawerMode === 'overlay'
  if (drawer) {
    drawer.classList.toggle('is-overlay', isOverlay)
    drawer.classList.toggle('is-overlay-open', isOverlay && Boolean(S.overlayDrawerOpen))
    drawer.classList.toggle('is-docked-collapsed', !isOverlay && !S.drawerOpen)
  }
  if (backdrop) {
    backdrop.classList.toggle('is-open', isOverlay && Boolean(S.overlayDrawerOpen))
  }
  const toggleBtn = document.querySelector('[data-act="toggle-drawer"]')
  if (toggleBtn) {
    const open = isOverlay ? S.overlayDrawerOpen : S.drawerOpen
    toggleBtn.textContent = isOverlay ? (open ? '收起记忆' : '记忆') : (open ? '隐藏记忆' : '记忆抽屉')
  }
  return bp
}

function showNotice(message, kind = 'ok') {
  S.notice = { message, kind }
  const el = document.getElementById('topbar-notice')
  if (el) el.outerHTML = `<div id="topbar-notice" class="notice ${kind}">${esc(message)}</div>`
  else render()
  clearTimeout(S.noticeTimer)
  if (kind !== 'err') S.noticeTimer = setTimeout(() => {
    S.notice = null
    const node = document.getElementById('topbar-notice')
    if (node) node.outerHTML = '<div id="topbar-notice" style="display:none"></div>'
  }, 2600)
}

function patchContainer(id, html) {
  const el = document.getElementById(id)
  if (!el) return false
  if (el.contains(document.activeElement) && isTypingIn(document.activeElement)) return false
  const scrollTop = el.scrollTop
  el.innerHTML = html
  el.scrollTop = scrollTop
  return true
}

function patchSlot(id, html) {
  const el = document.getElementById(id)
  if (!el) return false
  if (el.contains(document.activeElement) && isTypingIn(document.activeElement)) return false
  el.innerHTML = html
  return true
}

// 焦点与输入草稿双保险：captureFocusState / restoreFocusState
let capturedFocus = null
function captureFocusState() {
  const active = document.activeElement
  let activeKey = ''
  let selectionStart = null
  let selectionEnd = null
  if (active && active.id) activeKey = `#${active.id}`
  else if (active && active.dataset?.draftText) activeKey = `[data-draft-text="${active.dataset.draftText}"]`
  if (active && typeof active.selectionStart === 'number') {
    selectionStart = active.selectionStart
    selectionEnd = active.selectionEnd
  }
  const manualEl = document.getElementById('manual-text')
  const draftInputs = {}
  document.querySelectorAll('[data-draft-text]').forEach((node) => {
    draftInputs[node.dataset.draftText] = node.value
  })
  const snap = UiHelpers.captureInputState({
    activeKey,
    selectionStart,
    selectionEnd,
    manualContact: S.selected,
    manualText: manualEl ? manualEl.value : undefined,
    manualDrafts: S.manualDrafts,
    draftEdits: S.draftEdits,
    draftInputs,
  })
  S.manualDrafts = snap.manualDrafts
  S.draftEdits = snap.draftEdits
  capturedFocus = snap.focus
}

function restoreFocusState() {
  const manualEl = document.getElementById('manual-text')
  if (manualEl && S.selected) {
    manualEl.value = UiHelpers.resolveRestoredInputValue({
      kind: 'manual',
      id: S.selected,
      persistedText: '',
      manualDrafts: S.manualDrafts,
    })
  }
  document.querySelectorAll('[data-draft-text]').forEach((node) => {
    const id = node.dataset.draftText
    if (Object.prototype.hasOwnProperty.call(S.draftEdits, id)) {
      node.value = S.draftEdits[id]
    }
  })
  if (capturedFocus) {
    UiHelpers.restoreFocusIntoDom(capturedFocus, (key) => document.querySelector(key))
    capturedFocus = null
  }
}

function scrollChatStreamToBottom() {
  const el = document.getElementById('chat-stream')
  if (!el) return false
  el.scrollTop = el.scrollHeight
  S.chatPinnedToBottom = true
  return true
}

function patchChatStreamIncremental(contact) {
  const barEl = document.getElementById('chat-stream-bar')
  const jumpEl = document.getElementById('chat-jump-hint')
  const streamEl = document.getElementById('chat-stream')
  if (!barEl || !streamEl || typeof chatStreamParts !== 'function') return false
  const parts = chatStreamParts(contact)
  const scopeChanged = S.lastChatStreamScope !== parts.scope
  if (!scopeChanged && S.lastChatStreamSig === parts.sig) return false
  const wasNearBottom = scopeChanged || S.chatPinnedToBottom || (streamEl.scrollHeight - streamEl.scrollTop - streamEl.clientHeight) <= 48
  const prevTop = streamEl.scrollTop
  const prevHeight = streamEl.scrollHeight
  barEl.innerHTML = parts.barHtml
  if (jumpEl) jumpEl.innerHTML = parts.jumpHtml || ''
  streamEl.innerHTML = parts.bodyHtml
  S.lastChatStreamScope = parts.scope
  S.lastChatStreamSig = parts.sig
  if (wasNearBottom) {
    streamEl.scrollTop = streamEl.scrollHeight
    S.chatPinnedToBottom = true
  } else {
    const delta = streamEl.scrollHeight - prevHeight
    streamEl.scrollTop = Math.max(0, prevTop + delta)
  }
  return true
}

const scrollMemory = { section: null, values: [], chatTop: 0, chatPinned: true }
function captureScrolls() {
  if (scrollMemory.section === S.section) {
    scrollMemory.values = [...document.querySelectorAll('.view, .list-scroll, .chat-center, .memory-drawer-body')]
      .map((el) => ({ cls: el.className, top: el.scrollTop }))
    const stream = document.getElementById('chat-stream')
    if (stream) {
      scrollMemory.chatTop = stream.scrollTop
      scrollMemory.chatPinned = S.chatPinnedToBottom || (stream.scrollHeight - stream.scrollTop - stream.clientHeight) <= 48
    }
  } else {
    scrollMemory.section = S.section
    scrollMemory.values = []
    scrollMemory.chatTop = 0
    scrollMemory.chatPinned = true
  }
}
function restoreScrolls() {
  for (const saved of scrollMemory.values) {
    const el = [...document.querySelectorAll('.view, .list-scroll, .chat-center, .memory-drawer-body')]
      .find((node) => node.className === saved.cls)
    if (el) el.scrollTop = saved.top
  }
  const stream = document.getElementById('chat-stream')
  if (stream && S.section === 'chat') {
    if (S.chatPinnedToBottom || scrollMemory.chatPinned) {
      stream.scrollTop = stream.scrollHeight
      S.chatPinnedToBottom = true
    } else {
      stream.scrollTop = scrollMemory.chatTop
    }
  }
}

function applyTheme() {
  const theme = S.data?.appearance?.theme || 'auto'
  try { localStorage.setItem('dra_theme_cache', theme) } catch {}
  const dark = theme === 'dark' || (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}

let dynamicTimer = null
function queueDynamic(delayMs = 300) {
  if (dynamicTimer) return
  dynamicTimer = setTimeout(() => {
    dynamicTimer = null
    refreshDynamic()
  }, delayMs)
}

async function saveState(patch, silent = false) {
  try {
    const result = await api.automation.update(patch)
    S.data = result.state
    if (!silent) showNotice('已保存')
    applyTheme()
    refreshDynamic()
  } catch (error) {
    showNotice(`保存失败：${error.message}`, 'err')
  }
}

async function loadContactMemory(name) {
  if (!name || !api.memory?.get) return null
  try {
    const res = await api.memory.get(name)
    if (res?.ok && res.memory) {
      S.memoryByName[name] = res.memory
      return res.memory
    }
  } catch {}
  return null
}

async function preloadAllMemories() {
  const contacts = S.data?.contacts || []
  await Promise.all(contacts.map((c) => loadContactMemory(c.name)))
}
