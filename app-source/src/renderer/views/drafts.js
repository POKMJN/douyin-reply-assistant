function buildDraftCardHtml(d) {
  const isProactive = UiHelpers.isProactiveDraft(d)
  const val = UiHelpers.resolveRestoredInputValue({
    kind: 'draft',
    id: String(d.id),
    persistedText: d.text || '',
    draftEdits: S.draftEdits,
  })
  const contact = (S.data.contacts || []).find((c) => c.name === d.name)
  const mem = getContactMemorySync(contact)
  const snap = computeGlobalStateSnapshot(S.data)
  const isFrozen = d.status === 'frozen' || Boolean(mem?.emotionBreaker?.active)
  const isHighlighted = S.highlightDraftId && String(S.highlightDraftId) === String(d.id)

  if (isProactive) {
    const copied = Boolean(S.copiedDraftIds[d.id] || d.copiedAt)
    const cooldown = HookHelpers.isContactInProactiveCooldown(S.data.proactiveCooldowns, d.name, Date.now())
    const b = computeBudgetSnapshot(S.data)
    const turns = Number(mem?.tierSignals?.effectiveBidirectionalTurns || 0)
    const lastAt = mem?.tierSignals?.lastBidirectionalAt || ''
    return `
      <div class="card${isHighlighted ? ' is-highlight' : ''}" data-draft-id="${esc(d.id)}">
        <div class="card-head">
          <span class="pill draft-type-proactive">搭话参考 · 仅复制</span>
          <strong>${esc(d.name)}</strong>
          <span class="muted tnum">${fmtTime(d.at)}</span>
          ${copied ? '<span class="pill is-locked">已复制·待发出</span>' : ''}
          <span class="spacer"></span>
          <button class="btn small primary" data-act="hook-copy" data-args='${esc(JSON.stringify({ id: d.id }))}'>${S.copiedDraftIds[d.id] === 'flash' ? '已复制 ✓' : '复制文案'}</button>
          <button class="btn small safe" data-act="hook-mark-used" data-args='${esc(JSON.stringify({ id: d.id, name: d.name }))}'>我已发出</button>
          <button class="btn small danger" data-act="hook-dismiss" data-args='${esc(JSON.stringify({ id: d.id, name: d.name, hookCategory: d.hookCategory || 'general', hookAnchor: d.hookAnchor || d.hookText || '', hookText: d.hookText || '' }))}'>忽略钩子</button>
        </div>
        <div class="muted" style="margin-bottom:4px">
          钩子来源：<strong>[${esc(d.hookCategory || '近期动态')}]</strong> ${esc(d.hookText || '无原话摘录')}
        </div>
        <div class="muted tnum" style="margin-bottom:6px">
          门控摘要：双向轮次 ${turns} · 距上次 ${relativeGapText(lastAt)} · ${cooldown.active ? '7天冷却中' : '冷却就绪'} · 今日额度 ${b.proactiveToday}/${b.proactiveMax}
        </div>
        <div class="field"><textarea data-draft-text="${esc(d.id)}" data-draft-kind="proactive">${esc(val)}</textarea></div>
      </div>`
  }

  const sendBlockedByState = isFrozen || Boolean(snap.stateSet.global_safety_breaker) || Boolean(snap.stateSet.cost_budget_100) || Boolean(snap.stateSet.quota_passive_capped)
  const modeLabel = d.effectiveMode ? (d.effectiveMode === 'full' ? '全面' : '经济') : ''
  const modeTierBadge = (modeLabel || d.mediaTier)
    ? `<span class="pill ${d.effectiveMode === 'full' ? 'is-mode-full' : 'is-mode-economy'}">${esc([modeLabel, d.mediaTier, d.mood === 'low' ? 'mood:low' : ''].filter(Boolean).join(' · '))}</span>`
    : (d.mood === 'low' ? '<span class="pill">mood:low</span>' : '')

  return `
    <div class="card${isHighlighted ? ' is-highlight' : ''}" data-draft-id="${esc(d.id)}">
      <div class="card-head">
        <span class="pill draft-type-reply">回复草稿 · 可直发</span>
        <strong>${esc(d.name)}</strong>
        <span class="muted tnum">${fmtTime(d.at)}</span>
        ${d.model ? `<span class="pill">${esc(d.model)}</span>` : ''}
        ${modeTierBadge}
        ${isFrozen ? '<span class="pill is-tripped">▲ 熔断冻结</span>' : ''}
        ${!isFrozen && snap.stateSet.cost_budget_100 ? '<span class="pill is-budget-halt">100%触顶禁发</span>' : ''}
        ${!isFrozen && snap.stateSet.quota_passive_capped ? '<span class="pill is-budget-halt">日条数已满</span>' : ''}
        <span class="spacer"></span>
        <button class="btn small primary" data-act="draft-send" data-args='${esc(JSON.stringify({ id: d.id }))}' ${sendBlockedByState ? 'disabled' : ''}>发送</button>
        <button class="btn small danger" data-act="draft-discard" data-args='${esc(JSON.stringify({ id: d.id }))}'>丢弃</button>
      </div>
      ${d.incoming ? `<div class="muted" style="margin-bottom:6px">对方来信：${esc(String(d.incoming).slice(0, 90))}</div>` : ''}
      <div class="field"><textarea data-draft-text="${esc(d.id)}" data-draft-kind="reply">${esc(val)}</textarea></div>
    </div>`
}

function getFilteredDrafts() {
  const all = S.data.pendingDrafts || []
  if (S.draftsTab === 'reply') return all.filter((d) => !UiHelpers.isProactiveDraft(d))
  if (S.draftsTab === 'proactive') return all.filter((d) => UiHelpers.isProactiveDraft(d))
  return all
}

function draftsListHtml() {
  const filtered = getFilteredDrafts()
  if (!filtered.length) {
    if (S.draftsTab === 'proactive') {
      return '<div class="panel"><div class="empty" style="padding:20px">暂无待复制搭话草稿</div></div>'
    }
    return '<div class="panel"><div class="empty">暂无待确认草稿<br/><span class="muted">在设置中开启"草稿模式"后，AI 回复会先到这里等你确认</span></div></div>'
  }
  return filtered.map(buildDraftCardHtml).join('')
}

function patchDraftsIncremental() {
  const listEl = document.getElementById('drafts-list')
  if (!listEl) return false
  const desired = getFilteredDrafts()
  if (!desired.length) {
    if (listEl.contains(document.activeElement) && isTypingIn(document.activeElement)) return false
    listEl.innerHTML = draftsListHtml()
    return true
  }
  const existingById = new Map()
  listEl.querySelectorAll('[data-draft-id]').forEach((el) => {
    existingById.set(String(el.dataset.draftId), el)
  })
  if (!existingById.size) {
    if (listEl.contains(document.activeElement) && isTypingIn(document.activeElement)) return false
    listEl.innerHTML = draftsListHtml()
    return true
  }
  const desiredIds = new Set(desired.map((d) => String(d.id)))
  for (const [id, node] of existingById.entries()) {
    if (!desiredIds.has(id) && !node.contains(document.activeElement)) node.remove()
  }
  let cursor = null
  for (const d of desired) {
    const id = String(d.id)
    const tmp = document.createElement('div')
    tmp.innerHTML = buildDraftCardHtml(d).trim()
    const fresh = tmp.firstElementChild
    const existing = existingById.get(id)
    if (existing) {
      const hasFocus = existing.contains(document.activeElement)
      if (!hasFocus && existing.innerHTML !== fresh.innerHTML) {
        const ta = existing.querySelector('[data-draft-text]')
        const curVal = ta ? ta.value : null
        existing.className = fresh.className
        existing.innerHTML = fresh.innerHTML
        if (curVal !== null) {
          const nextTa = existing.querySelector('[data-draft-text]')
          if (nextTa) nextTa.value = Object.prototype.hasOwnProperty.call(S.draftEdits, id) ? S.draftEdits[id] : curVal
        }
      }
      if (!hasFocus) {
        if (!cursor) {
          if (listEl.firstElementChild !== existing) listEl.prepend(existing)
        } else if (cursor.nextElementSibling !== existing) {
          cursor.after(existing)
        }
      }
      cursor = existing
    } else {
      if (!cursor) listEl.prepend(fresh)
      else cursor.after(fresh)
      cursor = fresh
    }
  }
  return true
}

function draftsProactiveShellHtml() {
  if (S.draftsTab !== 'proactive') return ''
  const pro = S.data.settings?.proactive || {}
  const enabled = Boolean(pro.enabled)
  const locked = Boolean(S.data.settings?.proactiveLocked || S.data.proactiveEngine?.locked)
  const lockReason = S.data.settings?.proactiveLockReason || S.data.proactiveEngine?.lockReason || ''
  const b = computeBudgetSnapshot(S.data)
  const capped = b.proactiveToday >= b.proactiveMax
  return `
    <div class="panel">
      <div class="row" style="justify-content:space-between">
        <div>
          <strong>主动搭话模块（第一期只提醒、永不自动发）</strong>
          <div class="muted tnum">默认关闭 · 复制后需人工发送 · 今日额度 ${b.proactiveToday}/${b.proactiveMax}${capped ? '（今日已满）' : ''} · 忽略 30 天抑制</div>
        </div>
        <div class="row">
          <span class="muted">${enabled ? '已启用' : '未启用'}</span>
          <button class="switch safe ${enabled ? 'on' : ''}" data-act="toggle-proactive-enabled"></button>
        </div>
      </div>
      ${locked ? `
        <div class="mem-block" style="margin-top:8px;margin-bottom:0;background:var(--err-bg);border-color:var(--err-border)">
          <div class="row" style="justify-content:space-between">
            <span class="muted err">🔒 搭话模块已锁死${lockReason ? `（${esc(lockReason)}）` : ''}</span>
            <button class="btn small primary" data-act="unlock-proactive">确认并解除锁死</button>
          </div>
        </div>` : ''}
    </div>
    ${!enabled ? `
      <div class="panel">
        <div class="row" style="justify-content:space-between">
          <div>
            <strong>主动搭话尚未启用</strong>
            <div class="muted">开启后仅在全面模式下生成参考草稿供你复制，绝不自动直发；下方仍保留历史待处理草稿。</div>
          </div>
          <button class="btn primary small" data-act="enable-proactive-now">立即启用</button>
        </div>
      </div>` : ''}`
}

function draftsTabsHeaderHtml() {
  const info = UiHelpers.summarizeDraftBadge(S.data.pendingDrafts || [])
  return `
    <div class="seg">
      <button class="seg-btn ${S.draftsTab === 'all' ? 'active' : ''}" data-act="drafts-tab" data-args='{"tab":"all"}'>全部 (${info.total})</button>
      <button class="seg-btn ${S.draftsTab === 'reply' ? 'active' : ''}" data-act="drafts-tab" data-args='{"tab":"reply"}'>回复 (${info.replyCount})</button>
      <button class="seg-btn ${S.draftsTab === 'proactive' ? 'active' : ''}" data-act="drafts-tab" data-args='{"tab":"proactive"}'>搭话 (${info.proactiveCount})</button>
    </div>
    <span class="muted tnum">待发回复 ${info.replyCount} 条 · 待复制搭话 ${info.proactiveCount} 条</span>`
}

function draftsView() {
  return `
    <div class="row" id="drafts-tabs-header" style="justify-content:space-between;margin-bottom:10px">${draftsTabsHeaderHtml()}</div>
    <div id="drafts-proactive-shell">${draftsProactiveShellHtml()}</div>
    <div id="drafts-list">${draftsListHtml()}</div>`
}
