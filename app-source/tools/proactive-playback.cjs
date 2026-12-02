'use strict'
// 主动触达一期 · 交付 G：真实对话全量回放（只读加载 appdata-copy，经 AiService.vetoProactiveHook 跑真实 flash 否决，影子记账，零草稿落盘、零发送）
const { app } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const TREE_ROOT = 'D:\\续声\\抖音回复助手\\scratch\\proactive-20261202'
const APPDATA_COPY = 'C:\\Users\\Administrator\\video-full\\appdata-copy'
const REPORT_OUT = process.env.PROACTIVE_PLAYBACK_OUT || 'C:\\Users\\Administrator\\proactive-phase\\playback-report.json'

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-pro-playback-'))
try {
  const copyLocalState = path.join(APPDATA_COPY, 'Local State')
  if (fs.existsSync(copyLocalState)) fs.copyFileSync(copyLocalState, path.join(tempUserData, 'Local State'))
} catch {}
app.setPath('userData', tempUserData)

const { AiService, providerCooldowns, isRetiredVisionModel, cleanTopicSummary } = require(path.join(TREE_ROOT, 'electron', 'ai-service.cjs'))
const {
  DAY_MS,
  DEFAULT_PROACTIVE_SETTINGS,
  detectHookInMessages,
  hasDeferralPhrase,
  createProactiveEngine,
  normalizeProactiveEngineState,
} = require(path.join(TREE_ROOT, 'electron', 'proactive-engine.cjs'))
const { validateOpener } = require(path.join(TREE_ROOT, 'electron', 'proactive-opener.cjs'))
const { computeHookKey } = require(path.join(TREE_ROOT, 'electron', 'hook-suppression.cjs'))

const EXCLUDED_NAMES = new Set([
  '训练·风格样本',
  'gta绿色群',
  'Gta小糖大仓交流群',
])

const EXCLUDED_REASONS = {
  '训练·风格样本': '构造训练样本（golden G7 排除）',
  'gta绿色群': '群聊联系人（golden G6 作废段，不适用私聊主动搭话）',
  'Gta小糖大仓交流群': '群聊联系人（golden G6 作废段，不适用私聊主动搭话）',
}

function createInMemoryStorage(initial = {}) {
  let state = {
    version: 2,
    automation: { autoReply: false, paused: false, sparks: [], dailyLimit: 30, maxPerContactDaily: 25, blacklist: [], aiDisabledContacts: [] },
    contacts: [],
    providers: [],
    aiSkills: [],
    logs: [],
    sendHistory: [],
    pendingDrafts: [],
    dismissedHooks: [],
    proactiveCooldowns: {},
    proactiveDismissStreaks: {},
    proactiveState: { date: '', sentToday: 0, lastSentAt: 0, sentContacts: [] },
    proactiveEngine: normalizeProactiveEngineState(),
    costLedger: {
      date: '',
      month: '',
      todayUsd: 0,
      monthUsd: 0,
      byModel: {},
      byModule: {},
      entries: [],
      history: {},
      shadowAlertDate: '',
      haltAlertDate: '',
    },
    appearance: { theme: 'auto', defaultTone: '' },
    settings: {
      analysisModel: 'gemini-3.8-flash',
      costGateMode: 'shadow',
      simulatedBudgetLevel: 0,
      monthlyBudgetUsd: 5,
      dailyBudgetUsd: 0.2,
      shadowHardCapUsd: 15,
      defaultReplyMode: 'full',
      proactiveLocked: false,
      proactiveLockReason: '',
      proactive: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: true },
    },
    ...initial,
  }
  return {
    get: () => structuredClone(state),
    update(patch) {
      if (!patch || typeof patch !== 'object') return structuredClone(state)
      for (const [k, v] of Object.entries(patch)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && state[k] && typeof state[k] === 'object' && !Array.isArray(state[k])) {
          state[k] = { ...state[k], ...v }
        } else {
          state[k] = v
        }
      }
      return structuredClone(state)
    },
    addLog(entry) {
      state.logs = [{ id: Date.now(), at: new Date().toISOString(), ...entry }, ...state.logs].slice(0, 300)
      return structuredClone(state)
    },
  }
}

function listContactBlockEndIndices(messages = []) {
  const indices = []
  for (let i = 0; i < messages.length; i += 1) {
    const cur = messages[i]
    const next = messages[i + 1]
    if (cur?.role === 'contact' && (!next || next.role !== 'contact')) {
      indices.push(i)
    }
  }
  return indices
}

app.on('window-all-closed', (e) => { e.preventDefault() })

app.whenReady().then(async () => {
  try {
    const providersPath = path.join(APPDATA_COPY, 'providers.json')
    const rawProviders = JSON.parse(fs.readFileSync(providersPath, 'utf8'))
    const providers = (Array.isArray(rawProviders.providers) ? rawProviders.providers : [])
      .filter((p) => !isRetiredVisionModel(p))

    const storage = createInMemoryStorage({ providers })
    const ai = new AiService(storage)

    const accountFiles = [
      { account: 'default', file: path.join(APPDATA_COPY, 'accounts', 'default', 'state.json') },
      { account: 'acc-mtfg63k5', file: path.join(APPDATA_COPY, 'accounts', 'acc-mtfg63k5', 'state.json') },
    ]

    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const excluded = []
    const contactReports = []
    const engineHelper = createProactiveEngine({
      now: () => nowMs,
      getState: () => storage.get(),
      patchState: (p) => storage.update(p),
    })

    for (const acc of accountFiles) {
      const accState = JSON.parse(fs.readFileSync(acc.file, 'utf8'))
      for (const contact of (accState.contacts || [])) {
        const name = String(contact?.name || '')
        const msgs = Array.isArray(contact?.learning?.messages) ? contact.learning.messages : []

        if (EXCLUDED_NAMES.has(name)) {
          excluded.push({ account: acc.account, name, messageCount: msgs.length, reason: EXCLUDED_REASONS[name] })
          continue
        }
        if (msgs.length === 0) {
          excluded.push({ account: acc.account, name, messageCount: 0, reason: '消息数为 0' })
          continue
        }

        // 每个联系人独立维护其步进内的冷却/触发注册表/抑制表
        let simState = {
          automation: { ...(accState.automation || {}), blacklist: accState.automation?.blacklist || [], aiDisabledContacts: accState.automation?.aiDisabledContacts || [] },
          dismissedHooks: [],
          proactiveCooldowns: {},
          proactiveEngine: {
            ...normalizeProactiveEngineState(),
            daily: { date: nowIso.slice(0, 10), count: 0 },
          },
          settings: {
            defaultReplyMode: 'full',
            proactiveLocked: false,
            proactive: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: true, dailyCap: 999 },
          },
        }

        const blockEnds = listContactBlockEndIndices(msgs)
        const ruleHits = []
        const vetoResults = []
        const generatedDrafts = []
        const gateRejections = {}
        let wouldBeDraftCount = 0
        let generatedDraftCount = 0

        for (let bIdx = 0; bIdx < blockEnds.length; bIdx += 1) {
          const endIdx = blockEnds[bIdx]
          const prefixMsgs = msgs.slice(0, endIdx + 1)
          const stepContact = {
            ...contact,
            profile: { ...(contact.profile || {}), relationshipTier: contact.profile?.relationshipTier || 'regular' },
            learning: { ...(contact.learning || {}), messages: prefixMsgs },
          }

          // 先记录原始规则探测结果（包含因轮次/冷却未过门控的命中也留痕观测）
          const rawHook = detectHookInMessages(prefixMsgs, { contactName: name })
          const gateRes = engineHelper.evaluateContactForPlayback(stepContact, simState, { simulateClockInWindow: true, nowMs })

          if (rawHook) {
            ruleHits.push({
              blockIndex: bIdx + 1,
              messageIndexEnd: endIdx,
              rule_id: rawHook.rule_id,
              text: rawHook.hookText,
              sourceMessage: rawHook.sourceMessage,
              fulfilled: rawHook.fulfilled,
              passedNonClockGates: gateRes.ok,
              gateReason: gateRes.ok ? 'passed' : gateRes.reason,
            })
          } else if (!gateRes.ok && gateRes.reason !== 'no_hook') {
            gateRejections[gateRes.reason] = (gateRejections[gateRes.reason] || 0) + 1
          }

          if (!gateRes.ok) continue

          // 过全部非时钟门控且规则命中 -> 调用真实 flash 模型 vetoProactiveHook
          const hook = gateRes.hook
          const veto = await ai.vetoProactiveHook({
            contact: stepContact,
            hookText: hook.hookText,
            contextMessages: prefixMsgs.slice(-12),
            now: nowMs,
          })
          const finalTriggered = veto.veto === false
          const reasonCode = veto.reasonCode || ''
          const hasDeferral = Boolean(veto.hasDeferral ?? hasDeferralPhrase(hook.hookText))
          const isPolitenessWithDefer = veto.veto === true && reasonCode === 'politeness_with_defer'

          let draftResult = null
          if (finalTriggered) {
            wouldBeDraftCount += 1
            const logsBefore = (storage.get().logs || []).length
            let draftRes = null
            let draftError = ''
            try {
              draftRes = await ai.draftProactiveFollowup({
                contact: stepContact,
                hook,
                now: nowMs,
              })
            } catch (err) {
              draftError = err?.message || String(err)
            }
            const verifiedFactTexts = (stepContact.learning?.facts || [])
              .filter((f) => f && f.text && String(f.source_quote || '').trim().length >= 2)
              .map((f) => f.text)
            const topicTexts = (stepContact.learning?.topicLog || [])
              .slice(-5)
              .map((t) => cleanTopicSummary(t?.text || t))
              .filter(Boolean)
            const anchors = [hook.hookText, ...verifiedFactTexts, ...topicTexts].filter(Boolean)

            if (draftRes && draftRes.ok && draftRes.text) {
              const openerValidation = validateOpener(draftRes.text, { hookText: hook.hookText, anchors })
              draftResult = {
                ok: true,
                text: draftRes.text,
                openerType: draftRes.openerType,
                openerValidation,
                model: draftRes.model || 'gemini-4-hydrogen',
                provider: draftRes.provider || '',
                usage: draftRes.usage || null,
              }
              generatedDraftCount += 1
              generatedDrafts.push({
                account: acc.account,
                contactName: name,
                blockIndex: bIdx + 1,
                rule_id: hook.rule_id,
                hookText: hook.hookText,
                draftText: draftRes.text,
                openerType: draftRes.openerType,
                openerValidation,
                model: draftResult.model,
                usage: draftResult.usage,
              })
            } else {
              const allLogs = storage.get().logs || []
              const newLogs = allLogs.slice(0, Math.max(0, allLogs.length - logsBefore))
              draftResult = {
                ok: false,
                text: null,
                error: draftError || '',
                logs: newLogs,
              }
            }

            const hookKey = hook.hookKey || computeHookKey({
              contactName: name,
              hookCategory: hook.hookCategory,
              hookAnchor: hook.hookAnchor,
              hookText: hook.hookText,
            })
            simState.proactiveEngine.triggeredHooks[hookKey] = nowIso
            simState.proactiveCooldowns[name] = {
              until: new Date(nowMs + 7 * DAY_MS).toISOString(),
              reason: 'proactive_draft_playback_sim',
            }
            simState.proactiveEngine.daily.count += 1
          }

          vetoResults.push({
            blockIndex: bIdx + 1,
            rule_id: hook.rule_id,
            hookText: hook.hookText,
            hasDeferral,
            veto: veto.veto,
            reason: veto.reason,
            reasonCode,
            isPolitenessWithDefer,
            model: veto.model || 'gemini-3.8-flash',
            usage: veto.usage || null,
            finalTriggered,
            draftResult,
          })
        }

        contactReports.push({
          account: acc.account,
          name,
          messageCount: msgs.length,
          evaluatedBlocks: blockEnds.length,
          ruleHits,
          vetoResults,
          generatedDrafts,
          wouldBeDraftCount,
          generatedDraftCount,
          gateRejections,
        })
      }
    }

    const totalEvaluatedBlocks = contactReports.reduce((s, c) => s + c.evaluatedBlocks, 0)
    const totalRuleHits = contactReports.reduce((s, c) => s + c.ruleHits.length, 0)
    const totalVetoCalls = contactReports.reduce((s, c) => s + c.vetoResults.length, 0)
    const totalWouldBeDrafts = contactReports.reduce((s, c) => s + c.wouldBeDraftCount, 0)
    const totalGeneratedDrafts = contactReports.reduce((s, c) => s + c.generatedDraftCount, 0)
    const allGeneratedDrafts = contactReports.flatMap((c) => c.generatedDrafts || [])
    const politenessWithDeferEvents = []
    let totalNormalVetos = 0
    for (const c of contactReports) {
      for (const v of c.vetoResults) {
        if (!v.veto) continue
        if (v.isPolitenessWithDefer) {
          politenessWithDeferEvents.push({
            account: c.account,
            contactName: c.name,
            blockIndex: v.blockIndex,
            rule_id: v.rule_id,
            hookText: v.hookText,
            reason: v.reason,
            reasonCode: v.reasonCode,
          })
        } else {
          totalNormalVetos += 1
        }
      }
    }
    const falsePositivesOutsideYun = []
    for (const c of contactReports) {
      if (c.name === '云研洲') continue
      for (const v of c.vetoResults) {
        if (v.finalTriggered) {
          falsePositivesOutsideYun.push({
            account: c.account,
            contactName: c.name,
            rule_id: v.rule_id,
            hookText: v.hookText,
            vetoReason: v.reason,
          })
        }
      }
    }

    const ledger = storage.get().costLedger
    const report = {
      generatedAt: new Date().toISOString(),
      dataSources: accountFiles.map((a) => a.file),
      clockSimulationNote: 'appdata-copy 中 contacts[].learning.messages 无消息时间戳，因此时钟门控（12h–7d 窗口、22:30–08:30 静默窗、15–45 分钟延迟）在回放中以「假定落在窗口内（simulateClockInWindow=true）」模拟，非实测时间差；其余非时钟门控（轮次>=3、最后发言方=contact、7天冷却、单次hookKey注册表、抑制表）均为真实步进评估。',
      excludedCount: excluded.length,
      excluded,
      evaluatedContactsCount: contactReports.length,
      totalEvaluatedBlocks,
      totalRuleHits,
      totalVetoCalls,
      totalNormalVetos,
      politenessWithDeferCount: politenessWithDeferEvents.length,
      politenessWithDeferEvents,
      totalWouldBeDrafts,
      totalGeneratedDrafts,
      generatedDrafts: allGeneratedDrafts,
      falsePositivesOutsideYun,
      costSummary: {
        costGateMode: 'shadow',
        todayUsd: Number(ledger.todayUsd || 0),
        byModel: ledger.byModel || {},
        byModule: ledger.byModule || {},
        entriesCount: (ledger.entries || []).length,
        entries: ledger.entries || [],
      },
      contacts: contactReports,
    }

    fs.mkdirSync(path.dirname(REPORT_OUT), { recursive: true })
    fs.writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), 'utf8')

    console.log('=== 主动触达一期 · 否决放宽复验回放摘要 ===')
    console.log(`评估联系人: ${report.evaluatedContactsCount} 位（排除 ${report.excludedCount} 位）`)
    console.log(`总评估 contact 块数: ${totalEvaluatedBlocks}`)
    console.log(`规则命中总数: ${totalRuleHits} | 进入真实 veto 调用: ${totalVetoCalls} | 正常否决: ${totalNormalVetos} | 延后语误否决(politeness_with_defer): ${politenessWithDeferEvents.length} | 最终触发 (would-be draft): ${totalWouldBeDrafts} | 实际生成草稿: ${totalGeneratedDrafts}`)
    console.log(`影子账本总花费: $${report.costSummary.todayUsd} USD`)
    for (const c of contactReports) {
      if (c.ruleHits.length || c.vetoResults.length) {
        console.log(` - [${c.account}] ${c.name}: blocks=${c.evaluatedBlocks}, ruleHits=${c.ruleHits.length}, vetos=${c.vetoResults.length}, triggered=${c.wouldBeDraftCount}, drafts=${c.generatedDraftCount}`)
        for (const h of c.ruleHits) {
          console.log(`     ruleHit block#${h.blockIndex} [${h.rule_id}] "${h.text}" (fulfilled=${h.fulfilled}, gate=${h.gateReason})`)
        }
        for (const v of c.vetoResults) {
          console.log(`     veto block#${v.blockIndex} [${v.rule_id}] "${v.hookText}" (hasDeferral=${v.hasDeferral}) -> veto=${v.veto} (${v.reason}) [code=${v.reasonCode}]`)
          if (v.draftResult) {
            console.log(`     draft ok=${v.draftResult.ok} openerOk=${v.draftResult.openerValidation?.ok} openerType=${v.draftResult.openerValidation?.openerType} text="${v.draftResult.text || ''}"`)
          }
        }
      }
    }
    if (falsePositivesOutsideYun.length) {
      console.log(`除云研洲外假阳性 (${falsePositivesOutsideYun.length} 条):`)
      for (const fp of falsePositivesOutsideYun) {
        console.log(`  * [${fp.account}] ${fp.contactName} [${fp.rule_id}] "${fp.hookText}"`)
      }
    } else {
      console.log('除云研洲外假阳性: 0 条')
    }
  } catch (err) {
    console.error('PLAYBACK_FATAL:', err.stack || err.message)
    process.exitCode = 1
  } finally {
    try { fs.rmSync(tempUserData, { recursive: true, force: true }) } catch {}
    app.exit(process.exitCode || 0)
  }
})
