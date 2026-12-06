const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  initLayout,
  switchRelease,
  rollbackRelease,
  getStatus,
  resolveLinkTarget,
} = require('../server/release-manager.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dra-release-mgr-'));
}

test('d) release-manager：releases/v1→v2 切换、shared/vendor 链接、accounts 数据快照与 rollback 切回 v1', () => {
  const root = makeTempDir();
  const baseDir = path.join(root, 'opt-douyin');
  const dataDir = path.join(root, 'var-data');

  try {
    const layout = initLayout(baseDir);
    const v1Dir = path.join(layout.releasesDir, 'v1.1.3');
    const v2Dir = path.join(layout.releasesDir, 'v1.2.0');
    const sharedVendor = path.join(layout.sharedDir, 'vendor');
    fs.mkdirSync(v1Dir, { recursive: true });
    fs.mkdirSync(v2Dir, { recursive: true });
    fs.mkdirSync(sharedVendor, { recursive: true });
    fs.writeFileSync(path.join(v1Dir, 'version.txt'), 'v1.1.3', 'utf8');
    fs.writeFileSync(path.join(v2Dir, 'version.txt'), 'v1.2.0', 'utf8');
    fs.writeFileSync(path.join(sharedVendor, 'ffmpeg.placeholder'), 'vendor-ok', 'utf8');

    // Seed accounts data for pre-switch snapshot
    const accDir = path.join(dataDir, 'accounts', 'default');
    fs.mkdirSync(accDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ active: 'default', list: [{ id: 'default', name: '默认账号' }] }), 'utf8');
    fs.writeFileSync(path.join(accDir, 'state.json'), JSON.stringify({ version: 2, contacts: [{ name: '测试联系人' }] }), 'utf8');

    // Initial switch to v1.1.3
    const sw1 = switchRelease({ baseDir, version: 'v1.1.3', dataDir });
    assert.equal(sw1.ok, true);
    assert.equal(sw1.current, 'v1.1.3');
    assert.equal(fs.realpathSync(layout.currentPath), fs.realpathSync(v1Dir));
    assert.equal(fs.readFileSync(path.join(layout.currentPath, 'version.txt'), 'utf8'), 'v1.1.3');
    assert.ok(fs.existsSync(path.join(v1Dir, 'vendor', 'ffmpeg.placeholder')), '应链接 shared/vendor');

    // Switch to v1.2.0
    const sw2 = switchRelease({ baseDir, version: 'v1.2.0', dataDir });
    assert.equal(sw2.ok, true);
    assert.equal(sw2.current, 'v1.2.0');
    assert.equal(sw2.previous, 'v1.1.3');
    assert.equal(fs.realpathSync(layout.currentPath), fs.realpathSync(v2Dir));
    assert.equal(fs.readFileSync(path.join(layout.currentPath, 'version.txt'), 'utf8'), 'v1.2.0');
    assert.ok(sw2.snapshotDir && fs.existsSync(path.join(sw2.snapshotDir, 'accounts.json')), '切换前应生成 accounts.json 快照');
    assert.ok(fs.existsSync(path.join(sw2.snapshotDir, 'accounts', 'default', 'state.json')), '切换前应生成 accounts/*/state.json 快照');

    const statusV2 = getStatus({ baseDir });
    assert.equal(statusV2.current, 'v1.2.0');
    assert.equal(statusV2.previous, 'v1.1.3');
    assert.deepEqual(statusV2.releases, ['v1.1.3', 'v1.2.0']);

    // Rollback -> current points back to v1.1.3
    const rb = rollbackRelease({ baseDir });
    assert.equal(rb.ok, true);
    assert.equal(rb.current, 'v1.1.3');
    assert.equal(rb.previous, 'v1.2.0');
    assert.equal(resolveLinkTarget(layout.currentPath), fs.realpathSync(v1Dir));
    assert.equal(fs.readFileSync(path.join(layout.currentPath, 'version.txt'), 'utf8'), 'v1.1.3');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
