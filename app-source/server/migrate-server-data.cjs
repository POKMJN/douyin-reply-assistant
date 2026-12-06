'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { configureSafeStorage, safeStorage } = require('./electron-shim.cjs');
const { sanitizeCookiesForContext } = require('../electron/browser-driver.cjs');

const CHROMIUM_EPOCH_OFFSET_SEC = 11644473600n;

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    sourceDir: '',
    destDir: '',
    accountId: '',
    sessionSecret: '',
    withCookies: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--source' && i + 1 < argv.length) {
      opts.sourceDir = String(argv[++i] || '');
    } else if (arg.startsWith('--source=')) {
      opts.sourceDir = arg.slice('--source='.length);
    } else if (arg === '--dest' && i + 1 < argv.length) {
      opts.destDir = String(argv[++i] || '');
    } else if (arg.startsWith('--dest=')) {
      opts.destDir = arg.slice('--dest='.length);
    } else if (arg === '--account' && i + 1 < argv.length) {
      opts.accountId = String(argv[++i] || '');
    } else if (arg.startsWith('--account=')) {
      opts.accountId = arg.slice('--account='.length);
    } else if (arg === '--session-secret' && i + 1 < argv.length) {
      opts.sessionSecret = String(argv[++i] || '');
    } else if (arg.startsWith('--session-secret=')) {
      opts.sessionSecret = arg.slice('--session-secret='.length);
    } else if (arg === '--with-cookies') {
      opts.withCookies = true;
    }
  }
  return opts;
}

function writeAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function sha256File(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toUpperCase();
}

function listAccountDirFiles(accountDir) {
  if (!fs.existsSync(accountDir)) return [];
  const entries = fs.readdirSync(accountDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const fullPath = path.join(accountDir, entry.name);
      const st = fs.statSync(fullPath);
      return {
        name: entry.name,
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        mtimeIso: st.mtime.toISOString(),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function takeSourceSnapshot({ sourceDir, accountId }) {
  const resolved = path.resolve(sourceDir);
  const accDir = path.join(resolved, 'accounts', accountId);
  return {
    sourceDir: resolved,
    accountId,
    providersSha256: sha256File(path.join(resolved, 'providers.json')),
    accountsSha256: sha256File(path.join(resolved, 'accounts.json')),
    stateSha256: sha256File(path.join(accDir, 'state.json')),
    accountFiles: listAccountDirFiles(accDir),
  };
}

function verifySourceSnapshot(before, after) {
  const diffs = [];
  if (before.providersSha256 !== after.providersSha256) {
    diffs.push(`providers.json SHA256 changed (${before.providersSha256} -> ${after.providersSha256})`);
  }
  if (before.accountsSha256 !== after.accountsSha256) {
    diffs.push(`accounts.json SHA256 changed (${before.accountsSha256} -> ${after.accountsSha256})`);
  }
  if (before.stateSha256 !== after.stateSha256) {
    diffs.push(`state.json SHA256 changed (${before.stateSha256} -> ${after.stateSha256})`);
  }
  const beforeFiles = JSON.stringify(before.accountFiles);
  const afterFiles = JSON.stringify(after.accountFiles);
  if (beforeFiles !== afterFiles) {
    diffs.push(`accountFiles changed (${beforeFiles} -> ${afterFiles})`);
  }
  if (diffs.length) {
    throw new Error(`BLOCKED-生产被动: ${diffs.join('; ')}`);
  }
}

/**
 * Apply the 5 draft-mode trial mutations to an account state object without altering any other fields.
 * 1) settings.aiReplyDraftOnly = true
 * 2) automation.autoReply = true
 * 3) automation.paused = false
 * 4) automation.sparkTasks = []
 * 5) sendHistory = []
 */
function transformStateForDraftMode(rawState) {
  const next = structuredClone(rawState);
  if (!next.settings || typeof next.settings !== 'object') {
    next.settings = {};
  }
  if (!next.automation || typeof next.automation !== 'object') {
    next.automation = {};
  }
  next.settings.aiReplyDraftOnly = true;
  next.automation.autoReply = true;
  next.automation.paused = false;
  next.automation.sparkTasks = [];
  next.sendHistory = [];
  return next;
}

function unprotectDpapiCurrentUser(dpapiPayloadBuf) {
  const payloadB64 = Buffer.from(dpapiPayloadBuf).toString('base64');
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    `$raw = [Convert]::FromBase64String('${payloadB64}')`,
    '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    'try {',
    '  [Console]::Out.Write([Convert]::ToBase64String($dec))',
    '} finally {',
    '  [Array]::Clear($dec, 0, $dec.Length)',
    '}',
  ].join('; ');

  const outB64 = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();

  if (!outB64) {
    throw new Error('DPAPI CurrentUser 解密返回空结果');
  }
  return Buffer.from(outB64, 'base64');
}

function decryptOsCryptKeyFromLocalState(localStatePath, { unprotectFn = unprotectDpapiCurrentUser } = {}) {
  if (!fs.existsSync(localStatePath)) {
    throw new Error(`找不到 Local State 文件: ${localStatePath}`);
  }
  const localState = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
  const encryptedKeyB64 = String(localState?.os_crypt?.encrypted_key || '').trim();
  if (!encryptedKeyB64) {
    throw new Error('Local State 缺少 os_crypt.encrypted_key');
  }
  const encryptedKeyBytes = Buffer.from(encryptedKeyB64, 'base64');
  const prefix = encryptedKeyBytes.subarray(0, 5).toString('ascii');
  if (prefix !== 'DPAPI' || encryptedKeyBytes.length <= 5) {
    throw new Error(`不支持的 encrypted_key 前缀: ${prefix}`);
  }
  const dpapiPayload = encryptedKeyBytes.subarray(5);
  const rawKey = unprotectFn(dpapiPayload);
  if (!Buffer.isBuffer(rawKey) || rawKey.length !== 32) {
    throw new Error(`DPAPI 解出的 AES 密钥长度异常: ${rawKey?.length || 0}`);
  }
  return rawKey;
}

function decryptChromiumV10(encryptedBuf, aesKeyBuf, { hostKey = '', dbVersion = 0 } = {}) {
  const buf = Buffer.from(encryptedBuf);
  if (buf.length === 0) return Buffer.alloc(0);
  const prefix = buf.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    throw new Error(`不支持的加密前缀: ${prefix}`);
  }
  if (buf.length < 3 + 12 + 16) {
    throw new Error(`v10 密文长度过短: ${buf.length}`);
  }
  const nonce = buf.subarray(3, 15);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(15, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKeyBuf, nonce);
  decipher.setAuthTag(tag);
  let plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  if (dbVersion >= 24 && plaintext.length >= 32) {
    const hostDigest = crypto.createHash('sha256').update(String(hostKey || '')).digest();
    if (plaintext.subarray(0, 32).equals(hostDigest)) {
      plaintext = plaintext.subarray(32);
    }
  }
  return plaintext;
}

function migrateProviders({ sourceDir, destDir, sessionSecret = '', unprotectFn = unprotectDpapiCurrentUser } = {}) {
  const srcPath = path.join(sourceDir, 'providers.json');
  const dstPath = path.join(destDir, 'providers.json');
  if (!fs.existsSync(srcPath)) {
    return { skipped: true, count: 0, allEqual: null, lengths: [] };
  }

  const raw = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
  const list = Array.isArray(raw?.providers) ? raw.providers : [];
  configureSafeStorage({ dataDir: destDir, sessionSecret });

  let osCryptKey = null;
  const plainBufs = [];
  const nextProviders = [];

  try {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const cloned = structuredClone(item);
      const cipherB64 = String(cloned.keyCipher || '').trim();
      if (!cipherB64) {
        nextProviders.push(cloned);
        continue;
      }

      const cipherBuf = Buffer.from(cipherB64, 'base64');
      const prefix3 = cipherBuf.subarray(0, 3).toString('ascii');
      let plainBuf;

      if (prefix3 === 'v10' || prefix3 === 'v11') {
        if (!osCryptKey) {
          osCryptKey = decryptOsCryptKeyFromLocalState(path.join(sourceDir, 'Local State'), { unprotectFn });
        }
        plainBuf = decryptChromiumV10(cipherBuf, osCryptKey);
      } else {
        throw new Error(`provider "${cloned.name}" 的 keyCipher 前缀不受支持: ${prefix3}`);
      }

      const plainText = plainBuf.toString('utf8');
      if (!plainText) {
        throw new Error(`provider "${cloned.name}" 解密结果为空`);
      }

      plainBufs.push(Buffer.from(plainText, 'utf8'));
      const reEncryptedBuf = safeStorage.encryptString(plainText);
      const reEncryptedB64 = reEncryptedBuf.toString('base64');

      // Round-trip verification using daemon's electron-shim decryptString
      const roundTripText = safeStorage.decryptString(Buffer.from(reEncryptedB64, 'base64'));
      const roundTripBuf = Buffer.from(roundTripText, 'utf8');
      if (!roundTripText || roundTripBuf.length !== plainBuf.length || !crypto.timingSafeEqual(roundTripBuf, plainBuf)) {
        roundTripBuf.fill(0);
        plainBuf.fill(0);
        throw new Error(`provider "${cloned.name}" 重新加密回验失败`);
      }
      roundTripBuf.fill(0);
      plainBuf.fill(0);

      cloned.keyCipher = reEncryptedB64;
      nextProviders.push(cloned);
    }

    const lengths = plainBufs.map((b) => b.length);
    let allEqual = null;
    if (plainBufs.length >= 2) {
      allEqual = plainBufs.every(
        (b) => b.length === plainBufs[0].length && crypto.timingSafeEqual(b, plainBufs[0])
      );
    } else if (plainBufs.length === 1) {
      allEqual = true;
    }

    writeAtomic(dstPath, JSON.stringify({ providers: nextProviders }), 0o600);
    return {
      skipped: false,
      count: nextProviders.length,
      allEqual,
      lengths,
      names: nextProviders.map((p) => p.name),
      roundTripVerified: true,
    };
  } finally {
    if (osCryptKey) osCryptKey.fill(0);
    for (const b of plainBufs) b.fill(0);
  }
}

function copyDirClean(srcDir, dstDir) {
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  if (!fs.existsSync(srcDir)) return 0;

  let filesCopied = 0;
  const walk = (curSrc, curDst) => {
    fs.mkdirSync(curDst, { recursive: true });
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
      const s = path.join(curSrc, entry.name);
      const d = path.join(curDst, entry.name);
      if (entry.isDirectory()) {
        walk(s, d);
      } else if (entry.isFile()) {
        fs.copyFileSync(s, d);
        filesCopied += 1;
      }
    }
  };
  walk(srcDir, dstDir);
  return filesCopied;
}

function copyReadOnlySnapshotWindows(srcPath, dstPath) {
  try {
    fs.copyFileSync(srcPath, dstPath);
    return;
  } catch {
    // Fallback to PowerShell FileShare.ReadWrite|Delete, then esentutl VSS read-only copy.
  }

  const esc = (p) => String(p).replace(/'/g, "''");
  const script = [
    '$ErrorActionPreference = "Stop"',
    `$src = '${esc(srcPath)}'`,
    `$dst = '${esc(dstPath)}'`,
    'try {',
    '  $inStream = [System.IO.File]::Open($src, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))',
    '  try {',
    '    $outStream = [System.IO.File]::Open($dst, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)',
    '    try { $inStream.CopyTo($outStream) } finally { $outStream.Dispose() }',
    '  } finally { $inStream.Dispose() }',
    '} catch {',
    '  if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }',
    '  $out = & esentutl.exe /y $src /d $dst /vss /o 2>&1',
    '  if ($LASTEXITCODE -ne 0) { throw "Failed to snapshot $src : $out" }',
    '}',
  ].join('; ');

  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function mapSameSite(raw, secure) {
  if (raw === 0) return secure ? 'None' : 'Lax';
  if (raw === 2) return 'Strict';
  return 'Lax';
}

function toPlaywrightExpires(expiresUtc) {
  if (expiresUtc === null || expiresUtc === undefined) return undefined;
  const val = BigInt(expiresUtc);
  if (val <= 0n) return undefined;
  const unixSec = Number(val / 1000000n - CHROMIUM_EPOCH_OFFSET_SEC);
  if (!Number.isFinite(unixSec) || unixSec <= 0) return undefined;
  return unixSec;
}

function extractAccountCookies({ sourceDir, destDir, accountId, unprotectFn = unprotectDpapiCurrentUser } = {}) {
  const partitionName = accountId === 'default' ? 'douyin-account' : `douyin-account-${accountId}`;
  const srcCookies = path.join(sourceDir, 'Partitions', partitionName, 'Network', 'Cookies');
  const srcLocalState = path.join(sourceDir, 'Local State');

  if (!fs.existsSync(srcCookies)) {
    throw new Error(`找不到源分区 Cookies 数据库: ${srcCookies}`);
  }
  if (!fs.existsSync(srcLocalState)) {
    throw new Error(`找不到源 Local State: ${srcLocalState}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-cookies-'));
  let aesKey = null;
  let db = null;

  try {
    const tmpLocalState = path.join(tmpDir, 'Local State');
    const tmpCookies = path.join(tmpDir, 'Cookies');
    copyReadOnlySnapshotWindows(srcLocalState, tmpLocalState);
    copyReadOnlySnapshotWindows(srcCookies, tmpCookies);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = `${srcCookies}${suffix}`;
      if (fs.existsSync(sidecar)) {
        copyReadOnlySnapshotWindows(sidecar, `${tmpCookies}${suffix}`);
      }
    }

    aesKey = decryptOsCryptKeyFromLocalState(tmpLocalState, { unprotectFn });
    db = new DatabaseSync(tmpCookies);
    let dbVersion = 0;
    try {
      const verRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get();
      dbVersion = verRow ? Number(verRow.value) || 0 : 0;
    } catch {
      dbVersion = 0;
    }

    const rows = db.prepare(
      'SELECT host_key, name, value, encrypted_value, path, CAST(expires_utc AS TEXT) AS expires_utc, is_secure, is_httponly, samesite FROM cookies'
    ).all();
    db.close();
    db = null;

    const rawCookies = [];
    const domains = new Set();
    let decryptErrors = 0;

    for (const row of rows) {
      const name = String(row.name || '');
      const domain = String(row.host_key || '');
      if (!name || !domain) continue;

      let cookieValue = String(row.value || '');
      if (row.encrypted_value && row.encrypted_value.length > 0) {
        try {
          const decBuf = decryptChromiumV10(row.encrypted_value, aesKey, { hostKey: domain, dbVersion });
          cookieValue = decBuf.toString('utf8');
          decBuf.fill(0);
        } catch {
          decryptErrors += 1;
          continue;
        }
      }

      const secure = Boolean(row.is_secure);
      const entry = {
        name,
        value: cookieValue,
        domain,
        path: String(row.path || '/'),
        httpOnly: Boolean(row.is_httponly),
        secure,
        sameSite: mapSameSite(Number(row.samesite), secure),
      };
      const expires = toPlaywrightExpires(row.expires_utc);
      if (expires !== undefined) entry.expires = expires;
      rawCookies.push(entry);
      domains.add(domain);
    }

    const sanitized = sanitizeCookiesForContext(rawCookies);
    const outCookiesPath = path.join(destDir, 'accounts', accountId, 'cookies.json');
    writeAtomic(outCookiesPath, JSON.stringify(sanitized, null, 2), 0o600);

    return {
      ok: true,
      dbVersion,
      count: sanitized.length,
      decryptErrors,
      domains: [...domains].sort(),
      cookiesPath: outCookiesPath,
    };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
    if (aesKey) aesKey.fill(0);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function migrateServerData({
  sourceDir,
  destDir,
  accountId,
  sessionSecret = '',
  withCookies = false,
  unprotectFn = unprotectDpapiCurrentUser,
} = {}) {
  if (!sourceDir || !destDir || !accountId) {
    throw new Error('必须提供 sourceDir、destDir 与 accountId');
  }
  const srcRoot = path.resolve(sourceDir);
  const dstRoot = path.resolve(destDir);
  if (srcRoot === dstRoot) {
    throw new Error('禁止将生产源目录作为目标目录');
  }

  const beforeSnapshot = takeSourceSnapshot({ sourceDir: srcRoot, accountId });

  const srcAccountsPath = path.join(srcRoot, 'accounts.json');
  if (!fs.existsSync(srcAccountsPath)) {
    throw new Error(`找不到源 accounts.json: ${srcAccountsPath}`);
  }
  const srcAccounts = JSON.parse(fs.readFileSync(srcAccountsPath, 'utf8'));
  const targetMeta = (Array.isArray(srcAccounts?.list) ? srcAccounts.list : []).find((a) => a && a.id === accountId);
  if (!targetMeta) {
    throw new Error(`源 accounts.json 中不存在账号: ${accountId}`);
  }

  const srcAccDir = path.join(srcRoot, 'accounts', accountId);
  const srcStatePath = path.join(srcAccDir, 'state.json');
  if (!fs.existsSync(srcStatePath)) {
    throw new Error(`找不到源账号状态文件: ${srcStatePath}`);
  }

  const rawState = JSON.parse(fs.readFileSync(srcStatePath, 'utf8'));
  const migratedState = transformStateForDraftMode(rawState);

  const dstAccDir = path.join(dstRoot, 'accounts', accountId);
  fs.mkdirSync(dstAccDir, { recursive: true });

  // 1. accounts.json: only target account
  const nextAccounts = {
    active: accountId,
    list: [{ id: accountId, name: String(targetMeta.name || accountId) }],
  };
  writeAtomic(path.join(dstRoot, 'accounts.json'), JSON.stringify(nextAccounts, null, 2), 0o600);

  // 2. accounts/<id>/state.json: exact 5 mutations only
  writeAtomic(path.join(dstAccDir, 'state.json'), JSON.stringify(migratedState), 0o600);

  // 3. contact-memory/: clean copy (idempotent)
  const contactMemoryCopied = copyDirClean(
    path.join(srcAccDir, 'contact-memory'),
    path.join(dstAccDir, 'contact-memory')
  );

  // 4. work-cache.json: copy if present, remove stale if absent
  const srcWorkCache = path.join(srcAccDir, 'work-cache.json');
  const dstWorkCache = path.join(dstAccDir, 'work-cache.json');
  let workCacheCopied = false;
  if (fs.existsSync(srcWorkCache)) {
    fs.copyFileSync(srcWorkCache, dstWorkCache);
    workCacheCopied = true;
  } else if (fs.existsSync(dstWorkCache)) {
    fs.unlinkSync(dstWorkCache);
  }

  // 5. providers.json: decrypt v10 + re-encrypt srv1 + round-trip verify
  const providersResult = migrateProviders({
    sourceDir: srcRoot,
    destDir: dstRoot,
    sessionSecret,
    unprotectFn,
  });

  // 6. Optional cookie extraction
  const cookiesResult = withCookies
    ? extractAccountCookies({ sourceDir: srcRoot, destDir: dstRoot, accountId, unprotectFn })
    : { skipped: true };

  // 7. Re-verify source snapshot untouched
  const afterSnapshot = takeSourceSnapshot({ sourceDir: srcRoot, accountId });
  verifySourceSnapshot(beforeSnapshot, afterSnapshot);

  return {
    ok: true,
    sourceDir: srcRoot,
    destDir: dstRoot,
    accountId,
    accountName: nextAccounts.list[0].name,
    stateCounts: {
      contacts: Array.isArray(migratedState.contacts) ? migratedState.contacts.length : 0,
      logs: Array.isArray(migratedState.logs) ? migratedState.logs.length : 0,
      sendHistory: Array.isArray(migratedState.sendHistory) ? migratedState.sendHistory.length : 0,
      pendingDrafts: Array.isArray(migratedState.pendingDrafts) ? migratedState.pendingDrafts.length : 0,
      sparkTasks: Array.isArray(migratedState.automation?.sparkTasks) ? migratedState.automation.sparkTasks.length : 0,
      aiDisabledContacts: Array.isArray(migratedState.automation?.aiDisabledContacts) ? migratedState.automation.aiDisabledContacts.length : 0,
      autoReply: Boolean(migratedState.automation?.autoReply),
      paused: Boolean(migratedState.automation?.paused),
      aiReplyDraftOnly: Boolean(migratedState.settings?.aiReplyDraftOnly),
      monthUsd: Number(migratedState.costLedger?.monthUsd || 0),
    },
    contactMemoryCopied,
    workCacheCopied,
    providers: providersResult,
    cookies: cookiesResult,
    sourceSnapshot: beforeSnapshot,
    sourceVerifiedUnchanged: true,
  };
}

if (require.main === module) {
  const cli = parseCliArgs();
  const secret = cli.sessionSecret || process.env.DOUYIN_SESSION_SECRET || '';
  if (!cli.sourceDir || !cli.destDir || !cli.accountId) {
    console.error('用法: node server/migrate-server-data.cjs --source <生产数据目录> --dest <服务器数据目录> --account <账号ID> [--session-secret <值>] [--with-cookies]');
    process.exit(1);
  }
  try {
    const summary = migrateServerData({
      sourceDir: cli.sourceDir,
      destDir: cli.destDir,
      accountId: cli.accountId,
      sessionSecret: secret,
      withCookies: cli.withCookies,
    });
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error(err?.message || String(err));
    process.exit(1);
  }
}

module.exports = {
  parseCliArgs,
  sha256File,
  takeSourceSnapshot,
  verifySourceSnapshot,
  transformStateForDraftMode,
  decryptOsCryptKeyFromLocalState,
  decryptChromiumV10,
  migrateProviders,
  extractAccountCookies,
  migrateServerData,
};
