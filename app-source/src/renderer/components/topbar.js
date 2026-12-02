function topbarStatusHtml() {
  const snap = computeGlobalStateSnapshot(S.data)
  const g = snap.primaryStatus
  const activeHint = snap.states.filter((s) => s !== 'normal').join(' + ')
  return `<span class="pill ${g.cls}" title="当前生效态：${esc(activeHint || 'normal')}">${g.prefix} ${esc(g.label)}</span>`
}

function topbarBudgetHtml() {
  const b = computeBudgetSnapshot(S.data)
  const moneyCls = b.budgetLevel >= 100 ? 'halt' : (b.budgetLevel >= 80 ? 'warn' : '')
  const countCls = b.todayReplies >= b.dailyLimit ? 'halt' : (b.passiveWarn80 ? 'warn' : '')
  const proCapped = b.proactiveToday >= b.proactiveMax
  const proLocked = Boolean(S.data?.settings?.proactiveLocked || S.data?.proactiveEngine?.locked)
  const proCls = proLocked ? 'is-budget-halt' : (proCapped ? 'is-budget-warn' : '')
  return `<div class="budget-mini" data-act="nav" data-args='${esc(JSON.stringify({ section: 'overview', scrollBudget: true }))}' title="点击直达总览预算卡（本月 $${b.monthUsd.toFixed(2)}/$${b.monthlyBudgetUsd.toFixed(0)}）">
    <span class="bm-item">
      <span>钱闸</span>
      <span class="bm-bar"><span class="bm-fill ${moneyCls}" style="width:${b.moneyPct}%"></span></span>
      <span class="tnum">$${b.spentUsd.toFixed(2)}/$${b.dailyBudgetUsd.toFixed(2)} · ${b.moneyPct}%</span>
    </span>
    <span class="bm-item">
      <span>条数</span>
      <span class="bm-bar"><span class="bm-fill ${countCls}" style="width:${b.countPct}%"></span></span>
      <span class="tnum">${b.todayReplies}/${b.dailyLimit}</span>
    </span>
    <span class="bm-item ${proCls ? 'bm-pro-alert' : ''}">
      <span class="tnum">搭话 ${b.proactiveToday}/${b.proactiveMax}</span>
    </span>
  </div>`
}

function topbarModeHtml() {
  const cap = resolveTopbarModeCapsule(S.data)
  return `<span class="pill ${cap.toneClass}" title="生效模式与来源">${esc(cap.text)}</span>`
}

function topbarPauseHtml() {
  const paused = Boolean(S.data?.automation?.paused)
  return `<button class="pill clickable ${paused ? 'is-tripped' : 'is-ok'}" data-act="toggle-pause-global" title="手动切换全局暂停/恢复">
    <span class="dot ${paused ? 'err' : 'ok'}"></span>
    <span>${paused ? '已总停' : '运行中'}</span>
  </button>`
}

function topbarAccountHtml() {
  const active = (S.accounts.accounts || []).find((a) => a.id === S.accounts.active)
  const name = active?.name || '默认账号'
  const online = Boolean(S.status?.connected)
  return `<button class="pill clickable" data-act="nav" data-args='${esc(JSON.stringify({ section: 'settings' }))}' title="点击管理账号与登录态">
    <span class="dot ${online ? 'ok' : 'warn'}"></span>
    <span>${esc(name.slice(0, 8))}</span>
  </button>`
}

function topbarThemeHtml() {
  const theme = S.data?.appearance?.theme || 'auto'
  const effectiveDark = document.documentElement.dataset.theme === 'dark'
  const icon = theme === 'dark' ? '🌙' : (theme === 'light' ? '☀' : '◐')
  const modeText = theme === 'dark' ? '深色' : (theme === 'light' ? '浅色' : '跟随系统')
  const effText = effectiveDark ? '深色' : '浅色'
  return `<button class="btn small" data-act="cycle-theme" title="主题：${modeText}（当前生效：${effText}），点击切换">${icon} ${modeText}</button>`
}

function globalBannerHtml() {
  const snap = computeGlobalStateSnapshot(S.data)
  const g = snap.primaryStatus
  if (!g.banner) return ''
  let actionBtn = `<button class="btn small" data-act="nav" data-args='${esc(JSON.stringify({ section: 'overview' }))}'>查看</button>`
  if (g.bannerAction === 'resume') {
    actionBtn = `<button class="btn small" data-act="toggle-pause-global">恢复运行</button>`
  } else if (g.bannerAction === 'jump-tripped') {
    actionBtn = `<button class="btn small" data-act="jump-first-tripped">去接管</button>`
  } else if (g.bannerAction === 'budget') {
    actionBtn = `<button class="btn small" data-act="nav" data-args='${esc(JSON.stringify({ section: 'overview', scrollBudget: true }))}'>查看预算</button>`
  } else if (g.bannerAction === 'settings') {
    actionBtn = `<button class="btn small" data-act="nav" data-args='${esc(JSON.stringify({ section: 'settings' }))}'>去处理</button>`
  } else if (g.bannerAction === 'drafts-proactive') {
    actionBtn = `<button class="btn small" data-act="nav" data-args='${esc(JSON.stringify({ section: 'drafts', tab: 'proactive' }))}'>查看搭话</button>`
  }
  return `<div class="global-banner ${g.cls}">
    <span>${g.prefix} ${esc(g.banner)}</span>
    <span class="spacer"></span>
    ${actionBtn}
  </div>`
}

function topbarHtml() {
  return `<div class="topbar">
    <h2>${SECTION_TITLES[S.section] || ''}</h2>
    ${S.notice ? `<div id="topbar-notice" class="notice ${S.notice.kind}">${esc(S.notice.message)}</div>` : '<div id="topbar-notice" style="display:none"></div>'}
    <div class="topbar-slots">
      <span id="topbar-account">${topbarAccountHtml()}</span>
      <span id="topbar-status">${topbarStatusHtml()}</span>
      <span id="topbar-budget">${topbarBudgetHtml()}</span>
      <span id="topbar-mode">${topbarModeHtml()}</span>
      <span id="topbar-pause-btn">${topbarPauseHtml()}</span>
      <span id="topbar-theme">${topbarThemeHtml()}</span>
    </div>
  </div>
  <div id="global-banner" class="global-banner-wrap">${globalBannerHtml()}</div>`
}
