// 零依赖渲染层打包脚本：
// 将 electron/mode-resolver.cjs（可选内嵌）与 src/renderer/ 下模块合并为单个 dist/app.js 与 dist/app.css。
const fs = require('node:fs')
const path = require('node:path')
const { checkModels } = require('./check-models.cjs')

const root = path.resolve(__dirname, '..')
const srcDir = path.join(root, 'src', 'renderer')
const distDir = path.join(root, 'dist')

const JS_ORDER = [
  'utils/format.js',
  'state/store.js',
  'components/topbar.js',
  'components/rail.js',
  'components/memory-drawer.js',
  'components/log-list.js',
  'views/overview.js',
  'views/chat.js',
  'views/drafts.js',
  'views/tasks.js',
  'views/train.js',
  'views/logs.js',
  'views/settings.js',
  'main.js',
]

const CSS_ORDER = [
  'styles/tokens.css',
  'styles/layout.css',
  'styles/components.css',
  'styles/views.css',
]

// 状态感知安全行整理：跳过单行 // 注释与空行，但绝不误删多行模板字符串/引号内的内容
function compactSafeLines(text) {
  const src = String(text || '').replace(/\r\n/g, '\n')
  const out = []
  let inSingle = false
  let inDouble = false
  let inTemplate = false
  let inBlockComment = false
  let templateExprDepth = 0
  let escape = false
  const lines = src.split('\n')
  for (const rawLine of lines) {
    const trimmed = rawLine.replace(/^\s+/, '')
    const atTopText = !inSingle && !inDouble && !inTemplate && !inBlockComment
    if (atTopText && (!trimmed || trimmed.startsWith('//'))) continue
    out.push(inTemplate || inSingle || inDouble ? rawLine : trimmed)
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i]
      const next = rawLine[i + 1]
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; i += 1 }
        continue
      }
      if (inSingle) {
        if (escape) { escape = false; continue }
        if (ch === '\\') escape = true
        else if (ch === "'") inSingle = false
        continue
      }
      if (inDouble) {
        if (escape) { escape = false; continue }
        if (ch === '\\') escape = true
        else if (ch === '"') inDouble = false
        continue
      }
      if (inTemplate) {
        if (escape) { escape = false; continue }
        if (ch === '\\') escape = true
        else if (ch === '`') inTemplate = false
        else if (ch === '$' && next === '{') { templateExprDepth += 1; inTemplate = false; i += 1 }
        continue
      }
      if (ch === '/' && next === '/') break
      if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue }
      if (ch === "'") inSingle = true
      else if (ch === '"') inDouble = true
      else if (ch === '`') inTemplate = true
      else if (ch === '}' && templateExprDepth > 0) { templateExprDepth -= 1; inTemplate = true }
    }
  }
  return out.join('\n')
}

function wrapCjsModule(relPath, globalName) {
  const fullPath = path.join(root, relPath)
  if (!fs.existsSync(fullPath)) return ''
  const raw = fs.readFileSync(fullPath, 'utf8')
  return `const ${globalName}=(()=>{const require=(id)=>(id==='node:crypto'?null:{});const module={exports:{}};const exports=module.exports;\n${compactSafeLines(raw)}\nreturn module.exports;})();`
}

function build() {
  const compliance = checkModels({ rootDir: root })
  if (!compliance.ok) {
    throw new Error(`构建阻断：模型合规检查失败 (${compliance.violations.map((v) => `${v.file}:${v.line}[${v.match}]`).join(', ')})`)
  }
  const jsChunks = [
    '// 自动生成产物（由 tools/build-renderer.cjs 从 src/renderer/ 打包）',
    wrapCjsModule('electron/mode-resolver.cjs', 'ModeResolver'),
    wrapCjsModule('electron/hook-suppression.cjs', 'HookHelpers'),
    wrapCjsModule('electron/ui-state-helpers.cjs', 'UiHelpers'),
  ].filter(Boolean)

  for (const rel of JS_ORDER) {
    const file = path.join(srcDir, rel)
    if (!fs.existsSync(file)) continue
    const code = compactSafeLines(fs.readFileSync(file, 'utf8'))
    if (code) jsChunks.push(code)
  }

  const cssChunks = []
  for (const rel of CSS_ORDER) {
    const file = path.join(srcDir, rel)
    if (!fs.existsSync(file)) continue
    const css = fs.readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join('\n')
    if (css) cssChunks.push(css)
  }

  const outJs = `${jsChunks.join('\n\n')}\n`
  const outCss = `${cssChunks.join('\n\n')}\n`
  fs.mkdirSync(distDir, { recursive: true })
  fs.writeFileSync(path.join(distDir, 'app.js'), outJs, 'utf8')
  fs.writeFileSync(path.join(distDir, 'app.css'), outCss, 'utf8')

  const stats = {
    appJsBytes: Buffer.byteLength(outJs, 'utf8'),
    appCssBytes: Buffer.byteLength(outCss, 'utf8'),
  }
  if (require.main === module) {
    console.log(`Built dist/app.js (${stats.appJsBytes} bytes) & dist/app.css (${stats.appCssBytes} bytes)`)
  }
  return stats
}

if (require.main === module) build()
module.exports = { build, compactSafeLines, JS_ORDER, CSS_ORDER }
