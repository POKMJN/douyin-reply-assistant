function trainBubble(m) {
  if (m.role === 'contact') return `<div class="msg-bubble in">对方：${esc(m.text)}</div>`
  if (m.role === 'ai') return `<div class="msg-bubble out" style="opacity:0.8">AI 拟：${esc(m.text)}</div>`
  if (m.role === 'me') return `<div class="msg-bubble out"><strong>你${m.learned ? '（已学习 ✓）' : ''}：</strong>${esc(m.text)}</div>`
  return ''
}

function trainView() {
  const contacts = S.data.contacts || []
  const name = S.train.name
  const contact = contacts.find((c) => c.name === name)
  const examples = contact?.profile?.examples || []
  const learning = contact?.learning || {}
  const styleSummary = learning.ownerStyle?.summary || '样本不足（多示范几条就会开始积累）'

  return `<div class="ov-grid" style="grid-template-columns:300px 1fr;align-items:start">
    <div class="panel">
      <h3>训练对象</h3>
      <div class="field" style="margin-bottom:8px">
        <label>选择联系人（真实或虚拟均可）</label>
        <select id="train-contact">
          <option value="">选择…</option>
          ${contacts.map((c) => `<option value="${esc(c.name)}" ${name === c.name ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          ${name && !contacts.some((c) => c.name === name) ? `<option value="${esc(name)}" selected>${esc(name)}（虚拟）</option>` : ''}
        </select>
      </div>
      <button class="btn small" data-act="train-new-contact" style="width:100%;margin-bottom:10px">新建训练对象</button>
      <div class="g-list" style="border:1px solid var(--border);border-radius:10px;background:var(--panel-2)">
        <div class="g-row compact"><span class="muted" style="white-space:nowrap;flex-shrink:0">已学样例</span><span class="spacer"></span><span class="tnum" style="white-space:nowrap">${examples.length} 条</span></div>
        <div class="g-row compact"><span class="muted" style="white-space:nowrap;flex-shrink:0">历史消息</span><span class="spacer"></span><span class="tnum" style="white-space:nowrap">${learning.messages?.length || 0} 条</span></div>
        <div class="g-row compact" style="align-items:flex-start"><span class="muted" style="white-space:nowrap;flex-shrink:0">风格归纳</span><span class="spacer"></span><span style="text-align:right;word-break:break-word">${esc(styleSummary)}</span></div>
      </div>
    </div>
    <div class="panel">
      <h3>对话练习（纯本地学习，不发送给任何人）</h3>
      ${name ? `
        <div id="train-transcript" class="chat-stream" style="max-height:280px;margin-bottom:10px">
          ${S.train.log.length ? S.train.log.map(trainBubble).join('') : '<div class="muted">流程：输入一句"对方发的消息" → 让 AI 拟回复 → 你改成自己的语气确认。</div>'}
        </div>
        <div class="row" style="margin-bottom:10px">
          <input id="train-incoming" style="flex:1;background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:6px 9px" placeholder="对方发的消息，如：在干嘛呢" />
          <button class="btn small" data-act="train-incoming">对方说 →</button>
        </div>
        ${S.train.draft !== null ? `
          <div class="field"><label>AI 拟回复（可改成你的语气点"学习"）</label>
          <textarea id="train-draft">${esc(S.train.draft)}</textarea></div>
          <div class="row" style="margin-top:8px">
            <button class="btn small primary" data-act="train-learn">✓ 就这样说，学习它</button>
            <button class="btn small" data-act="train-accept">直接采用</button>
            <button class="btn small" data-act="train-redraft">重新拟一条</button>
          </div>` : `
          <button class="btn small primary" data-act="train-draft">让 AI 拟回复</button>`}
      ` : '<div class="empty">请先在左侧选择或新建一个训练对象</div>'}
    </div>
  </div>`
}
