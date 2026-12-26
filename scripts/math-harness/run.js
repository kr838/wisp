'use strict'
/*
 * Drive headless Chrome over the DevTools protocol to exercise the math pipeline.
 *
 * No dependencies: Node's global `WebSocket` speaks CDP directly, and Chrome is already installed.
 * The harness page is the real result window, so what passes here is what ships.
 *
 *   node scripts/math-harness/run.js <corpus.json> [--shot dir]
 *
 * Corpus format: [{ name, text }, …] — each entry is streamed through the page and checked.
 */
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find((p) => fs.existsSync(p))

const PORT = 8798 // harness server
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Launch a throwaway Chrome and return { proc, wsUrl }. */
async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wisp-math-'))
  const proc = spawn(
    CHROME,
    [
      '--headless=new',
      '--remote-debugging-port=9223',
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--hide-scrollbars',
      '--window-size=900,1200',
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  // Chrome prints the DevTools URL on stderr when the port is ready.
  let wsUrl = null
  for (let i = 0; i < 100; i++) {
    await sleep(100)
    try {
      const res = await fetch('http://127.0.0.1:9223/json/version')
      if (res.ok) {
        const j = await res.json()
        wsUrl = j.webSocketDebuggerUrl
        break
      }
    } catch {
      /* not up yet */
    }
  }
  if (!wsUrl) throw new Error('Chrome did not expose a DevTools endpoint')
  return { proc, wsUrl, profile }
}

/** Thin CDP session: one socket, monotonically increasing ids, awaited replies. */
class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    this.listeners = new Map()
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params)
      }
    })
  }
  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true })
      ws.addEventListener('error', rej, { once: true })
    })
    return new Cdp(ws)
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id
    this.ws.send(JSON.stringify({ id, method, params, sessionId }))
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method).push(fn)
  }
  waitFor(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for ' + method)), timeoutMs)
      this.on(method, (p) => {
        clearTimeout(timer)
        resolve(p)
      })
    })
  }
}

/** Evaluate an async expression in the page and return its value. */
async function evalInPage(cdp, sessionId, expression, awaitPromise = true) {
  const r = await cdp.send(
    'Runtime.evaluate',
    { expression, awaitPromise, returnByValue: true, userGesture: true },
    sessionId
  )
  if (r.exceptionDetails) {
    const d = r.exceptionDetails
    throw new Error(
      'page exception: ' + (d.exception?.description || d.text || JSON.stringify(d))
    )
  }
  return r.result.value
}

async function main() {
  const corpusPath = process.argv[2]
  if (!corpusPath) {
    console.error('usage: node scripts/math-harness/run.js <corpus.json> [--shot dir]')
    process.exit(2)
  }
  const shotIdx = process.argv.indexOf('--shot')
  const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : null
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true })

  const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8'))
  const { proc, wsUrl } = await launch()
  let failed = 0
  const report = []

  try {
    const cdp = await Cdp.connect(wsUrl)
    const { targetInfos } = await cdp.send('Target.getTargets')
    const page = targetInfos.find((t) => t.type === 'page')
    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: page.targetId,
      flatten: true
    })
    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Runtime.enable', {}, sessionId)
    await cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 900, height: 1200, deviceScaleFactor: 1, mobile: false }, sessionId)

    const loaded = cdp.waitFor('Page.loadEventFired')
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/action/` }, sessionId)
    await loaded
    // Let action.js's boot path (ui_prefs + action_get_context awaits) finish.
    await sleep(400)

    const ready = await evalInPage(cdp, sessionId, 'typeof window.__harness === "object" && typeof window.__check === "function"')
    if (!ready) throw new Error('harness did not load (action.js may have failed early)')

    // Fonts must be fully settled before geometry is compared.
    await evalInPage(cdp, sessionId, 'document.fonts.ready.then(() => true)')

    for (const [i, entry] of corpus.entries()) {
      await evalInPage(cdp, sessionId, `window.__harness.stream(${JSON.stringify(entry.text)})`)
      const res = await evalInPage(
        cdp,
        sessionId,
        `window.__check(window.__harness.thread())`
      )
      const label = entry.name || 'case ' + i
      if (!res.ok) {
        failed++
        console.log(`\nFAIL  ${label}`)
        for (const p of res.problems) {
          console.log('   -', p.kind, JSON.stringify(p.detail))
        }
      } else {
        console.log(`ok    ${label}  (${res.katexCount} formulas)`)
      }
      if (res.droppedStyles.length) {
        console.log('   dropped style decls:', JSON.stringify(res.droppedStyles.slice(0, 8)))
      }
      report.push({ name: label, ...res })
      if (shotDir) {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
        const safe = label.replace(/[^a-zA-Z0-9\u4e00-\u9fa5]+/g, '_').slice(0, 40)
        fs.writeFileSync(path.join(shotDir, `${String(i).padStart(2, '0')}-${safe}.png`),
          Buffer.from(shot.data, 'base64'))
      }
    }
  } finally {
    proc.kill()
  }

  fs.writeFileSync(
    path.join(path.dirname(corpusPath), 'math-report.json'),
    JSON.stringify(report, null, 2)
  )
  console.log(`\n${corpus.length - failed}/${corpus.length} cases clean`)
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('HARNESS ERROR:', e.message)
  process.exit(3)
})
