// 全局月预算池测试：双账号共用 $5.00 月预算池（80% 全局强制经济 / 100% 全局停视觉降 M4），单账号门控叠加不取消，原子落盘防覆写
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
require('./setup.cjs')
const { createMemoryStorage } = require('./setup.cjs')

const { GlobalMonthlyBudgetLedger } = require('../electron/global-budget.cjs')
const { CostGate } = require('../electron/cost-gate.cjs')
const { resolveEffectiveMode } = require('../electron/mode-resolver.cjs')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-global-budget-'))
}

// gemini-4-hydrogen: inputUsdPer1M = 0.60, outputUsdPer1M = 3.00
// 1,000,000 completion tokens = $3.00
// 300,000 completion tokens = $0.90
// 33,333 completion tokens ≈ $0.10
function usageForCompletionUsd(targetUsd) {
  const tokens = Math.round((targetUsd / 3.0) * 1_000_000)
  return { prompt: 0, completion: tokens }
}

test('1. 双账号汇总触发全局 80%（$4.00）强制经济模式与 100%（$5.00）停视觉降 M4', () => {
  const dir = makeTempDir()
  try {
    const dayTs = (day) => new Date(2026, 11, day, 12, 0, 0).getTime()
    const globalPath = path.join(dir, 'global-budget.json')
    const sharedLedger = new GlobalMonthlyBudgetLedger({ filePath: globalPath, monthlyBudgetUsd: 5 })

    // 默认 dailyWorkingLimitUsd ≈ $0.20/天；多天累积月消费（每日 <= $0.15 < 80% 日限额），纯粹验证月度 $5.00 资金池跨账号汇聚
    const storage1 = createMemoryStorage({ settings: { costGateMode: 'enforced', monthlyBudgetUsd: 5, dailyBudgetUsd: 0.2, defaultReplyMode: 'full' } })
    const storage2 = createMemoryStorage({ settings: { costGateMode: 'enforced', monthlyBudgetUsd: 5, dailyBudgetUsd: 0.2, defaultReplyMode: 'full' } })

    const gate1 = new CostGate(storage1, { globalBudget: sharedLedger, accountId: 'acc-1' })
    const gate2 = new CostGate(storage2, { globalBudget: sharedLedger, accountId: 'acc-2' })

    // 账号1 在 12/01–12/14 每天 $0.15 -> 月累计 $2.10；账号2 在 12/01–12/12 每天 $0.15 -> 月累计 $1.80；12/15 再花 $0.05 -> 合计 $3.95 (< 80% = $4.00)
    for (let d = 1; d <= 14; d += 1) {
      gate1.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(0.15), now: dayTs(d) })
    }
    for (let d = 1; d <= 12; d += 1) {
      gate2.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(0.15), now: dayTs(d) })
    }
    gate2.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(0.05), now: dayTs(15) })

    const snap1Below = gate1.getSnapshot({ now: dayTs(15) })
    const snap2Below = gate2.getSnapshot({ now: dayTs(15) })
    assert.ok(snap1Below.globalMonthUsd >= 3.94 && snap1Below.globalMonthUsd < 4.0)
    assert.ok(snap1Below.budgetLevel < 80, `未满 80% 时水位应 <80，实际 ${snap1Below.budgetLevel}`)
    assert.ok(snap2Below.budgetLevel < 80, `未满 80% 时水位应 <80，实际 ${snap2Below.budgetLevel}`)

    const modeBefore = resolveEffectiveMode({ budgetLevel: snap2Below.budgetLevel, contactTier: 'regular', globalDefault: 'full' })
    assert.equal(modeBefore.mode, 'full', '未触达 80% 前 regular 联系人保持 full')

    // 12/15 账号2 再花 $0.10（当日仅 $0.15 < $0.16 日 80% 线）-> 全局月累计 $4.05 (>= 80% = $4.00, < 100% = $5.00)
    gate2.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(0.10), now: dayTs(15) })

    const snap1Warn = gate1.getSnapshot({ now: dayTs(15) })
    const snap2Warn = gate2.getSnapshot({ now: dayTs(15) })
    assert.ok(snap1Warn.globalMonthUsd >= 4.0 && snap1Warn.globalMonthUsd < 5.0)
    assert.ok(snap1Warn.budgetLevel >= 80 && snap1Warn.budgetLevel < 100, `账号1 应联动进入 80% 警告水位，实际 ${snap1Warn.budgetLevel}`)
    assert.ok(snap2Warn.budgetLevel >= 80 && snap2Warn.budgetLevel < 100, `账号2 应联动进入 80% 警告水位，实际 ${snap2Warn.budgetLevel}`)

    const mode1Warn = resolveEffectiveMode({ budgetLevel: snap1Warn.budgetLevel, contactOverride: 'full', contactTier: 'regular', globalDefault: 'full' })
    const mode2Warn = resolveEffectiveMode({ budgetLevel: snap2Warn.budgetLevel, contactOverride: 'full', contactTier: 'regular', globalDefault: 'full' })
    assert.equal(mode1Warn.mode, 'economy')
    assert.equal(mode1Warn.source, 'budget')
    assert.equal(mode1Warn.tierCap, null)
    assert.equal(mode2Warn.mode, 'economy')
    assert.equal(mode2Warn.source, 'budget')

    // 账号1 在 12/16–12/22 每天 $0.15 -> 再添 $1.05，全局月累计 $5.10 (>= 100% = $5.00)
    for (let d = 16; d <= 22; d += 1) {
      gate1.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(0.15), now: dayTs(d) })
    }

    const snap1Halt = gate1.getSnapshot({ now: dayTs(23) })
    const snap2Halt = gate2.getSnapshot({ now: dayTs(23) })
    assert.ok(snap1Halt.globalMonthUsd >= 5.0)
    assert.equal(snap1Halt.globalMonthlyHit, true)
    assert.equal(snap2Halt.globalMonthlyHit, true)
    assert.equal(snap1Halt.budgetLevel, 100)
    assert.equal(snap2Halt.budgetLevel, 100)

    const mode1Halt = resolveEffectiveMode({ budgetLevel: snap1Halt.budgetLevel, contactTier: 'vip_customer', globalDefault: 'full' })
    const mode2Halt = resolveEffectiveMode({ budgetLevel: snap2Halt.budgetLevel, contactTier: 'vip_customer', globalDefault: 'full' })
    assert.equal(mode1Halt.mode, 'economy')
    assert.equal(mode1Halt.tierCap, 'M4')
    assert.equal(mode1Halt.cacheOnly, true)
    assert.equal(mode2Halt.mode, 'economy')
    assert.equal(mode2Halt.tierCap, 'M4')
    assert.equal(mode2Halt.cacheOnly, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. 叠加生效且单账号门控不取消：全局未满 80% 时，单账号触及日硬墙仍独立降 M4', () => {
  const dir = makeTempDir()
  try {
    const now = new Date(2026, 11, 3, 14, 0, 0).getTime()
    const sharedLedger = new GlobalMonthlyBudgetLedger({ userDataPath: dir, monthlyBudgetUsd: 5 })

    // 默认日工作上限约 $0.20
    const storage1 = createMemoryStorage({ settings: { costGateMode: 'enforced', monthlyBudgetUsd: 5, dailyBudgetUsd: 0.2 } })
    const storage2 = createMemoryStorage({ settings: { costGateMode: 'enforced', monthlyBudgetUsd: 5, dailyBudgetUsd: 0.2 } })

    const gate1 = new CostGate(storage1, { globalBudget: sharedLedger, accountId: 'acc-1' })
    const gate2 = new CostGate(storage2, { globalBudget: sharedLedger, accountId: 'acc-2' })

    // acc-1 单日消费 $0.22（触达自身日硬墙 100%，但全局池只有 $0.22/$5.00 ≈ 4.4%）
    gate1.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(0.22), now })

    const snap1 = gate1.getSnapshot({ now })
    const snap2 = gate2.getSnapshot({ now })
    assert.equal(snap1.budgetLevel, 100, '单账号触及日限额必须仍触发 100% 停视觉降 M4')
    assert.ok(snap2.budgetLevel < 80, '全局仅 4.4% 时，另一账号不应受影响')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3. 原子写模式与跨实例防并发覆写 + 跨月清零', () => {
  const dir = makeTempDir()
  try {
    const decNow = new Date(2026, 11, 15, 10, 0, 0).getTime()
    const globalPath = path.join(dir, 'global-budget.json')
    // 两个独立实例（模拟多模块/并发读写同一账本文件）
    const ledgerInstanceA = new GlobalMonthlyBudgetLedger({ filePath: globalPath, monthlyBudgetUsd: 5 })
    const ledgerInstanceB = new GlobalMonthlyBudgetLedger({ filePath: globalPath, monthlyBudgetUsd: 5 })

    const storageA = createMemoryStorage({ settings: { costGateMode: 'enforced', monthlyBudgetUsd: 5, dailyBudgetUsd: 10 } })
    const storageB = createMemoryStorage({ settings: { costGateMode: 'enforced', monthlyBudgetUsd: 5, dailyBudgetUsd: 10 } })

    const gateA = new CostGate(storageA, { globalBudget: ledgerInstanceA, accountId: 'acc-a' })
    const gateB = new CostGate(storageB, { globalBudget: ledgerInstanceB, accountId: 'acc-b' })

    gateA.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(1.5), now: decNow })
    gateB.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(2.6), now: decNow })
    gateA.recordUsage({ model: 'gemini-4-hydrogen', module: 'reply', usage: usageForCompletionUsd(0.2), now: decNow })

    const disk = JSON.parse(fs.readFileSync(globalPath, 'utf8'))
    assert.ok(Math.abs(disk.accounts['acc-a'].monthUsd - 1.7) < 0.01)
    assert.ok(Math.abs(disk.accounts['acc-b'].monthUsd - 2.6) < 0.01)
    assert.ok(Math.abs(disk.totalMonthUsd - 4.3) < 0.01, `两账号交错记账不得互相覆写，实际 total=${disk.totalMonthUsd}`)

    // 确认无残留 .tmp 文件
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))
    assert.equal(leftovers.length, 0, '原子写后不得残留 .tmp 文件')

    // 跨月清零（使用当前运行环境的本地时区构造 2027-01-01 00:05，避免 UTC vs +08:00 跨日偏差）
    const janNow = new Date(2027, 0, 1, 0, 5, 0).getTime()
    const snapJan = gateA.getSnapshot({ now: janNow })
    assert.equal(snapJan.month, '2027-01')
    assert.equal(snapJan.globalMonthUsd, 0)
    assert.equal(snapJan.budgetLevel, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
