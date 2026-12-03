// 定时续火花 UI 按钮与存储落盘 CDP 审计脚本
// 使用干净运行时 C:\Users\Administrator\video-full\electron-clean\electron.exe + 临时隔离 userData（不连真号、不发真消息）
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { JsonStorage } = require('../electron/storage.cjs')
const { SharedProvidersStore } = require('../electron/providers-store.cjs')

const root = path.resolve(__dirname, '..')
const userData = path.join(root, 'trial-userdata-spark')
const outJson = 'C:\\Users\\Administrator\\spark-phase\\button-audit-spark.json'
const outShot = 'C:\\Users\\Administrator\\spark-phase\\shot-tasks.png'
const exe = 'C:\\Users\\Administrator\\video-full\\electron-clean\\electron.exe'

function seedTrialData() {
  fs.rmSync(userData, { recursive: true, force: true })
  const accId = 'default'
  const accDir = path.join(userData, 'accounts', accId)
  fs.mkdirSync(accDir, { recursive: true })
  fs.mkdirSync(path.dirname(outJson), { recursive: true })

  fs.writeFileSync(path.join(userData, 'accounts.json'), JSON.stringify({
    active: accId,
    list: [{ id: accId, name: '续火花审计账号' }],
  }, null, 2), 'utf8')

  const provStore = new SharedProvidersStore(userData)
  provStore.save([
    { name: '主模型Hydrogen', model: 'gemini-4-hydrogen', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', capabilities: ['vision'] },
    { name: '备模型Flash', model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', capabilities: ['vision'] },
  ])

  const storage = new JsonStorage(accDir)
  storage.update({
    contacts: [
      { id: 'c-1', name: '林夕（熟客）', profile: { relationship: '摄影老友' }, learning: { messages: [], facts: [], topicLog: [], mediaLog: [] } },
      { id: 'c-2', name: '路人小周', profile: { relationship: '网友' }, learning: { messages: [], facts: [], topicLog: [], mediaLog: [] } },
    ],
    automation: {
      autoReply: false,
      paused: false,
      sparks: [],
      sparkTasks: [],
      dailyLimit: 30,
      maxPerContactDaily: 25,
      blacklist: [],
      aiDisabledContacts: [],
    },
    appearance: { theme: 'light', defaultTone: '' },
    settings: {
      defaultReplyMode: 'economy',
      proactiveChat: { enabled: false, maxPerDay: 2, windowStart: '10:00', windowEnd: '22:00', minIntervalMinutes: 180, sendToDraft: false },
      proactive: { enabled: false, dailyCap: 3, quietStart: '22:30', quietEnd: '08:30', delayMinMinutes: 15, delayMaxMinutes: 45, cooldownDays: 7, minRounds: 3, windowMinHours: 12, windowMaxDays: 7 },
    },
  })
  return path.join(accDir, 'state.json')
}

async function runCdpAudit(stateJsonPath) {
  const child = spawn(exe, [root, '--remote-debugging-port=9347', '--trial', `--user-data-dir=${userData}`], {
    env: { ...process.env, DRA_TRIAL_MODE: '1', DRA_USER_DATA: userData },
    stdio: 'ignore',
  })

  const runtimeErrors = []
  const buttonAudit = []

  try {
    let target = null
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 400))
      try {
        const list = await (await fetch('http://127.0.0.1:9347/json/list')).json()
        target = list.find((t) => t.type === 'page' && t.url.startsWith('file:'))
        if (target) break
      } catch {}
    }
    if (!target) throw new Error('CDP page not found on port 9347')

    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
    let id = 0
    const pend = new Map()
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data)
      if (m.method === 'Runtime.exceptionThrown') {
        runtimeErrors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text)
      }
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
    const ev = async (expr) => {
      const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
      if (r.result?.exceptionDetails) {
        throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text)
      }
      return r.result?.result?.value
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const readDiskSparkTasks = () => {
      const raw = JSON.parse(fs.readFileSync(stateJsonPath, 'utf8'))
      return raw?.automation?.sparkTasks || []
    }
    const recordBtn = (name, ok, detail) => {
      buttonAudit.push({ name, ok: Boolean(ok), detail })
      console.log(`AUDIT ${ok ? 'PASS' : 'FAIL'} [${name}]: ${detail}`)
    }

    await call('Page.enable')
    await call('Runtime.enable')
    await sleep(1200)

    // 1. 点击左侧栏「任务」导航
    await ev(`document.querySelector('.rail-item[data-args*="tasks"]')?.click()`)
    await sleep(350)
    const tasksTitle = await ev(`document.querySelector('.view')?.innerText || ''`)
    recordBtn('导航至任务页显示续火花任务面板', tasksTitle.includes('续火花任务'), `hasPanel=${tasksTitle.includes('续火花任务')}`)

    // 2. 新建一条续火花任务（选择联系人、时间、频率 -> 点击添加）
    await ev(`(() => {
      const nameSel = document.getElementById('spark-task-name');
      const timeInp = document.getElementById('spark-task-time');
      const freqSel = document.getElementById('spark-task-freq');
      nameSel.value = '林夕（熟客）';
      timeInp.value = '09:30';
      freqSel.value = 'everyOtherDay';
    })()`)
    await ev(`document.getElementById('spark-task-add-btn')?.click()`)
    await sleep(450)

    const ipcAfterAdd = await ev(`window.desktopApp.automation.getState().then(s => s.automation.sparkTasks)`)
    const diskAfterAdd = readDiskSparkTasks()
    const rowAfterAdd = await ev(`document.querySelector('#tasks-spark-list .g-row')?.innerText || ''`)
    const addedTask = diskAfterAdd[0] || {}
    const addOk = (
      ipcAfterAdd.length === 1
      && diskAfterAdd.length === 1
      && addedTask.name === '林夕（熟客）'
      && addedTask.time === '09:30'
      && addedTask.freq === 'everyOtherDay'
      && addedTask.enabled === true
      && rowAfterAdd.includes('林夕（熟客）')
      && rowAfterAdd.includes('09:30')
      && rowAfterAdd.includes('隔天')
    )
    recordBtn('新建续火花任务并写入 storage', addOk, JSON.stringify({ ipcCount: ipcAfterAdd.length, diskTask: addedTask, rowText: rowAfterAdd.replace(/\s+/g, ' ').trim() }))

    // 截取含新建任务条目的任务页截图
    await sleep(250)
    const shotRes = await call('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(outShot, Buffer.from(shotRes.result.data, 'base64'))
    const shotBytes = fs.statSync(outShot).size
    console.log(`SHOT ${outShot}: bytes=${shotBytes}`)

    // 3. 点击启停开关，断言 enabled 翻转
    await ev(`document.querySelector('#tasks-spark-list [data-act="spark-task-toggle"]')?.click()`)
    await sleep(450)
    const ipcAfterToggle = await ev(`window.desktopApp.automation.getState().then(s => s.automation.sparkTasks)`)
    const diskAfterToggle = readDiskSparkTasks()
    const switchClassOn = await ev(`document.querySelector('#tasks-spark-list [data-act="spark-task-toggle"]')?.classList.contains('on')`)
    const toggleOk = (
      ipcAfterToggle.length === 1
      && diskAfterToggle.length === 1
      && ipcAfterToggle[0].enabled === false
      && diskAfterToggle[0].enabled === false
      && switchClassOn === false
    )
    recordBtn('点击启停开关翻转 enabled', toggleOk, JSON.stringify({ ipcEnabled: ipcAfterToggle[0]?.enabled, diskEnabled: diskAfterToggle[0]?.enabled, switchClassOn }))

    // 4. 点击删除按钮，断言任务从 UI 与 storage 移除
    await ev(`document.querySelector('#tasks-spark-list [data-act="spark-task-delete"]')?.click()`)
    await sleep(450)
    const ipcAfterDelete = await ev(`window.desktopApp.automation.getState().then(s => s.automation.sparkTasks)`)
    const diskAfterDelete = readDiskSparkTasks()
    const listTextAfterDelete = await ev(`document.getElementById('tasks-spark-list')?.innerText || ''`)
    const deleteOk = (
      ipcAfterDelete.length === 0
      && diskAfterDelete.length === 0
      && listTextAfterDelete.includes('暂无续火花任务')
    )
    recordBtn('点击删除按钮移除任务', deleteOk, JSON.stringify({ ipcLen: ipcAfterDelete.length, diskLen: diskAfterDelete.length, listText: listTextAfterDelete.trim() }))

    const allPassed = buttonAudit.every((b) => b.ok) && runtimeErrors.length === 0 && shotBytes > 0
    const payload = {
      generatedAt: new Date().toISOString(),
      allPassed,
      screenshot: { path: outShot, bytes: shotBytes },
      runtimeErrors,
      buttonAudit,
    }
    fs.writeFileSync(outJson, JSON.stringify(payload, null, 2), 'utf8')
    ws.close()
    if (!allPassed) {
      throw new Error(`CDP 按钮审计存在失败项: ${JSON.stringify(payload)}`)
    }
  } finally {
    try { child.kill() } catch {}
    await new Promise((r) => setTimeout(r, 600))
    fs.rmSync(userData, { recursive: true, force: true })
  }
}

async function main() {
  const stateJsonPath = seedTrialData()
  await runCdpAudit(stateJsonPath)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
