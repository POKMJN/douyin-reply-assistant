function logGroupHash(str) {
  let h = 2166136261
  const s = String(str || '')
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `lg_${(h >>> 0).toString(36)}`
}

function resolveLogGroupKey(entry = {}) {
  const type = String(entry?.type || 'log').trim() || 'log'
  const reason = String(entry?.detail?.reason || '').trim()
  if (reason) return `${type}::reason::${reason}`
  const message = String(entry?.message || '').trim()
  return `${type}::msg::${message}`
}

function groupLogEntries(logs = []) {
  const list = Array.isArray(logs) ? logs : []
  const groups = []
  const byKey = new Map()
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i]
    if (!entry || typeof entry !== 'object') continue
    const key = resolveLogGroupKey(entry)
    const type = String(entry.type || 'log').trim() || 'log'
    const reason = String(entry.detail?.reason || '').trim()
    const message = String(entry.message || '').trim()
    const at = entry.at || ''
    let group = byKey.get(key)
    if (!group) {
      group = {
        id: logGroupHash(key),
        key,
        type,
        label: LOG_LABELS[type] || type,
        reason,
        summary: message || reason || type,
        latestAt: at,
        latestTs: at ? Date.parse(at) || 0 : 0,
        entries: [entry],
        count: 1,
      }
      byKey.set(key, group)
      groups.push(group)
    } else {
      group.entries.push(entry)
      group.count = group.entries.length
      const ts = at ? Date.parse(at) || 0 : 0
      if (ts > group.latestTs) {
        group.latestTs = ts
        group.latestAt = at
        if (message) group.summary = message
      }
    }
  }
  return groups
}

function formatLogDetailText(detail) {
  if (!detail || typeof detail !== 'object' || !Object.keys(detail).length) return ''
  try {
    return JSON.stringify(detail)
  } catch {
    return ''
  }
}

function renderLogGroupRowHtml(group, { expanded = false } = {}) {
  const labelText = group.count > 1 ? `${group.label} ×${group.count}` : group.label
  const timeText = fmtShortTime(group.latestAt) || '--:--'
  let expandedHtml = ''
  if (expanded) {
    if (group.count > 1) {
      expandedHtml = `<div class="log-clean-children">
        ${group.entries.map((item) => {
          const detailStr = formatLogDetailText(item.detail)
          return `<div class="log-clean-child">
            <span class="log-clean-time tnum">${esc(fmtTime(item.at) || '--:--')}</span>
            <span class="log-clean-child-msg">${esc(item.message || '')}${detailStr ? ` <span class="log-clean-child-detail">${esc(detailStr)}</span>` : ''}</span>
          </div>`
        }).join('')}
      </div>`
    } else {
      const only = group.entries[0] || {}
      const detailStr = formatLogDetailText(only.detail)
      expandedHtml = `<div class="log-clean-children">
        <div class="log-clean-child">
          <span class="log-clean-time tnum">${esc(fmtTime(only.at) || '--:--')}</span>
          <span class="log-clean-child-msg">${esc(only.message || '')}${detailStr ? `<div class="log-clean-child-detail">${esc(detailStr)}</div>` : ''}</span>
        </div>
      </div>`
    }
  }

  return `<div class="log-clean-row${expanded ? ' is-expanded' : ''}" data-act="toggle-log-group" data-args='${esc(JSON.stringify({ id: group.id }))}' data-group-id="${esc(group.id)}">
    <div class="log-clean-main">
      <span class="log-clean-time tnum">${esc(timeText)}</span>
      <span class="log-clean-label">${esc(labelText)}</span>
      <span class="log-clean-summary">${esc(group.summary)}</span>
    </div>
    ${expandedHtml}
  </div>`
}

function renderLogGroupListHtml(logs = [], {
  limit = 50,
  emptyText = '暂无记录',
  showLoadMore = false,
  expandedMap = {},
  boxed = false,
} = {}) {
  const groups = groupLogEntries(logs)
  if (!groups.length) {
    return `<div class="empty"${boxed ? ' style="padding:16px"' : ''}>${esc(emptyText)}</div>`
  }
  const safeLimit = Math.max(1, Number(limit) || 50)
  const visible = groups.slice(0, safeLimit)
  const remaining = Math.max(0, groups.length - visible.length)
  const rowsHtml = visible.map((g) => renderLogGroupRowHtml(g, { expanded: Boolean(expandedMap?.[g.id]) })).join('')
  const loadMoreHtml = (showLoadMore && remaining > 0)
    ? `<div class="log-clean-more"><button class="btn small" data-act="logs-load-more">展开更多（还有 ${remaining} 组）</button></div>`
    : ''
  return `<div class="log-clean-list${boxed ? ' is-boxed' : ''}">${rowsHtml}</div>${loadMoreHtml}`
}
