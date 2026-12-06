'use strict';

const fs = require('node:fs');
const path = require('node:path');

const STATE_FILE = '.release-state.json';

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function readReleaseState(baseDir) {
  const statePath = path.join(path.resolve(baseDir), STATE_FILE);
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      current: String(raw?.current || ''),
      previous: String(raw?.previous || ''),
      updatedAt: String(raw?.updatedAt || ''),
      snapshotDir: String(raw?.snapshotDir || ''),
      history: Array.isArray(raw?.history) ? raw.history : [],
    };
  } catch {
    return { current: '', previous: '', updatedAt: '', snapshotDir: '', history: [] };
  }
}

function resolveLinkTarget(linkPath) {
  try {
    const stat = fs.lstatSync(linkPath);
    if (!stat.isSymbolicLink()) return '';
    return fs.realpathSync(linkPath);
  } catch {
    return '';
  }
}

function removeExistingLink(linkPath) {
  let stat = null;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    if (process.platform === 'win32') {
      try {
        fs.rmdirSync(linkPath);
        return;
      } catch {
        fs.unlinkSync(linkPath);
        return;
      }
    }
    fs.unlinkSync(linkPath);
    return;
  }
  throw new Error(`路径已存在且不是符号链接/联接点，拒绝覆盖: ${linkPath}`);
}

function setDirectoryLink(linkPath, targetDir) {
  const resolvedLink = path.resolve(linkPath);
  const resolvedTarget = path.resolve(targetDir);
  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isDirectory()) {
    throw new Error(`目标发布目录不存在: ${resolvedTarget}`);
  }
  fs.mkdirSync(path.dirname(resolvedLink), { recursive: true });

  if (process.platform === 'win32') {
    removeExistingLink(resolvedLink);
    fs.symlinkSync(resolvedTarget, resolvedLink, 'junction');
    return;
  }

  const tmpLink = `${resolvedLink}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.symlinkSync(resolvedTarget, tmpLink, 'dir');
    fs.renameSync(tmpLink, resolvedLink);
  } catch (err) {
    try {
      if (fs.lstatSync(tmpLink)) fs.unlinkSync(tmpLink);
    } catch {
      // ignore
    }
    throw err;
  }
}

function initLayout(baseDir) {
  const root = path.resolve(baseDir);
  const releasesDir = path.join(root, 'releases');
  const sharedDir = path.join(root, 'shared');
  const snapshotsDir = path.join(root, 'snapshots');
  fs.mkdirSync(releasesDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(snapshotsDir, { recursive: true });
  return { baseDir: root, releasesDir, sharedDir, snapshotsDir, currentPath: path.join(root, 'current') };
}

function linkSharedVendor(releaseDir, sharedDir) {
  const sharedVendor = path.join(path.resolve(sharedDir), 'vendor');
  if (!fs.existsSync(sharedVendor) || !fs.statSync(sharedVendor).isDirectory()) {
    return { linked: false, reason: 'no_shared_vendor' };
  }
  const releaseVendor = path.join(path.resolve(releaseDir), 'vendor');
  try {
    const stat = fs.lstatSync(releaseVendor);
    if (stat.isSymbolicLink()) {
      removeExistingLink(releaseVendor);
    } else {
      return { linked: false, reason: 'release_has_own_vendor' };
    }
  } catch {
    // does not exist yet
  }
  setDirectoryLink(releaseVendor, sharedVendor);
  return { linked: true, releaseVendor, sharedVendor };
}

function snapshotAccounts({ dataDir, snapshotsDir, label = 'pre-switch' } = {}) {
  if (!dataDir) return { ok: false, skipped: true, reason: 'no_data_dir' };
  const srcData = path.resolve(dataDir);
  if (!fs.existsSync(srcData)) return { ok: false, skipped: true, reason: 'data_dir_missing' };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLabel = String(label || 'snapshot').replace(/[^a-zA-Z0-9._-]/g, '_');
  const destRoot = path.join(path.resolve(snapshotsDir || path.join(srcData, 'snapshots')), `${safeLabel}-${stamp}`);
  fs.mkdirSync(destRoot, { recursive: true });

  const copiedItems = [];
  for (const name of ['accounts.json', 'providers.json', 'global-budget.json', 'accounts']) {
    const src = path.join(srcData, name);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(destRoot, name);
    fs.cpSync(src, dst, { recursive: true });
    copiedItems.push(name);
  }
  return { ok: true, snapshotDir: destRoot, copiedItems };
}

function detectCurrentVersion(baseDir, state) {
  const layout = initLayout(baseDir);
  const target = resolveLinkTarget(layout.currentPath);
  if (target && target.startsWith(layout.releasesDir + path.sep)) {
    return path.basename(target);
  }
  return state.current || '';
}

function switchRelease({ baseDir, version, dataDir = '', snapshotsDir = '' } = {}) {
  const targetVersion = String(version || '').trim();
  if (!targetVersion || targetVersion.includes('/') || targetVersion.includes('\\') || targetVersion === '..') {
    throw new Error(`非法版本号: ${version}`);
  }
  const layout = initLayout(baseDir);
  const targetPath = path.join(layout.releasesDir, targetVersion);
  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
    throw new Error(`发布版本目录不存在: ${targetPath}`);
  }

  const prevState = readReleaseState(layout.baseDir);
  const activeBefore = detectCurrentVersion(layout.baseDir, prevState);
  const previous = activeBefore && activeBefore !== targetVersion ? activeBefore : prevState.previous;

  let snapshotResult = { ok: false, skipped: true };
  if (dataDir) {
    snapshotResult = snapshotAccounts({
      dataDir,
      snapshotsDir: snapshotsDir || layout.snapshotsDir,
      label: `pre-${targetVersion}`,
    });
  }

  const vendorLink = linkSharedVendor(targetPath, layout.sharedDir);
  setDirectoryLink(layout.currentPath, targetPath);

  const nowIso = new Date().toISOString();
  const nextState = {
    current: targetVersion,
    previous: previous || '',
    updatedAt: nowIso,
    snapshotDir: snapshotResult.snapshotDir || prevState.snapshotDir || '',
    history: [
      { action: 'switch', from: activeBefore || '', to: targetVersion, at: nowIso, snapshotDir: snapshotResult.snapshotDir || '' },
      ...prevState.history,
    ].slice(0, 30),
  };
  atomicWriteJson(path.join(layout.baseDir, STATE_FILE), nextState);

  return {
    ok: true,
    current: targetVersion,
    previous: nextState.previous,
    currentPath: layout.currentPath,
    targetPath,
    vendorLink,
    snapshotDir: snapshotResult.snapshotDir || '',
  };
}

function rollbackRelease({ baseDir, toVersion = '' } = {}) {
  const layout = initLayout(baseDir);
  const prevState = readReleaseState(layout.baseDir);
  const currentVersion = detectCurrentVersion(layout.baseDir, prevState);
  const targetVersion = String(toVersion || prevState.previous || '').trim();
  if (!targetVersion) {
    throw new Error('没有可回滚的上一版本记录');
  }
  const targetPath = path.join(layout.releasesDir, targetVersion);
  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
    throw new Error(`回滚目标版本目录不存在: ${targetPath}`);
  }

  setDirectoryLink(layout.currentPath, targetPath);

  const nowIso = new Date().toISOString();
  const nextState = {
    current: targetVersion,
    previous: currentVersion && currentVersion !== targetVersion ? currentVersion : prevState.previous,
    updatedAt: nowIso,
    snapshotDir: prevState.snapshotDir || '',
    history: [
      { action: 'rollback', from: currentVersion || '', to: targetVersion, at: nowIso },
      ...prevState.history,
    ].slice(0, 30),
  };
  atomicWriteJson(path.join(layout.baseDir, STATE_FILE), nextState);

  return {
    ok: true,
    current: targetVersion,
    previous: nextState.previous,
    currentPath: layout.currentPath,
    targetPath,
  };
}

function getStatus({ baseDir } = {}) {
  const layout = initLayout(baseDir);
  const state = readReleaseState(layout.baseDir);
  const currentTarget = resolveLinkTarget(layout.currentPath);
  const current = detectCurrentVersion(layout.baseDir, state);
  const releases = fs.existsSync(layout.releasesDir)
    ? fs.readdirSync(layout.releasesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    : [];
  return {
    ok: true,
    baseDir: layout.baseDir,
    current,
    previous: state.previous,
    currentTarget,
    releases,
    state,
  };
}

function parseCliFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--') && i + 1 < args.length) {
      flags[a.slice(2)] = args[i + 1];
      i += 1;
    }
  }
  return flags;
}

if (require.main === module) {
  const [cmd = 'status', ...rest] = process.argv.slice(2);
  const flags = parseCliFlags(rest);
  const baseDir = flags.base || process.env.DOUYIN_BASE_DIR || '/opt/douyin-assistant';
  try {
    let out;
    if (cmd === 'switch') {
      out = switchRelease({ baseDir, version: flags.version, dataDir: flags['data-dir'] || '', snapshotsDir: flags['snapshots-dir'] || '' });
    } else if (cmd === 'rollback') {
      out = rollbackRelease({ baseDir, toVersion: flags.version || '' });
    } else if (cmd === 'snapshot') {
      out = snapshotAccounts({ dataDir: flags['data-dir'] || '', snapshotsDir: flags['snapshots-dir'] || path.join(baseDir, 'snapshots'), label: flags.label || 'manual' });
    } else if (cmd === 'status') {
      out = getStatus({ baseDir });
    } else {
      throw new Error(`未知子命令: ${cmd}`);
    }
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    console.error(`release-manager error: ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  STATE_FILE,
  initLayout,
  linkSharedVendor,
  snapshotAccounts,
  switchRelease,
  rollbackRelease,
  getStatus,
  readReleaseState,
  resolveLinkTarget,
};
