function tasksQueueLogsHtml() {
  const logs = (S.data.logs || []).filter((l) => /spark|auto_skip|auto_recheck|proactive/.test(l.type || '')).slice(0, 8)
  if (!logs.length) return '<div class="empty" style="padding:16px">暂无队列抢占或跳过记录</div>'
  return `<div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
    ${logs.map((l) => `
      <div class="g-row compact">
        <span class="pill">${esc(LOG_LABELS[l.type] || l.type)}</span>
        <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(l.message || '')}</span>
        <span class="muted tnum">${fmtShortTime(l.at)}</span>
      </div>`).join('')}
  </div>`
}

function tasksView() {
  const pro = S.data.settings?.proactive || {}
  const b = computeBudgetSnapshot(S.data)
  return `
    <div class="panel">
      <div class="row" style="justify-content:space-between">
        <div>
          <strong>主动搭话（只读摘要）</strong>
          <div class="muted tnum">状态：${pro.enabled ? '已开启' : '未启用（默认关闭）'} · 第一期只提醒永不自动发 · 今日额度 ${b.proactiveToday}/${b.proactiveMax} · 静默时段 ${esc(pro.quietStart || '22:30')}~${esc(pro.quietEnd || '08:30')}</div>
        </div>
        <button class="btn small" data-act="nav" data-args='{"section":"settings"}'>去设置调整</button>
      </div>
    </div>
    <div class="panel">
      <h3>队列、抢占与跳过日志</h3>
      ${tasksQueueLogsHtml()}
    </div>`
}
