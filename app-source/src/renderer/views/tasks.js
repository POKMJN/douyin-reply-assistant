function tasksSparkListHtml() {
  const tasks = Array.isArray(S.data.automation?.sparkTasks) ? S.data.automation.sparkTasks : []
  if (!tasks.length) {
    return '<div class="empty" style="padding:16px">暂无续火花任务，可在下方添加联系人定时任务</div>'
  }
  return `<div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
    ${tasks.map((t) => {
      const freqLabel = t.freq === 'everyOtherDay' ? '隔天' : '每天'
      const lastLabel = t.lastSentDate ? `上次 ${t.lastSentDate}` : '尚未发送'
      return `
      <div class="g-row" data-spark-task-id="${esc(t.id)}">
        <strong>${esc(t.name)}</strong>
        <span class="pill tnum">${esc(t.time || '09:00')}</span>
        <span class="pill">${freqLabel}</span>
        <span class="muted tnum">${esc(lastLabel)}</span>
        <span class="spacer"></span>
        <button class="switch ${t.enabled ? 'on' : ''}" role="switch" aria-checked="${t.enabled ? 'true' : 'false'}" title="${t.enabled ? '已启用，点击停用' : '已停用，点击启用'}" data-act="spark-task-toggle" data-args='${esc(JSON.stringify({ id: t.id }))}'></button>
        <button class="btn small danger" data-act="spark-task-delete" data-args='${esc(JSON.stringify({ id: t.id }))}'>删除</button>
      </div>`
    }).join('')}
  </div>`
}

function tasksSparkFormHtml() {
  const contacts = (S.data.contacts || []).filter((c) => c && String(c.name || '').trim())
  const optionsHtml = contacts.length
    ? contacts.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('')
    : '<option value="">暂无联系人（请先同步）</option>'
  return `
    <div class="row" style="margin-top:10px;align-items:flex-end">
      <div class="field" style="flex:1;min-width:160px">
        <label for="spark-task-name">联系人</label>
        <select id="spark-task-name" ${contacts.length ? '' : 'disabled'}>${optionsHtml}</select>
      </div>
      <div class="field" style="width:120px">
        <label for="spark-task-time">发送时间</label>
        <input id="spark-task-time" type="time" value="09:00" />
      </div>
      <div class="field" style="width:110px">
        <label for="spark-task-freq">频率</label>
        <select id="spark-task-freq">
          <option value="daily">每天</option>
          <option value="everyOtherDay">隔天</option>
        </select>
      </div>
      <button id="spark-task-add-btn" class="btn primary" data-act="spark-task-add" ${contacts.length ? '' : 'disabled'}>添加</button>
    </div>`
}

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
      <div class="row" style="justify-content:space-between;margin-bottom:8px">
        <div>
          <h3 style="margin-bottom:2px">续火花任务</h3>
          <div class="muted">按设定时间自动给指定联系人发 1 条短消息续火花；当天已有往来、熔断或禁 AI 时自动跳过</div>
        </div>
      </div>
      <div id="tasks-spark-list">${tasksSparkListHtml()}</div>
      ${tasksSparkFormHtml()}
    </div>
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
      <div id="tasks-queue-logs">${tasksQueueLogsHtml()}</div>
    </div>`
}
