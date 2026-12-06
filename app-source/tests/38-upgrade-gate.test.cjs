'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const UPGRADE_SH = path.join(ROOT, 'deploy', 'upgrade.sh')

function findBash() {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      ]
    : ['bash', '/bin/bash', '/usr/bin/bash']
  for (const cand of candidates) {
    if (cand === 'bash' || fs.existsSync(cand)) {
      const probe = spawnSync(cand, ['--version'], { encoding: 'utf8' })
      if (probe.status === 0) return cand
    }
  }
  return ''
}

function extractGateSnippet(scriptText) {
  const start = scriptText.indexOf('echo "[upgrade] 3/7')
  const end = scriptText.indexOf('echo "[upgrade] 4/7')
  assert.ok(start >= 0 && end > start, 'upgrade.sh 必须包含 3/7 与 4/7 阶段标记')
  return scriptText.slice(start, end)
}

test('38.1 deploy/upgrade.sh 静态门禁：导出 TZ=Asia/Shanghai，且不再使用 ( ... ) || { ... } 子 shell 吞错', () => {
  const raw = fs.readFileSync(UPGRADE_SH, 'utf8')
  assert.equal(raw.includes('\r\n'), false, 'upgrade.sh 应保持 LF 行尾以兼容 Linux bash')
  const gate = extractGateSnippet(raw)
  assert.ok(/export\s+TZ=Asia\/Shanghai/.test(gate), '步骤 3 校验前必须 export TZ=Asia/Shanghai')
  assert.equal(/\)\s*\|\|\s*\{/.test(gate), false, '禁止用 ( ... ) || { ... } 包裹校验块（会导致 set -e 失效）')
  assert.ok(/set \+e[\s\S]*run_pre_switch_gate[\s\S]*GATE_RC=\$\?/.test(gate), '必须捕获 run_pre_switch_gate 的真实退出码')
  assert.ok(/node tools\/check-models\.cjs\s*\|\|\s*return 1/.test(gate), 'check-models 失败必须立即 return 1')
})

test('38.2 deploy/upgrade.sh 步骤 3 门禁实跑：中间 node --test 失败时即使 dry-run 为 0 也必须中止升级（不切 current）', () => {
  const bashBin = findBash()
  assert.ok(bashBin, '需要可用 bash 验证 upgrade.sh 门禁逻辑')

  const raw = fs.readFileSync(UPGRADE_SH, 'utf8')
  const gateSnippet = extractGateSnippet(raw)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-upgrade-gate-'))

  try {
    const releaseDir = path.join(tmpDir, 'release')
    const currentMarker = path.join(tmpDir, 'current-target.txt')
    fs.mkdirSync(releaseDir, { recursive: true })
    fs.writeFileSync(currentMarker, 'v1.1.0', 'utf8')

    const toPosix = (p) => {
      const normalized = p.replace(/\\/g, '/')
      return process.platform === 'win32'
        ? normalized.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)
        : normalized
    }

    const harness = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'node() {',
      '  echo "NODE_CALLED: $*" >> "${TRACE_FILE}"',
      '  if [[ "${1:-}" == "tools/check-models.cjs" ]]; then',
      '    return "${MOCK_CHECK_MODELS_EXIT:-0}"',
      '  fi',
      '  if [[ "${1:-}" == "--test" ]]; then',
      '    return "${MOCK_TEST_EXIT:-0}"',
      '  fi',
      '  if [[ "${1:-}" == "server/daemon.cjs" && "${2:-}" == "--dry-run" ]]; then',
      '    return "${MOCK_DRY_RUN_EXIT:-0}"',
      '  fi',
      '  return 0',
      '}',
      `RELEASE_DIR="${toPosix(releaseDir)}"`,
      `CONFIG_PATH="${toPosix(path.join(tmpDir, 'missing-config.json'))}"`,
      `export TRACE_FILE="${toPosix(path.join(tmpDir, 'trace.log'))}"`,
      gateSnippet,
      `echo "v1.2.0" > "${toPosix(currentMarker)}"`,
      'echo "UPGRADE_SWITCHED"',
      '',
    ].join('\n')
    const harnessPath = path.join(tmpDir, 'run-gate.sh')
    fs.writeFileSync(harnessPath, harness, 'utf8')

    // Case A: 中间 node --test 失败（exit 1），后续 --dry-run 若被跑会返回 0 → 门禁必须拦住
    const traceFile = path.join(tmpDir, 'trace.log')
    fs.writeFileSync(traceFile, '', 'utf8')
    const failTestRes = spawnSync(bashBin, [toPosix(harnessPath)], {
      encoding: 'utf8',
      env: { ...process.env, MOCK_CHECK_MODELS_EXIT: '0', MOCK_TEST_EXIT: '1', MOCK_DRY_RUN_EXIT: '0' },
    })
    assert.notEqual(failTestRes.status, 0, `node --test 失败时门禁必须非零退出，stdout=${failTestRes.stdout} stderr=${failTestRes.stderr}`)
    assert.ok(failTestRes.stderr.includes('切换前校验失败（exit=1）'), `应输出真实退出码 1，实际 stderr=${failTestRes.stderr}`)
    assert.equal(failTestRes.stdout.includes('UPGRADE_SWITCHED'), false, '门禁失败后绝不允许执行切换')
    assert.equal(fs.readFileSync(currentMarker, 'utf8'), 'v1.1.0', 'current 版本不得被改动')
    const traceA = fs.readFileSync(traceFile, 'utf8')
    assert.equal(traceA.includes('--dry-run'), false, 'node --test 失败后应立即中止，不得继续跑 --dry-run')

    // Case B: check-models.cjs 失败（exit 1） → 同样立即中止
    fs.writeFileSync(traceFile, '', 'utf8')
    const failModelsRes = spawnSync(bashBin, [toPosix(harnessPath)], {
      encoding: 'utf8',
      env: { ...process.env, MOCK_CHECK_MODELS_EXIT: '1', MOCK_TEST_EXIT: '0', MOCK_DRY_RUN_EXIT: '0' },
    })
    assert.notEqual(failModelsRes.status, 0, 'check-models 失败必须中止升级')
    assert.equal(fs.readFileSync(currentMarker, 'utf8'), 'v1.1.0')
    const traceB = fs.readFileSync(traceFile, 'utf8')
    assert.equal(traceB.includes('--test'), false, 'check-models 失败后应立即中止')

    // Case C: 全部通过 → 退出 0 并继续切换
    fs.writeFileSync(traceFile, '', 'utf8')
    const passRes = spawnSync(bashBin, [toPosix(harnessPath)], {
      encoding: 'utf8',
      env: { ...process.env, MOCK_CHECK_MODELS_EXIT: '0', MOCK_TEST_EXIT: '0', MOCK_DRY_RUN_EXIT: '0' },
    })
    assert.equal(passRes.status, 0, `全部校验通过应正常放行，stderr=${passRes.stderr}`)
    assert.ok(passRes.stdout.includes('UPGRADE_SWITCHED'))
    assert.equal(fs.readFileSync(currentMarker, 'utf8').trim(), 'v1.2.0')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
