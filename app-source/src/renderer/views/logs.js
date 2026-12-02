const AUDIT_CATEGORY_FILTERS = {
  __cat_budget: ['budget_warn', 'budget_halt', 'budget_daily_reset', 'cost_gate_daily_reset'],
  __cat_breaker: ['contact_emotion_breaker_triggered', 'contact_emotion_breaker_released', 'ai_reply_blocked_high_risk', 'global_paused', 'global_resumed'],
  __cat_hooks: ['proactive_hook_used', 'proactive_hook_dismissed', 'proactive_cooldown_triggered', 'proactive_config_changed', 'proactive_unlocked', 'proactive_quality_fuse_locked', 'proactive_draft_created', 'ai_companion_draft', 'ai_companion_skipped_economy'],
}

function logsList() {
  const logs = S.data.logs || []
  const f = S.logFilter
  const filtered = logs.filter((entry) => {
    if (f.type) {
      if (AUDIT_CATEGORY_FILTERS[f.type]) {
        if (!AUDIT_CATEGORY_FILTERS[f.type].includes(entry.type)) return false
      } else if (entry.type !== f.type) {
        return false
      }
    }
    if (f.keyword) {
      const hay = `${entry.message || ''} ${JSON.stringify(entry.detail || {})}`.toLowerCase()
      if (!hay.includes(f.keyword.toLowerCase())) return false
    }
    return true
  })
  if (!filtered.length) return '<div class="empty">没有匹配的记录</div>'
  return `<div class="g-list">
    ${filtered.map((entry) => `
      <div class="log-item g-row" style="flex-direction:column;align-items:stretch;gap:2px">
        <div class="log-head">
          <span class="log-type">${esc(LOG_LABELS[entry.type] || entry.type)}</span>
          <span class="log-time">${fmtTime(entry.at)}</span>
        </div>
        <div>${esc(entry.message || '')}</div>
        ${entry.detail && Object.keys(entry.detail).length ? `<div class="log-detail">${esc(JSON.stringify(entry.detail).slice(0, 300))}</div>` : ''}
      </div>`).join('')}
  </div>`
}

function logsView() {
  const logs = S.data.logs || []
  const types = [...new Set(logs.map((l) => l.type))].sort()
  return `
    <div class="panel">
      <div class="row">
        <div class="field" style="width:240px"><label>分类 / 类型</label><select id="log-type">
          <option value="">全部记录</option>
          <option value="__cat_budget" ${S.logFilter.type === '__cat_budget' ? 'selected' : ''}>[审计] 预算与水位</option>
          <option value="__cat_breaker" ${S.logFilter.type === '__cat_breaker' ? 'selected' : ''}>[审计] 熔断与高风险拦截</option>
          <option value="__cat_hooks" ${S.logFilter.type === '__cat_hooks' ? 'selected' : ''}>[审计] 搭话钩子与冷却</option>
          ${types.map((t) => `<option value="${esc(t)}" ${S.logFilter.type === t ? 'selected' : ''}>${esc(LOG_LABELS[t] || t)}</option>`).join('')}
        </select></div>
        <div class="field" style="flex:1"><label>关键词</label><input id="log-keyword" value="${esc(S.logFilter.keyword)}" placeholder="搜索消息内容 / 联系人" /></div>
      </div>
    </div>
    <div class="panel" style="padding:0" id="logs-list">${logsList()}</div>`
}
