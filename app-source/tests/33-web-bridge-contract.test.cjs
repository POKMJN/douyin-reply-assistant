const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function extractPreloadMethodPaths() {
  const preloadPath = path.join(ROOT, 'electron', 'preload.cjs');
  const code = fs.readFileSync(preloadPath, 'utf8');
  let exposed = null;
  const fakeRequire = (id) => {
    if (id === 'electron') {
      return {
        contextBridge: {
          exposeInMainWorld(name, obj) {
            if (name === 'desktopApp') exposed = obj;
          },
        },
        ipcRenderer: {
          invoke: async () => ({}),
          on: () => {},
          removeListener: () => {},
        },
      };
    }
    return require(id);
  };
  const fn = new Function('require', 'module', 'exports', code);
  const mod = { exports: {} };
  fn(fakeRequire, mod, mod.exports);

  const paths = [];
  const walk = (obj, prefix = '') => {
    for (const [k, v] of Object.entries(obj)) {
      const full = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'function') paths.push(full);
      else if (v && typeof v === 'object') walk(v, full);
    }
  };
  walk(exposed);
  return paths.sort();
}

function extractRendererApiMethodPaths() {
  const rendererDir = path.join(ROOT, 'src', 'renderer');
  const files = collectJsFiles(rendererDir);
  const called = new Set();
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const re = /\bapi\.([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)?)\s*(?:\(|(?:\?\.)?\()/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      called.add(m[1]);
    }
  }
  return [...called].sort();
}

function getByPath(obj, dotPath) {
  return dotPath.split('.').reduce((cur, part) => (cur && typeof cur === 'object' ? cur[part] : undefined), obj);
}

test('e) web-bridge 静态与契约检查：100% 覆盖 preload.cjs 暴露方法与 renderer 实际调用的 api.* 清单', async () => {
  const preloadMethods = extractPreloadMethodPaths();
  const rendererMethods = extractRendererApiMethodPaths();
  assert.ok(preloadMethods.length >= 40, `preload 方法数异常偏少: ${preloadMethods.length}`);
  assert.ok(rendererMethods.length >= 30, `renderer 调用方法数异常偏少: ${rendererMethods.length}`);

  const bridgePath = path.join(ROOT, 'web', 'web-bridge.js');
  assert.ok(fs.existsSync(bridgePath), 'web/web-bridge.js 必须存在');
  const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');

  const sandbox = {
    window: {},
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    EventSource: class MockEventSource {
      addEventListener() {}
      close() {}
    },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    encodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(bridgeSrc, sandbox, { filename: 'web-bridge.js' });

  const bridge = sandbox.window.desktopApp;
  assert.ok(bridge && typeof bridge === 'object', 'web-bridge.js 必须挂载 window.desktopApp');

  const missingFromPreload = preloadMethods.filter((m) => typeof getByPath(bridge, m) !== 'function');
  assert.deepEqual(missingFromPreload, [], `web-bridge 缺失 preload.cjs 方法: ${missingFromPreload.join(', ')}`);

  const missingFromRenderer = rendererMethods.filter((m) => typeof getByPath(bridge, m) !== 'function');
  assert.deepEqual(missingFromRenderer, [], `web-bridge 缺失 renderer 调用方法: ${missingFromRenderer.join(', ')}`);

  // Verify desktop-only methods return safe defaults without throwing
  assert.equal(await bridge.openExternal('https://example.com'), false);
  const upd = await bridge.checkUpdate();
  assert.equal(upd.ok, true);
  assert.equal(upd.hasUpdate, false);
  const unsubTheme = bridge.onThemeChanged(() => {});
  const unsubNav = bridge.onNavigate(() => {});
  assert.equal(typeof unsubTheme, 'function');
  assert.equal(typeof unsubNav, 'function');
  unsubTheme();
  unsubNav();
  assert.deepEqual(await bridge.trial.setWindowSize(1280, 800), { ok: true, noop: true });
});
