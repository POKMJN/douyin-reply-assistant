#!/usr/bin/env node
// 本地隐私防泄漏检查（零外部依赖，不包含任何真实隐私硬编码）：
// 运行时动态读取本机 %APPDATA%\douyin-reply-assistant 里的联系人昵称、账号 ID 与当前用户路径，
// 扫描 Git 跟踪文件（或 --staged 暂存区文件），发现命中立即以退出码 1 阻断提交/推送。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFileSync } = require('node:child_process')

const BINARY_EXT = /\.(png|jpg|jpeg|gif|ico|exe|dll|pak|bin|dat|mp4|wav|onnx|zip|asar)$/i
const SAFE_SHORT_ALLOW = new Set(['训练·风格样本'])

function findRepoRoot() {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  } catch {
    return path.resolve(__dirname, '..', '..')
  }
}

function loadDynamicTerms(repoRoot) {
  const names = new Set()
  const accountIds = new Set()
  const userData = process.env.DRA_USER_DATA || path.join(process.env.APPDATA || '', 'douyin-reply-assistant')
  if (userData && fs.existsSync(userData)) {
    const accJsonPath = path.join(userData, 'accounts.json')
    if (fs.existsSync(accJsonPath)) {
      try {
        const acc = JSON.parse(fs.readFileSync(accJsonPath, 'utf8'))
        for (const item of (acc.list || [])) {
          if (item?.id && item.id !== 'default' && String(item.id).length >= 6) {
            accountIds.add(String(item.id))
          }
        }
      } catch {}
    }
    const accRoot = path.join(userData, 'accounts')
    if (fs.existsSync(accRoot)) {
      for (const id of fs.readdirSync(accRoot)) {
        if (id && id !== 'default' && id.length >= 6) accountIds.add(id)
        const stPath = path.join(accRoot, id, 'state.json')
        if (!fs.existsSync(stPath)) continue
        try {
          const st = JSON.parse(fs.readFileSync(stPath, 'utf8'))
          for (const c of (st.contacts || [])) {
            const n = String(c?.name || '').trim()
            if (n.length >= 2 && !n.startsWith('训练·') && !n.startsWith('测试') && !SAFE_SHORT_ALLOW.has(n)) {
              names.add(n)
              const noEmoji = n.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim()
              if (noEmoji.length >= 2) names.add(noEmoji)
            }
          }
          for (const p of (st.settings?.topicWarmth?.pilotContacts || [])) {
            const n = String(p || '').trim()
            if (n.length >= 2 && !n.startsWith('训练·') && !n.startsWith('测试')) {
              names.add(n)
              const noEmoji = n.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim()
              if (noEmoji.length >= 2) names.add(noEmoji)
            }
          }
        } catch {}
      }
    }
  }

  // 可选本地 gitignored 黑名单（每行一个词，# 开头为注释）
  const denyFile = path.join(repoRoot, '.privacy-denylist')
  if (fs.existsSync(denyFile)) {
    for (const raw of fs.readFileSync(denyFile, 'utf8').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      names.add(line)
    }
  }

  const userHome = os.homedir()
  const username = path.basename(userHome)
  const pathTokens = []
  if (username && username.length >= 3) {
    pathTokens.push(`C:\\Users\\${username}`)
    pathTokens.push(`C:\\\\Users\\\\${username}`)
    pathTokens.push(`C:/Users/${username}`)
  }
  return { names: [...names], accountIds: [...accountIds], pathTokens }
}

const SECRET_PATTERNS = [
  { label: 'openai_key', re: /\bsk-(?!test-|should-not-persist|fake-|dummy-|example)[A-Za-z0-9_-]{20,}/g },
  { label: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { label: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g },
  { label: 'zhipu_key', re: /\b[a-f0-9]{32}\.[A-Za-z0-9]{12,}\b/g },
  { label: 'bearer_secret', re: /Bearer\s+(?!test|fake|dummy|<)[A-Za-z0-9._-]{25,}/gi },
  { label: 'cn_mobile', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
]

function scanFiles(repoRoot, relFiles) {
  const { names, accountIds, pathTokens } = loadDynamicTerms(repoRoot)
  const findings = []
  for (const rel of relFiles) {
    if (!rel || BINARY_EXT.test(rel)) continue
    if (rel.endsWith('tools/check-privacy.cjs')) continue
    const full = path.join(repoRoot, rel)
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue
    const text = fs.readFileSync(full, 'utf8')
    for (const name of names) {
      if (text.includes(name)) findings.push({ file: rel, kind: 'contact_name', detail: `len=${name.length}` })
    }
    for (const id of accountIds) {
      if (text.includes(id)) findings.push({ file: rel, kind: 'account_id', detail: 'matched local account id' })
    }
    for (const tok of pathTokens) {
      if (text.toLowerCase().includes(tok.toLowerCase())) findings.push({ file: rel, kind: 'local_user_path', detail: 'matched home path' })
    }
    for (const pat of SECRET_PATTERNS) {
      if (pat.re.test(text)) findings.push({ file: rel, kind: pat.label, detail: 'regex hit' })
      pat.re.lastIndex = 0
    }
  }
  return findings
}

function main() {
  const stagedOnly = process.argv.includes('--staged')
  const repoRoot = findRepoRoot()
  const gitArgs = stagedOnly
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['ls-files']
  const relFiles = execFileSync('git', ['-C', repoRoot, ...gitArgs], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean)
  const findings = scanFiles(repoRoot, relFiles)
  if (findings.length) {
    console.error(`[check-privacy] BLOCKED: found ${findings.length} potential privacy/secret leak(s):`)
    for (const f of findings.slice(0, 40)) {
      console.error(`  - ${f.file} [${f.kind}] (${f.detail})`)
    }
    if (findings.length > 40) console.error(`  ... and ${findings.length - 40} more`)
    process.exit(1)
  }
  console.log(`[check-privacy] PASS (${relFiles.length} files scanned, 0 findings)`)
}

if (require.main === module) main()
module.exports = { scanFiles, loadDynamicTerms }
