const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const userData = path.join(root, 'trial-userdata')
const shots = path.join(root, 'screenshots-ui4a')
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(shots, { recursive: true })

const exe = 'D:\\续声\\抖音回复助手\\scratch\\.electron-runtime\\electron-trial.exe'
const child = spawn(exe, [root, '--remote-debugging-port=9345', '--trial', `--user-data-dir=${userData}`], {
  env: { ...process.env, DRA_TRIAL_MODE: '1', DRA_USER_DATA: userData },
  stdio: 'ignore',
})

async function main() {
  let target = null
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      const list = await (await fetch('http://127.0.0.1:9345/json/list')).json()
      target = list.find((t) => t.type === 'page' && t.url.startsWith('file:'))
      if (target) break
    } catch {}
  }
  if (!target) throw new Error('CDP page not found')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const pend = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pend.has(m.id)) {
      pend.get(m.id)(m)
      pend.delete(m.id)
    }
  }
  const call = (method, params = {}) => new Promise((res) => {
    const mid = ++id
    pend.set(mid, res)
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
  await call('Page.enable')
  await new Promise((r) => setTimeout(r, 1500))
  const shot = await call('Page.captureScreenshot', { format: 'png' })
  const outPath = path.join(shots, '00-split-equiv-baseline.png')
  fs.writeFileSync(outPath, Buffer.from(shot.result.data, 'base64'))
  const title = await call('Runtime.evaluate', { expression: 'document.querySelector(".topbar h2")?.textContent', returnByValue: true })
  const info = await call('Runtime.evaluate', { expression: 'window.desktopApp?.getInfo?.()', awaitPromise: true, returnByValue: true })
  console.log('Equiv shot captured:', outPath, 'bytes=', fs.statSync(outPath).size, 'h2=', title.result?.result?.value, 'info=', JSON.stringify(info.result?.result?.value))
  ws.close()
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1 })
  .finally(() => { try { child.kill() } catch {} })
