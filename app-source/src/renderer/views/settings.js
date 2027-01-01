function providersList() {
  const providers = S.data.providers || []
  if (!providers.length) return '<div class="empty" style="padding:18px">还没有配置模型。AI 回复需要至少一个 OpenAI 兼容接口。</div>'
  return `<div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
    ${providers.map((p, index) => `
      <div class="g-row" style="flex-wrap:wrap">
        <strong>${esc(p.name)}</strong>
        <span class="pill">${esc(p.model)}</span>
        ${index === 0 && p.enabled !== false ? '<span class="pill is-ok">主模型</span>' : (p.enabled === false ? '<span class="pill is-warn">已停用</span>' : '<span class="pill">备模型</span>')}
        ${(p.capabilities || []).includes('vision') ? '<span class="pill is-mode-full">视觉</span>' : ''}
        <span class="muted" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.baseUrl || '')}</span>
        <span class="spacer"></span>
        <button class="btn small" data-act="provider-test" data-args='${esc(JSON.stringify({ index }))}'>测试</button>
        <button class="btn small" data-act="provider-edit" data-args='${esc(JSON.stringify({ index }))}'>编辑</button>
        ${index > 0 ? `<button class="btn small" data-act="provider-primary" data-args='${esc(JSON.stringify({ name: p.name }))}'>设为主模型</button>` : ''}
        <button class="btn small danger" data-act="provider-delete" data-args='${esc(JSON.stringify({ name: p.name }))}'>删除</button>
      </div>`).join('')}
  </div>`
}

function providerForm() {
  if (S.providerEditing === null) return ''
  const p = S.providerEditing >= 0 ? (S.data.providers || [])[S.providerEditing] || {} : {}
  return `<div class="panel">
    <h3>${S.providerEditing >= 0 ? `编辑模型：${esc(p.name || '')}` : '添加模型接口'}</h3>
    <div class="grid2">
      <div class="field"><label>名称</label><input id="pv-name" value="${esc(p.name || '')}" placeholder="如：主力模型" /></div>
      <div class="field"><label>接口地址</label><input id="pv-base" value="${esc(p.baseUrl || '')}" placeholder="如：https://generativelanguage.googleapis.com/v1beta/openai" />
        <div class="muted" id="pv-base-preview"></div></div>
      <div class="field"><label>API Key（留空保持不变）</label><input id="pv-key" type="password" value="" placeholder="sk-..." /></div>
      <div class="field"><label>模型 ID</label>
        <div class="row" style="gap:6px">
          <input id="pv-model" list="pv-model-list" value="${esc(p.model || '')}" placeholder="填写或获取模型 ID" style="flex:1" />
          <button class="btn small" data-act="provider-fetch-models">获取列表</button>
        </div>
        <datalist id="pv-model-list">${(S.modelOptions || []).map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist>
        <div class="muted" id="pv-model-status">${esc(S.modelFetchMsg || '')}</div>
      </div>
      <div class="field"><label>能力与状态</label>
        <div class="row" style="gap:14px">
          <label class="check"><input type="checkbox" id="pv-enabled" ${p.enabled !== false ? 'checked' : ''}/> 启用该模型</label>
          <label class="check"><input type="checkbox" id="pv-vision" ${((p.capabilities || []).includes('vision')) ? 'checked' : ''}/> 支持图片/视频识别</label>
        </div>
      </div>
      <div class="field"><label>音频转写模型（可选）</label><input id="pv-trans" value="${esc(p.transcriptionModel || '')}" placeholder="whisper-1" /></div>
    </div>
    <div class="row" style="margin-top:10px">
      <button class="btn small primary" data-act="provider-save" data-args='${esc(JSON.stringify({ index: S.providerEditing }))}'>保存</button>
      <button class="btn small" data-act="provider-cancel">取消</button>
    </div>
  </div>`
}

async function refreshBasePreview() {
  const input = document.getElementById('pv-base')
  const box = document.getElementById('pv-base-preview')
  if (!input || !box) return
  const value = input.value.trim()
  if (!value) { box.textContent = ''; box.className = 'muted'; return }
  try {
    const result = await api.ai.normalizeBaseUrl(value)
    if (result?.ok) {
      box.textContent = `实际请求地址：${result.baseUrl}/chat/completions`
      box.className = 'muted ok'
    } else {
      box.textContent = result?.message || '接口地址格式不正确'
      box.className = 'muted err'
    }
  } catch {
    box.textContent = ''
    box.className = 'muted'
  }
}

function queueBasePreview() {
  clearTimeout(S.basePreviewTimer)
  S.basePreviewTimer = setTimeout(() => { refreshBasePreview() }, 250)
}

function applyModelOptions(list) {
  const dl = document.getElementById('pv-model-list')
  if (dl) dl.innerHTML = (list || []).map((m) => `<option value="${esc(m)}"></option>`).join('')
}

function setModelStatus(text, kind = '') {
  const box = document.getElementById('pv-model-status')
  if (!box) return
  box.textContent = text || ''
  box.className = kind ? `muted ${kind}` : 'muted'
}

function settingsLockBannerHtml() {
  const snap = computeGlobalStateSnapshot(S.data)
  const s = snap.stateSet
  const b = snap.budget
  const notes = []
  let cls = 'is-locked'
  if (s.global_safety_breaker) {
    cls = 'is-tripped'
    notes.push('全局总停/安全熔断已激活（自动化与部分设置受控）')
  }
  if (s.cost_budget_100) {
    if (cls !== 'is-tripped') cls = 'is-budget-halt'
    notes.push(`钱闸已达 100% 触顶（$${b.spentUsd.toFixed(2)}/$${b.dailyBudgetUsd.toFixed(2)}），已锁定全面模式并降格 M4`)
  } else if (s.cost_budget_80) {
    if (cls === 'is-locked') cls = 'is-budget-warn'
    notes.push(`钱闸已达 80% 预警（${b.moneyPct}%），高消耗「全面」模式已锁定为经济模式`)
  }
  if (s.quota_passive_capped) {
    if (cls === 'is-locked') cls = 'is-budget-halt'
    notes.push(`被动回复条数已触顶（${b.todayReplies}/${b.dailyLimit}），已停自动外发仅留草稿`)
  }
  if (s.proactive_locked) {
    if (cls === 'is-locked') cls = 'is-budget-warn'
    notes.push('主动搭话模块处于连续失败/质量保险丝锁死态，需人工确认解除')
  }
  if (s.memory_disabled) {
    notes.push('长期记忆已关闭（仅展示历史存量）')
  }
  if (s.tier_locked) {
    notes.push(`存在已锁定的关系/档位（${snap.lockedTierContacts.length || 1} 项）`)
  }
  if (!notes.length) return ''
  return `<div class="global-banner ${cls}" style="border-radius:10px;margin-bottom:10px">🔒 ${esc(notes.join('；'))}</div>`
}

function settingsModeControlsHtml() {
  const st = S.data.settings || {}
  const snap = computeGlobalStateSnapshot(S.data)
  const b = snap.budget
  const defaultMode = st.defaultReplyMode === 'full' ? 'full' : 'economy'
  const budgetLocked = b.budgetLevel >= 80 || Boolean(snap.stateSet.global_safety_breaker)
  const lockLabel = b.budgetLevel >= 100
    ? '🔒 100% 降格 M4'
    : (b.budgetLevel >= 80 ? '🔒 80% 预算强制经济' : (snap.stateSet.global_safety_breaker ? '🔒 全局总停锁定' : ''))

  return `
    <div class="g-row">
      <div>
        <div class="row" style="gap:6px">
          <span>全局默认回复模式</span>
          ${lockLabel ? `<span class="pill is-locked">${esc(lockLabel)}</span>` : ''}
        </div>
        <div class="muted">联系人无 override 且未指定档位时生效；经济：最多 4 图 / 记忆 0.5x / 关连发尾巴</div>
      </div>
      <span class="spacer"></span>
      <div class="seg">
        <button class="seg-btn ${defaultMode === 'economy' ? 'active' : ''}" data-act="set-global-mode" data-args='{"mode":"economy"}'>经济</button>
        <button class="seg-btn ${defaultMode === 'full' ? 'active' : ''}" data-act="set-global-mode" data-args='{"mode":"full"}' ${budgetLocked ? 'disabled' : ''}>全面</button>
      </div>
    </div>
    <div class="g-row compact">
      <span class="muted">当前真实账本水位（日线 $${b.dailyBudgetUsd.toFixed(2)} · 月硬墙 $${b.monthlyBudgetUsd.toFixed(0)}）</span>
      <span class="spacer"></span>
      <span class="pill ${b.budgetLevel >= 100 ? 'is-budget-halt' : b.budgetLevel >= 80 ? 'is-budget-warn' : 'is-ok'} tnum">今日 $${b.spentUsd.toFixed(2)}/${b.dailyBudgetUsd.toFixed(2)} · ${b.moneyPct}% | 本月 $${b.monthUsd.toFixed(2)}/${b.monthlyBudgetUsd.toFixed(0)}</span>
    </div>`
}

function settingsQuotaStatusHtml() {
  const b = computeBudgetSnapshot(S.data)
  if (b.todayReplies >= b.dailyLimit) {
    return `<span class="pill is-budget-halt tnum">🔒 已触顶 ${b.todayReplies}/${b.dailyLimit}（停自动外发仅留草稿）</span>`
  }
  if (b.passiveWarn80) {
    return `<span class="pill is-budget-warn tnum">▲ 80% 预警 ${b.todayReplies}/${b.dailyLimit}</span>`
  }
  return `<span class="pill is-ok tnum">正常 ${b.todayReplies}/${b.dailyLimit}</span>`
}

function settingsMemoryStatusHtml() {
  const memOn = S.data.settings?.longTermMemory !== false
  return memOn
    ? '<span class="pill is-ok">● 运行中</span>'
    : '<span class="pill is-locked">🔒 长期记忆已关闭</span>'
}

function settingsProactiveCardHtml() {
  const st = S.data.settings || {}
  const pro = st.proactive || {}
  const engine = S.data.proactiveEngine || {}
  const b = computeBudgetSnapshot(S.data)
  const enabled = Boolean(pro.enabled)
  const dailyCap = Math.min(3, Math.max(1, Number(pro.dailyCap) || 3))
  const quietStart = pro.quietStart || '22:30'
  const quietEnd = pro.quietEnd || '08:30'
  const cooldownDays = Number(pro.cooldownDays) || 7
  const minRounds = Number(pro.minRounds) || 3
  const windowMinH = Number(pro.windowMinHours) || 12
  const windowMaxD = Number(pro.windowMaxDays) || 7
  const locked = Boolean(st.proactiveLocked || engine.locked)
  const lockReason = String(st.proactiveLockReason || engine.lockReason || '')
  const failures = Number(engine.consecutiveFailures || 0)
  const capped = b.proactiveToday >= dailyCap

  return `
    <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:10px">
      <div class="g-row">
        <div>
          <div class="row" style="gap:6px">
            <strong>主动搭话总开关</strong>
            <span class="pill is-locked">第一期只提醒、永不自动发</span>
          </div>
          <div class="muted">默认关闭；仅生成提醒型草稿推入草稿箱，由人工复制粘贴发送</div>
        </div>
        <span class="spacer"></span>
        <span class="muted">${enabled ? '已开启' : '已关闭'}</span>
        <button class="switch safe ${enabled ? 'on' : ''}" id="settings-proactive-switch" data-act="toggle-proactive-enabled" title="开启或关闭主动搭话"></button>
      </div>
      <div class="g-row">
        <div>
          <div>每日上限（只读）</div>
          <div class="muted">受引擎硬顶约束（dailyCap = ${dailyCap} 条/天，点忽略不退额度）</div>
        </div>
        <span class="spacer"></span>
        <span class="pill ${capped ? 'is-budget-warn' : ''} tnum">今日已用 ${b.proactiveToday} / ${dailyCap}</span>
      </div>
      <div class="g-row">
        <div>
          <div>静默时段（只读）</div>
          <div class="muted">静默窗内不推送搭话草稿，顺延至次日窗口恢复后触发</div>
        </div>
        <span class="spacer"></span>
        <span class="pill tnum">${esc(quietStart)} – ${esc(quietEnd)}</span>
      </div>
      <div class="g-row">
        <div>
          <div>冷却与门控规则（只读）</div>
          <div class="muted">双向对话 ≥ ${minRounds} 轮 · 窗口 ${windowMinH}h–${windowMaxD}d · 同联系人 ${cooldownDays} 天冷却 · 忽略钩子 30 天抑制（连 3 次降频）</div>
        </div>
        <span class="spacer"></span>
        <span class="pill is-locked">引擎强制</span>
      </div>
      <div class="g-row">
        <div>
          <div class="row" style="gap:6px">
            <span>模块锁定状态</span>
            ${locked
              ? `<span class="pill is-tripped">🔒 已锁死${lockReason ? ` · ${esc(lockReason)}` : ''}（连续失败 ${failures} 次）</span>`
              : '<span class="pill is-ok">● 正常未锁</span>'}
          </div>
          <div class="muted">${locked ? '连续失败或质量保险丝触发锁死，请排查后手动确认解锁' : '无异常锁定；仅在触发锁死后允许点击右侧按钮解除'}</div>
        </div>
        <span class="spacer"></span>
        <button class="btn small ${locked ? 'primary' : ''}" id="settings-proactive-unlock-btn" data-act="unlock-proactive" ${locked ? '' : 'disabled'}>确认并解除锁死</button>
      </div>
      <div class="g-row">
        <div>
          <div>二期自动发送</div>
          <div class="muted">需第一期积累足够人工审核样本与零编造记录后方可立项解锁</div>
        </div>
        <span class="spacer"></span>
        <span class="pill is-locked">🔒 二期自动发送未解锁（灰标锁定）</span>
      </div>
    </div>`
}

function settingsView() {
  const st = S.data.settings || {}
  const accounts = S.accounts.accounts || []

  return `
    <div id="settings-lock-banner">${settingsLockBannerHtml()}</div>
    <div class="section-hd">模型（已并入设置）</div>
    ${providerForm()}
    <div class="panel">
      <div class="row" style="margin-bottom:8px">
        <strong>模型接口列表（多账号共享，按顺序故障转移）</strong>
        <span class="spacer"></span>
        <label class="check"><input type="checkbox" data-path="settings.failoverEnabled" ${st.failoverEnabled !== false ? 'checked' : ''}/> 故障转移</label>
        <button class="btn small primary" data-act="provider-new">添加模型</button>
      </div>
      <div id="providers-list">${providersList()}</div>
    </div>

    <div class="section-hd">通用与外观</div>
    <div class="panel">
      <div class="grid3">
        <div class="field"><label>主题外观</label><select data-path="appearance.theme">
          ${[['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']].map(([v, t]) => `<option value="${v}" ${(S.data.appearance.theme || 'auto') === v ? 'selected' : ''}>${t}</option>`).join('')}
        </select></div>
        <div class="field"><label>默认语气</label><input data-path="appearance.defaultTone" value="${esc(S.data.appearance.defaultTone || '')}" placeholder="留空自动跟随语境" /></div>
        <div class="field"><label>开机自启</label><select data-path="settings.launchOnStartup">
          <option value="off" ${!st.launchOnStartup ? 'selected' : ''}>关闭</option><option value="on" ${st.launchOnStartup ? 'selected' : ''}>开启</option>
        </select></div>
        <div class="field"><label>静默启动</label><select data-path="settings.startMinimized">
          <option value="off" ${!st.startMinimized ? 'selected' : ''}>关闭（正常弹出主窗口）</option><option value="on" ${st.startMinimized ? 'selected' : ''}>开启（静默最小化到托盘）</option>
        </select></div>
        <div class="field"><label>关闭窗口时</label><select data-path="settings.minimizeToTray">
          <option value="on" ${st.minimizeToTray !== false ? 'selected' : ''}>最小化到托盘</option><option value="off" ${st.minimizeToTray === false ? 'selected' : ''}>退出程序</option>
        </select></div>
      </div>
    </div>

    <div class="section-hd">回复行为与双模式预算</div>
    <div class="panel">
      <div class="g-list" id="settings-mode-controls" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2);margin-bottom:10px">
        ${settingsModeControlsHtml()}
      </div>
      <div class="grid3">
        <div class="field"><label>每日回复上限 <span id="settings-quota-status">${settingsQuotaStatusHtml()}</span></label><input data-path="automation.dailyLimit" value="${esc(S.data.automation.dailyLimit ?? 30)}" /></div>
        <div class="field"><label>单联系人每日上限</label><input data-path="automation.maxPerContactDaily" value="${esc(S.data.automation.maxPerContactDaily ?? 25)}" /></div>
        <div class="field"><label>日预算口径（美元）</label><input data-path="settings.dailyBudgetUsd" value="${esc(st.dailyBudgetUsd ?? 0.2)}" /></div>
        <div class="field"><label>第二条消息（连发）</label><select data-path="settings.twoMessageChance">
          <option value="0" ${Number(st.twoMessageChance) === 0 ? 'selected' : ''}>关闭</option>
          <option value="0.35" ${Math.abs(Number(st.twoMessageChance ?? 0.35) - 0.35) < 0.01 ? 'selected' : ''}>偶尔（35%）</option>
          <option value="0.6" ${Math.abs(Number(st.twoMessageChance) - 0.6) < 0.01 ? 'selected' : ''}>经常（60%）</option>
        </select></div>
        <div class="field"><label>轮询间隔（秒）</label><input data-path="settings.refreshInterval" value="${esc(st.refreshInterval || '5')}" /></div>
        <div class="field"><label>AI 回复先拟草稿</label><select data-path="settings.aiReplyDraftOnly">
          <option value="off" ${!st.aiReplyDraftOnly ? 'selected' : ''}>关闭（自动发送）</option><option value="on" ${st.aiReplyDraftOnly ? 'selected' : ''}>开启（去草稿页确认）</option>
        </select></div>
        <div class="field"><label>消息标注 AI 模型</label><select data-path="settings.showAiModelLabel">
          <option value="on" ${st.showAiModelLabel !== false ? 'selected' : ''}>显示【AI·模型】前缀</option><option value="off" ${st.showAiModelLabel === false ? 'selected' : ''}>不显示</option>
        </select></div>
        <div class="field"><label>低落情绪同频测试</label><select data-path="settings.moodLowTest.enabled">
          <option value="on" ${st.moodLowTest?.enabled !== false ? 'selected' : ''}>开启（轻度低落回应）</option><option value="off" ${st.moodLowTest?.enabled === false ? 'selected' : ''}>关闭（保持基线）</option>
        </select></div>
        <div class="field"><label>话题冷暖试点（v1.3）</label><select data-path="settings.topicWarmth.enabled">
          <option value="on" ${st.topicWarmth?.enabled !== false ? 'selected' : ''}>开启（仅试点联系人）</option><option value="off" ${st.topicWarmth?.enabled === false ? 'selected' : ''}>关闭（保持基线）</option>
        </select></div>
        <div class="field"><label>免打扰时段</label><select data-path="settings.quietHours">
          <option value="off" ${!st.quietHours ? 'selected' : ''}>关闭</option><option value="on" ${st.quietHours ? 'selected' : ''}>开启</option>
        </select></div>
        <div class="field"><label>免打扰开始</label><input data-path="settings.quietStart" value="${esc(st.quietStart || '23:00')}" /></div>
        <div class="field"><label>免打扰结束</label><input data-path="settings.quietEnd" value="${esc(st.quietEnd || '07:00')}" /></div>
      </div>
    </div>

    <div class="section-hd">主动搭话</div>
    <div class="panel" id="settings-proactive-card">
      ${settingsProactiveCardHtml()}
    </div>

    <div class="section-hd">媒体识别</div>
    <div class="panel">
      <div class="grid3">
        <div class="field"><label>视频回复</label><select data-path="settings.videoReplyEnabled">
          <option value="on" ${st.videoReplyEnabled !== false ? 'selected' : ''}>开启</option><option value="off" ${st.videoReplyEnabled === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>识别模式</label><select data-path="settings.videoRecognitionMode">
          <option value="smart" ${st.videoRecognitionMode !== 'comments' && st.videoRecognitionMode !== 'lite' ? 'selected' : ''}>智能（先理解再回复）</option>
          <option value="comments" ${st.videoRecognitionMode === 'comments' ? 'selected' : ''}>轻量（仅文案与评论）</option>
          <option value="lite" ${st.videoRecognitionMode === 'lite' ? 'selected' : ''}>极简（仅文字）</option>
        </select></div>
      </div>
    </div>

    <div class="section-hd">记忆、日志与通知</div>
    <div class="panel">
      <div class="grid3">
        <div class="field"><label>长期记忆 <span id="settings-memory-status">${settingsMemoryStatusHtml()}</span></label><select data-path="settings.longTermMemory">
          <option value="on" ${st.longTermMemory !== false ? 'selected' : ''}>开启（自动提炼对方信息）</option><option value="off" ${st.longTermMemory === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>自动学习新联系人</label><select data-path="settings.autoLearnContacts">
          <option value="on" ${st.autoLearnContacts !== false ? 'selected' : ''}>开启</option><option value="off" ${st.autoLearnContacts === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>日志保留（天）</label><input data-path="settings.logRetention" value="${esc(st.logRetention || '30')}" /></div>
        <div class="field"><label>写入运行记录</label><select data-path="settings.saveLogs">
          <option value="on" ${st.saveLogs !== false ? 'selected' : ''}>开启</option><option value="off" ${st.saveLogs === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>桌面通知</label><select data-path="settings.desktopNotifications">
          <option value="on" ${st.desktopNotifications !== false ? 'selected' : ''}>开启</option><option value="off" ${st.desktopNotifications === false ? 'selected' : ''}>关闭</option>
        </select></div>
        <div class="field"><label>失败时通知</label><select data-path="settings.notifyOnFailure">
          <option value="on" ${st.notifyOnFailure !== false ? 'selected' : ''}>开启</option><option value="off" ${st.notifyOnFailure === false ? 'selected' : ''}>关闭</option>
        </select></div>
      </div>
    </div>

    <div class="section-hd">账号管理与关于</div>
    <div class="panel">
      <div class="row" style="margin-bottom:8px">
        <button class="btn small" data-act="account-add">添加账号</button>
        <span class="spacer"></span>
        <span class="muted">抖音回复助手 v${esc(S.info?.version || '')}</span>
        <button class="btn small" data-act="check-update">检查更新</button>
      </div>
      <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
        ${accounts.map((a) => `
          <div class="g-row">
            <strong>${esc(a.name)}</strong>
            <span class="pill tnum">${a.contacts || 0} 位联系人</span>
            ${S.accounts.active === a.id ? '<span class="pill is-ok">当前</span>' : ''}
            <span class="spacer"></span>
            ${S.accounts.active !== a.id ? `<button class="btn small" data-act="account-switch" data-args='${esc(JSON.stringify({ id: a.id }))}'>切换</button>` : ''}
            <button class="btn small" data-act="account-rename" data-args='${esc(JSON.stringify({ id: a.id, name: a.name }))}'>重命名</button>
            <button class="btn small" data-act="account-logout" data-args='${esc(JSON.stringify({ id: a.id }))}'>退出登录</button>
            <button class="btn small danger" data-act="account-wipe" data-args='${esc(JSON.stringify({ id: a.id }))}'>删除</button>
          </div>`).join('')}
      </div>
    </div>`
}
