function contactListItems() {
  const contacts = (S.data.contacts || []).filter((c) => !S.contactSearch || String(c.name || '').includes(S.contactSearch))
  if (!contacts.length) return '<div class="empty">暂无联系人<br/><span class="muted">打开登录窗口并进入私信页后，点击"同步联系人"</span></div>'
  const cooldowns = S.data.proactiveCooldowns || {}
  return contacts.map((contact) => {
    const active = contact.name === S.selected ? ' active' : ''
    const disabled = (S.data.automation.aiDisabledContacts || []).includes(contact.name)
    const mem = getContactMemorySync(contact)
    const tripped = Boolean(mem?.emotionBreaker?.active || contact.profile?.handoff)
    const tier = TIER_LABELS[mem?.relationship_tier || 'stranger'] || '路人'
    const cd = HookHelpers.isContactInProactiveCooldown(cooldowns, contact.name, Date.now())
    const unread = contact.unread ? '<span class="ci-unread">未读</span>' : ''
    return `<button class="contact-item${active}" data-act="select-contact" data-args='${esc(JSON.stringify({ name: contact.name }))}'>
      <span class="ci-top">
        <span class="ci-name">${esc(contact.name)}</span>
        <span class="ci-tags">
          ${tripped ? '<span class="pill is-tripped" style="padding:0 5px;font-size:10px">熔断</span>' : ''}
          ${disabled && !tripped ? '<span class="pill is-locked" style="padding:0 5px;font-size:10px">AI关</span>' : ''}
          ${cd.active ? '<span class="pill" style="padding:0 5px;font-size:10px" title="搭话 7 天冷却中">❄</span>' : ''}
          <span class="pill" style="padding:0 5px;font-size:10px">${esc(tier)}</span>
          ${unread}
        </span>
      </span>
      <span class="ci-preview">${esc(contact.preview || '')}</span>
    </button>`
  }).join('')
}

function chatHeaderStatusHtml(contact) {
  if (!contact) return '<span class="muted">未选择联系人</span>'
  const mem = getContactMemorySync(contact)
  const tier = TIER_LABELS[mem?.relationship_tier || 'stranger'] || '路人'
  const emoState = mem?.emotion?.state || 'neutral'
  const emo = EMOTION_LABELS[emoState] || '平静'
  const tripped = Boolean(mem?.emotionBreaker?.active || contact.profile?.handoff)
  const aiOff = (S.data.automation.aiDisabledContacts || []).includes(contact.name)
  const blacked = (S.data.automation.blacklist || []).includes(contact.name)
  const modeCap = ModeResolver.deriveModeCapsule({
    budgetLevel: computeBudgetSnapshot(S.data).budgetLevel,
    contactOverride: contact?.profile?.modeOverride || '',
    contactTier: mem?.relationship_tier || '',
    globalDefault: S.data.settings?.defaultReplyMode || 'economy',
  })
  const bp = getResponsiveBreakpoint()
  const isOverlay = bp.drawerMode === 'overlay'
  const drawerOpen = isOverlay ? S.overlayDrawerOpen : S.drawerOpen
  const drawerBtnText = isOverlay ? (drawerOpen ? '收起记忆' : '记忆') : (drawerOpen ? '隐藏记忆' : '记忆抽屉')
  return `
    <div class="chat-header-row">
      <div class="chat-header-left">
        <strong class="chat-header-name" title="${esc(contact.name)}">${esc(contact.name)}</strong>
        <span class="pill">${esc(tier)}</span>
        <span class="pill ${modeCap.toneClass}">${esc(modeCap.text)}</span>
        ${emoState !== 'neutral' ? `<span class="pill">${esc(emo)}</span>` : ''}
        ${tripped ? '<span class="pill is-tripped">▲ 熔断中</span>' : ''}
        ${aiOff ? '<span class="pill is-locked">AI已关</span>' : ''}
        ${blacked ? '<span class="pill is-budget-halt">已拉黑</span>' : ''}
      </div>
      <div class="chat-header-actions">
        <button class="btn small" data-act="toggle-drawer">${drawerBtnText}</button>
        <details class="more-menu" id="chat-more-menu">
          <summary class="btn small">更多 ▾</summary>
          <div class="more-menu-pop">
            <button class="more-menu-item" data-act="toggle-contact-ai" data-args='${esc(JSON.stringify({ name: contact.name }))}'>${aiOff ? '允许 AI 回复' : '禁止 AI 回复'}</button>
            <button class="more-menu-item" data-act="toggle-profile-edit">${S.profileEditing ? '收起资料设置' : '资料设置'}</button>
            <div class="more-menu-sep"></div>
            <button class="more-menu-item${blacked ? '' : ' is-danger'}" data-act="toggle-contact-black" data-args='${esc(JSON.stringify({ name: contact.name }))}'>${blacked ? '移出黑名单' : '拉黑联系人'}</button>
          </div>
        </details>
      </div>
    </div>`
}

function formatLatestPreviewHint(contact) {
  if (!contact) return ''
  const preview = String(contact.preview || '').trim()
  if (preview) {
    let label = '最近消息：'
    if (contact.fromMe === true) label = '我方最近：'
    else if (contact.fromMe === false) label = '对方最近：'
    else {
      const msgs = Array.isArray(contact.learning?.messages) ? contact.learning.messages : []
      const last = msgs[msgs.length - 1]
      if (last && String(last.text || '').trim() === preview) {
        label = last.role === 'me' ? '我方最近：' : '对方最近：'
      }
    }
    return `${label}${preview.slice(0, 36)}`
  }
  const msgs = Array.isArray(contact.learning?.messages) ? contact.learning.messages : []
  const lastIn = [...msgs].reverse().find((m) => m && m.role !== 'me' && m.text)
  if (lastIn) return `对方最近：${String(lastIn.text).slice(0, 36)}`
  return ''
}

function classifyChatMediaMessage(m) {
  const rawText = String(m?.text || '').replace(/\s+/g, ' ').trim()
  const kindHint = String(m?.mediaKind || '').toLowerCase()
  const videoMatch = rawText.match(/^(?:分享\s*\[?视频\]?|\[视频\]|\[video\]|视频消息|\[媒体\]\s*视频)[:：\s]*(.*)$/i)
  if (videoMatch || (kindHint === 'video' && (!rawText || /^\[.*\]$/.test(rawText)))) {
    return {
      kind: 'video',
      badge: '🎬 视频',
      title: videoMatch?.[1]?.trim() || '视频分享',
      sub: '点击「同步聊天记录」可尝试补全上下文',
    }
  }
  const stickerNamed = rawText.match(/^\[([^\[\]\s]{1,6})\]$/)
  if (
    /^(?:\[表情\]|\[动画表情\]|\[贴纸\]|\[表情包\]|\[emoji\])$/i.test(rawText)
    || kindHint === 'sticker'
    || (stickerNamed && !/^(?:视频|图片|图文|图集|语音|音频|链接|商品|卡片|媒体|video|image|audio|voice|link)$/i.test(stickerNamed[1]))
  ) {
    const label = stickerNamed?.[1] && !/^(?:表情|动画表情|贴纸|表情包|emoji)$/i.test(stickerNamed[1])
      ? stickerNamed[1]
      : '表情 / 贴纸'
    return {
      kind: 'sticker',
      badge: '😄 表情',
      title: label,
      sub: '表情消息',
    }
  }
  const imageMatch = rawText.match(/^(?:分享\s*\[?(?:图片|图文|图集)\]?|\[(?:图片|图文|图集|image)\]|图片消息)[:：\s]*(.*)$/i)
  if (imageMatch || ((kindHint === 'image' || kindHint === 'album') && (!rawText || /^\[.*\]$/.test(rawText)))) {
    return {
      kind: 'image',
      badge: '🖼️ 图片',
      title: imageMatch?.[1]?.trim() || '图片 / 图文消息',
      sub: '媒体消息',
    }
  }
  const voiceMatch = rawText.match(/^(?:\[(?:语音|音频|voice|audio)\]|语音消息)[:：\s]*(.*)$/i)
  if (voiceMatch || (kindHint === 'voice' && (!rawText || /^\[.*\]$/.test(rawText)))) {
    return {
      kind: 'voice',
      badge: '🎤 语音',
      title: voiceMatch?.[1]?.trim() || '语音消息',
      sub: '音频消息',
    }
  }
  const shareMatch = rawText.match(/^(?:私信了你：)?分享(?:\[商品\]|给你商品|\[链接\]|\[卡片\])[:：\s]*(.*)$/i)
  if (shareMatch) {
    return {
      kind: 'share',
      badge: /商品/.test(rawText) ? '🛍️ 商品' : '🔗 分享',
      title: shareMatch[1]?.trim() || '分享卡片',
      sub: '卡片消息',
    }
  }
  if (!rawText || /^\[媒体\]/.test(rawText)) {
    const cleaned = rawText.replace(/^\[媒体\]\s*/, '').trim()
    return {
      kind: 'media',
      badge: '📎 媒体',
      title: cleaned || '复合媒体消息',
      sub: '未附带文字',
    }
  }
  return null
}

function renderChatBubbleBodyHtml(m) {
  const card = classifyChatMediaMessage(m)
  if (!card) return `<div>${esc(m?.text || '')}</div>`
  return `<div class="msg-media-card is-${card.kind}">
    <span class="msg-media-tag is-${card.kind}">${esc(card.badge)}</span>
    <div class="msg-media-info">
      <div class="msg-media-title">${esc(card.title)}</div>
      <div class="msg-media-sub">${esc(card.sub)}</div>
    </div>
  </div>`
}

function fmtChatDateKey(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  } catch { return '' }
}

function chatStreamParts(contact) {
  if (!contact) return { scope: '', sig: '', barHtml: '', jumpHtml: '', bodyHtml: '' }
  const allMsgs = (contact.learning?.messages || []).slice(-60)
  const inCount = allMsgs.filter((m) => m && m.role !== 'me').length
  const outCount = allMsgs.length - inCount
  const filter = S.chatFilter === 'contact' || S.chatFilter === 'me' ? S.chatFilter : 'all'
  const scope = `${contact.name || ''}|${filter}`
  const last = allMsgs[allMsgs.length - 1]
  const preview = String(contact.preview || '').trim()
  const sig = `${scope}|${allMsgs.length}|${inCount}|${outCount}|${last?.at || ''}|${String(last?.text || '').slice(0, 40)}|${preview.slice(0, 40)}|${String(contact.fromMe)}`
  const msgs = filter === 'contact'
    ? allMsgs.filter((m) => m && m.role !== 'me')
    : (filter === 'me' ? allMsgs.filter((m) => m && m.role === 'me') : allMsgs)
  const mem = getContactMemorySync(contact)
  const defaultModeLabel = ModeResolver.resolveEffectiveMode({
    budgetLevel: computeBudgetSnapshot(S.data).budgetLevel,
    contactOverride: contact?.profile?.modeOverride || '',
    contactTier: mem?.relationship_tier || '',
    globalDefault: S.data.settings?.defaultReplyMode || 'economy',
  }).mode === 'full' ? '全面' : '经济'

  const barHtml = `<span class="muted tnum chat-stream-count">${allMsgs.length} 条 · 对方 ${inCount} / 我方 ${outCount}</span>
    <span class="spacer"></span>
    <div class="seg chat-filter-seg">
      <button class="seg-btn${filter === 'all' ? ' active' : ''}" data-act="chat-filter" data-args='${esc(JSON.stringify({ filter: 'all' }))}'>全部</button>
      <button class="seg-btn${filter === 'contact' ? ' active' : ''}" data-act="chat-filter" data-args='${esc(JSON.stringify({ filter: 'contact' }))}'>对方</button>
      <button class="seg-btn${filter === 'me' ? ' active' : ''}" data-act="chat-filter" data-args='${esc(JSON.stringify({ filter: 'me' }))}'>我方</button>
    </div>
    <button class="btn small" title="同步聊天记录" data-act="learn-contact" data-args='${esc(JSON.stringify({ name: contact.name }))}'>同步聊天记录</button>`

  // 当「全部」底部连续多条都是我方发出、而更早存在对方来信时，给出显眼跳转提示避免误以为只显示我方
  let jumpHtml = ''
  if (filter === 'all' && inCount > 0) {
    let trailingMe = 0
    for (let i = allMsgs.length - 1; i >= 0; i -= 1) {
      if (allMsgs[i]?.role === 'me') trailingMe += 1
      else break
    }
    if (trailingMe >= 6) {
      const lastIn = [...allMsgs].reverse().find((m) => m && m.role !== 'me')
      const lastInDate = fmtChatDateKey(lastIn?.at)
      jumpHtml = `<span class="chat-jump-text tnum">底部连续 ${trailingMe} 条为我方发出 · 更早有 ${inCount} 条对方来信${lastInDate ? `（最近 ${esc(lastInDate)}）` : ''}</span>
        <button class="btn small" data-act="jump-last-contact">跳到最近对方</button>`
    }
  }

  let bodyHtml = ''
  if (!allMsgs.length) {
    if (preview) {
      const isMePreview = contact.fromMe === true
      const previewMsg = { role: isMePreview ? 'me' : 'contact', text: preview, at: contact.sentAt || '' }
      const previewMeta = isMePreview ? '我方 · 最新摘要' : '最新摘要（未同步完整记录）'
      bodyHtml = `<div class="msg-bubble ${isMePreview ? 'out' : 'in'}">
        ${renderChatBubbleBodyHtml(previewMsg)}
        <div class="msg-meta tnum">${previewMeta}${previewMsg.at ? ` · ${fmtShortTime(previewMsg.at)}` : ''}</div>
      </div>
      <div class="muted" style="text-align:center;padding:8px 12px;font-size:11.5px">仅展示列表最新摘要，点上方「同步聊天记录」可拉取更多消息</div>`
    } else {
      bodyHtml = '<div class="muted" style="text-align:center;padding:18px 12px">暂无已记录的历史消息，可点上方「同步聊天记录」拉取抖音对话</div>'
    }
  } else if (!msgs.length && filter === 'contact') {
    bodyHtml = '<div class="muted" style="text-align:center;padding:18px 12px">暂无已抓取的对方消息，可点上方「同步聊天记录」拉取抖音对话</div>'
  } else if (!msgs.length) {
    bodyHtml = '<div class="muted" style="text-align:center;padding:18px 12px">当前筛选下暂无消息</div>'
  } else {
    let prevDate = ''
    bodyHtml = msgs.map((m) => {
      const dateKey = fmtChatDateKey(m?.at)
      let sep = ''
      if (dateKey && dateKey !== prevDate) {
        prevDate = dateKey
        sep = `<div class="chat-date-sep tnum">${esc(dateKey)}</div>`
      }
      const isMe = m.role === 'me'
      const modeText = m.effectiveMode === 'full' ? '全面' : m.effectiveMode === 'economy' ? '经济' : defaultModeLabel
      const tierText = m.mediaTier ? ` · ${esc(m.mediaTier)}` : ''
      const sourceText = m.modeSource === 'contact' ? ' · 联系人' : (m.modeSource === 'budget' ? ' · 预算强制' : '')
      const moodText = m.mood === 'low' ? ' · mood:low' : ''
      const trace = isMe
        ? `${m.model ? esc(m.model) : '我方'} · ${esc(modeText)}${tierText}${sourceText}${moodText}`
        : '对方'
      return `${sep}<div class="msg-bubble ${isMe ? 'out' : 'in'}">
        ${renderChatBubbleBodyHtml(m)}
        <div class="msg-meta tnum">${trace}${m.at ? ` · ${fmtShortTime(m.at)}` : ''}</div>
      </div>`
    }).join('')
  }
  return { scope, sig, barHtml, jumpHtml, bodyHtml }
}

function chatStreamHtml(contact) {
  if (!contact) return ''
  const parts = chatStreamParts(contact)
  S.lastChatStreamScope = parts.scope
  S.lastChatStreamSig = parts.sig
  return `<div class="chat-stream-box" id="chat-stream-box"><div class="chat-stream-bar" id="chat-stream-bar">${parts.barHtml}</div><div class="chat-jump-hint" id="chat-jump-hint">${parts.jumpHtml || ''}</div><div class="chat-stream" id="chat-stream">${parts.bodyHtml}</div></div>`
}

function contactProfilePanelHtml(contact) {
  if (!contact || !S.profileEditing) return ''
  const profile = contact.profile || {}
  return `
    <div class="panel chat-profile-panel">
      <div class="row" style="justify-content:space-between;margin-bottom:8px">
        <strong style="font-size:13px">联系人资料 · ${esc(contact.name)}</strong>
        <div class="row" style="gap:5px">
          <button class="btn small" data-act="learn-contact" data-args='${esc(JSON.stringify({ name: contact.name }))}'>学习聊天记录</button>
          <button class="btn small danger" data-act="clear-learning" data-args='${esc(JSON.stringify({ name: contact.name }))}'>清除学习数据</button>
        </div>
      </div>
      <div class="grid2">
        <div class="field"><label>关系</label><input data-cf="relationship" value="${esc(profile.relationship || '')}" placeholder="如：大学同学" /></div>
        <div class="field"><label>平时称呼</label><input data-cf="call" value="${esc(profile.call || '')}" placeholder="如：老王" /></div>
        <div class="field"><label>性格与喜好</label><input data-cf="personality" value="${esc(profile.personality || '')}" placeholder="帮 AI 了解对方" /></div>
        <div class="field"><label>语气风格</label><input data-cf="tone" value="${esc(profile.tone || '')}" placeholder="留空自动跟随语境" /></div>
        <div class="field"><label>不能碰的话题</label><input data-cf="boundary" value="${esc(profile.boundary || '')}" /></div>
        <div class="field"><label>回复间隔</label><select data-cf="frequency">
          ${[['instant', '立即'], ['30s', '30 秒'], ['60s', '1 分钟'], ['300s', '5 分钟'], ['3600s', '1 小时']].map(([v, t]) => `<option value="${v}" ${(profile.frequency || 'instant') === v ? 'selected' : ''}>${t}</option>`).join('')}
        </select></div>
        <div class="field" style="grid-column:1/-1"><label>备注（回复时的额外注意事项）</label><input data-cf="notes" value="${esc(profile.notes || '')}" /></div>
        <div class="field" style="grid-column:1/-1"><label>本人说话样例（每行一条，优先级最高）</label><textarea data-cf="examples">${esc((profile.examples || []).join('\n'))}</textarea></div>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn primary small" data-act="save-profile">保存资料</button>
      </div>
    </div>`
}

function chatComposerStatusHtml(contact) {
  if (!contact) return ''
  const snap = computeGlobalStateSnapshot(S.data)
  const mem = getContactMemorySync(contact)
  const tripped = Boolean(mem?.emotionBreaker?.active || contact.profile?.handoff)
  const blocked = mem?.relationship_tier === 'blocked' || (S.data.automation.blacklist || []).includes(contact.name)
  const aiOff = (S.data.automation.aiDisabledContacts || []).includes(contact.name)
  const noProvider = !(S.data.providers || []).length
  if (snap.stateSet.global_safety_breaker) {
    return `<div class="composer-alert is-tripped">■ ${esc(snap.primaryStatus.banner)}</div>`
  }
  if (tripped) {
    return `<div class="composer-alert is-tripped">▲ 联系人处于情绪熔断中，已禁用 AI 拟回复与自动发送（请在右侧记忆抽屉解除熔断）</div>`
  }
  if (blocked) {
    return `<div class="composer-alert is-budget-halt">■ 联系人已被拉黑/blocked，禁发自动回复</div>`
  }
  if (snap.stateSet.cost_budget_100) {
    return `<div class="composer-alert is-budget-halt">■ 今日钱闸已达 100% 触顶，新图文/视频停视觉并降格 M4-TextOnly，自动发送受限</div>`
  }
  if (snap.stateSet.quota_passive_capped) {
    return `<div class="composer-alert is-budget-halt">■ 今日被动回复已达上限，已停自动外发仅留草稿</div>`
  }
  if (aiOff) {
    return `<div class="composer-alert is-locked">AI 自动回复已对该联系人关闭</div>`
  }
  if (noProvider) {
    return `<div class="muted warn" style="margin-bottom:6px">尚未配置 AI 模型，可在「设置 → 模型」中添加接口</div>`
  }
  return ''
}

function chatView() {
  const snap = computeGlobalStateSnapshot(S.data)
  const contact = (S.data.contacts || []).find((c) => c.name === S.selected)
  const mem = getContactMemorySync(contact)
  const tripped = Boolean(mem?.emotionBreaker?.active || contact?.profile?.handoff)
  const blocked = Boolean(mem?.relationship_tier === 'blocked' || (contact && (S.data.automation.blacklist || []).includes(contact.name)))
  const globalPaused = Boolean(snap.stateSet.global_safety_breaker)
  const draftDisabled = !contact || tripped || blocked || globalPaused || !(S.data.providers || []).length
  const sendDisabled = !contact || blocked || globalPaused
  const manualVal = S.selected && Object.prototype.hasOwnProperty.call(S.manualDrafts, S.selected)
    ? S.manualDrafts[S.selected]
    : ''

  return `<div class="chat-split">
    <div class="contact-list">
      <div style="padding:8px 10px;border-bottom:1px solid var(--border)">
        <div class="field"><input id="contact-search" placeholder="搜索联系人" value="${esc(S.contactSearch)}" /></div>
      </div>
      <div class="list-scroll" id="contact-list-scroll">${contactListItems()}</div>
    </div>
    <div class="chat-center">
      ${contact ? `
        <div class="panel chat-header" id="chat-header-status">${chatHeaderStatusHtml(contact)}</div>
        ${chatStreamHtml(contact)}
        ${contactProfilePanelHtml(contact)}
        <div class="panel chat-composer" id="chat-composer-panel">
          <div id="chat-composer-status">${chatComposerStatusHtml(contact)}</div>
          <div class="field"><textarea id="manual-text" placeholder="输入要发送的内容（切换或刷新不丢草稿）">${esc(manualVal)}</textarea></div>
          <div class="chat-composer-foot">
            <button class="btn primary" id="chat-send-btn" data-act="manual-send" ${sendDisabled ? 'disabled' : ''}>发送</button>
            <button class="btn" id="chat-ai-draft-btn" data-act="ai-draft" ${draftDisabled ? 'disabled' : ''}>AI 拟回复</button>
            <span class="muted chat-composer-hint" id="manual-hint">${esc(formatLatestPreviewHint(contact))}</span>
          </div>
        </div>` : '<div class="panel"><div class="empty">从左侧选择一个联系人</div></div>'}
    </div>
    ${contact ? memoryDrawerHtml(contact) : ''}
  </div>`
}
