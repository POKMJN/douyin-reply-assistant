// 构建期模型合规检查：
// 1) 校验 pricing.json 仅允许 gemini-4-hydrogen 与 gemini-3.8-flash 作为活跃模型；
// 2) 检查源码中是否存在非法模型（deepseek / gpt- / claude）或未声明退役的 llama 调用。
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const FORBIDDEN_RE = /\b(deepseek|gpt-[a-z0-9._-]*|claude(?:-[a-z0-9._-]*)?)\b/i
const LLAMA_RE = /\bllama\b|meta\/llama/i

// 这些基线文件中已有的防御性分类正则 / 剥离前导标签正则属于历史守卫或只读注释，
// 不代表模型调用；真正需要阻断的是模型选择、请求 payload 或未声明退役的 llama 视觉调用。
const ALLOWLIST_PATTERNS = [
  /isReasoningModel\s*=/,
  /isSingleImageVisionModel\s*=/,
  /isWeakTextModel\s*=/,
  /isRetiredVisionModel\s*=/,
  /retiredModels/,
  /^\s*\/\//,
]

function scanFiles(dir, exts) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'vendor' || entry.name === 'dist') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...scanFiles(full, exts))
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full)
  }
  return out
}

function checkModels({ rootDir = ROOT } = {}) {
  const pricingPath = path.join(rootDir, 'pricing.json')
  if (!fs.existsSync(pricingPath)) {
    throw new Error('缺少 pricing.json 模型定价与常量配置文件')
  }
  const pricing = JSON.parse(fs.readFileSync(pricingPath, 'utf8'))
  const allowed = new Set(pricing.allowedModels || [])
  for (const m of allowed) {
    if (m !== 'gemini-4-hydrogen' && m !== 'gemini-3.8-flash') {
      throw new Error(`pricing.json 包含未授权活跃模型: ${m}`)
    }
  }
  for (const [role, model] of Object.entries(pricing.roles || {})) {
    if (!allowed.has(model)) {
      throw new Error(`pricing.json roles.${role}=${model} 不在允许模型列表内`)
    }
  }

  const files = [
    ...scanFiles(path.join(rootDir, 'electron'), ['.cjs', '.js']),
    ...scanFiles(path.join(rootDir, 'src'), ['.js', '.cjs']),
  ]
  const violations = []
  for (const file of files) {
    const rel = path.relative(rootDir, file)
    if (rel === path.join('electron', 'automation.cjs')) continue
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (ALLOWLIST_PATTERNS.some((re) => re.test(line))) continue
      if (FORBIDDEN_RE.test(line)) {
        violations.push({ file: rel, line: i + 1, match: line.match(FORBIDDEN_RE)?.[0], text: line.trim().slice(0, 120) })
      }
      if (LLAMA_RE.test(line)) {
        const retiredDeclared = Object.keys(pricing.retiredModels || {}).some((k) => pricing.retiredModels[k]?.retired && (line.includes(k) || line.includes('退役') || line.includes('retired')))
        if (!retiredDeclared) {
          violations.push({ file: rel, line: i + 1, match: 'llama', text: line.trim().slice(0, 120) })
        }
      }
    }
  }
  return { ok: violations.length === 0, violations, scannedFiles: files.length }
}

if (require.main === module) {
  const res = checkModels()
  if (!res.ok) {
    console.error('模型合规检查失败：')
    for (const v of res.violations) {
      console.error(`  ${v.file}:${v.line} [${v.match}] ${v.text}`)
    }
    process.exit(1)
  }
  console.log(`模型合规检查通过 ✅（扫描 ${res.scannedFiles} 个源码文件）`)
}

module.exports = { checkModels }
