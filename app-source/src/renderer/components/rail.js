function railBadgeHtml() {
  const info = UiHelpers.summarizeDraftBadge(S.data?.pendingDrafts || [])
  if (!info.total) return `<span id="rail-badge-drafts"></span>`
  const cls = info.tone === 'err' ? 'is-badge-err' : 'is-badge-warn'
  return `<span id="rail-badge-drafts" class="rail-badge ${cls}" title="${esc(info.title)}">${info.total}</span>`
}

function railOverviewBadgeHtml() {
  const snap = computeGlobalStateSnapshot(S.data)
  if (!snap.alertCount) return `<span id="rail-badge-overview"></span>`
  const isCrit = snap.stateSet.global_safety_breaker || snap.stateSet.contact_emotion_breaker || snap.stateSet.cost_budget_100 || snap.stateSet.quota_passive_capped
  const cls = isCrit ? 'is-badge-err' : 'is-badge-warn'
  return `<span id="rail-badge-overview" class="rail-badge ${cls}" title="需关注的全局状态与待处理事项">${snap.alertCount}</span>`
}

function railLockDotHtml() {
  const snap = computeGlobalStateSnapshot(S.data)
  const ld = snap.lockDot || { visible: false, tone: 'none', title: '' }
  if (!ld.visible) return `<span id="rail-lock-dot" class="rail-lock-dot" style="display:none"></span>`
  return `<span id="rail-lock-dot" class="rail-lock-dot is-${esc(ld.tone)}" title="生效限制/锁态：${esc(ld.title)}"></span>`
}

function railHtml() {
  const navItems = [
    ['overview', '总览', '◉'],
    ['chat', '对话', '💬'],
    ['drafts', '草稿', '📝'],
    ['tasks', '任务', '⏱'],
    ['train', '训练场', '🎯'],
    ['logs', '运行记录', '≡'],
    ['settings', '设置', '⚙'],
  ]
  const draftInfo = UiHelpers.summarizeDraftBadge(S.data?.pendingDrafts || [])
  const snap = computeGlobalStateSnapshot(S.data)
  S.lastDraftsSig = `${draftInfo.total}:${draftInfo.tone}`
  S.lastOverviewSig = `${snap.alertCount}:${snap.primaryStatus.cls}`
  S.lastLockDotSig = `${snap.lockDot.visible}:${snap.lockDot.tone}:${snap.lockDot.title}`
  return `<div class="rail">
    <div class="rail-brand">
      <span class="rail-brand-title">抖音回复助手</span>
      <span class="rail-brand-meta">${railLockDotHtml()}<small>v${esc(S.info?.version || '')}</small></span>
    </div>
    <div class="rail-nav">
      ${navItems.map(([key, label, icon]) => `
        <button class="rail-item ${S.section === key ? 'active' : ''}" data-act="nav" data-args='${esc(JSON.stringify({ section: key }))}' title="${key === 'drafts' ? esc(draftInfo.title) : esc(label)}">
          <span class="rail-item-main"><span class="rail-ico">${icon}</span><span class="rail-label">${label}</span></span>
          ${key === 'drafts' ? railBadgeHtml() : (key === 'overview' ? railOverviewBadgeHtml() : '')}
        </button>`).join('')}
    </div>
    <div class="rail-bottom">
      <div class="field rail-account-wrap">
        <label class="rail-label">当前账号</label>
        <span class="rail-account-ico" aria-hidden="true">👤</span>
        <select data-act-change="switch-account" title="切换账号：${esc((S.accounts.accounts || []).find((a) => a.id === S.accounts.active)?.name || '默认账号')}">
          ${(S.accounts.accounts || []).map((a) => `<option value="${esc(a.id)}" ${S.accounts.active === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
        </select>
      </div>
    </div>
  </div>`
}
