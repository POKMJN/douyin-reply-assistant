function memoryEmotionSectionHtml(contact, memory) {
  const emotion = memory?.emotion || { state: 'neutral', intensity: 1, consecutiveUpset3: 0 }
  const breaker = memory?.emotionBreaker || {}
  const isTripped = Boolean(breaker.active || contact.profile?.handoff)
  const tier = memory?.relationship_tier || 'stranger'
  const tierLocked = Boolean(memory?.tier_locked)
  const modeOverride = contact?.profile?.modeOverride || 'follow'
  const emoLabel = EMOTION_LABELS[emotion.state] || emotion.state
  const emoCls = (emotion.state === 'upset' || emotion.state === 'boundary_risk')
    ? 'is-budget-halt'
    : emotion.state === 'impatient'
      ? 'is-budget-warn'
      : emotion.state === 'positive'
        ? 'is-ok'
        : ''

  const tierBtns = [['stranger', '路人'], ['acquaintance', '熟面'], ['regular', '熟客']]
  const overrideBtns = [['follow', '跟随档位'], ['economy', '经济'], ['full', '全面']]

  return `
    ${isTripped ? `
      <div class="mem-block" style="background:var(--err-bg);border-color:var(--err-border)">
        <div class="row" style="justify-content:space-between;margin-bottom:4px">
          <span class="pill is-tripped">▲ 情绪熔断中</span>
          <button class="btn small primary" data-act="release-breaker" data-args='${esc(JSON.stringify({ name: contact.name }))}'>解除熔断</button>
        </div>
        <div class="muted err">原因：${esc(breaker.detail || breaker.reason || contact.profile?.handoffReason || '情绪高风险')}</div>
      </div>` : ''}
    <div class="mem-block">
      <div class="row" style="justify-content:space-between;margin-bottom:6px">
        <span class="muted">当前情绪</span>
        <span class="pill ${emoCls}">${esc(emoLabel)} · 强度 <span class="tnum">${Number(emotion.intensity) || 1}</span></span>
      </div>
      <div class="row" style="justify-content:space-between;margin-bottom:8px">
        <span class="muted">连续低落计数</span>
        <span class="tnum muted">${Number(emotion.consecutiveUpset3) || 0} / 2</span>
      </div>
      <div class="row" style="justify-content:space-between;margin-bottom:6px">
        <span class="muted">关系档位</span>
        <div class="row" style="gap:4px">
          ${tier === 'vip_customer' ? '<span class="pill is-ok">★ 贵宾</span>' : ''}
          ${tier === 'blocked' ? '<span class="pill is-budget-halt">■ 已拉黑</span>' : ''}
          <span class="pill ${tierLocked ? 'is-locked' : ''}">${tierLocked ? '🔒 已锁定' : '自动评估'}</span>
        </div>
      </div>
      <div class="row" style="justify-content:space-between;margin-bottom:6px">
        <div class="seg">
          ${tierBtns.map(([val, text]) => `
            <button class="seg-btn ${tier === val ? 'active' : ''}" data-act="set-contact-tier" data-args='${esc(JSON.stringify({ name: contact.name, tier: val }))}'>${text}</button>
          `).join('')}
        </div>
        <button class="switch ${tierLocked ? 'on' : ''}" data-act="toggle-tier-lock" data-args='${esc(JSON.stringify({ name: contact.name, locked: !tierLocked }))}' title="锁定/解锁关系档位"></button>
      </div>
      ${tierLocked ? `<div class="muted" style="margin-bottom:6px">🔒 号主已锁定，算法升降档与 30 天自动降档均已豁免</div>` : ''}
      <div class="row" style="justify-content:space-between;margin-top:6px;padding-top:6px;border-top:1px solid var(--border)">
        <span class="muted">回复模式</span>
        <div class="seg">
          ${overrideBtns.map(([val, text]) => `
            <button class="seg-btn ${modeOverride === val ? 'active' : ''}" data-act="set-contact-mode" data-args='${esc(JSON.stringify({ name: contact.name, mode: val }))}'>${text}</button>
          `).join('')}
        </div>
      </div>
    </div>`
}

function memoryFactsTabHtml(contact, memory) {
  const facts = (memory?.facts || []).length ? memory.facts : (contact?.learning?.facts || [])
  if (!facts.length) return '<div class="empty" style="padding:18px 8px">暂无长期事实记忆</div>'
  return facts.map((item, idx) => {
    const text = typeof item === 'string' ? item : (item?.text || '')
    const cat = typeof item === 'object' ? (item?.category || 'history_event') : 'history_event'
    const ttl = UiHelpers.formatStaticTtlLabel(typeof item === 'object' ? item : { text }, S.ttlStamp)
    const quote = typeof item === 'object' ? (item?.source_quote || '') : ''
    const qKey = `${contact.name}:${idx}`
    const expanded = Boolean(S.expandedQuotes[qKey])
    return `<div class="mem-item">
      <div class="row" style="justify-content:space-between;gap:4px">
        <span class="pill">${esc(FACT_CATEGORY_LABELS[cat] || cat)}</span>
        <span class="pill ${ttl.tone === 'warn' ? 'is-budget-warn' : ttl.tone === 'err' ? 'is-budget-halt' : ''}">${esc(ttl.text)}</span>
        <span class="spacer"></span>
        ${quote ? `<button class="btn small" data-act="toggle-quote" data-args='${esc(JSON.stringify({ key: qKey }))}'>${expanded ? '收起出处' : '原话'}</button>` : ''}
        <button class="btn small danger" data-act="delete-memory-item" data-args='${esc(JSON.stringify({ name: contact.name, listName: 'facts', index: idx, text }))}'>删</button>
      </div>
      <div style="margin-top:4px">${esc(text)}</div>
      ${quote && expanded ? `<div class="mem-quote">原话出处：「${esc(quote)}」</div>` : ''}
    </div>`
  }).join('')
}

function memoryListTabHtml(contact, listName, items, emptyText) {
  if (!items.length) return `<div class="empty" style="padding:18px 8px">${emptyText}</div>`
  return items.map((item, idx) => {
    const text = typeof item === 'string' ? item : (item?.text || item?.summary || '')
    const at = typeof item === 'object' ? (item?.at || '') : ''
    return `<div class="mem-item">
      <div class="row" style="justify-content:space-between">
        <span class="muted tnum">${fmtShortTime(at) || '记录'}</span>
        <button class="btn small danger" data-act="delete-memory-item" data-args='${esc(JSON.stringify({ name: contact.name, listName, index: idx, text }))}'>删</button>
      </div>
      <div style="margin-top:3px">${esc(text)}</div>
    </div>`
  }).join('')
}

function memoryDrawerBodyHtml(contact) {
  if (!contact) return '<div class="empty">选择一个联系人查看记忆</div>'
  const memory = getContactMemorySync(contact)
  const memEnabled = S.data?.settings?.longTermMemory !== false
  const suggestion = memory?.tierSuggestion || null
  const learning = contact.learning || {}
  const topics = Array.isArray(learning.topicLog) ? learning.topicLog : []
  const media = Array.isArray(learning.mediaLog) ? learning.mediaLog : []

  let tabBody = ''
  if (S.memoryTab === 'facts') tabBody = memoryFactsTabHtml(contact, memory)
  else if (S.memoryTab === 'topicLog') tabBody = memoryListTabHtml(contact, 'topicLog', topics, '暂无中期话题记录')
  else tabBody = memoryListTabHtml(contact, 'mediaLog', media, '暂无视频上下文')

  return `
    ${!memEnabled ? `<div class="pill is-locked" style="width:100%;justify-content:center;margin-bottom:8px;border-radius:8px;padding:5px 8px">🔒 长期记忆已关闭（仅展示历史存量，不再新提炼）</div>` : ''}
    ${suggestion && suggestion.suggestedTier ? `
      <div class="mem-block" style="background:var(--warn-bg);border-color:var(--warn-border)">
        <div class="muted warn" style="font-weight:600;margin-bottom:4px">档位调整建议：${esc(TIER_LABELS[suggestion.suggestedTier] || suggestion.suggestedTier)}</div>
        <div class="muted" style="margin-bottom:6px">${esc(suggestion.reason || '依据近期双向互动信号')}</div>
        <div class="row">
          <button class="btn small primary" data-act="confirm-tier-suggestion" data-args='${esc(JSON.stringify({ name: contact.name, tier: suggestion.suggestedTier }))}'>确认</button>
          <button class="btn small" data-act="dismiss-tier-suggestion" data-args='${esc(JSON.stringify({ name: contact.name }))}'>忽略</button>
        </div>
      </div>` : ''}
    ${memoryEmotionSectionHtml(contact, memory)}
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <div class="seg">
        <button class="seg-btn ${S.memoryTab === 'facts' ? 'active' : ''}" data-act="memory-tab" data-args='{"tab":"facts"}'>长期事实</button>
        <button class="seg-btn ${S.memoryTab === 'topicLog' ? 'active' : ''}" data-act="memory-tab" data-args='{"tab":"topicLog"}'>中期话题</button>
        <button class="seg-btn ${S.memoryTab === 'mediaLog' ? 'active' : ''}" data-act="memory-tab" data-args='{"tab":"mediaLog"}'>视频</button>
      </div>
      <button class="btn small danger" data-act="clear-contact-memory" data-args='${esc(JSON.stringify({ name: contact.name }))}'>清空</button>
    </div>
    ${tabBody}`
}

function memoryDrawerHtml(contact) {
  const bp = getResponsiveBreakpoint()
  const isOverlay = bp.drawerMode === 'overlay'
  const overlayOpen = isOverlay && Boolean(S.overlayDrawerOpen)
  const dockedCollapsed = !isOverlay && !S.drawerOpen
  const cls = [
    'memory-drawer',
    isOverlay ? 'is-overlay' : '',
    overlayOpen ? 'is-overlay-open' : '',
    dockedCollapsed ? 'is-docked-collapsed' : '',
  ].filter(Boolean).join(' ')
  return `<div id="memory-drawer-backdrop" class="memory-drawer-backdrop${overlayOpen ? ' is-open' : ''}" data-act="close-drawer"></div>
  <div id="memory-drawer" class="${cls}">
    <div class="memory-drawer-hd">
      <span>记忆与关系</span>
      <button class="btn small" data-act="close-drawer">收起</button>
    </div>
    <div class="memory-drawer-body" id="memory-drawer-body">${memoryDrawerBodyHtml(contact)}</div>
  </div>`
}
