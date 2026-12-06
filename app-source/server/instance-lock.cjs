'use strict';

const fs = require('node:fs');
const path = require('node:path');

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function writeLockExclusive(lockPath, payload) {
  const fd = fs.openSync(lockPath, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2), 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Acquire single-instance lock at <dataDir>/daemon.lock.
 * Fails explicitly if another live daemon owns the lock; cleans stale locks if owner PID is gone.
 */
function acquireInstanceLock(lockFilePath, meta = {}) {
  const resolved = path.resolve(lockFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const payload = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    ...meta,
  };

  try {
    writeLockExclusive(resolved, payload);
    return { lockPath: resolved, pid: process.pid };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err;
  }

  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch {
    existing = null;
  }

  if (existing && Number.isInteger(Number(existing.pid)) && isPidAlive(existing.pid)) {
    throw new Error(`另一个 daemon 实例正在运行（pid=${existing.pid}, lock=${resolved}）`);
  }

  try {
    fs.unlinkSync(resolved);
  } catch {
    // Ignore if already removed concurrently
  }

  try {
    writeLockExclusive(resolved, payload);
    return { lockPath: resolved, pid: process.pid };
  } catch (retryErr) {
    if (retryErr && retryErr.code === 'EEXIST') {
      throw new Error(`另一个 daemon 实例正在运行（lock=${resolved}）`);
    }
    throw retryErr;
  }
}

function releaseInstanceLock(lockFilePath) {
  if (!lockFilePath) return;
  const resolved = path.resolve(lockFilePath);
  try {
    if (!fs.existsSync(resolved)) return;
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (Number(raw?.pid) === process.pid) {
      fs.unlinkSync(resolved);
    }
  } catch {
    // Best-effort cleanup
  }
}

module.exports = { acquireInstanceLock, releaseInstanceLock, isPidAlive };
