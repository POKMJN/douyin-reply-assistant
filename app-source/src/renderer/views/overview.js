function ovHealthCardHtml() {
  const auto = S.data.automation || {}
  const snap = computeGlobalStateSnapshot(S.data)
  const b = snap.budget
  const modeLocked = b.budgetLevel >= 80 || Boolean(snap.stateSet.global_safety_breaker)
  const defaultMode = S.data.settings?.defaultReplyMode === 'full' ? 'full' : 'economy'
  const lastPollLog = (S.data.logs || []).find((l) => /worker|auto_|message_sent|ai_draft/.test(l.type || ''))
  const lastPollText = S.info?.isTrial
    ? (lastPollLog ? `种子记录 ${fmtShortTime(lastPollLog.at)}` : '试运行未轮询')
    : (lastPollLog ? relativeGapText(lastPollLog.at) : '暂无轮询')

  return `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <div class="row" style="gap:6px">
        <strong>运行总控</strong>
        <span class="pill ${S.status.connected ? 'is-ok' : 'is-budget-warn'}">${S.status.connected ? '● 已登录' : '○ 未登录'}</span>
        ${S.info?.isTrial ? '<span class="pill is-locked">试运行隔离</span>' : ''}
      </div>
      <span class="muted tnum">最近轮询：${esc(lastPollText)}</span>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:10px">
      <div class="g-row">
        <span>自动回复总开关</span>
        <span class="spacer"></span>
        <span class="muted">${auto.autoReply ? '已开启' : '已关闭'}</span>
        <button class="switch safe ${auto.autoReply ? 'on' : ''}" data-act="toggle-auto" title="切换自动回复" ${auto.paused ? 'disabled' : ''}></button>
      </div>
      <div class="g-row">
        <span>默认回复模式</span>
        ${modeLocked ? `<span class="pill is-locked">🔒 ${b.budgetLevel >= 80 ? '预算强制经济' : '总停锁定'}</span>` : ''}
        <span class="spacer"></span>
        <div class="seg">
          <button class="seg-btn ${defaultMode === 'economy' ? 'active' : ''}" data-act="set-global-mode" data-args='{"mode":"economy"}'>经济</button>
          <button class="seg-btn ${defaultMode === 'full' ? 'active' : ''}" data-act="set-global-mode" data-args='{"mode":"full"}' ${modeLocked ? 'disabled' : ''}>全面</button>
        </div>
      </div>
    </div>
    <div class="row">
      <button class="btn small ${auto.paused ? 'primary' : 'danger'}" data-act="toggle-pause-global">${auto.paused ? '▶ 恢复运行' : '⏸ 紧急总停'}</button>
      <button class="btn small" data-act="open-login">打开抖音窗口</button>
      <button class="btn small" data-act="sync-contacts">同步联系人</button>
    </div>`
}

function ovBudgetCardHtml() {
  const b = computeBudgetSnapshot(S.data)
  const moneyCls = b.budgetLevel >= 100 ? 'is-budget-halt' : (b.budgetLevel >= 80 ? 'is-budget-warn' : '')
  const countCls = b.todayReplies >= b.dailyLimit ? 'is-budget-halt' : (b.passiveWarn80 ? 'is-budget-warn' : '')
  const proCls = b.proactiveToday >= b.proactiveMax ? 'is-budget-warn' : ''
  const ys = S.data.yesterdaySummary || null
  const yUsd = ys ? Number(ys.todayUsd || 0) : 0
  const yBudget = ys ? Number(ys.dailyBudgetUsd || b.dailyBudgetUsd) : b.dailyBudgetUsd
  const yReplies = ys ? Number(ys.replyCount || 0) : Number(S.data.settings?.yesterdayReplyCount || 0)
  const yLimit = ys ? Number(ys.dailyLimit || b.dailyLimit) : b.dailyLimit
  const yHitCap = ys ? Boolean(ys.hitCap) : Boolean(S.data.settings?.yesterdayHitCap)
  const bd = b.moduleBreakdown || { items: [], hasRecords: false }

  return `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <strong>今日双闸预算</strong>
      <span class="pill ${moneyCls || 'is-ok'} tnum">${b.budgetLevel >= 100 ? '■ 100%触顶' : b.budgetLevel >= 80 ? '▲ 80%预警' : '● 水位正常'}</span>
    </div>
    <div style="margin-bottom:8px">
      <div class="row" style="justify-content:space-between">
        <span class="muted">今日费用（日线 $${b.dailyBudgetUsd.toFixed(2)}）</span>
        <span class="tnum" style="font-weight:600">$${b.spentUsd.toFixed(2)} / $${b.dailyBudgetUsd.toFixed(2)} · ${b.moneyPct}%</span>
      </div>
      <div class="meter-track">
        <div class="meter-fill ${moneyCls}" style="width:${b.moneyPct}%"></div>
        <div class="meter-tick" style="left:80%" title="80% 预警强制经济"></div>
        <div class="meter-tick" style="left:100%" title="100% 触顶降格 M4"></div>
      </div>
      <div class="row" style="justify-content:space-between">
        <span class="muted">本月累计（月总额硬墙 $${b.monthlyBudgetUsd.toFixed(0)}）</span>
        <span class="tnum ${b.monthlyHit ? 'err' : 'muted'}">$${b.monthUsd.toFixed(2)} / $${b.monthlyBudgetUsd.toFixed(0)}${b.monthlyHit ? ' · 已达月硬墙' : ''}</span>
      </div>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:8px">
      <div class="g-row compact">
        <span>被动回复条数</span>
        <span class="spacer"></span>
        ${b.todayReplies >= b.dailyLimit ? '<span class="pill is-budget-halt">已触顶·仅留草稿</span>' : (b.passiveWarn80 ? '<span class="pill is-budget-warn">80%预警</span>' : '')}
        <span class="pill ${countCls} tnum">${b.todayReplies} / ${b.dailyLimit}</span>
      </div>
      <div class="g-row compact">
        <span>主动搭话额度</span>
        <span class="spacer"></span>
        ${b.proactiveToday >= b.proactiveMax ? '<span class="pill is-budget-warn">今日已满</span>' : ''}
        <span class="pill ${proCls} tnum">${b.proactiveToday} / ${b.proactiveMax}</span>
      </div>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:8px">
      <div class="g-row compact">
        <span class="muted" style="font-weight:600">今日分模块费用拆解</span>
        <span class="spacer"></span>
        <span class="muted">${bd.hasRecords ? `共 ${bd.totalCalls} 次` : '暂无记录'}</span>
      </div>
      <div class="module-breakdown-grid">
        ${bd.items.map((item) => `
          <div class="mb-cell">
            <span class="muted">${esc(item.label)}</span>
            <span class="tnum" style="font-weight:600">${bd.hasRecords ? `$${item.usd.toFixed(4)}` : '$0.00'}</span>
          </div>`).join('')}
      </div>
    </div>
    <div class="muted tnum" id="ov-yesterday-line">昨日 $${yUsd.toFixed(2)}/$${yBudget.toFixed(2)} · 回复 ${yReplies}/${yLimit}${yHitCap ? '（曾触顶）' : ''}</div>`
}

function ovTodosHtml() {
  const tripped = getTrippedContacts(S.data)
  const contacts = S.data.contacts || []
  const suggestions = contacts.filter((c) => getContactMemorySync(c)?.tierSuggestion?.suggestedTier)
  const draftInfo = UiHelpers.summarizeDraftBadge(S.data.pendingDrafts || [])
  const proactiveEnabled = Boolean(S.data.settings?.proactive?.enabled)
  const proactiveLocked = Boolean(S.data.settings?.proactiveLocked || S.data.proactiveEngine?.locked)
  const hasAny = tripped.length || suggestions.length || draftInfo.total || proactiveLocked

  return `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <strong>待办与异常处置</strong>
      ${hasAny
        ? `<span class="pill is-budget-warn tnum">待处理 ${tripped.length + suggestions.length + draftInfo.total + (proactiveLocked ? 1 : 0)} 项</span>`
        : `<span class="pill is-ok">✓ 今日无异常拦截，也无待确认草稿</span>`}
    </div>
    <div class="todo-grid">
      <div class="todo-tile ${tripped.length ? 'is-tripped' : ''}">
        <span class="muted">熔断待接管</span>
        <span class="todo-num">${tripped.length}</span>
        ${tripped.length
          ? tripped.slice(0, 2).map((c) => `<button class="btn small danger" data-act="jump-contact" data-args='${esc(JSON.stringify({ name: c.name }))}'>接管 ${esc(c.name)}</button>`).join('')
          : '<span class="muted">暂无熔断联系人</span>'}
      </div>
      <div class="todo-tile ${suggestions.length ? 'is-budget-warn' : ''}">
        <span class="muted">档位待确认</span>
        <span class="todo-num">${suggestions.length}</span>
        ${suggestions.length
          ? `<button class="btn small" data-act="jump-contact" data-args='${esc(JSON.stringify({ name: suggestions[0].name }))}'>去确认 ${esc(suggestions[0].name)}</button>`
          : '<span class="muted">暂无升降档建议</span>'}
      </div>
      <div class="todo-tile ${proactiveLocked ? 'is-budget-warn' : ''}">
        <span class="muted">搭话通道状态</span>
        <span class="todo-num" style="font-size:14px">${proactiveLocked ? '🔒 已锁死' : (proactiveEnabled ? '已开启' : '未启用')}</span>
        <button class="btn small" data-act="nav" data-args='{"section":"drafts","tab":"proactive"}'>查看搭话</button>
      </div>
      <div class="todo-tile">
        <span class="muted">待处理草稿</span>
        <span class="todo-num">${draftInfo.total}</span>
        <button class="btn small ${draftInfo.total ? 'primary' : ''}" data-act="nav" data-args='{"section":"drafts"}'>去处理（${draftInfo.replyCount}回/${draftInfo.proactiveCount}搭）</button>
      </div>
    </div>`
}

function ovScheduleCardHtml() {
  const providers = S.data.providers || []
  const primary = providers[0] || null
  const backup = providers[1] || null
  const statusTag = (p) => {
    if (!p) return '<span class="pill">未配置</span>'
    if (p.lastTestOk === true) return '<span class="pill is-ok">● 已通</span>'
    if (p.lastTestOk === false) return '<span class="pill is-budget-halt">■ 失败</span>'
    return '<span class="pill is-locked">○ 未测</span>'
  }
  return `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <strong>模型健康</strong>
      <button class="btn small" data-act="nav" data-args='{"section":"settings"}'>模型设置</button>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
      <div class="g-row compact">
        <span class="muted">主模型</span>
        <span>${primary ? `${esc(primary.name)} (${esc(primary.model)})` : '未配置'}</span>
        <span class="spacer"></span>
        ${statusTag(primary)}
      </div>
      <div class="g-row compact">
        <span class="muted">备模型</span>
        <span>${backup ? `${esc(backup.name)} (${esc(backup.model)})` : '未配置'}</span>
        <span class="spacer"></span>
        ${statusTag(backup)}
      </div>
    </div>`
}

function ovFeedHtml() {
  const recent = (S.data.logs || []).slice(0, 5)
  return `
    <div class="row" style="justify-content:space-between;margin-bottom:6px">
      <strong>最近动态</strong>
      <button class="btn small" data-act="nav" data-args='{"section":"logs"}'>查看全部运行记录 →</button>
    </div>
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
      ${recent.length ? recent.map((l) => `
        <div class="g-row compact clickable" data-act="nav" data-args='{"section":"logs"}'>
          <span class="pill">${esc(LOG_LABELS[l.type] || l.type || '日志')}</span>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${esc(l.message || '')}</span>
          <span class="muted tnum">${fmtShortTime(l.at)}</span>
        </div>`).join('') : '<div class="empty" style="padding:16px">暂无最近动态</div>'}
    </div>`
}

function overviewView() {
  return `
    <div class="ov-grid">
      <div class="panel" id="ov-health-card">${ovHealthCardHtml()}</div>
      <div class="panel" id="ov-budget-card">${ovBudgetCardHtml()}</div>
    </div>
    <div class="panel" id="ov-todos">${ovTodosHtml()}</div>
    <div class="ov-grid">
      <div class="panel" id="ov-schedule-card">${ovScheduleCardHtml()}</div>
      <div class="panel" id="ov-feed">${ovFeedHtml()}</div>
    </div>`
}
