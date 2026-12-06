'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function localMonthKey(nowMs = Date.now()) {
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function emptyGlobalBudgetLedger(nowMs = Date.now()) {
  return {
    version: 1,
    month: localMonthKey(nowMs),
    accounts: {},
    totalMonthUsd: 0,
    updatedAt: new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()).toISOString(),
  };
}

function sumAccountsMonthUsd(accounts = {}) {
  let total = 0;
  for (const entry of Object.values(accounts || {})) {
    const val = Number(entry?.monthUsd ?? entry ?? 0);
    if (Number.isFinite(val) && val > 0) total += val;
  }
  return Number(total.toFixed(8));
}

/**
 * Shared global monthly budget pool ledger across all accounts ($5.00 default cap).
 * Persists to disk using atomic .tmp + renameSync writes, re-reading latest state before
 * updating so multiple accounts never clobber each other's recorded spend.
 */
class GlobalMonthlyBudgetLedger {
  /**
   * @param {object} [options]
   * @param {string} [options.filePath] - Explicit path to global-budget.json
   * @param {string} [options.userDataPath] - Base userData directory when filePath is omitted
   * @param {number} [options.monthlyBudgetUsd=5] - Shared monthly hard pool cap in USD
   */
  constructor({ filePath = '', userDataPath = '', monthlyBudgetUsd = 5 } = {}) {
    if (filePath) {
      this.filePath = path.resolve(filePath);
    } else {
      const baseDir = userDataPath ? path.resolve(userDataPath) : os.tmpdir();
      this.filePath = path.join(baseDir, 'global-budget.json');
    }
    this.monthlyBudgetUsd = Math.max(0.01, Number(monthlyBudgetUsd) || 5);
  }

  _readDiskRaw(nowMs = Date.now()) {
    const month = localMonthKey(nowMs);
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!raw || typeof raw !== 'object') return emptyGlobalBudgetLedger(nowMs);
      if (raw.month && raw.month !== month) {
        return emptyGlobalBudgetLedger(nowMs);
      }
      const accounts = {};
      if (raw.accounts && typeof raw.accounts === 'object') {
        for (const [id, info] of Object.entries(raw.accounts)) {
          if (!id) continue;
          const usd = Math.max(0, Number(info?.monthUsd ?? info ?? 0) || 0);
          accounts[id] = {
            monthUsd: Number(usd.toFixed(8)),
            updatedAt: String(info?.updatedAt || ''),
          };
        }
      }
      return {
        version: 1,
        month: raw.month || month,
        accounts,
        totalMonthUsd: sumAccountsMonthUsd(accounts),
        updatedAt: String(raw.updatedAt || ''),
      };
    } catch {
      return emptyGlobalBudgetLedger(nowMs);
    }
  }

  _atomicWrite(state) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(state), 'utf8');
      fs.renameSync(tempPath, this.filePath);
    } catch (writeError) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup error
      }
      throw writeError;
    }
  }

  read(nowMs = Date.now()) {
    return this._readDiskRaw(nowMs);
  }

  /**
   * Sync an account's current monthly USD total into the shared pool ledger.
   * Re-reads latest disk state right before atomic write to prevent concurrent overwrite.
   */
  syncAccount(accountId, monthUsd, { now = Date.now(), monthlyBudgetUsd } = {}) {
    const id = String(accountId || '').trim();
    if (!id) return this.getSnapshot({ now, monthlyBudgetUsd });
    const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const ledger = this._readDiskRaw(nowMs);
    const val = Math.max(0, Number(monthUsd) || 0);
    ledger.accounts[id] = {
      monthUsd: Number(val.toFixed(8)),
      updatedAt: new Date(nowMs).toISOString(),
    };
    ledger.totalMonthUsd = sumAccountsMonthUsd(ledger.accounts);
    ledger.updatedAt = new Date(nowMs).toISOString();
    this._atomicWrite(ledger);
    return this._buildSnapshot(ledger, { monthlyBudgetUsd });
  }

  /**
   * Increment an account's monthly spend in the shared pool ledger atomically.
   */
  recordDelta(accountId, deltaUsd, { now = Date.now(), monthlyBudgetUsd } = {}) {
    const id = String(accountId || '').trim();
    if (!id) return this.getSnapshot({ now, monthlyBudgetUsd });
    const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const ledger = this._readDiskRaw(nowMs);
    const prev = Math.max(0, Number(ledger.accounts[id]?.monthUsd || 0) || 0);
    const delta = Math.max(0, Number(deltaUsd) || 0);
    ledger.accounts[id] = {
      monthUsd: Number((prev + delta).toFixed(8)),
      updatedAt: new Date(nowMs).toISOString(),
    };
    ledger.totalMonthUsd = sumAccountsMonthUsd(ledger.accounts);
    ledger.updatedAt = new Date(nowMs).toISOString();
    this._atomicWrite(ledger);
    return this._buildSnapshot(ledger, { monthlyBudgetUsd });
  }

  removeAccount(accountId, { now = Date.now(), monthlyBudgetUsd } = {}) {
    const id = String(accountId || '').trim();
    if (!id) return this.getSnapshot({ now, monthlyBudgetUsd });
    const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const ledger = this._readDiskRaw(nowMs);
    if (Object.prototype.hasOwnProperty.call(ledger.accounts, id)) {
      delete ledger.accounts[id];
      ledger.totalMonthUsd = sumAccountsMonthUsd(ledger.accounts);
      ledger.updatedAt = new Date(nowMs).toISOString();
      this._atomicWrite(ledger);
    }
    return this._buildSnapshot(ledger, { monthlyBudgetUsd });
  }

  _buildSnapshot(ledger, { monthlyBudgetUsd } = {}) {
    const budgetUsd = Math.max(0.01, Number(monthlyBudgetUsd ?? this.monthlyBudgetUsd ?? 5) || 5);
    const totalMonthUsd = Number(ledger.totalMonthUsd || 0);
    const warnHit = totalMonthUsd >= Number((budgetUsd * 0.8).toFixed(8));
    const haltHit = totalMonthUsd >= budgetUsd;
    const rawPct = Math.min(200, Math.floor((totalMonthUsd / budgetUsd) * 100));
    const globalBudgetLevel = haltHit ? 100 : warnHit ? Math.max(80, Math.min(99, rawPct)) : Math.min(79, rawPct);

    return {
      month: ledger.month,
      monthlyBudgetUsd: budgetUsd,
      totalMonthUsd: Number(totalMonthUsd.toFixed(6)),
      globalMonthPct: Math.min(200, Number(((totalMonthUsd / budgetUsd) * 100).toFixed(2))),
      globalBudgetLevel,
      warnHit,
      haltHit,
      accounts: ledger.accounts || {},
    };
  }

  getSnapshot({ now = Date.now(), monthlyBudgetUsd } = {}) {
    const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const ledger = this._readDiskRaw(nowMs);
    return this._buildSnapshot(ledger, { monthlyBudgetUsd });
  }
}

module.exports = {
  GlobalMonthlyBudgetLedger,
  emptyGlobalBudgetLedger,
  localMonthKey,
  sumAccountsMonthUsd,
};
