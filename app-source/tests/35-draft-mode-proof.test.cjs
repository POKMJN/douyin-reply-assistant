'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
require('./setup.cjs');
const { createMemoryStorage } = require('./setup.cjs');

const { BrowserDriver } = require('../electron/browser-driver.cjs');
const { AiService } = require('../electron/ai-service.cjs');
const { DouyinService } = require('../electron/automation.cjs');

class MockDraftProofDriver extends BrowserDriver {
  constructor() {
    super();
    this.kind = 'mock-draft-proof';
    this.calls = {
      openChatPage: 0,
      listConversations: 0,
      openConversation: 0,
      readMessages: 0,
      focusEditorCheckOnly: 0,
      focusEditorSend: 0,
      insertText: 0,
      clickSend: 0,
      send: 0,
    };
    this.activeConversation = '';
    this.conversations = [
      { id: '小美', name: '小美', preview: '昨天聊到这', unread: false, fire: 3 },
    ];
    this.messagesByContact = {
      小美: [{ role: 'contact', text: '昨天聊到这' }],
    };
  }

  async open() { return { ok: true }; }
  async close() {}
  async getRequestHeaders() { return { Cookie: 'sessionid=mock-session' }; }
  async openChatPage() {
    this.calls.openChatPage += 1;
    return { ok: true, ready: true };
  }
  async listConversations() {
    this.calls.listConversations += 1;
    return this.conversations.map((c) => ({ ...c }));
  }
  async openConversation(name) {
    this.calls.openConversation += 1;
    this.activeConversation = String(name || '');
    return { ok: true, name: this.activeConversation };
  }
  async readMessages(name) {
    this.calls.readMessages += 1;
    const key = String(name || this.activeConversation || '');
    return [...(this.messagesByContact[key] || [])];
  }
  async injectScript(script) {
    const s = String(script || '');
    if (s.includes('isTargetMatch')) {
      return { isTargetMatch: true, activeName: this.activeConversation, headerText: this.activeConversation };
    }
    if (s.includes('pickLatestChatMessageRole') || s.includes('withinMessageRow')) {
      return 'contact';
    }
    return false;
  }
  async focusEditor(opts = {}) {
    if (opts && opts.checkOnly) {
      this.calls.focusEditorCheckOnly += 1;
      return { ok: true, tag: 'DIV', disabled: false };
    }
    this.calls.focusEditorSend += 1;
    throw new Error('草稿模式禁止调用 driver.focusEditor 发送聚焦');
  }
  async insertText() {
    this.calls.insertText += 1;
    throw new Error('草稿模式禁止调用 driver.insertText');
  }
  async clickSend() {
    this.calls.clickSend += 1;
    throw new Error('草稿模式禁止调用 driver.clickSend');
  }
  async send() {
    this.calls.send += 1;
    throw new Error('草稿模式禁止调用 driver.send');
  }
}

test('35. 草稿模式证明：aiReplyDraftOnly=true 的 DouyinService 收到模拟对方消息只产出 pendingDrafts，driver.send/clickSend 零调用', async () => {
  const storage = createMemoryStorage({
    providers: [
      { name: 'mock-provider', model: 'gemini-3.8-flash', baseUrl: 'https://mock.local/v1', capabilities: [] },
    ],
    automation: {
      autoReply: true,
      paused: false,
      sparks: [],
      sparkTasks: [],
      dailyLimit: 50,
      maxPerContactDaily: 25,
      blacklist: [],
      aiDisabledContacts: [],
    },
    contacts: [
      {
        id: '小美',
        name: '小美',
        preview: '昨天聊到这',
        profile: { relationship: '朋友' },
        learning: { messages: [], topicLog: [], mediaLog: [], facts: [] },
        turn: { lastHandledKey: '', lastOutgoingAt: 0 },
      },
    ],
    sendHistory: [],
    pendingDrafts: [],
    settings: {
      aiReplyDraftOnly: true,
      showAiModelLabel: true,
      twoMessageChance: 0,
      longTermMemory: false,
      quietHours: false,
      refreshInterval: '5',
      defaultReplyMode: 'economy',
    },
  });

  let aiCalls = 0;
  const ai = new AiService(storage, {
    transport: async () => {
      aiCalls += 1;
      return {
        choices: [{ message: { content: '好呀周六晚上一起去吃火锅' } }],
        usage: { prompt_tokens: 100, completion_tokens: 15 },
      };
    },
  });

  const driver = new MockDraftProofDriver();
  const emittedEvents = [];
  const ds = new DouyinService({
    storage,
    ai,
    partition: 'persist:douyin-account-acc-mtfg63k5',
    driver,
    emit: (ev) => emittedEvents.push(ev),
  });

  // 第 1 轮：建立既有联系人基线（首见不回复）
  await ds.runAutomation();
  assert.equal(storage.get().pendingDrafts.length, 0);
  assert.equal(storage.get().sendHistory.length, 0);

  // 注入一条模拟对方发来的新消息
  driver.conversations = [
    { id: '小美', name: '小美', preview: '周六晚上吃火锅吗', unread: true, fire: 3, sentAtLabel: '刚刚' },
  ];
  driver.messagesByContact.小美 = [
    { role: 'contact', text: '昨天聊到这' },
    { role: 'contact', text: '周六晚上吃火锅吗' },
  ];

  // 第 2 轮：收集入队并执行队列
  await ds.runAutomation();

  const finalState = storage.get();
  assert.equal(aiCalls >= 1, true, '应调用 AI 生成草稿回复');
  assert.equal(finalState.pendingDrafts.length, 1, '必须产出 1 条 pendingDrafts');
  assert.equal(finalState.pendingDrafts[0].name, '小美');
  assert.equal(finalState.pendingDrafts[0].incoming, '周六晚上吃火锅吗');
  assert.equal(finalState.pendingDrafts[0].status, 'pending');
  assert.ok(finalState.pendingDrafts[0].text.includes('吃火锅'));

  // 核心安全断言：一条未发、driver 发送原语零调用
  assert.equal(finalState.sendHistory.length, 0, '草稿模式 sendHistory 必须恒为 0');
  assert.equal(driver.calls.send, 0, 'driver.send 一次都不能被调用');
  assert.equal(driver.calls.clickSend, 0, 'driver.clickSend 一次都不能被调用');
  assert.equal(driver.calls.insertText, 0, 'driver.insertText 一次都不能被调用');
  assert.equal(driver.calls.focusEditorSend, 0, 'driver.focusEditor(非checkOnly) 一次都不能被调用');
  assert.ok(emittedEvents.some((e) => e.type === 'drafts'), '应推送 drafts 事件');
});
