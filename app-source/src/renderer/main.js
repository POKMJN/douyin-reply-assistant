function render() {
  if (!S.data) return
  applyTheme()
  captureFocusState()
  captureScrolls()
  const views = {
    overview: overviewView,
    chat: chatView,
    drafts: draftsView,
    tasks: tasksView,
    train: trainView,
    logs: logsView,
    settings: settingsView,
  }
  const bp = getResponsiveBreakpoint()
  document.getElementById('app').innerHTML = `
    <div class="layout bp-${bp.tier}">
      ${railHtml()}
      <div class="main">
        ${topbarHtml()}
        <div class="view${S.section === 'chat' ? ' is-chat' : ''}">${views[S.section] ? views[S.section]() : overviewView()}</div>
      </div>
    </div>`
  restoreScrolls()
  restoreFocusState()
  if (document.getElementById('pv-base')) refreshBasePreview()
}

function refreshDynamic() {
  if (!S.data) return
  applyTheme()
  const snap = computeGlobalStateSnapshot(S.data)
  patchSlot('topbar-account', topbarAccountHtml())
  patchSlot('topbar-status', topbarStatusHtml())
  patchSlot('topbar-budget', topbarBudgetHtml())
  patchSlot('topbar-mode', topbarModeHtml())
  patchSlot('topbar-pause-btn', topbarPauseHtml())
  patchSlot('topbar-theme', topbarThemeHtml())
  patchSlot('global-banner', globalBannerHtml())

  const draftInfo = UiHelpers.summarizeDraftBadge(S.data.pendingDrafts || [])
  const sig = `${draftInfo.total}:${draftInfo.tone}`
  if (sig !== S.lastDraftsSig) {
    S.lastDraftsSig = sig
    const badgeEl = document.getElementById('rail-badge-drafts')
    if (badgeEl) badgeEl.outerHTML = railBadgeHtml()
    const railDraftBtn = document.querySelector('.rail-item[data-args*="drafts"]')
    if (railDraftBtn) railDraftBtn.title = draftInfo.title
  }
  const ovSig = `${snap.alertCount}:${snap.primaryStatus.cls}`
  if (ovSig !== S.lastOverviewSig) {
    S.lastOverviewSig = ovSig
    const ovBadge = document.getElementById('rail-badge-overview')
    if (ovBadge) ovBadge.outerHTML = railOverviewBadgeHtml()
  }
  const ldSig = `${snap.lockDot.visible}:${snap.lockDot.tone}:${snap.lockDot.title}`
  if (ldSig !== S.lastLockDotSig) {
    S.lastLockDotSig = ldSig
    const dotEl = document.getElementById('rail-lock-dot')
    if (dotEl) dotEl.outerHTML = railLockDotHtml()
  }

  if (S.section === 'overview') {
    patchSlot('ov-health-card', ovHealthCardHtml())
    patchSlot('ov-budget-card', ovBudgetCardHtml())
    patchSlot('ov-todos', ovTodosHtml())
    patchSlot('ov-schedule-card', ovScheduleCardHtml())
    patchSlot('ov-feed', ovFeedHtml())
  } else if (S.section === 'chat') {
    const searchEl = document.getElementById('contact-search')
    if (searchEl) S.contactSearch = searchEl.value
    patchContainer('contact-list-scroll', contactListItems())
    const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
    const moreMenu = document.getElementById('chat-more-menu')
    if (!moreMenu || !moreMenu.open) patchSlot('chat-header-status', chatHeaderStatusHtml(contact))
    patchChatStreamIncremental(contact)
    patchSlot('chat-composer-status', chatComposerStatusHtml(contact))
    patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
    const mem = getContactMemorySync(contact)
    const tripped = Boolean(mem?.emotionBreaker?.active || contact?.profile?.handoff)
    const blocked = Boolean(mem?.relationship_tier === 'blocked' || (contact && (S.data.automation.blacklist || []).includes(contact.name)))
    const globalPaused = Boolean(snap.stateSet.global_safety_breaker)
    const sendBtn = document.getElementById('chat-send-btn')
    if (sendBtn) sendBtn.disabled = !contact || blocked || globalPaused
    const aiBtn = document.getElementById('chat-ai-draft-btn')
    if (aiBtn) aiBtn.disabled = !contact || tripped || blocked || globalPaused || !(S.data.providers || []).length
    const hint = document.getElementById('manual-hint')
    if (hint && contact) hint.textContent = formatLatestPreviewHint(contact)
    syncResponsiveDomClasses()
  } else if (S.section === 'drafts') {
    patchSlot('drafts-tabs-header', draftsTabsHeaderHtml())
    patchSlot('drafts-proactive-shell', draftsProactiveShellHtml())
    patchDraftsIncremental()
  } else if (S.section === 'tasks') {
    patchSlot('tasks-spark-list', tasksSparkListHtml())
    patchSlot('tasks-queue-logs', tasksQueueLogsHtml())
  } else if (S.section === 'logs') {
    patchContainer('logs-list', logsList())
  } else if (S.section === 'settings') {
    patchSlot('settings-lock-banner', settingsLockBannerHtml())
    patchSlot('settings-mode-controls', settingsModeControlsHtml())
    patchSlot('settings-quota-status', settingsQuotaStatusHtml())
    patchSlot('settings-memory-status', settingsMemoryStatusHtml())
    patchSlot('settings-proactive-card', settingsProactiveCardHtml())
    patchContainer('providers-list', providersList())
  }
}

async function loadAll() {
  try {
    const [info, accounts, state] = await Promise.all([api.getInfo(), api.accounts.list(), api.automation.getState()])
    S.info = info
    S.accounts = accounts
    S.data = state
    const status = await api.douyin.getStatus().catch(() => ({ connected: false }))
    S.status = status
    if (!S.selected && state.contacts?.length) S.selected = state.contacts[0].name
    await preloadAllMemories()
    S.chatPinnedToBottom = true
    render()
    if (S.section === 'chat') scrollChatStreamToBottom()
  } catch (error) {
    document.getElementById('app').innerHTML = `<div class="empty">初始化失败：${esc(error.message)}</div>`
  }
}

// 监听系统主题与低频 TTL 刷新（打开抽屉/窗口显隐/每 10 分钟，绝不每秒 tick）
try {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if ((S.data?.appearance?.theme || 'auto') === 'auto') {
      applyTheme()
      patchSlot('topbar-theme', topbarThemeHtml())
    }
  })
} catch {}
api.onThemeChanged?.(() => {
  if ((S.data?.appearance?.theme || 'auto') === 'auto') {
    applyTheme()
    patchSlot('topbar-theme', topbarThemeHtml())
  }
})
window.addEventListener('focus', () => {
  S.ttlStamp = Date.now()
  if (S.section === 'chat' && (S.drawerOpen || S.overlayDrawerOpen)) {
    const contact = (S.data?.contacts || []).find((c) => c.name === S.selected)
    patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
  }
})
window.addEventListener('resize', () => {
  syncResponsiveDomClasses()
})
setInterval(() => {
  S.ttlStamp = Date.now()
  if (S.section === 'chat' && (S.drawerOpen || S.overlayDrawerOpen)) {
    const contact = (S.data?.contacts || []).find((c) => c.name === S.selected)
    patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
  }
}, 10 * 60 * 1000)

api.onDouyinEvent((event) => {
  if (!S.data || (event.accountId && event.accountId !== S.accounts.active)) return
  const { type, payload } = event
  if (type === 'contacts' && Array.isArray(payload?.contacts)) S.data.contacts = payload.contacts
  else if (type === 'drafts' && Array.isArray(payload?.drafts)) S.data.pendingDrafts = payload.drafts
  else if (type === 'log' && payload) S.data.logs = [payload, ...(S.data.logs || [])].slice(0, 150)
  else if (type === 'verification') S.status.verification = Boolean(payload?.required)
  else if (type === 'budget_updated' && payload?.costLedger) S.data.costLedger = payload.costLedger
  else if (type === 'send_recorded' && Array.isArray(payload?.sendHistory)) S.data.sendHistory = payload.sendHistory
  else if (type === 'budget_daily_reset') {
    if (payload?.state) S.data = payload.state
    else {
      if (payload?.yesterdaySummary) S.data.yesterdaySummary = payload.yesterdaySummary
      if (payload?.logEntry) S.data.logs = [payload.logEntry, ...(S.data.logs || [])].slice(0, 150)
    }
  } else if ((type === 'state_sync' || type === 'proactive_config' || type === 'proactive_unlocked')) {
    if (payload?.state) S.data = payload.state
    if (payload?.memoryUpdated?.name && payload?.memoryUpdated?.memory) {
      S.memoryByName[payload.memoryUpdated.name] = payload.memoryUpdated.memory
    }
  }
  queueDynamic(300)
})

api.onNavigate?.(async (payload = {}) => {
  if (!S.data) return
  const section = payload.section || 'overview'
  S.section = section
  if (section === 'drafts') {
    if (payload.tab) S.draftsTab = payload.tab
    S.highlightDraftId = payload.draftId ? String(payload.draftId) : null
  } else {
    S.highlightDraftId = null
  }
  if (section === 'chat' && payload.contactName) {
    S.selected = payload.contactName
    if (payload.openDrawer) {
      const bp = getResponsiveBreakpoint()
      if (bp.drawerMode === 'overlay') S.overlayDrawerOpen = true
      else S.drawerOpen = true
    }
    await loadContactMemory(payload.contactName)
  }
  render()
  if (section === 'drafts' && S.highlightDraftId) {
    const card = document.querySelector(`[data-draft-id="${S.highlightDraftId}"]`)
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setTimeout(() => {
      if (S.highlightDraftId) {
        S.highlightDraftId = null
        document.querySelectorAll('.card.is-highlight').forEach((n) => n.classList.remove('is-highlight'))
      }
    }, 3000)
  } else if (section === 'overview' && payload.scrollBudget) {
    document.getElementById('ov-budget-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }
})

api.accounts.onChanged(async () => {
  S.accounts = await api.accounts.list()
  S.data = await api.automation.getState()
  S.memoryByName = {}
  S.selected = S.data?.contacts?.[0]?.name || ''
  await preloadAllMemories()
  render()
})

setInterval(async () => {
  const status = await api.douyin.getStatus().catch(() => null)
  if (status) { S.status = status; queueDynamic() }
}, 30000)

const ACTIONS = {
  nav({ section, tab, scrollBudget }) {
    const nextSection = section === 'models' ? 'settings' : section
    if (nextSection !== S.section) S.expandedLogGroups = {}
    S.section = nextSection
    if (nextSection === 'chat') S.chatPinnedToBottom = true
    if (tab && S.section === 'drafts') S.draftsTab = tab
    render()
    if (nextSection === 'chat') scrollChatStreamToBottom()
    if (scrollBudget) {
      document.getElementById('ov-budget-card')?.scrollIntoView({ block: 'nearest' })
    }
  },
  async 'jump-contact'({ name }) {
    S.section = 'chat'
    S.selected = name
    S.chatPinnedToBottom = true
    const bp = getResponsiveBreakpoint()
    if (bp.drawerMode === 'overlay') S.overlayDrawerOpen = true
    else S.drawerOpen = true
    S.ttlStamp = Date.now()
    await loadContactMemory(name)
    render()
    scrollChatStreamToBottom()
  },
  async 'jump-first-tripped'() {
    const tripped = getTrippedContacts(S.data)
    if (tripped.length) await ACTIONS['jump-contact']({ name: tripped[0].name })
  },
  async 'select-contact'({ name }) {
    S.selected = name
    S.chatPinnedToBottom = true
    S.ttlStamp = Date.now()
    await loadContactMemory(name)
    render()
    scrollChatStreamToBottom()
  },
  'chat-filter'({ filter }) {
    S.chatFilter = filter === 'contact' || filter === 'me' ? filter : 'all'
    S.chatPinnedToBottom = true
    render()
    scrollChatStreamToBottom()
  },
  'jump-last-contact'() {
    const stream = document.getElementById('chat-stream')
    if (!stream) return
    const incoming = [...stream.querySelectorAll('.msg-bubble.in')]
    if (!incoming.length) return
    const target = incoming[incoming.length - 1]
    S.chatPinnedToBottom = false
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
  },
  async 'cycle-theme'() {
    const order = ['auto', 'light', 'dark']
    const cur = S.data?.appearance?.theme || 'auto'
    const next = order[(order.indexOf(cur) + 1) % order.length]
    await saveState({ appearance: { ...(S.data.appearance || {}), theme: next } }, true)
    render()
  },
  async 'toggle-auto'() {
    await saveState({ automation: { ...S.data.automation, autoReply: !S.data.automation.autoReply } })
  },
  async 'toggle-pause-global'() {
    await saveState({ automation: { ...S.data.automation, paused: !S.data.automation.paused } }, true)
    showNotice(S.data.automation.paused ? '已触发全局暂停' : '已恢复自动回复')
  },
  async 'set-global-mode'({ mode }) {
    const next = mode === 'full' ? 'full' : 'economy'
    await saveState({ settings: { defaultReplyMode: next } })
  },
  async 'open-login'() {
    await api.douyin.openLogin()
    showNotice('登录窗口已打开')
  },
  async 'sync-contacts'(args, btn) {
    await run(btn, async () => {
      await api.douyin.syncContacts()
      showNotice('联系人已同步')
    })
  },
  async 'toggle-contact-ai'({ name }) {
    const list = new Set(S.data.automation.aiDisabledContacts || [])
    list.has(name) ? list.delete(name) : list.add(name)
    await saveState({ automation: { ...S.data.automation, aiDisabledContacts: [...list] } })
    render()
  },
  async 'toggle-contact-black'({ name }) {
    const list = new Set(S.data.automation.blacklist || [])
    list.has(name) ? list.delete(name) : list.add(name)
    await saveState({ automation: { ...S.data.automation, blacklist: [...list] } })
    render()
  },
  async 'spark-task-add'() {
    const name = String(document.getElementById('spark-task-name')?.value || '').trim()
    const time = String(document.getElementById('spark-task-time')?.value || '09:00').trim()
    const freq = document.getElementById('spark-task-freq')?.value === 'everyOtherDay' ? 'everyOtherDay' : 'daily'
    if (!name) throw new Error('请选择联系人')
    if (!/^\d{2}:\d{2}$/.test(time)) throw new Error('请选择有效时间（HH:MM）')
    const cur = Array.isArray(S.data.automation?.sparkTasks) ? S.data.automation.sparkTasks : []
    const task = {
      id: `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      time,
      freq,
      enabled: true,
      lastSentDate: '',
    }
    await saveState({ automation: { ...S.data.automation, sparkTasks: [...cur, task] } }, true)
    showNotice(`已添加 ${name} 的续火花任务`)
  },
  async 'spark-task-toggle'({ id }) {
    const cur = Array.isArray(S.data.automation?.sparkTasks) ? S.data.automation.sparkTasks : []
    const next = cur.map((t) => (t && t.id === id ? { ...t, enabled: !t.enabled } : t))
    await saveState({ automation: { ...S.data.automation, sparkTasks: next } }, true)
  },
  async 'spark-task-delete'({ id }) {
    const cur = Array.isArray(S.data.automation?.sparkTasks) ? S.data.automation.sparkTasks : []
    const next = cur.filter((t) => t && t.id !== id)
    await saveState({ automation: { ...S.data.automation, sparkTasks: next } }, true)
    showNotice('已删除续火花任务')
  },
  'toggle-profile-edit'() { S.profileEditing = !S.profileEditing; render() },
  'toggle-drawer'() {
    const bp = getResponsiveBreakpoint()
    if (bp.drawerMode === 'overlay') {
      S.overlayDrawerOpen = !S.overlayDrawerOpen
      if (S.overlayDrawerOpen) S.ttlStamp = Date.now()
    } else {
      S.drawerOpen = !S.drawerOpen
      if (S.drawerOpen) S.ttlStamp = Date.now()
    }
    syncResponsiveDomClasses()
  },
  'close-drawer'() {
    const bp = getResponsiveBreakpoint()
    if (bp.drawerMode === 'overlay') S.overlayDrawerOpen = false
    else S.drawerOpen = false
    syncResponsiveDomClasses()
  },
  'memory-tab'({ tab }) {
    S.memoryTab = tab
    const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
    patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
  },
  'toggle-quote'({ key }) {
    S.expandedQuotes[key] = !S.expandedQuotes[key]
    const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
    patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
  },
  async 'release-breaker'({ name }, btn) {
    await run(btn, async () => {
      const res = await api.memory.releaseBreaker(name, true)
      if (!res?.ok) throw new Error(res?.error || '解除熔断失败')
      if (res.memory) S.memoryByName[name] = res.memory
      if (res.state) S.data = res.state
      showNotice(`已解除 ${name} 的情绪熔断`)
      render()
    })
  },
  async 'set-contact-tier'({ name, tier }) {
    const res = await api.memory.setTier(name, tier)
    if (!res?.ok) throw new Error(res?.error || '设置档位失败')
    if (res.memory) S.memoryByName[name] = res.memory
    if (res.state) S.data = res.state
    showNotice(`已设 ${name} 为${TIER_LABELS[tier] || tier}`)
    render()
  },
  async 'toggle-tier-lock'({ name, locked }) {
    const res = await api.memory.lockTier(name, locked)
    if (!res?.ok) throw new Error(res?.error || '锁定切换失败')
    if (res.memory) S.memoryByName[name] = res.memory
    if (res.state) S.data = res.state
    showNotice(locked ? '已锁定关系档位' : '已解锁关系档位')
    render()
  },
  async 'confirm-tier-suggestion'({ name, tier }) {
    await ACTIONS['set-contact-tier']({ name, tier })
  },
  async 'dismiss-tier-suggestion'({ name }) {
    const res = await api.memory.dismissSuggestion(name)
    if (res?.memory) S.memoryByName[name] = res.memory
    render()
  },
  async 'set-contact-mode'({ name, mode }) {
    const contacts = (S.data.contacts || []).map((c) => {
      if (c.name !== name) return c
      const profile = { ...(c.profile || {}) }
      if (mode === 'economy' || mode === 'full') profile.modeOverride = mode
      else delete profile.modeOverride
      return { ...c, profile }
    })
    await saveState({ contacts }, true)
    showNotice(`已设置 ${name} 模式为：${mode === 'full' ? '全面' : mode === 'economy' ? '经济' : '跟随档位'}`)
    render()
  },
  async 'delete-memory-item'({ name, listName, index, text }) {
    const res = await api.memory.deleteFact(name, listName, index, text)
    if (!res?.ok) throw new Error(res?.error || '删除失败')
    if (res.memory) S.memoryByName[name] = res.memory
    if (res.state) S.data = res.state
    showNotice('已删除该条记忆')
    const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
    patchContainer('memory-drawer-body', memoryDrawerBodyHtml(contact))
  },
  async 'clear-contact-memory'({ name }) {
    if (!confirm(`确定清空 ${name} 的全部记忆抽屉数据？`)) return
    const res = await api.memory.clear(name)
    if (res?.memory) S.memoryByName[name] = res.memory
    if (res?.state) S.data = res.state
    showNotice('已清空联系人记忆')
    render()
  },
  async 'learn-contact'({ name }, btn) {
    await run(btn, async () => {
      await api.douyin.learnContact(name)
      showNotice(`已学习 ${name} 的聊天记录`)
    })
  },
  async 'clear-learning'({ name }) {
    if (!confirm(`确定清除 ${name} 的全部学习数据？`)) return
    await api.ai.clearLearning(name)
    S.data = await api.automation.getState()
    showNotice('学习数据已清除')
    render()
  },
  async 'save-profile'(args, btn) {
    await run(btn, async () => {
      const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
      if (!contact) return
      const profile = { ...(contact.profile || {}) }
      document.querySelectorAll('[data-cf]').forEach((el) => {
        const key = el.dataset.cf
        profile[key] = key === 'examples' ? el.value.split('\n').map((v) => v.trim()).filter(Boolean) : el.value.trim()
      })
      const contacts = (S.data.contacts || []).map((c) => (c.name === S.selected ? { ...c, profile } : c))
      await saveState({ contacts }, true)
      showNotice('资料已保存')
    })
  },
  async 'manual-send'(args, btn) {
    await run(btn, async () => {
      const box = document.getElementById('manual-text')
      const text = box?.value.trim()
      if (!text) throw new Error('内容为空')
      await api.douyin.sendMessage(S.selected, text)
      delete S.manualDrafts[S.selected]
      if (box) box.value = ''
      showNotice('已发送')
    })
  },
  async 'ai-draft'(args, btn) {
    await run(btn, async () => {
      const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
      const result = await api.ai.draft({ contact, incoming: contact?.preview || '' })
      if (result?.skipped) { showNotice(result.rejected ? 'AI 拒绝生成该回复' : 'AI 判断当前不适合回复', 'err'); return }
      if (!result?.text) throw new Error(result?.error || 'AI 没有返回内容')
      S.manualDrafts[S.selected] = result.text
      const box = document.getElementById('manual-text')
      if (box) box.value = result.text
      showNotice(`已生成草稿（${result.model} · ${result.effectiveMode === 'full' ? '全面' : '经济'}）`)
    })
  },
  'drafts-tab'({ tab }) { S.draftsTab = tab; render() },
  async 'draft-send'({ id }, btn) {
    await run(btn, async () => {
      const draft = (S.data.pendingDrafts || []).find((d) => String(d.id) === String(id))
      if (!draft) return
      const text = document.querySelector(`[data-draft-text="${id}"]`)?.value.trim() || draft.text
      await api.douyin.sendMessage(draft.name, text)
      delete S.draftEdits[String(id)]
      await saveState({ pendingDrafts: (S.data.pendingDrafts || []).filter((d) => String(d.id) !== String(id)) }, true)
      showNotice('草稿已发送')
      render()
    })
  },
  async 'draft-discard'({ id }) {
    if (!confirm('丢弃这条草稿？')) return
    delete S.draftEdits[String(id)]
    await saveState({ pendingDrafts: (S.data.pendingDrafts || []).filter((d) => String(d.id) !== String(id)) }, true)
    render()
  },
  async 'hook-copy'({ id }) {
    const draft = (S.data.pendingDrafts || []).find((d) => String(d.id) === String(id))
    if (!draft) return
    const text = document.querySelector(`[data-draft-text="${id}"]`)?.value ?? S.draftEdits[String(id)] ?? draft.text ?? ''
    const res = await api.hooks.saveDraftEdit({ id: draft.id, text, copied: true })
    if (res?.state) S.data = res.state
    if (api.copyText) await api.copyText(text)
    else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text).catch(() => {})
    S.copiedDraftIds[id] = 'flash'
    refreshDynamic()
    showNotice('已复制最新文案，请自行粘贴发送后点「我已发出」')
    setTimeout(() => {
      if (S.copiedDraftIds[id] === 'flash') {
        S.copiedDraftIds[id] = 'done'
        refreshDynamic()
      }
    }, 1500)
  },
  async 'hook-mark-used'({ id, name }, btn) {
    await run(btn, async () => {
      const res = await api.hooks.markUsed({ draftId: id, contactName: name })
      if (!res?.ok) throw new Error(res?.error || '操作失败')
      delete S.draftEdits[String(id)]
      if (res.state) S.data = res.state
      showNotice(`已记为发出，对 ${name} 触发 7 天搭话冷却`)
      render()
    })
  },
  async 'hook-dismiss'({ id, name, hookCategory, hookAnchor, hookText }, btn) {
    await run(btn, async () => {
      const res = await api.hooks.dismiss({ draftId: id, contactName: name, hookCategory, hookAnchor, hookText })
      if (!res?.ok) throw new Error(res?.error || '忽略失败')
      delete S.draftEdits[String(id)]
      if (res.state) S.data = res.state
      showNotice(res.cooldownTriggered ? `已忽略（连续 3 次已自动触发 7 天降频冷却）` : '已忽略该钩子（30 天内不再重复生成）')
      render()
    })
  },
  async 'toggle-proactive-enabled'() {
    const cur = Boolean(S.data.settings?.proactive?.enabled)
    const res = await api.proactive.setEnabled(!cur)
    if (!res?.ok) throw new Error(res?.error || '切换失败')
    if (res.state) S.data = res.state
    showNotice(!cur ? '已开启主动搭话（第一期只提醒、永不自动发）' : '已关闭主动搭话')
    refreshDynamic()
  },
  async 'enable-proactive-now'() {
    const res = await api.proactive.setEnabled(true)
    if (!res?.ok) throw new Error(res?.error || '开启失败')
    if (res.state) S.data = res.state
    showNotice('已启用主动搭话（第一期只提醒、永不自动发）')
    refreshDynamic()
  },
  async 'unlock-proactive'() {
    const res = await api.proactive.unlock()
    if (!res?.ok) throw new Error(res?.error || '解除锁定失败')
    if (res.state) S.data = res.state
    showNotice('已确认并解除搭话模块锁死')
    refreshDynamic()
  },
  'provider-new'() { S.providerEditing = -1; S.modelOptions = []; S.modelFetchMsg = ''; render() },
  'provider-cancel'() { S.providerEditing = null; S.modelOptions = []; S.modelFetchMsg = ''; render() },
  'provider-edit'({ index }) { S.providerEditing = index; S.modelOptions = []; S.modelFetchMsg = ''; render() },
  async 'provider-fetch-models'(_, btn) {
    const baseInput = document.getElementById('pv-base')
    if (!baseInput) return
    const baseUrl = baseInput.value.trim()
    const apiKey = document.getElementById('pv-key')?.value || ''
    const index = S.providerEditing
    if (!baseUrl) { setModelStatus('请先填写接口地址', 'err'); return }
    if (btn) { btn.disabled = true; btn.textContent = '获取中…' }
    setModelStatus('正在获取模型列表…')
    try {
      const result = await api.ai.fetchModels({ baseUrl, apiKey, index: index >= 0 ? index : undefined })
      if (result?.ok) {
        S.modelOptions = result.models || []
        applyModelOptions(S.modelOptions)
        S.modelFetchMsg = result.message || `已获取 ${S.modelOptions.length} 个模型`
        setModelStatus(`${S.modelFetchMsg}，可下拉选择或手动输入`, 'ok')
      } else {
        S.modelFetchMsg = result?.message || '获取模型列表失败'
        setModelStatus(S.modelFetchMsg, 'err')
      }
    } catch (error) {
      setModelStatus(error?.message || '获取模型列表失败', 'err')
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '获取列表' }
    }
  },
  async 'provider-save'({ index }, btn) {
    await run(btn, async () => {
      const name = document.getElementById('pv-name').value.trim()
      const model = document.getElementById('pv-model').value.trim()
      const baseUrl = document.getElementById('pv-base').value.trim()
      const apiKey = document.getElementById('pv-key').value
      if (!name || !model || !baseUrl) throw new Error('名称、模型和接口地址不能为空')
      const capabilities = document.getElementById('pv-vision').checked ? ['vision'] : []
      const enabled = document.getElementById('pv-enabled') ? document.getElementById('pv-enabled').checked : true
      const transcriptionModel = document.getElementById('pv-trans').value.trim()
      const result = await api.ai.saveProvider({ index: index >= 0 ? index : undefined, name, model, baseUrl, apiKey, enabled, capabilities, transcriptionModel })
      S.data.providers = result.providers
      S.providerEditing = null
      showNotice('模型已保存')
      render()
    })
  },
  async 'provider-test'({ index }, btn) {
    await run(btn, async () => {
      const result = await api.ai.testProvider(index)
      showNotice(result?.ok ? '连接成功' : `测试失败：${result?.message || '未知错误'}`, result?.ok ? 'ok' : 'err')
    })
  },
  async 'provider-primary'({ name }) {
    const result = await api.ai.setPrimaryProvider(name)
    S.data.providers = result.providers
    showNotice(`${name} 已设为主模型`)
    render()
  },
  async 'provider-delete'({ name }) {
    if (!confirm(`删除模型 ${name}？`)) return
    const result = await api.ai.deleteProvider(name)
    S.data.providers = result.providers
    render()
  },
  async 'account-add'() {
    if (!confirm('添加一个新账号？添加后请在登录窗口扫码登录。')) return
    const result = await api.accounts.add()
    S.accounts = { active: result.active, accounts: result.accounts }
    S.data = await api.automation.getState()
    render()
  },
  async 'account-switch'({ id }) {
    const result = await api.accounts.switch(id)
    S.accounts = await api.accounts.list()
    S.data = result.state
    S.memoryByName = {}
    S.selected = S.data?.contacts?.[0]?.name || ''
    await preloadAllMemories()
    S.chatPinnedToBottom = true
    render()
    if (S.section === 'chat') scrollChatStreamToBottom()
  },
  async 'account-rename'({ id, name }) {
    const next = await askText('新的账号名称', name)
    if (!next || next === name) return
    const result = await api.accounts.rename(id, next)
    S.accounts = { active: S.accounts.active, accounts: result.accounts }
    render()
  },
  async 'account-logout'({ id }) {
    if (!confirm('退出该账号的抖音登录态？')) return
    await api.accounts.logout(id)
    S.status = await api.douyin.getStatus().catch(() => ({ connected: false }))
    showNotice('已退出登录')
    refreshDynamic()
  },
  async 'account-wipe'({ id }) {
    if (!confirm('删除该账号的全部数据？此操作不可恢复！')) return
    const result = await api.accounts.wipe(id)
    S.accounts = { active: result.active, accounts: result.accounts }
    S.data = await api.automation.getState()
    render()
  },
  async 'train-new-contact'(args, btn) {
    await run(btn, async () => {
      const name = await askText('训练对象名称（虚拟联系人，不会真的发消息）', '训练·朋友')
      if (!name) return
      S.train.name = name
      S.train.log = []
      S.train.draft = null
      await api.ai.trainLearn({ name, relationship: '训练对象' }).catch(() => null)
      S.data = await api.automation.getState()
      render()
    })
  },
  async 'train-incoming'(args, btn) {
    await run(btn, async () => {
      const text = document.getElementById('train-incoming')?.value.trim()
      if (!text) throw new Error('先输入对方要说的消息')
      S.train.log.push({ role: 'contact', text })
      S.train.lastIncoming = text
      S.train.draft = null
      await api.ai.trainLearn({ name: S.train.name, incoming: text })
      render()
      document.getElementById('train-incoming')?.focus()
    })
  },
  async 'train-draft'(args, btn) {
    await run(btn, async () => {
      const incoming = S.train.lastIncoming
      if (!incoming) throw new Error('先输入对方发的消息')
      const contact = (S.data.contacts || []).find((c) => c.name === S.train.name) || { id: S.train.name, name: S.train.name, profile: { relationship: '训练对象' }, learning: { messages: [], facts: [], topicLog: [], mediaLog: [] } }
      const result = await api.ai.draft({ contact, incoming })
      if (result?.skipped) { showNotice(result.rejected ? 'AI 拒绝生成' : 'AI 没有生成内容', 'err'); return }
      if (!result?.text) throw new Error(result?.error || 'AI 没有返回内容')
      S.train.draft = result.text
      S.train.log.push({ role: 'ai', text: result.text })
      render()
    })
  },
  async 'train-learn'(args, btn) {
    await run(btn, async () => {
      const edited = document.getElementById('train-draft')?.value.trim()
      if (!edited) throw new Error('内容为空')
      const r = await api.ai.trainLearn({ name: S.train.name, incoming: S.train.lastIncoming, userText: edited })
      S.train.log.push({ role: 'me', text: edited, learned: true })
      S.train.draft = null
      S.data = await api.automation.getState()
      render()
      showNotice(`已学习 ✓（样例 ${r?.examplesCount ?? '?'} 条）`)
    })
  },
  async 'train-accept'(args, btn) {
    await run(btn, async () => {
      const draft = document.getElementById('train-draft')?.value.trim()
      if (!draft) throw new Error('内容为空')
      await api.ai.trainLearn({ name: S.train.name, acceptAiText: draft })
      S.train.log.push({ role: 'me', text: draft, learned: false })
      S.train.draft = null
      render()
      showNotice('已采用（语气未学习）')
    })
  },
  async 'train-redraft'(args, btn) {
    await run(btn, async () => {
      const incoming = S.train.lastIncoming
      if (!incoming) throw new Error('先输入对方发的消息')
      const contact = (S.data.contacts || []).find((c) => c.name === S.train.name) || { id: S.train.name, name: S.train.name, profile: { relationship: '训练对象' }, learning: { messages: [], facts: [], topicLog: [], mediaLog: [] } }
      const result = await api.ai.draft({ contact, incoming })
      if (!result?.text) throw new Error(result?.error || 'AI 没有返回内容')
      S.train.draft = result.text
      S.train.log.push({ role: 'ai', text: result.text })
      render()
    })
  },
  async 'check-update'(args, btn) {
    await run(btn, async () => {
      const result = await api.checkUpdate()
      showNotice(result?.hasUpdate ? `发现新版本 ${result.latestVersion}` : '当前已是最新版本')
    })
  },
  'toggle-log-group'({ id }) {
    if (!id) return
    S.expandedLogGroups[id] = !S.expandedLogGroups[id]
    if (S.section === 'logs') patchContainer('logs-list', logsList())
    else if (S.section === 'overview') patchSlot('ov-feed', ovFeedHtml())
    else if (S.section === 'tasks') patchSlot('tasks-queue-logs', tasksQueueLogsHtml())
  },
  'logs-load-more'() {
    S.logVisibleGroups = (S.logVisibleGroups || 50) + 50
    patchContainer('logs-list', logsList())
  },
}

function askText(title, defaultValue = '') {
  return new Promise((resolve) => {
    const overlay = document.createElement('div')
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:99'
    overlay.innerHTML = `<div style="background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:16px;width:360px">
      <div style="margin-bottom:8px;font-weight:600">${esc(title)}</div>
      <input id="asktext-input" style="width:100%;background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:7px 9px" value="${esc(defaultValue)}" />
      <div class="row" style="margin-top:10px;justify-content:flex-end">
        <button class="btn small" id="asktext-cancel">取消</button>
        <button class="btn small primary" id="asktext-ok">确定</button>
      </div>
    </div>`
    document.body.appendChild(overlay)
    const input = overlay.querySelector('#asktext-input')
    input.focus(); input.select()
    const close = (value) => { overlay.remove(); resolve(value) }
    overlay.querySelector('#asktext-ok').onclick = () => close(input.value.trim())
    overlay.querySelector('#asktext-cancel').onclick = () => close(null)
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') close(input.value.trim()); if (e.key === 'Escape') close(null) })
  })
}

async function run(btn, fn) {
  if (btn) btn.disabled = true
  try {
    await fn()
  } catch (error) {
    showNotice(error.message || String(error), 'err')
  } finally {
    if (btn) btn.disabled = false
  }
}

document.addEventListener('click', (event) => {
  const openMenu = document.querySelector('details.more-menu[open]')
  if (openMenu && (!openMenu.contains(event.target) || event.target.closest('.more-menu-item'))) {
    openMenu.open = false
  }
  const target = event.target.closest('[data-act]')
  if (!target || target.disabled) return
  const action = ACTIONS[target.dataset.act]
  if (!action) return
  let args = {}
  try { args = target.dataset.args ? JSON.parse(target.dataset.args) : {} } catch { args = {} }
  Promise.resolve(action(args, target)).catch((error) => showNotice(error.message || String(error), 'err'))
})

document.addEventListener('scroll', (event) => {
  const el = event.target
  if (el && el.id === 'chat-stream') {
    S.chatPinnedToBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) <= 48
  }
}, true)

document.addEventListener('change', async (event) => {
  const el = event.target
  if (el.matches('[data-act-change="switch-account"]')) {
    ACTIONS['account-switch']({ id: el.value })
    return
  }
  if (el.matches('#train-contact')) {
    S.train.name = el.value
    S.train.log = []
    S.train.draft = null
    render()
    return
  }
  if (el.matches('#log-type')) { S.logFilter.type = el.value; S.logVisibleGroups = 50; patchContainer('logs-list', logsList()); return }
  if (!el.matches('[data-path]')) return
  const path = el.dataset.path
  let value = el.value
  if (el.type === 'checkbox') value = el.checked
  else if (el.tagName === 'SELECT') value = value === 'on' ? true : value === 'off' ? false : value
  else if (/^\d+(\.\d+)?$/.test(value) && /Chance|Limit|Interval|Minutes|Retention|PerDay|Usd/.test(path)) value = Number(value)
  const patch = {}
  setPath(patch, path, value)
  await saveState(patch)
  if (path === 'appearance.theme') render()
})

// 输入保活 + 草稿编辑 400ms 防抖落盘
const draftDebounceTimers = new Map()
document.addEventListener('input', (event) => {
  const el = event.target
  if (el.matches('#contact-search')) {
    S.contactSearch = el.value
    patchContainer('contact-list-scroll', contactListItems())
    return
  }
  if (el.matches('#manual-text') && S.selected) {
    S.manualDrafts[S.selected] = el.value
    return
  }
  if (el.matches('[data-draft-text]')) {
    const id = el.dataset.draftText
    S.draftEdits[id] = el.value
    if (el.dataset.draftKind === 'proactive' && api.hooks?.saveDraftEdit) {
      clearTimeout(draftDebounceTimers.get(id))
      draftDebounceTimers.set(id, setTimeout(async () => {
        draftDebounceTimers.delete(id)
        const res = await api.hooks.saveDraftEdit({ id, text: el.value }).catch(() => null)
        if (res?.state) S.data = res.state
      }, 400))
    }
    return
  }
  if (el.matches('#log-keyword')) {
    S.logFilter.keyword = el.value
    S.logVisibleGroups = 50
    patchContainer('logs-list', logsList())
    return
  }
  if (el.matches('#pv-base')) { queueBasePreview(); return }
})

document.addEventListener('focusout', (event) => {
  const el = event.target
  if (!el || !el.matches) return
  if (el.matches('[data-draft-text][data-draft-kind="proactive"]') && api.hooks?.saveDraftEdit) {
    const id = el.dataset.draftText
    clearTimeout(draftDebounceTimers.get(id))
    draftDebounceTimers.delete(id)
    api.hooks.saveDraftEdit({ id, text: el.value }).then((res) => {
      if (res?.state) S.data = res.state
    }).catch(() => {})
    return
  }
  if (!el.matches('#pv-base, #pv-key')) return
  const baseUrl = (document.getElementById('pv-base')?.value || '').trim()
  const key = document.getElementById('pv-key')?.value || ''
  if (!baseUrl) return
  if (!key && !(S.providerEditing >= 0)) return
  clearTimeout(modelAutoTimer)
  modelAutoTimer = setTimeout(() => { ACTIONS['provider-fetch-models']({}, null) }, 400)
})
let modelAutoTimer = null

loadAll()
